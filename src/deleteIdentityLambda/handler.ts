import middy from '@middy/core';
import httpResponseSerializer from '@middy/http-response-serializer';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { ServiceFactory, lazyIdxIdentityLinks } from '@libs/data-access';
import type {
  DeleteIdentityResponse} from '@libs/utils';
import {
  getTracer,
  captureLambdaHandler,
  getLogger,
  injectLambdaContext,
  udpErrorHandling,
  zodValidator,
  requireEnvVars,
  isFeatureEnabled,
} from '@libs/utils';

const { STACK: stack, SERVICE_NAME: serviceName = 'udpDeleteIdentity' } = process.env;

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

const idx = lazyIdxIdentityLinks({ logger, roleSessionName: serviceName });

export const lambdaHandler = async (event: APIGatewayProxyEventV2) => {
  const { serviceName: service, identifier } = event.pathParameters;
  if (await isFeatureEnabled('enableIdx', { logger })) {
    await idx().unlink(service, identifier);
  } else {
    await factory.getService('identity').deleteById(service, identifier);
  }

  return {
    statusCode: 200,
    body: {
      message: 'Successfully Deleted Identity',
    } satisfies DeleteIdentityResponse,
  };
};

export const handler = middy()
  .use(injectLambdaContext(logger))
  .use(captureLambdaHandler(tracer, { captureResponse: false }))
  .use({
    before: () => {
      tracer.putAnnotation('stack', stack);
    },
  })
  .use(
    httpResponseSerializer({
      serializers: [
        {
          regex: /^application\/json$/,
          serializer: ({ body }) => (body ? JSON.stringify(body) : null),
        },
      ],
      defaultContentType: 'application/json',
    }),
  )
  .use(udpErrorHandling(logger))
  .use(zodValidator('deleteIdentity', logger))
  .handler(lambdaHandler);
