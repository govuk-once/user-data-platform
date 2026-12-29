import { ServiceFactory } from '@libs/data-access';
import type { LinkedServicesResponse } from '@libs/utils';
import {
  getTracer,
  getLogger,
  requireEnvVars,
  createApiHandler,
  apiRoutes,
  type ApiEvent,
} from '@libs/utils';

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars('TABLE_NAME', 'IDENTITY_TABLE_NAME');

const { STACK: stack, SERVICE_NAME: serviceName = 'udpGetAllLinkedService' } = process.env;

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

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.getAllLinkedService>) => {
  const linkedServices = await factory
    .getService('identity')
    .getAllLinkedServices(event.pathParameters.serviceName, event.pathParameters.identifier);

  return {
    statusCode: 200,
    body: { linkedServices } satisfies LinkedServicesResponse,
  };
};

export const handler = createApiHandler(apiRoutes.getAllLinkedService, lambdaHandler, {
  logger,
  tracer,
});
