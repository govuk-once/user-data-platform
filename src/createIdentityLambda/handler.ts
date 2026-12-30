import type { IdentityInput } from '@libs/data-access';
import { ServiceFactory, lazyIdxIdentityLinks } from '@libs/data-access';
import type { CreateIdentityRequest, CreateIdentityResponse } from '@libs/utils';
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

const { STACK: stack, SERVICE_NAME: serviceName = 'udpCreateIdentity' } = process.env;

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

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.createIdentity>) => {
  const input = {
    ...(event.body as unknown as CreateIdentityRequest),
    serviceId: event.pathParameters.identifier,
    serviceName: event.pathParameters.serviceName,
  } as unknown as IdentityInput;

  if (await isFeatureEnabled('enableIdx', { logger })) {
    await idx().link(input);
  } else {
    await factory.getService('identity').linkIdentity(input);
  }

  return {
    statusCode: 200,
    body: {
      message: 'Identity successfully created',
    } satisfies CreateIdentityResponse,
  };
};

export const handler = createApiHandler(apiRoutes.createIdentity, lambdaHandler, {
  logger,
  tracer,
  sanitise: false,
});
