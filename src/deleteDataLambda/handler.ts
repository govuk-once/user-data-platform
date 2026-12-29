import { ServiceFactory, createIdentityLookup } from '@libs/data-access';
import type { DeleteDataResponse } from '@libs/utils';
import {
  getLogger,
  getTracer,
  requireEnvVars,
  withWriteRetry,
  isAlreadyDeleted,
  createApiHandler,
  apiRoutes,
  type ApiEvent,
} from '@libs/utils';

const serviceName = 'udpDeleteData';
const { STACK: stack } = process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({
  serviceName,
  environment: stack,
});

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars('TABLE_NAME', 'IDENTITY_TABLE_NAME');

const factory = new ServiceFactory({
  tableName: TABLE_NAME,
  identityTableName: IDENTITY_TABLE_NAME,
  kmsKeyId: process.env.KMS_KEY_ID,
  dynamoDbEndpointUrl: process.env.DYNAMODB_ENDPOINT,
  tracer,
  logger,
});

const getIdentity = createIdentityLookup({
  legacy: (service, id) => factory.getService('identity').getByServiceId(service, id),
  logger,
  roleSessionName: serviceName,
});

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.deleteData>) => {
  const identity = await getIdentity(
    event.headers['requesting-service'],
    event.headers['requesting-service-user-id'],
  );

  const data = factory.getService('data');
  await withWriteRetry(
    'data.deleteByKey',
    () => data.deleteByKey(identity, event.pathParameters.resourcePath),
    {
      logger,
      alreadyApplied: (error) => (isAlreadyDeleted(error) ? true : undefined),
    },
  );

  return {
    statusCode: 200,
    body: {
      message: 'Entity deleted successfully',
    } satisfies DeleteDataResponse,
  };
};

export const handler = createApiHandler(apiRoutes.deleteData, lambdaHandler, {
  logger,
  tracer,
  sanitise: false,
});
