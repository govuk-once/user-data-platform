import type { Stack } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { ContextHelper } from './context-helper.js';

/**
 * Every SSM parameter name UDP's stacks publish or read, in one place.
 * Stacks find each other's resources by these names instead of passing
 * constructs across stack boundaries, so there are no CloudFormation exports
 * to lock them together.
 *
 * The names are deployed contracts (CI, FLEX, UNS and IDX read some of them):
 * never change a value here without migrating its readers first.
 */
/** The VPC stack is shared by every deployment in an environment, so no developer ID. */
const networkBase = (scope: Construct) => `/udp/${ContextHelper.get(scope, 'environment')}/network`;
const mainBase = (scope: Construct) => `/udp/${ContextHelper.get(scope, 'prefix')}/main`;
const udpIdentifiersBase = (scope: Construct) =>
  `/udp/${ContextHelper.get(scope, 'prefix')}/udp-identifiers`;
const sharedParam = (scope: Construct, name: string) =>
  `/${ContextHelper.get(scope, 'longName')}/udp-param/udp/${name}`;

export const SharedResources = {
  // Published by VpcStack under /udp/<environment>/network.
  networkParameters: (scope: Construct) => {
    const base = networkBase(scope);
    return {
      vpcId: `${base}/vpc-id`,
      vpcCidr: `${base}/vpc-cidr`,
      /** Comma-separated, one per AZ, in the same order as availabilityZones. */
      isolatedSubnetIds: `${base}/isolated-subnet-ids`,
      availabilityZones: `${base}/availability-zones`,
      lambdaSecurityGroupId: `${base}/lambda-security-group-id`,
      codeBuildSecurityGroupId: `${base}/codebuild-security-group-id`,
      executeApiEndpointId: `${base}/execute-api-endpoint-id`,
      dynamoDbEndpointUrl: `${base}/dynamodb-endpoint-url`,
      /** Rejects Lambda packages not signed by the pipeline's signing profile. */
      codeSigningConfigArn: `${base}/code-signing-config-arn`,
    };
  },

  // Published by MainStack under /udp/<prefix>/main.
  /** Read by identifier-exchange: our consumer details (VPC endpoint etc). */
  identifierExchangeConsumerParameter: (scope: Construct) =>
    `${mainBase(scope)}/identifier-exchange-consumer`,
  mainStackParameters: (scope: Construct) => {
    const base = mainBase(scope);
    return {
      dataTableStreamArn: `${base}/data-table-stream-arn`,
      kmsKeyArn: `${base}/kms-key-arn`,
      dbKmsKeyArn: `${base}/db-kms-key-arn`,
      dynamoDbEndpointUrl: `${base}/dynamodb-endpoint-url`,
      apiId: `${base}/api-id`,
      apiUrl: `${base}/api-url`,
      /** Only where the SAR / DSAR routes are deployed. */
      dsarQueueArn: `${base}/dsar-queue-arn`,
      sarQueueArn: `${base}/sar-queue-arn`,
      /** Not in prod: the e2e and perf tests assume it. */
      testConsumerRoleArn: `${base}/test-consumer-role-arn`,
    };
  },
  /** Secrets Manager: the API key the e2e and perf tests call the API with. Not in prod. */
  testConsumerApiKeySecretName: (scope: Construct) => `${mainBase(scope)}/test-consumer-api-key`,

  /**
   * Published by UdpIdentifiersStack, which deploys before MainStack, and
   * read by MainStack at deploy time: the DSQL cluster that holds
   * udp_identifiers.
   */
  udpIdentifiersParameters: (scope: Construct) => {
    const base = udpIdentifiersBase(scope);
    return {
      dsqlEndpoint: `${base}/dsql-endpoint`,
      dsqlClusterArn: `${base}/dsql-cluster-arn`,
    };
  },

  // Set outside CDK, per environment, under /<long-name>/udp-param/udp.
  /** JSON list of external API consumers. */
  externalConsumersParameter: (scope: Construct) => sharedParam(scope, 'externalConsumers'),
  /** ARN of the IDX consumer config secret (see constants/idx.ts). */
  idxParameter: (scope: Construct) => sharedParam(scope, 'idx'),
  /** Slack channel for release notifications. */
  releaseParameter: (scope: Construct) => sharedParam(scope, 'release'),
  /** PagerDuty URL for critical alarms. */
  monitoringParameter: (scope: Construct) => sharedParam(scope, 'monitoring'),
  /** Destination for the SOC VPC flow logs. */
  socVpcFlowLogsParameter: (scope: Construct) => sharedParam(scope, 'socVpcFlowLogs'),

  /** Secrets Manager: the key that encrypts pairwise URNs. */
  pairwiseUrnSecretName: (scope: Construct) =>
    `/${ContextHelper.get(scope, 'longName')}/udp/pairwise-urn`,
  /** KMS alias of the key that encrypts the shared /<long-name>/udp-param secrets. */
  paramsSecretsKeyAlias: (scope: Construct) =>
    `alias/udp-params-secrets-encryption-key-${ContextHelper.get(scope, 'longName')}`,

  // Physical names, so stacks can find each other's resources without a parameter.
  dataTableName: (scope: Construct) => ContextHelper.resourceName(scope, 'udp-data'),
  identityTableName: (scope: Construct) => ContextHelper.resourceName(scope, 'udp-identity'),
  /** Alias of MainStack's main key. */
  mainKeyAlias: (scope: Construct) => ContextHelper.resourceName(scope, 'encryption'),
  /** Holds the source zips the e2e and perf CodeBuild projects run. */
  e2eSourceBucketName: (stack: Stack) =>
    `${ContextHelper.get(stack, 'prefix')}-e2e-source-${stack.account}`,

  /** Name of the createUser Lambda's execution role (fixed, for IAM mappings). */
  createUserRoleName: (scope: Construct) => ContextHelper.resourceName(scope, 'createUser-lambda'),
};
