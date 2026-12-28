import type { StackProps } from "aws-cdk-lib";
import { CfnOutput, Stack } from "aws-cdk-lib";
import * as cdk from "aws-cdk-lib";
import type { Construct } from "constructs";
import { type IConstruct } from "constructs";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import type * as apigateway from "aws-cdk-lib/aws-apigateway";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import type * as signer from "aws-cdk-lib/aws-signer";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as sns from "aws-cdk-lib/aws-sns";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as iam from "aws-cdk-lib/aws-iam";
import { SlackChannelConfiguration } from "aws-cdk-lib/aws-chatbot";
import { ContextHelper } from "../utils/context-helper.js";
import { createCodeSigningConfig } from "../utils/lambda.utils.js";

import { KmsConstruct } from "../constructs/kms-construct.js";
import { DynamoDBConstruct } from "../constructs/dynamodb-construct.js";
import { ApiGatewayConstruct } from "../constructs/api-gateway-construct.js";
import { LambdaApiConstruct } from "../constructs/lambda-construct.js";
import { AppConfigConstruct } from "../constructs/appconfig-construct.js";
import { featureFlagsByEnvironment } from "../constants/appconfig-feature-flags.js";
import { parseIdxConfig, type IdxConnectionConfig } from "../constants/idx.js";
import { WafConstruct } from "../constructs/waf-construct.js";
import { MacieAccess } from "../macie/macie-access.js";

import type { ISecret } from "aws-cdk-lib/aws-secretsmanager";
import type { IRole } from "aws-cdk-lib/aws-iam";

import {
  routes as _routes,
  type RouteConfig,
} from "../../../libs/utils/schemas/index.js";
import type { ExternalConsumerConfig } from "../constructs/consumer-config-construct.js";
import { ConsumerConfigConstruct } from "../constructs/consumer-config-construct.js";
import type { IamConsumerConfig } from "../constructs/iam-consumer-construct.js";
import { IamConsumerConstruct } from "../constructs/iam-consumer-construct.js";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import {
  getLogRetentionPeriod,
  GovUkOnceEnvironments,
} from "../constants/environment.js";
import { SharedResources } from "../utils/shared-resources.js";
import {
  IDENTIFIER_EXCHANGE_CONSUMER_NAME,
  identifierExchangePrincipals,
} from "../constants/identifier-exchange.js";
import type { ConsumerThrottleConfig } from "../constructs/consumer-usage-plan-construct.js";
import { ConsumerUsagePlanConstruct } from "../constructs/consumer-usage-plan-construct.js";
import { GovUKTag } from "@govuk-connect/tag";

type RoutesConfig = Record<string, RouteConfig>;

interface AppConfigIds {
  applicationId: string;
  environmentId: string;
  profileId: string;
}

interface LambdaFunctionsParams {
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
}

/** What a route's Lambda needs to reach IDX and the udp_identifiers cluster. */
interface RouteAccess {
  environmentVariables: Record<string, string>;
  policyStatements: iam.PolicyStatement[];
  securityGroups: ec2.ISecurityGroup[];
}

export interface MainStackProps extends StackProps {
  serviceName: string;
  teamName: string;
  repositoryUrl: string;
  version: string;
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

  constructor(scope: Construct, id: string, props: MainStackProps) {
    super(scope, id, props);
    const developerId = ContextHelper.get(this, "developerId");
    const environment = ContextHelper.get(this, "environment");

    const {
      serviceName,
      teamName,
      version,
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
    const ssmPath = SharedResources.externalConsumersParameter(this);
    const ssmValue = StringParameter.valueFromLookup(this, ssmPath, "{}");

    let externalConsumers: Record<
      string,
      ExternalConsumerConfig & { vpcEndpointId?: string }
    > = {};
    try {
      externalConsumers = JSON.parse(ssmValue);
    } catch {
      console.log(
        "JSON.parse(externalConsumers) error externalConsumers in MainStack",
      );
    }

    const consumerVpcEndpointIds: string[] = Object.values(externalConsumers)
      .map((c) => c.vpcEndpointId)
      .filter((id): id is string => !!id);

    cdk.Tags.of(this).add("ServiceName", serviceName || "UnknownService");
    cdk.Tags.of(this).add("TeamName", teamName || "UnknownTeam");
    cdk.Tags.of(this).add("Environment", environment || "UnknownEnvironment");
    cdk.Tags.of(this).add("Version", version || "0.0.0");

    //Disabling caching temporarily -- need to seek out a better way to invalidate the caches rather than allowing default TTL to run down
    // const cachingEnabled = environment !== GovUkOnceEnvironments.Dev;
    const cachingEnabled = false;

    const kmsConstruct = new KmsConstruct(this, "Kms", {
      namePrefix: "encryption",
    });
    this.kmsKey = kmsConstruct.key;
    MacieAccess.markKMSKeyForAccess(this.kmsKey);
    GovUKTag.of(this.kmsKey).DataClassification.OFFICIAL_SENSITIVE();

    // This grant was previously auto-generated by CDK when the monitoring stack held a cross-stack reference;
    // adding it explicitly here keeps the key policy stable after that reference was removed.
    kmsConstruct.key.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal("events.amazonaws.com")],
        actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
        resources: ["*"],
      }),
    );

    const dbKms = new KmsConstruct(this, "dbKms", {
      namePrefix: "db-kms-encryption",
    });
    this.dbKmsKey = dbKms.key;
    GovUKTag.of(this.dbKmsKey).DataClassification.OFFICIAL_SENSITIVE();

    const db = new DynamoDBConstruct(this, "DynamoDb", {
      tableName: "udp-data",
      kmsKey: kmsConstruct.key,
      ttlAttributeName: "ttl",
      // Feeds the live schema extractors; keys are always included on REMOVE.
      stream: dynamodb.StreamViewType.NEW_IMAGE,
    });

    this.table = db.table;
    GovUKTag.of(this.table)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    cdk.Tags.of(this.table).add("Monitor", "true");

    const identityDb = new DynamoDBConstruct(this, "IdentityDynamoDb", {
      tableName: "udp-identity",
      kmsKey: kmsConstruct.key,
      globalSecondaryIndexes: [
        {
          indexName: "sk-index",
          partitionKeyName: "sk",
          sortKeyName: "pk",
        },
      ],
      ttlAttributeName: "ttl",
    });

    this.identityTable = identityDb.table;
    GovUKTag.of(this.identityTable)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    const featureFlags =
      featureFlagsByEnvironment[environment] ?? featureFlagsByEnvironment.dev;

    const appConfig = new AppConfigConstruct(this, "AppConfig", {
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

    const apiGateway = new ApiGatewayConstruct(this, "Api", {
      apiName: "api",
      ownVpcEndpointId: vpcEndpointId,
      policyVpcEndpointIds: vpcEndpointId
        ? [vpcEndpointId, ...consumerVpcEndpointIds]
        : [],
      crossAccountPrincipals,
      kmsKey: kmsConstruct.key,
      cachingEnabled,
    });
    this.api = apiGateway.api;

    this.waf = new WafConstruct(this, "waf", {
      namePrefix: "api",
      apiGatewayStageArn: apiGateway.stageArn,
      rateLimiting: { enabled: true, limit: 300000 },
      sqlInjectionRule: { enabled: true, action: "block" },
      commonRuleSet: { enabled: true, action: "block" },
      kmsKey: kmsConstruct.key,
      logRetentionDays: getLogRetentionPeriod(environment),
    });

    const codeSigningConfig = createCodeSigningConfig(this, signingProfile);

    const eventQueues = this.createEventQueues(kmsConstruct.key, routes);

    this.lambdaApiConstructs = this.createLambdaFunctions({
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

    this.dsarQueue = eventQueues.get("dsarQueue");
    if (this.dsarQueue) {
      GovUKTag.of(this.dsarQueue as IConstruct)
        .DataClassification.OFFICIAL_SENSITIVE()
        .PII.TRUE()
        .Exposure.INTERNAL();
    }

    this.sarQueue = eventQueues.get("sarQueue");
    if (this.sarQueue) {
      GovUKTag.of(this.sarQueue as IConstruct)
        .DataClassification.OFFICIAL_SENSITIVE()
        .PII.TRUE()
        .Exposure.INTERNAL();
    }

    const { IamConsumerConfigs, consumerthrottleConfigs } =
      this.buildConsumerConfigs(externalConsumers);

    const iamConsumers = new IamConsumerConstruct(this, "IamConsumers", {
      api: this.api,
      consumers: IamConsumerConfigs,
    });

    const usagePlans = new ConsumerUsagePlanConstruct(this, `UsagePlans`, {
      api: this.api,
      consumers: consumerthrottleConfigs,
    });

    this.e2eTestConsumerApiKeyValue = usagePlans.apiKeyValues.get("test");
    this.e2eTestConsumerRole = iamConsumers.consumerRoles.get("test");

    if (Object.keys(externalConsumers).length > 0) {
      const consumerConfig = new ConsumerConfigConstruct(
        this,
        "ConsumerConfig",
        {
          region: this.region,
          accountId: this.account,
          consumerRoles: iamConsumers.consumerRoles,
          externalConsumers,
          apiUrl: this.api.url,
          apiKeyValues: usagePlans.apiKeyValues,
        },
      );

      this.e2eTestConsumerSecret = consumerConfig.consumerSecrets.get("flex");
    }

    if (!developerId?.startsWith("pr")) {
      this.createReleaseNotifications(environment);
    }

    this.publishSharedParameters(dynamoDbEndpointUrl);

    this.createCfnOutputs(id, [
      {
        outputId: "ApiEndpoint",
        value: this.api.url,
        description: "Api Endpoint url",
      },
      {
        outputId: "TableName",
        value: db.table.tableName,
        description: "DynamoTableName",
      },
      {
        outputId: "IdentityTableName",
        value: identityDb.table.tableName,
        description: "Identity DynamoTableName",
      },
      { outputId: "AwsRegion", value: this.region, description: "Aws Region" },
      {
        outputId: "AppConfigApplicationId",
        value: this.appConfigApplicationId,
        description: "AppConfig Application ID",
      },
      {
        outputId: "AppConfigEnvironmentId",
        value: this.appConfigEnvironmentId,
        description: "AppConfig Environment ID",
      },
      {
        outputId: "AppConfigProfileId",
        value: this.appConfigProfileId,
        description: "AppConfig Configuration Profile ID",
      },
      {
        outputId: "KmsKeyArn",
        value: this.kmsKey.keyArn,
        description: "KMS Key ARN",
      },
    ]);

    if (vpcEndpointId) {
      this.createIdentifierExchangeParameter(vpcEndpointId);
    }

    GovUKTag.buriedOf(this, "AWS679f53fac")
      .DataClassification.OFFICIAL()
      .PII.FALSE()
      .Exposure.ISOLATED();
  }

  private createEventQueues(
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
      const fullQueueName = ContextHelper.resourceName(
        this,
        `${eventQueueName}-queue`,
      );

      const constructId = `${eventQueueName.replaceAll("-", "")}Queue`;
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

  private createLambdaFunctions(
    params: LambdaFunctionsParams,
  ): LambdaApiConstruct[] {
    const routes = Object.values(params.routes);
    const idxConfig = routes.some((route) => route.idxConsumer)
      ? this.lookupIdxConfig()
      : undefined;

    return routes.map((route) =>
      this.createRouteLambda(route, params, idxConfig),
    );
  }

  private createRouteLambda(
    route: RouteConfig,
    params: LambdaFunctionsParams,
    idxConfig: IdxConnectionConfig | undefined,
  ): LambdaApiConstruct {
    const { eventQueues, lambdaSecurityGroup, dynamoDbEndpointUrl } = params;
    const routeQueue = route.queueName
      ? eventQueues.get(route.queueName)
      : undefined;
    const access = this.buildRouteAccess(route, params, idxConfig);

    const lambdaConstruct = new LambdaApiConstruct(this, route.name, {
      functionName: `${route.name}Lambda`,
      sourcePath: `${route.name}Lambda`,
      kmsKey: params.kmsKey,
      dbKmsKey: params.dbKmsKey,
      dynamoDBtable: params.db.table,
      identityDbTable: params.identityDb.table,
      identityDbActions: route.identityTableActions ?? ["dynamodb:GetItem"],
      dynamoDbActions: route.dynamoDbActions ?? ["dynamodb:GetItem"],
      api: params.api,
      disableRoute: route.disableRoute ?? false,
      httpMethod: route.method,
      routePath: route.path,
      environmentVariables: {
        STACK: ContextHelper.get(this, "prefix"),
        SERVICE_NAME: route.name,
        POWERTOOLS_SERVICE_NAME: route.name,
        IDX_ALLOWED: String(params.udpIdentifiersDeployed),
        ...(dynamoDbEndpointUrl
          ? { DYNAMODB_ENDPOINT: dynamoDbEndpointUrl }
          : {}),
        ...access.environmentVariables,
      },
      // IDX registers its consumers by role ARN, so their roles need fixed names.
      roleName: route.idxConsumer
        ? ContextHelper.resourceName(this, `${route.name}-lambda`)
        : undefined,
      additionalPolicyStatements: access.policyStatements,
      sqsQueueUrl: routeQueue?.queueUrl,
      sqsQueueArn: routeQueue?.queueArn,
      vpc: params.vpc,
      securityGroups: [
        ...(lambdaSecurityGroup ? [lambdaSecurityGroup] : []),
        ...access.securityGroups,
      ],
      cachingEnabled: params.cachingEnabled,
      logRetentionDays: getLogRetentionPeriod(
        ContextHelper.get(this, "environment"),
      ),
      codeSigningConfig: params.codeSigningConfig,
    });

    if (!route.disableRoute) {
      cdk.Tags.of(lambdaConstruct.function).add("Monitor", "true");
    }

    // Retain export while downstream stacks remove their imports.
    this.exportValue(lambdaConstruct.function.functionName);

    return lambdaConstruct;
  }

  /** Empty unless the route is an IDX consumer. */
  private buildRouteAccess(
    route: RouteConfig,
    { appConfig, vpc, udpIdentifiersDeployed }: LambdaFunctionsParams,
    idxConfig: IdxConnectionConfig | undefined,
  ): RouteAccess {
    if (!route.idxConsumer) {
      return {
        environmentVariables: {},
        policyStatements: [],
        securityGroups: [],
      };
    }

    const idxAccess = this.buildIdxConsumerAccess(
      appConfig,
      route.name,
      idxConfig,
    );

    // createUser's IDX path keeps udpIds in the udp_identifiers DSQL cluster.
    if (
      route.name !== "createUser" ||
      !idxConfig ||
      !vpc ||
      !udpIdentifiersDeployed
    ) {
      return { ...idxAccess, securityGroups: [] };
    }

    const identifiersAccess = this.buildUdpIdentifiersAccess(vpc);
    return {
      environmentVariables: {
        ...idxAccess.environmentVariables,
        ...identifiersAccess.environmentVariables,
      },
      policyStatements: [
        ...idxAccess.policyStatements,
        ...identifiersAccess.policyStatements,
      ],
      securityGroups: [identifiersAccess.securityGroup],
    };
  }

  /**
   * Looks up the IDX connection config (JSON) from SSM at synth time. Unset
   * means the environment is not onboarded with IDX yet.
   */
  private lookupIdxConfig(): IdxConnectionConfig | undefined {
    const parameterName = SharedResources.idxParameter(this);
    return parseIdxConfig(
      StringParameter.valueFromLookup(this, parameterName, "{}"),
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
          "appconfig:StartConfigurationSession",
          "appconfig:GetLatestConfiguration",
        ],
        resources: [
          this.formatArn({
            service: "appconfig",
            resource: "application",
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
      const urnSecretName = SharedResources.pairwiseUrnSecretName(this);
      environmentVariables.IDX_CONFIG_SECRET_ARN = configSecretArn;
      environmentVariables.IDX_PRINCIPAL_NAME = principalName;
      environmentVariables.PAIRWISE_URN_SECRET_ID = urnSecretName;
      policyStatements.push(
        new iam.PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          // Secrets Manager appends a random 6-character suffix to the ARN.
          resources: [
            this.formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: `${urnSecretName}-??????`,
              arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
        new iam.PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [configSecretArn],
        }),
        new iam.PolicyStatement({
          actions: ["kms:Decrypt"],
          resources: [`arn:${this.partition}:kms:${region}:${accountId}:key/*`],
          conditions: {
            StringEquals: {
              "kms:ViaService": `secretsmanager.${region}.amazonaws.com`,
            },
          },
        }),
        new iam.PolicyStatement({
          actions: ["sts:AssumeRole"],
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
  private buildUdpIdentifiersAccess(vpc: ec2.IVpc): {
    environmentVariables: Record<string, string>;
    policyStatements: iam.PolicyStatement[];
    securityGroup: ec2.SecurityGroup;
  } {
    const params = SharedResources.udpIdentifiersParameters(this);
    const resolve = (name: string) =>
      StringParameter.valueForStringParameter(this, name);
    const securityGroup = new ec2.SecurityGroup(this, "CreateUserDsqlSg", {
      vpc,
      description: "createUser - Postgres to the udp_identifiers DSQL endpoint",
      allowAllOutbound: false,
    });
    securityGroup.addEgressRule(
      ec2.Peer.ipv4(vpc.vpcCidrBlock),
      ec2.Port.tcp(5432),
      "Postgres to DSQL",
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
          actions: ["dsql:DbConnect"],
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
        permissions: ["read", "write", "delete"],
        description: "Internal E2E test consumer {codebuild}",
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
  private publishSharedParameters(dynamoDbEndpointUrl?: string): void {
    const names = SharedResources.mainStackParameters(this);
    const values: Partial<Record<keyof typeof names, string>> = {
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
  private createIdentifierExchangeParameter(vpcEndpointId: string): void {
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

    const param = new StringParameter(this, "IdentifierExchangeConsumer", {
      parameterName: SharedResources.identifierExchangeConsumerParameter(this),
      stringValue: this.toJsonString({
        [IDENTIFIER_EXCHANGE_CONSUMER_NAME]: {
          accountId: this.account,
          vpcEndpointId,
          principals,
        },
      }),
      description:
        "Entry for the identifier-exchange CONSUMERS configuration; add an externalId",
    });

    GovUKTag.of(param).DataClassification.OFFICIAL().PII.FALSE();
  }

  private createReleaseNotifications(environment: string): void {
    const releaseTopic = new sns.Topic(this, "ReleaseTopic", {
      topicName: `${environment}-release-notifications`,
      displayName: `${environment}-release-notifications`,
      masterKey: this.kmsKey,
    });
    GovUKTag.of(releaseTopic)
      .DataClassification.OFFICIAL()
      .Exposure.INTERNET_FACING()
      .PII.FALSE();

    const param = SharedResources.releaseParameter(this);
    const ssmValue = StringParameter.valueFromLookup(this, param, "{}");

    let releaseConfig: {
      workspaceId?: string;
      channelId?: string;
    } = {};
    try {
      releaseConfig = JSON.parse(ssmValue);
    } catch {
      console.log("JSON.parse(releaseConfig) error in MainStack");
    }

    if (releaseConfig.workspaceId && releaseConfig.channelId) {
      const slack = new SlackChannelConfiguration(this, `ReleaseSlackChannel`, {
        slackChannelConfigurationName: `${environment}-release-notifications`,
        slackWorkspaceId: releaseConfig.workspaceId,
        slackChannelId: releaseConfig.channelId,
        notificationTopics: [releaseTopic],
        guardrailPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName("ReadOnlyAccess"),
        ],
      });
      GovUKTag.of(slack)
        .DataClassification.OFFICIAL()
        .Exposure.INTERNET_FACING()
        .PII.FALSE();
      GovUKTag.buriedOf(slack, "ReleaseSlackChannel/ConfigurationRole/Resource")
        .DataClassification.OFFICIAL()
        .Exposure.INTERNET_FACING()
        .PII.FALSE();

      slack.role?.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["kms:Decrypt", "kms:GenerateDataKey"],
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
