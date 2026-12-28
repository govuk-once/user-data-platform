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
const mainBase = (scope: Construct) => `/udp/${ContextHelper.get(scope, 'prefix')}/main`;
const udpIdentifiersBase = (scope: Construct) =>
  `/udp/${ContextHelper.get(scope, 'prefix')}/udp-identifiers`;
const sharedParam = (scope: Construct, name: string) =>
  `/${ContextHelper.get(scope, 'longName')}/udp-param/udp/${name}`;

export const SharedResources = {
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
    };
  },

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

  /** Name of the createUser Lambda's execution role (fixed, for IAM mappings). */
  createUserRoleName: (scope: Construct) => ContextHelper.resourceName(scope, 'createUser-lambda'),
};
