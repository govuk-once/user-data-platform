import middy from '@middy/core';
import jsonBodyParser from '@middy/http-json-body-parser';
import httpResponseSerializer from '@middy/http-response-serializer';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import {
  injectLambdaContext,
  getLogger,
  getTracer,
  captureLambdaHandler,
  udpErrorHandling,
  zodValidator,
  responseSanitiser,
  requireEnvVars,
  withWriteRetry,
  isOwnSequencedWrite,
} from '@libs/utils';
import { ServiceFactory, createIdentityLookup } from '@libs/data-access';
import { DataInput } from 'libs/data-access/types/Entity';

const { STACK: stack, SERVICE_NAME: serviceName = 'udpPostData' } = process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({
  serviceName,
  environment: stack,
});

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars(
  'TABLE_NAME',
  'IDENTITY_TABLE_NAME',
);

const factory = new ServiceFactory({
  tableName: TABLE_NAME,
  identityTableName: IDENTITY_TABLE_NAME,
  kmsKeyId: process.env.KMS_KEY_ID,
  dynamoDbEndpointUrl: process.env.DYNAMODB_ENDPOINT,
  tracer,
  logger,
});

const getIdentity = createIdentityLookup({
  legacy: (service, id) =>
    factory.getService('identity').getByServiceId(service, id),
  logger,
  roleSessionName: serviceName,
});

export const lambdaHandler = async (event: APIGatewayProxyEventV2) => {
  const identity = await getIdentity(
    event.headers['requesting-service'],
    event.headers['requesting-service-user-id'],
  );

  const requestedAt = event.headers['requested-at'];
  if (!requestedAt) {
    logger.warn(
      'requested-at header missing, proceeding without concurrency check',
    );
  }

  const data = factory.getService('data');
  const resourcePath = event.pathParameters.resourcePath;
  const record = await withWriteRetry(
    'data.save',
    () =>
      data.save(
        identity,
        resourcePath,
        event.body as unknown as DataInput,
        requestedAt,
      ),
    {
      logger,
      alreadyApplied: (error) =>
        isOwnSequencedWrite(error, requestedAt)
          ? data.getByKey(identity, resourcePath)
          : undefined,
    },
  );

  tracer.putAnnotation('putEntitySuccess', true);
  return {
    statusCode: 200,
    body: record,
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
  .use(responseSanitiser({}))
  .use(udpErrorHandling(logger))
  .use(jsonBodyParser())
  .use(zodValidator('postData', logger))
  .handler(lambdaHandler);
