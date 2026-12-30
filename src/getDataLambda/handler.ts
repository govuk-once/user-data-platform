import {
  getLogger,
  getTracer,
  requireEnvVars,
  createApiHandler,
  apiRoutes,
  type ApiEvent,
} from '@libs/utils';
import { ServiceFactory, createIdentityLookup } from '@libs/data-access';

const { STACK: stack, SERVICE_NAME: serviceName = 'udpGetData' } = process.env;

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

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.getData>) => {
  const identity = await getIdentity(
    event.headers['requesting-service'],
    event.headers['requesting-service-user-id'],
  );

  const entity = await factory
    .getService('data')
    .getByKey(identity, event.pathParameters.resourcePath);

  return {
    statusCode: 200,
    body: entity,
  };
};

export const handler = createApiHandler(apiRoutes.getData, lambdaHandler, {
  logger,
  tracer,
  emptyBody: '',
});
