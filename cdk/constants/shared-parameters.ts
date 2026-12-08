const mainStackParameterBase = (stackPrefix: string) =>
  `/udp/${stackPrefix}/main`;

export const identifierExchangeConsumerParameterName = (stackPrefix: string) =>
  `${mainStackParameterBase(stackPrefix)}/identifier-exchange-consumer`;

export const mainStackParameterNames = (stackPrefix: string) => {
  const base = mainStackParameterBase(stackPrefix);
  return {
    dataTableStreamArn: `${base}/data-table-stream-arn`,
    kmsKeyArn: `${base}/kms-key-arn`,
    dbKmsKeyArn: `${base}/db-kms-key-arn`,
    dynamoDbEndpointUrl: `${base}/dynamodb-endpoint-url`,
  };
};

/**
 * Published by UdpIdentifiersStack, which deploys before MainStack, and read
 * by MainStack at deploy time: the DSQL cluster that holds udp_identifiers.
 */
export const udpIdentifiersParameterNames = (stackPrefix: string) => {
  const base = `/udp/${stackPrefix}/udp-identifiers`;
  return {
    dsqlEndpoint: `${base}/dsql-endpoint`,
    dsqlClusterArn: `${base}/dsql-cluster-arn`,
  };
};

/** Name of the createUser Lambda's execution role (fixed, for IAM mappings). */
export const createUserRoleName = (
  developerId: string | undefined,
  environment: string,
) => `${developerId ? `${developerId}-` : ''}createUser-lambda-${environment}`;
