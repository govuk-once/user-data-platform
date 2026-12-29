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
import type { DataInput } from 'libs/data-access/types/Entity';

const { STACK: stack, SERVICE_NAME: serviceName = 'udpPostData' } = process.env;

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

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.postData>) => {
  const identity = await getIdentity(
    event.headers['requesting-service'],
    event.headers['requesting-service-user-id'],
  );

  const requestedAt = event.headers['requested-at'];
  if (!requestedAt) {
    logger.warn('requested-at header missing, proceeding without concurrency check');
  }

  const data = factory.getService('data');
  const resourcePath = event.pathParameters.resourcePath;
  const record = await withWriteRetry(
    'data.save',
    () => data.save(identity, resourcePath, event.body as unknown as DataInput, requestedAt),
    {
      logger,
      alreadyApplied: (error) =>
        isOwnSequencedWrite(error, requestedAt) ? data.getByKey(identity, resourcePath) : undefined,
    },
  );

  tracer.putAnnotation('putEntitySuccess', true);
  return {
    statusCode: 200,
    body: record,
  };
};

export const handler = createApiHandler(apiRoutes.postData, lambdaHandler, { logger, tracer });
