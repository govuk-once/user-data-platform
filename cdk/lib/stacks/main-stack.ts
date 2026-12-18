import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as cdk from 'aws-cdk-lib';
import { Construct, type IConstruct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as signer from 'aws-cdk-lib/aws-signer';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { SlackChannelConfiguration } from 'aws-cdk-lib/aws-chatbot';

import { KmsConstruct } from '../constructs/kms-construct';
import { DynamoDBConstruct } from '../constructs/dynamodb-construct';
import { ApiGatewayConstruct } from '../constructs/api-gateway-construct';
import { LambdaApiConstruct } from '../constructs/lambda-construct';
import { AppConfigConstruct } from '../constructs/appconfig-construct';
import { featureFlagsByEnvironment } from '../../constants/appconfig-feature-flags';
import {
  idxParameterName,
  parseIdxConfig,
  type IdxConnectionConfig,
} from '../../constants/idx';
import { WafConstruct } from '../constructs/waf-construct';
import { MacieAccess } from '../macie/macie-access';

import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import type { IRole } from 'aws-cdk-lib/aws-iam';

import { routes as _routes, type RouteConfig } from '@libs/utils';
import {
  ConsumerConfigConstruct,
  ExternalConsumerConfig,
} from '../constructs/consumer-config-construct';
import {
  IamConsumerConfig,
  IamConsumerConstruct,
} from '../constructs/iam-consumer-construct';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import {
  environmentLongNames,
  getLogRetentionPeriod,
  GovUkOnceEnvironments,
} from 'cdk/constants/environment';
import {
  identifierExchangeConsumerParameterName,
  mainStackParameterNames,
  udpIdentifiersParameterNames,
} from 'cdk/constants/shared-parameters';
import {
  IDENTIFIER_EXCHANGE_CONSUMER_NAME,
  identifierExchangePrincipals,
} from 'cdk/constants/identifier-exchange';
import {
  ConsumerThrottleConfig,
  ConsumerUsagePlanConstruct,
} from '../constructs/consumer-usage-plan-construct';
import { GovUKTag } from '@govuk-connect/tag';
import { ConsumerReconcilerConstruct } from '../constructs/consumer-reconciler-constuct';
import { ConsumerProvisioningByEnvironment } from 'cdk/constants/consumers';

type RoutesConfig = Record<string, RouteConfig>;

interface AppConfigIds {
  applicationId: string;
  environmentId: string;
  profileId: string;
}

export interface MainStackProps extends StackProps {
  developerId?: string;
  environment: string;
  serviceName: string;
  teamName: string;
  repositoryUrl: string;
  version: string;
  stackPrefix: string;
  vpcEndpointId?: string;
  crossAccountPrincipals?: string[];
  vpc?: ec2.IVpc;
  lambdaSecurityGroup?: ec2.ISecurityGroup;
  codebuildSecurityGroup?: ec2.ISecurityGroup;
  availabilityZones?: string[];
  dynamoDbEndpointUrl?: string;
  signingProfile: signer.SigningProfile;
  /**
   * Whether UdpIdentifiersStack is deployed in this environment. When not,
   * createUser gets no DSQL access (its SSM parameters would not exist).
   */
  udpIdentifiersDeployed: boolean;
}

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
  public readonly consumerReconciler?: ConsumerReconcilerConstruct;

  constructor(scope: Construct, id: string, props: MainStackProps) {
    super(scope, id, props);

    const {
      developerId,
      environment,
      serviceName,
      teamName,
      version,
      stackPrefix,
      vpcEndpointId,
      crossAccountPrincipals = [],
      vpc,
      lambdaSecurityGroup,
      dynamoDbEndpointUrl,
      signingProfile,
      udpIdentifiersDeployed,
    } = props;

    // Filter out SAR / DSAR routes based on env !== prod
    const routes = this.setRoutes(environment);
    const consumerParamPath = `/${environmentLongNames[environment]}/udp-param/udp/externalConsumers`;

    const isSharedEnvironment = !developerId;
    const consumersOwnedByReconciler =
      isSharedEnvironment &&
      ConsumerProvisioningByEnvironment[environment] === 'reconciler';

    let externalConsumers: Record<
      string,
      ExternalConsumerConfig & { vpcEndpointId?: string }
    > = {};
    if (!consumersOwnedByReconciler) {
      try {
        const ssmValue = StringParameter.valueFromLookup(
          this,
          consumerParamPath,
          '{}',
        );

        externalConsumers = JSON.parse(ssmValue);
      } catch {
        console.log(
          'JSON.parse(externalConsumers) error externalConsumers in MainStack',
        );
      }
    }
    const retainConsumers = isSharedEnvironment
      ? Object.keys(externalConsumers)
      : [];

    const consumerVpcEndpointIds: string[] = Object.values(externalConsumers)
      .map((c) => c.vpcEndpointId)
      .filter((id): id is string => !!id);

    cdk.Tags.of(this).add('ServiceName', serviceName || 'UnknownService');
    cdk.Tags.of(this).add('TeamName', teamName || 'UnknownTeam');
    cdk.Tags.of(this).add('Environment', environment || 'UnknownEnvironment');
    cdk.Tags.of(this).add('Version', version || '0.0.0');

    //Disabling caching temporarily -- need to seek out a better way to invalidate the caches rather than allowing default TTL to run down
    // const cachingEnabled = environment !== GovUkOnceEnvironments.Dev;
    const cachingEnabled = false;

    const kmsConstruct = new KmsConstruct(this, 'Kms', {
      developerId,
      environment,
      namePrefix: 'encryption',
    });
    this.kmsKey = kmsConstruct.key;
    MacieAccess.markKMSKeyForAccess(this.kmsKey);
    GovUKTag.of(this.kmsKey).DataClassification.OFFICIAL_SENSITIVE();

    // This grant was previously auto-generated by CDK when the monitoring stack held a cross-stack reference;
    // adding it explicitly here keeps the key policy stable after that reference was removed.
    kmsConstruct.key.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
      }),
    );

    const dbKms = new KmsConstruct(this, 'dbKms', {
      developerId,
      environment,
      namePrefix: 'db-kms-encryption',
    });
    this.dbKmsKey = dbKms.key;
    GovUKTag.of(this.dbKmsKey).DataClassification.OFFICIAL_SENSITIVE();

    const db = new DynamoDBConstruct(this, 'DynamoDb', {
      developerId,
      environment,
      tableName: 'udp-data',
      kmsKey: kmsConstruct.key,
      ttlAttributeName: 'ttl',
      // Feeds the live schema extractors; keys are always included on REMOVE.
      stream: dynamodb.StreamViewType.NEW_IMAGE,
    });

    this.table = db.table;
    GovUKTag.of(this.table)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    cdk.Tags.of(this.table).add('Monitor', 'true');

    const identityDb = new DynamoDBConstruct(this, 'IdentityDynamoDb', {
      developerId,
      environment,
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

    const featureFlags =
      featureFlagsByEnvironment[environment] ?? featureFlagsByEnvironment.dev;

    const appConfig = new AppConfigConstruct(this, 'AppConfig', {
      developerId,
      environment,
      applicationName: `${serviceName}-appconfig`,
      featureFlags,
    });
    GovUKTag.of(appConfig)
      .DataClassification.OFFICIAL()
      .PII.FALSE()
      .Exposure.INTERNAL();

    this.appConfigApplicationId = appConfig.application.ref;
    this.appConfigEnvironmentId = appConfig.environment.ref;
    this.appConfigProfileId = appConfig.configurationProfile.ref;

    const apiGateway = new ApiGatewayConstruct(this, 'Api', {
      developerId,
      environment,
      apiName: 'api',
      ownVpcEndpointId: vpcEndpointId,
      policyVpcEndpointIds: vpcEndpointId
        ? [vpcEndpointId, ...consumerVpcEndpointIds]
        : [],
      crossAccountPrincipals,
      kmsKey: kmsConstruct.key,
      cachingEnabled,
    });
    this.api = apiGateway.api;

    // Before the reconciler, which is signed like every other Lambda.
    const codeSigningConfig = new lambda.CodeSigningConfig(
      this,
      'CodeSigningConfig',
      {
        signingProfiles: [signingProfile],
        untrustedArtifactOnDeployment:
          lambda.UntrustedArtifactOnDeployment.ENFORCE,
      },
    );

    if (isSharedEnvironment && vpcEndpointId) {
      this.consumerReconciler = new ConsumerReconcilerConstruct(
        this,
        'ConsumerReconciler',
        {
          environment,
          mode: consumersOwnedByReconciler ? 'apply' : 'dry-run',
          api: this.api,
          stageName: environment,
          ownVpcEndpointId: vpcEndpointId,
          consumerParamPath,
          crossAccountPrincipals,
          kmsKey: kmsConstruct.key,
          logRetentionDays: getLogRetentionPeriod(environment),
          codeSigningConfig,
          version,
          tags: {
            Environment: environment,
            ServiceName: serviceName,
            teamName: teamName,
          },
        },
      );

      GovUKTag.of(this.consumerReconciler)
        .DataClassification.OFFICIAL_SENSITIVE()
        .PII.FALSE()
        .Exposure.INTERNAL();
    }

    this.waf = new WafConstruct(this, 'waf', {
      developerId,
      environment,
      namePrefix: 'api',
      apiGatewayStageArn: apiGateway.stageArn,
      rateLimiting: { enabled: true, limit: 300000 },
      sqlInjectionRule: { enabled: true, action: 'block' },
      commonRuleSet: { enabled: true, action: 'block' },
      kmsKey: kmsConstruct.key,
      logRetentionDays: getLogRetentionPeriod(environment),
    });

    const eventQueues = this.createEventQueues(
      developerId,
      environment,
      kmsConstruct.key,
      routes,
    );

    this.lambdaApiConstructs = this.createLambdaFunctions({
      developerId,
      environment,
      stackPrefix,
      kmsKey: kmsConstruct.key,
      dbKmsKey: dbKms.key,
      db,
      identityDb,
      api: apiGateway.api,
      eventQueues,
      vpc,
      lambdaSecurityGroup,
      cachingEnabled,
      dynamoDbEndpointUrl,
      routes,
      codeSigningConfig,
      udpIdentifiersDeployed,
      appConfig: {
        applicationId: this.appConfigApplicationId,
        environmentId: this.appConfigEnvironmentId,
        profileId: this.appConfigProfileId,
      },
    });
    this.lambdas = this.lambdaApiConstructs.map(
      (lambdaApiConstruct) => lambdaApiConstruct.function,
    );
    this.lambdaGovUKTagging();

    this.dsarQueue = eventQueues.get('dsarQueue');
    if (this.dsarQueue) {
      GovUKTag.of(this.dsarQueue as IConstruct)
        .DataClassification.OFFICIAL_SENSITIVE()
        .PII.TRUE()
        .Exposure.INTERNAL();
    }

    this.sarQueue = eventQueues.get('sarQueue');
    if (this.sarQueue) {
      GovUKTag.of(this.sarQueue as IConstruct)
        .DataClassification.OFFICIAL_SENSITIVE()
        .PII.TRUE()
        .Exposure.INTERNAL();
    }

    const { IamConsumerConfigs, consumerthrottleConfigs } =
      this.buildConsumerConfigs(externalConsumers);

    const iamConsumers = new IamConsumerConstruct(this, 'IamConsumers', {
      developerId,
      environment,
      api: this.api,
      consumers: IamConsumerConfigs,
      retainConsumers,
    });

    const usagePlans = new ConsumerUsagePlanConstruct(this, `UsagePlans`, {
      developerId,
      environment,
      api: this.api,
      consumers: consumerthrottleConfigs,
      retainConsumers,
    });

    this.e2eTestConsumerApiKeyValue = usagePlans.apiKeyValues.get('test');
    this.e2eTestConsumerRole = iamConsumers.consumerRoles.get('test');

    if (Object.keys(externalConsumers).length > 0) {
      const consumerConfig = new ConsumerConfigConstruct(
        this,
        'ConsumerConfig',
        {
          developerId,
          environment,
          region: this.region,
          accountId: this.account,
          consumerRoles: iamConsumers.consumerRoles,
          externalConsumers,
          apiUrl: this.api.url,
          apiKeyValues: usagePlans.apiKeyValues,
          retainOnRemoval: isSharedEnvironment,
        },
      );

      this.e2eTestConsumerSecret = consumerConfig.consumerSecrets.get('flex');
    }

    if (!developerId?.startsWith('pr')) {
      this.createReleaseNotifications(environment);
    }

    this.publishSharedParameters(stackPrefix, dynamoDbEndpointUrl);

    this.createCfnOutputs(id, [
      {
        outputId: 'ApiEndpoint',
        value: this.api.url,
        description: 'Api Endpoint url',
      },
      {
        outputId: 'TableName',
        value: db.table.tableName,
        description: 'DynamoTableName',
      },
      {
        outputId: 'IdentityTableName',
        value: identityDb.table.tableName,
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
      {
        outputId: 'KmsKeyArn',
        value: this.kmsKey.keyArn,
        description: 'KMS Key ARN',
      },
    ]);

    if (vpcEndpointId) {
      this.createIdentifierExchangeParameter(stackPrefix, vpcEndpointId);
    }

    GovUKTag.buriedOf(this, 'AWS679f53fac')
      .DataClassification.OFFICIAL()
      .PII.FALSE()
      .Exposure.ISOLATED();
  }

  private createEventQueues(
    developerId: string | undefined,
    environment: string,
    kmsKey: kms.IKey,
    routes: RoutesConfig,
  ): Map<string, sqs.Queue> {
    const eventQueueNames = [
      ...new Set(
        Object.values(routes)
          .map((r) => r.queueName)
          .filter((q): q is string => !!q),
      ),
    ];

    const eventQueues = new Map<string, sqs.Queue>();
    for (const eventQueueName of eventQueueNames) {
      const fullQueueName = developerId
        ? `${developerId}-${eventQueueName}-queue-${environment}`
        : `${eventQueueName}-queue-${environment}`;

      const constructId = `${eventQueueName.replaceAll('-', '')}Queue`;
      const queue = new sqs.Queue(this, constructId, {
        queueName: fullQueueName,
        encryption: sqs.QueueEncryption.KMS,
        encryptionMasterKey: kmsKey,
      });
      eventQueues.set(eventQueueName, queue);
      // Retain export while downstream stacks remove their imports.
      this.exportValue(queue.queueArn);
    }
    return eventQueues;
  }

  private createLambdaFunctions(params: {
    developerId: string | undefined;
    environment: string;
    stackPrefix: string;
    kmsKey: kms.IKey;
    dbKmsKey: kms.IKey;
    db: DynamoDBConstruct;
    identityDb: DynamoDBConstruct;
    api: apigateway.RestApi;
    eventQueues: Map<string, sqs.Queue>;
    vpc: ec2.IVpc | undefined;
    lambdaSecurityGroup: ec2.ISecurityGroup | undefined;
    cachingEnabled: boolean;
    dynamoDbEndpointUrl?: string;
    routes: RoutesConfig;
    codeSigningConfig: lambda.CodeSigningConfig;
    udpIdentifiersDeployed: boolean;
    appConfig: AppConfigIds;
  }): LambdaApiConstruct[] {
    const {
      developerId,
      environment,
      stackPrefix,
      kmsKey,
      dbKmsKey,
      db,
      identityDb,
      api,
      eventQueues,
      vpc,
      lambdaSecurityGroup,
      cachingEnabled,
      dynamoDbEndpointUrl,
      routes,
      codeSigningConfig,
      udpIdentifiersDeployed,
      appConfig,
    } = params;

    const idxConfig = Object.values(routes).some((route) => route.idxConsumer)
      ? this.lookupIdxConfig(environment)
      : undefined;

    const lambdaApiConstructsList = [];
    for (const route of Object.values(routes)) {
      const routeQueue = route.queueName
        ? eventQueues.get(route.queueName)
        : undefined;

      const idxAccess = route.idxConsumer
        ? this.buildIdxConsumerAccess(
            appConfig,
            route.name,
            environment,
            idxConfig,
          )
        : undefined;

      // createUser's IDX path keeps udpIds in the udp_identifiers DSQL cluster.
      const identifiersAccess =
        route.name === 'createUser' &&
        idxConfig &&
        vpc &&
        udpIdentifiersDeployed
          ? this.buildUdpIdentifiersAccess(stackPrefix, vpc)
          : undefined;

      const lambdaConstruct = new LambdaApiConstruct(this, route.name, {
        developerId,
        environment,
        functionName: `${route.name}Lambda`,
        sourcePath: `${route.name}Lambda`,
        kmsKey,
        dbKmsKey,
        dynamoDBtable: db.table,
        identityDbTable: identityDb.table,
        identityDbActions: route.identityTableActions ?? ['dynamodb:GetItem'],
        dynamoDbActions: route.dynamoDbActions ?? ['dynamodb:GetItem'],
        api,
        disableRoute: route.disableRoute ?? false,
        httpMethod: route.method,
        routePath: route.path,
        environmentVariables: {
          STACK: stackPrefix,
          SERVICE_NAME: route.name,
          POWERTOOLS_SERVICE_NAME: route.name,
          IDX_ALLOWED: String(udpIdentifiersDeployed),
          ...(dynamoDbEndpointUrl
            ? { DYNAMODB_ENDPOINT: dynamoDbEndpointUrl }
            : {}),
          ...idxAccess?.environmentVariables,
          ...identifiersAccess?.environmentVariables,
        },
        ...(idxAccess
          ? {
              roleName: `${developerId ? `${developerId}-` : ''}${route.name}-lambda-${environment}`,
              additionalPolicyStatements: [
                ...idxAccess.policyStatements,
                ...(identifiersAccess?.policyStatements ?? []),
              ],
            }
          : {}),
        ...(routeQueue
          ? {
              sqsQueueUrl: routeQueue.queueUrl,
              sqsQueueArn: routeQueue.queueArn,
            }
          : {}),
        vpc,
        securityGroups: [
          ...(lambdaSecurityGroup ? [lambdaSecurityGroup] : []),
          ...(identifiersAccess ? [identifiersAccess.securityGroup] : []),
        ],
        cachingEnabled,
        logRetentionDays: getLogRetentionPeriod(environment),
        codeSigningConfig,
      });

      if (!route.disableRoute) {
        cdk.Tags.of(lambdaConstruct.function).add('Monitor', 'true');
      }

      lambdaApiConstructsList.push(lambdaConstruct);

      // Retain export while downstream stacks remove their imports.
      this.exportValue(lambdaConstruct.function.functionName);
    }

    return lambdaApiConstructsList;
  }

  /**
   * Looks up the IDX connection config (JSON) from SSM at synth time. Unset
   * means the environment is not onboarded with IDX yet.
   */
  private lookupIdxConfig(
    environment: string,
  ): IdxConnectionConfig | undefined {
    const parameterName = idxParameterName(environment);
    return parseIdxConfig(
      StringParameter.valueFromLookup(this, parameterName, '{}'),
      parameterName,
    );
  }

  /**
   * Env vars and IAM for a Lambda that calls the identifier-exchange (IDX)
   * service: read the AppConfig feature flags (enableIdx), and, once the
   * environment is onboarded with IDX, read the consumer config secret and
   * assume this principal's IDX consumer role.
   */
  private buildIdxConsumerAccess(
    appConfig: AppConfigIds,
    routeName: string,
    environment: string,
    idxConfig: IdxConnectionConfig | undefined,
  ): {
    environmentVariables: Record<string, string>;
    policyStatements: iam.PolicyStatement[];
  } {
    const environmentVariables: Record<string, string> = {
      APPCONFIG_APPLICATION_ID: appConfig.applicationId,
      APPCONFIG_ENVIRONMENT_ID: appConfig.environmentId,
      APPCONFIG_PROFILE_ID: appConfig.profileId,
    };

    const policyStatements = [
      new iam.PolicyStatement({
        actions: [
          'appconfig:StartConfigurationSession',
          'appconfig:GetLatestConfiguration',
        ],
        resources: [
          this.formatArn({
            service: 'appconfig',
            resource: 'application',
            resourceName: `${appConfig.applicationId}/environment/${appConfig.environmentId}/configuration/${appConfig.profileId}`,
          }),
        ],
      }),
    ];

    if (idxConfig) {
      const principalName = Object.entries(identifierExchangePrincipals).find(
        ([, principal]) => principal.routeName === routeName,
      )?.[0];
      if (!principalName) {
        throw new Error(
          `Route ${routeName} is an IDX consumer but has no entry in identifierExchangePrincipals`,
        );
      }

      // The secret holds the principal's role ARN (read at runtime), so the
      // key and role are granted by pattern. The key is wherever the secret
      // is; the role is in the IDX account, which need not be the secret's
      // account, so any account. IDX's role trust policy (this exact
      // principal, plus the external ID) limits who can assume it.
      const { configSecretArn, region, accountId } = idxConfig;
      // The pairwise URN secret is provisioned outside CDK, one per
      // environment, so PR stacks share their base environment's and make
      // and read the same URNs.
      const urnSecretName = `/${environmentLongNames[environment]}/udp/pairwise-urn`;
      environmentVariables.IDX_CONFIG_SECRET_ARN = configSecretArn;
      environmentVariables.IDX_PRINCIPAL_NAME = principalName;
      environmentVariables.PAIRWISE_URN_SECRET_ID = urnSecretName;
      policyStatements.push(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          // Secrets Manager appends a random 6-character suffix to the ARN.
          resources: [
            this.formatArn({
              service: 'secretsmanager',
              resource: 'secret',
              resourceName: `${urnSecretName}-??????`,
              arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [configSecretArn],
        }),
        new iam.PolicyStatement({
          actions: ['kms:Decrypt'],
          resources: [`arn:${this.partition}:kms:${region}:${accountId}:key/*`],
          conditions: {
            StringEquals: {
              'kms:ViaService': `secretsmanager.${region}.amazonaws.com`,
            },
          },
        }),
        new iam.PolicyStatement({
          actions: ['sts:AssumeRole'],
          resources: [
            `arn:${this.partition}:iam::*:role/*-consumer-${IDENTIFIER_EXCHANGE_CONSUMER_NAME}-${principalName}`,
          ],
        }),
      );
    }

    return { environmentVariables, policyStatements };
  }

  /**
   * DSQL access for createUser's IDX path. The cluster's endpoint and ARN
   * come from SSM, published by UdpIdentifiersStack (which deploys first),
   * resolved at deploy time.
   */
  private buildUdpIdentifiersAccess(
    stackPrefix: string,
    vpc: ec2.IVpc,
  ): {
    environmentVariables: Record<string, string>;
    policyStatements: iam.PolicyStatement[];
    securityGroup: ec2.SecurityGroup;
  } {
    const params = udpIdentifiersParameterNames(stackPrefix);
    const resolve = (name: string) =>
      StringParameter.valueForStringParameter(this, name);
    const securityGroup = new ec2.SecurityGroup(this, 'CreateUserDsqlSg', {
      vpc,
      description: 'createUser - Postgres to the udp_identifiers DSQL endpoint',
      allowAllOutbound: false,
    });
    securityGroup.addEgressRule(
      ec2.Peer.ipv4(vpc.vpcCidrBlock),
      ec2.Port.tcp(5432),
      'Postgres to DSQL',
    );
    GovUKTag.of(securityGroup)
      .DataClassification.OFFICIAL_SENSITIVE()
      .Exposure.ISOLATED();

    return {
      environmentVariables: {
        DSQL_ENDPOINT: resolve(params.dsqlEndpoint),
      },
      policyStatements: [
        new iam.PolicyStatement({
          actions: ['dsql:DbConnect'],
          resources: [resolve(params.dsqlClusterArn)],
        }),
      ],
      securityGroup,
    };
  }

  private buildConsumerConfigs(
    externalConsumers: Record<
      string,
      ExternalConsumerConfig & { vpcEndpointId?: string }
    >,
  ): {
    IamConsumerConfigs: Record<string, IamConsumerConfig>;
    consumerthrottleConfigs: Record<string, ConsumerThrottleConfig>;
  } {
    const IamConsumerConfigs: Record<string, IamConsumerConfig> = {
      test: {
        permissions: ['read', 'write', 'delete'],
        description: 'Internal E2E test consumer {codebuild}',
      },
    };

    const consumerthrottleConfigs: Record<string, ConsumerThrottleConfig> = {
      test: { rateLimit: 500, burstLimit: 1000 },
    };

    for (const [consumerName, consumerConfig] of Object.entries(
      externalConsumers,
    )) {
      IamConsumerConfigs[consumerName] = {
        permissions: consumerConfig.permissions,
        accountId: consumerConfig.accountId,
        principalArns: consumerConfig.principalArns,
        externalId: consumerConfig.externalId,
        description: consumerConfig.description,
      };

      consumerthrottleConfigs[consumerName] = {
        rateLimit: consumerConfig.rateLimit,
        burstLimit: consumerConfig.burstLimit,
      };
    }

    return { IamConsumerConfigs, consumerthrottleConfigs };
  }

  /**
   * Publishes values downstream stacks need via SSM rather than CFN exports,
   * so consumers (e.g. LiveSchemaStack) never pin these resources in place.
   */
  private publishSharedParameters(
    stackPrefix: string,
    dynamoDbEndpointUrl?: string,
  ): void {
    const names = mainStackParameterNames(stackPrefix);
    const values: Record<keyof typeof names, string> = {
      dataTableStreamArn: this.table.tableStreamArn!,
      kmsKeyArn: this.kmsKey.keyArn,
      dbKmsKeyArn: this.dbKmsKey.keyArn,
      ...(dynamoDbEndpointUrl && { dynamoDbEndpointUrl }),
    };

    for (const [key, value] of Object.entries(values)) {
      if (!value) continue;
      const param = new StringParameter(this, `SharedParam-${key}`, {
        parameterName: names[key as keyof typeof names],
        stringValue: value,
      });

      GovUKTag.of(param).DataClassification.OFFICIAL().PII.FALSE();
    }
  }

  private createCfnOutputs(
    id: string,
    outputs: { outputId: string; value: string; description: string }[],
  ): void {
    for (const { value, description, outputId } of outputs) {
      new CfnOutput(this, outputId, {
        value,
        description,
        exportName: `${id}-${outputId}`,
      });
    }
  }

  /**
   * What the identifier-exchange API needs to admit UDP as a consumer. Kept in
   * SSM because stack outputs are printed in the public GitHub Actions logs. See
   * docs/identifier-exchange.md.
   */
  private createIdentifierExchangeParameter(
    stackPrefix: string,
    vpcEndpointId: string,
  ): void {
    const principals: Record<string, { arn: string; endpoints: string[] }> = {};

    for (const [name, { routeName, endpoints }] of Object.entries(
      identifierExchangePrincipals,
    )) {
      const role = this.lambdaApiConstructs.find(
        (lambdaApiConstruct) => lambdaApiConstruct.node.id === routeName,
      )?.function.role;
      if (!role) {
        throw new Error(
          `Identifier exchange principal ${name}: no lambda role for route ${routeName}`,
        );
      }

      principals[name] = { arn: role.roleArn, endpoints };
    }

    const param = new StringParameter(this, 'IdentifierExchangeConsumer', {
      parameterName: identifierExchangeConsumerParameterName(stackPrefix),
      stringValue: this.toJsonString({
        [IDENTIFIER_EXCHANGE_CONSUMER_NAME]: {
          accountId: this.account,
          vpcEndpointId,
          principals,
        },
      }),
      description:
        'Entry for the identifier-exchange CONSUMERS configuration; add an externalId',
    });

    GovUKTag.of(param).DataClassification.OFFICIAL().PII.FALSE();
  }

  private createReleaseNotifications(environment: string): void {
    const releaseTopic = new sns.Topic(this, 'ReleaseTopic', {
      topicName: `${environment}-release-notifications`,
      displayName: `${environment}-release-notifications`,
      masterKey: this.kmsKey,
    });
    GovUKTag.of(releaseTopic)
      .DataClassification.OFFICIAL()
      .Exposure.INTERNET_FACING()
      .PII.FALSE();

    const param = `/${environmentLongNames[environment]}/udp-param/udp/release`;
    const ssmValue = StringParameter.valueFromLookup(this, param, '{}');

    let releaseConfig: {
      workspaceId?: string;
      channelId?: string;
    } = {};
    try {
      releaseConfig = JSON.parse(ssmValue);
    } catch {
      console.log('JSON.parse(releaseConfig) error in MainStack');
    }

    if (releaseConfig.workspaceId && releaseConfig.channelId) {
      const slack = new SlackChannelConfiguration(this, `ReleaseSlackChannel`, {
        slackChannelConfigurationName: `${environment}-release-notifications`,
        slackWorkspaceId: releaseConfig.workspaceId,
        slackChannelId: releaseConfig.channelId,
        notificationTopics: [releaseTopic],
        guardrailPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName('ReadOnlyAccess'),
        ],
      });
      GovUKTag.of(slack)
        .DataClassification.OFFICIAL()
        .Exposure.INTERNET_FACING()
        .PII.FALSE();
      GovUKTag.buriedOf(slack, 'ReleaseSlackChannel/ConfigurationRole/Resource')
        .DataClassification.OFFICIAL()
        .Exposure.INTERNET_FACING()
        .PII.FALSE();

      slack.role?.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
          resources: [this.kmsKey.keyArn],
        }),
      );
    }
  }

  private lambdaGovUKTagging() {
    for (const lambdaApiConstruct of this.lambdaApiConstructs) {
      GovUKTag.of(lambdaApiConstruct)
        .DataClassification.OFFICIAL_SENSITIVE()
        .PII.TRUE()
        .Exposure.ISOLATED();
    }
  }

  /**
   * Filter routes based on environment. If the environment is stage or prod,
   * filter out any routes that have disableRoute set to true.
   * @param environment string
   * @returns RoutesConfig
   */
  private setRoutes(environment: string): RoutesConfig {
    let routes: RoutesConfig = _routes;
    const isStageOrProd =
      environment === GovUkOnceEnvironments.Prod ||
      environment === GovUkOnceEnvironments.Stag;

    if (isStageOrProd) {
      routes = Object.fromEntries(
        Object.entries(_routes).filter(([, route]) => !route?.disableRoute),
      );
    }

    return routes;
  }
}
