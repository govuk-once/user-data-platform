import { ServiceFactory, lazyIdxIdentityLinks } from '@libs/data-access';
import type { ReadIdentityResponse } from '@libs/utils';
import {
  getTracer,
  getLogger,
  requireEnvVars,
  isFeatureEnabled,
  createApiHandler,
  apiRoutes,
  type ApiEvent,
} from '@libs/utils';

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars('TABLE_NAME', 'IDENTITY_TABLE_NAME');

const { STACK: stack, SERVICE_NAME: serviceName = 'udpReadIdentity' } = process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({
  serviceName,
  environment: stack,
});

const factory = new ServiceFactory({
  tableName: TABLE_NAME,
  identityTableName: IDENTITY_TABLE_NAME,
  kmsKeyId: process.env.KMS_KEY_ID,
  dynamoDbEndpointUrl: process.env.DYNAMODB_ENDPOINT,
  tracer,
  logger,
});

const idx = lazyIdxIdentityLinks({ logger, roleSessionName: serviceName });

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.exchangeIdentity>) => {
  const args = [
    event.headers['requesting-service'],
    event.headers['requesting-service-user-id'],
    event.queryStringParameters?.requiredService,
  ] as const;
  const identity = (await isFeatureEnabled('enableIdx', { logger }))
    ? await idx().exchange(...args)
    : await factory.getService('identity').getLinkedIdentity(...args);

  return {
    statusCode: 200,
    body: identity satisfies ReadIdentityResponse,
  };
};

export const handler = createApiHandler(apiRoutes.exchangeIdentity, lambdaHandler, {
  logger,
  tracer,
});
