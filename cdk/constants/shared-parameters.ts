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
