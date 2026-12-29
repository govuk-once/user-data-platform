import type { StackProps } from 'aws-cdk-lib';
import { CfnOutput, SecretValue, Stack, Tags } from 'aws-cdk-lib';
import type * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import { Secret, type ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import { GovUKTag } from '@govuk-connect/tag';
import type { Construct, IConstruct } from 'constructs';
import { createEventQueues } from '../api/event-queues.js';
import { createRouteLambdas } from '../api/route-lambdas.js';
import { routesFor } from '../api/routes.js';
import { featureFlagsByEnvironment } from '../constants/appconfig-feature-flags.js';
import { getLogRetentionPeriod } from '../constants/environment.js';
import { ApiGatewayConstruct } from '../constructs/api-gateway-construct.js';
import { AppConfigConstruct } from '../constructs/appconfig-construct.js';
import { DynamoDBConstruct } from '../constructs/dynamodb-construct.js';
import { KmsConstruct } from '../constructs/kms-construct.js';
import type { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { WafConstruct } from '../constructs/waf-construct.js';
import {
  consumerVpcEndpointIds,
  createConsumers,
  loadExternalConsumers,
} from '../consumers/consumers.js';
import { publishIdentifierExchangeConsumer } from '../identifier-exchange/idx-access.js';
import { MacieAccess } from '../macie/macie-access.js';
import { createReleaseNotifications } from '../notifications/release-notifications.js';
import { ContextHelper } from '../utils/context-helper.js';
import {
  importCodeSigningConfig,
  importSharedNetwork,
  lookup,
} from '../utils/import-shared-resources.js';
import { publishParameters } from '../utils/publish-parameters.js';
import { SharedResources } from '../utils/shared-resources.js';

export interface MainStackProps extends StackProps {
  serviceName: string;
  teamName: string;
  repositoryUrl: string;
  version: string;
  crossAccountPrincipals?: string[];
  /**
   * Whether UdpIdentifiersStack is deployed in this environment. When not,
   * createUser gets no DSQL access (its SSM parameters would not exist).
   */
  udpIdentifiersDeployed: boolean;
}

/**
 * The UDP API: its keys and tables, the API Gateway and WAF, one Lambda per
 * route, and its consumers. One CloudFormation stack, composed from the
 * domain modules under lib/api, lib/consumers, lib/identifier-exchange and
 * lib/notifications. Each takes this stack as its scope, so logical IDs are
 * the same as when everything was built here.
 */
export class MainStack extends Stack {
  public readonly table: dynamodb.Table;
  public readonly identityTable: dynamodb.Table;
  public readonly api: apigateway.RestApi;
  public readonly lambdas: lambda.Function[];
  public readonly lambdaApiConstructs: LambdaApiConstruct[];
  public readonly kmsKey: kms.IKey;
  public readonly dbKmsKey: kms.IKey;
  public readonly dsarQueue?: sqs.Queue;
  public readonly sarQueue?: sqs.Queue;
  public readonly appConfigApplicationId: string;
  public readonly appConfigEnvironmentId: string;
  public readonly appConfigProfileId: string;
  public readonly e2eTestConsumerSecret?: ISecret;
  public readonly e2eTestConsumerRole?: IRole;
  public readonly e2eTestConsumerApiKeyValue?: string;
  public readonly waf: WafConstruct;

  constructor(scope: Construct, id: string, props: MainStackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const {
      serviceName,
      teamName,
      version,
      crossAccountPrincipals = [],
      udpIdentifiersDeployed,
    } = props;

    const { vpc, lambdaSecurityGroup, dynamoDbEndpointUrl } = importSharedNetwork(this);
    const vpcEndpointId = lookup(
      this,
      SharedResources.networkParameters(this).executeApiEndpointId,
    );

    const routes = routesFor(this);
    const externalConsumers = loadExternalConsumers(this);

    Tags.of(this).add('ServiceName', serviceName || 'UnknownService');
    Tags.of(this).add('TeamName', teamName || 'UnknownTeam');
    Tags.of(this).add('Environment', environment || 'UnknownEnvironment');
    Tags.of(this).add('Version', version || '0.0.0');

    // Disabled until there is a better way to invalidate the caches than
    // letting the default TTL run down.
    const cachingEnabled = false;

    // Keys
    const kmsConstruct = new KmsConstruct(this, 'Kms', {
      namePrefix: 'encryption',
    });
    this.kmsKey = kmsConstruct.key;
    MacieAccess.markKMSKeyForAccess(this.kmsKey);
    GovUKTag.of(this.kmsKey).DataClassification.OFFICIAL_SENSITIVE();

    // CDK generated this grant while the monitoring stack held a cross-stack
    // reference; it stays explicit so the key policy doesn't change.
    kmsConstruct.key.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
      }),
    );

    const dbKms = new KmsConstruct(this, 'dbKms', {
      namePrefix: 'db-kms-encryption',
    });
    this.dbKmsKey = dbKms.key;
    GovUKTag.of(this.dbKmsKey).DataClassification.OFFICIAL_SENSITIVE();

    // Tables
    const db = new DynamoDBConstruct(this, 'DynamoDb', {
      tableName: 'udp-data',
      kmsKey: kmsConstruct.key,
      ttlAttributeName: 'ttl',
      // Feeds the live schema extractors; keys are always included on REMOVE.
      stream: dynamodb.StreamViewType.NEW_IMAGE,
    });
    this.table = db.table;
    GovUKTag.of(this.table).DataClassification.OFFICIAL_SENSITIVE().PII.TRUE().Exposure.INTERNAL();
    Tags.of(this.table).add('Monitor', 'true');

    const identityDb = new DynamoDBConstruct(this, 'IdentityDynamoDb', {
      tableName: 'udp-identity',
      kmsKey: kmsConstruct.key,
      globalSecondaryIndexes: [
        {
          indexName: 'sk-index',
          partitionKeyName: 'sk',
          sortKeyName: 'pk',
        },
      ],
      ttlAttributeName: 'ttl',
    });
    this.identityTable = identityDb.table;
    GovUKTag.of(this.identityTable)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    // Feature flags
    const appConfig = new AppConfigConstruct(this, 'AppConfig', {
      applicationName: `${serviceName}-appconfig`,
      featureFlags: featureFlagsByEnvironment[environment] ?? featureFlagsByEnvironment.dev,
    });
    GovUKTag.of(appConfig).DataClassification.OFFICIAL().PII.FALSE().Exposure.INTERNAL();
    this.appConfigApplicationId = appConfig.application.ref;
    this.appConfigEnvironmentId = appConfig.environment.ref;
    this.appConfigProfileId = appConfig.configurationProfile.ref;

    // API
    const apiGateway = new ApiGatewayConstruct(this, 'Api', {
      apiName: 'api',
      ownVpcEndpointId: vpcEndpointId,
      policyVpcEndpointIds: [vpcEndpointId, ...consumerVpcEndpointIds(externalConsumers)],
      crossAccountPrincipals,
      kmsKey: kmsConstruct.key,
      cachingEnabled,
    });
    this.api = apiGateway.api;

    this.waf = new WafConstruct(this, 'waf', {
      namePrefix: 'api',
      apiGatewayStageArn: apiGateway.stageArn,
      rateLimiting: { enabled: true, limit: 300000 },
      sqlInjectionRule: { enabled: true, action: 'block' },
      commonRuleSet: { enabled: true, action: 'block' },
      kmsKey: kmsConstruct.key,
      logRetentionDays: getLogRetentionPeriod(environment),
    });

    const codeSigningConfig = importCodeSigningConfig(this);
    const eventQueues = createEventQueues(this, kmsConstruct.key, routes);

    this.lambdaApiConstructs = createRouteLambdas(this, {
      routes,
      api: apiGateway.api,
      kmsKey: kmsConstruct.key,
      dbKmsKey: dbKms.key,
      dataTable: db.table,
      identityTable: identityDb.table,
      eventQueues,
      vpc,
      lambdaSecurityGroup,
      cachingEnabled,
      dynamoDbEndpointUrl,
      codeSigningConfig,
      udpIdentifiersDeployed,
      appConfig: {
        applicationId: this.appConfigApplicationId,
        environmentId: this.appConfigEnvironmentId,
        profileId: this.appConfigProfileId,
      },
    });
    this.lambdas = this.lambdaApiConstructs.map((construct) => construct.function);

    this.dsarQueue = eventQueues.get('dsarQueue');
    this.sarQueue = eventQueues.get('sarQueue');
    for (const queue of [this.dsarQueue, this.sarQueue]) {
      if (queue) {
        GovUKTag.of(queue as IConstruct)
          .DataClassification.OFFICIAL_SENSITIVE()
          .PII.TRUE()
          .Exposure.INTERNAL();
      }
    }

    // Consumers
    const consumers = createConsumers(this, this.api, externalConsumers);
    this.e2eTestConsumerApiKeyValue = consumers.e2eTestConsumerApiKeyValue;
    this.e2eTestConsumerRole = consumers.e2eTestConsumerRole;
    this.e2eTestConsumerSecret = consumers.e2eTestConsumerSecret;

    // Notifications: one per environment, not per PR deployment.
    if (!ContextHelper.get(this, 'developerId')?.startsWith('pr')) {
      createReleaseNotifications(this, this.kmsKey);
    }

    this.publishSharedParameters(dynamoDbEndpointUrl);
    this.createCfnOutputs(id, db.table, identityDb.table);

    publishIdentifierExchangeConsumer(this, this.lambdaApiConstructs, vpcEndpointId);
    this.retainExports();

    GovUKTag.buriedOf(this, 'AWS679f53fac')
      .DataClassification.OFFICIAL()
      .PII.FALSE()
      .Exposure.ISOLATED();
  }

  /**
   * Publishes values downstream stacks need via SSM rather than CFN exports,
   * so consumers (e.g. LiveSchemaStack) never pin these resources in place.
   */
  private publishSharedParameters(dynamoDbEndpointUrl: string): void {
    const isNotProd = ContextHelper.get(this, 'isNotProd');

    publishParameters(this, SharedResources.mainStackParameters(this), {
      dataTableStreamArn: this.table.tableStreamArn,
      kmsKeyArn: this.kmsKey.keyArn,
      dbKmsKeyArn: this.dbKmsKey.keyArn,
      dynamoDbEndpointUrl,
      apiId: this.api.restApiId,
      apiUrl: this.api.url,
      dsarQueueArn: this.dsarQueue?.queueArn,
      sarQueueArn: this.sarQueue?.queueArn,
      testConsumerRoleArn: isNotProd ? this.e2eTestConsumerRole?.roleArn : undefined,
    });

    // The key is a credential, so it goes in Secrets Manager, not SSM.
    if (isNotProd && this.e2eTestConsumerApiKeyValue) {
      const secret = new Secret(this, 'TestConsumerApiKeySecret', {
        secretName: SharedResources.testConsumerApiKeySecretName(this),
        description: 'API key the e2e and perf tests call the API with',
        // A reference to the key, resolved by CloudFormation: not in the template.
        secretStringValue: SecretValue.unsafePlainText(this.e2eTestConsumerApiKeyValue),
        encryptionKey: this.kmsKey,
      });
      GovUKTag.of(secret).DataClassification.OFFICIAL_SENSITIVE().PII.FALSE();
    }
  }

  /**
   * Exports the deployed stacks imported before they looked these up in SSM.
   * CloudFormation can't delete an export until its last importer has been
   * redeployed. Remove once `aws cloudformation list-imports` shows none in
   * any environment.
   */
  private retainExports(): void {
    for (const value of [
      this.table.tableArn,
      this.table.tableName,
      this.identityTable.tableArn,
      this.identityTable.tableName,
      this.kmsKey.keyArn,
      this.dbKmsKey.keyArn,
      this.dbKmsKey.keyId,
    ]) {
      this.exportValue(value);
    }

    // Only the e2e and perf stacks imported these, and prod has neither.
    if (ContextHelper.get(this, 'isNotProd')) {
      for (const value of [
        this.api.restApiId,
        this.api.deploymentStage.stageName,
        this.e2eTestConsumerRole?.roleArn,
        this.e2eTestConsumerApiKeyValue,
      ]) {
        if (value) this.exportValue(value);
      }
    }
  }

  /** Read by the e2e and perf pipelines and scripts: keep the export names. */
  private createCfnOutputs(id: string, table: dynamodb.ITable, identityTable: dynamodb.ITable) {
    const outputs = [
      { outputId: 'ApiEndpoint', value: this.api.url, description: 'Api Endpoint url' },
      { outputId: 'TableName', value: table.tableName, description: 'DynamoTableName' },
      {
        outputId: 'IdentityTableName',
        value: identityTable.tableName,
        description: 'Identity DynamoTableName',
      },
      { outputId: 'AwsRegion', value: this.region, description: 'Aws Region' },
      {
        outputId: 'AppConfigApplicationId',
        value: this.appConfigApplicationId,
        description: 'AppConfig Application ID',
      },
      {
        outputId: 'AppConfigEnvironmentId',
        value: this.appConfigEnvironmentId,
        description: 'AppConfig Environment ID',
      },
      {
        outputId: 'AppConfigProfileId',
        value: this.appConfigProfileId,
        description: 'AppConfig Configuration Profile ID',
      },
      { outputId: 'KmsKeyArn', value: this.kmsKey.keyArn, description: 'KMS Key ARN' },
    ];
    for (const { value, description, outputId } of outputs) {
      new CfnOutput(this, outputId, { value, description, exportName: `${id}-${outputId}` });
    }
  }
}
