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

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.readIdentity>) => {
  const { serviceName: service, identifier } = event.pathParameters;
  const identity = (await isFeatureEnabled('enableIdx', { logger }))
    ? await idx().read(service, identifier)
    : await factory.getService('identity').getByServiceId(service, identifier);

  return {
    statusCode: 200,
    body: identity satisfies ReadIdentityResponse,
  };
};

export const handler = createApiHandler(apiRoutes.readIdentity, lambdaHandler, { logger, tracer });
