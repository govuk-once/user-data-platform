import {
  getLogger,
  getTracer,
  requireEnvVars,
  withWriteRetry,
  isOwnSequencedWrite,
  createApiHandler,
  apiRoutes,
  type ApiEvent,
} from '@libs/utils';
import { ServiceFactory, createIdentityLookup } from '@libs/data-access';

const { STACK: stack, SERVICE_NAME: serviceName = 'udpPatchData' } = process.env;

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

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.patchData>) => {
  const identity = await getIdentity(
    event.headers['requesting-service'],
    event.headers['requesting-service-user-id'],
  );

  const body = event.body as unknown as { data: Record<string, unknown> };
  const requestedAt = event.headers['requested-at'];
  if (!requestedAt) {
    logger.warn('requested-at header missing, proceeding without concurrency check');
  }

  const data = factory.getService('data');
  const resourcePath = event.pathParameters.resourcePath;
  // A patch merges the same data again on retry, so repeating it is safe.
  const record = await withWriteRetry(
    'data.patchByKey',
    () => data.patchByKey(identity, resourcePath, body.data, requestedAt),
    {
      logger,
      alreadyApplied: (error) =>
        isOwnSequencedWrite(error, requestedAt) ? data.getByKey(identity, resourcePath) : undefined,
    },
  );

  tracer.putAnnotation('patchEntitySuccess', true);
  return {
    statusCode: 200,
    body: record,
  };
};

export const handler = createApiHandler(apiRoutes.patchData, lambdaHandler, { logger, tracer });
