import middy from '@middy/core';
import jsonBodyParser from '@middy/http-json-body-parser';
import httpResponseSerializer from '@middy/http-response-serializer';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { ServiceFactory, IdentityInput, IdxClient } from '@libs/data-access';
import {
  getTracer,
  captureLambdaHandler,
  getLogger,
  injectLambdaContext,
  udpErrorHandling,
  zodValidator,
  CreateUserRequest,
  CreateUserResponse,
  requireEnvVars,
  isFeatureEnabled,
  MissingEnvironmentVariablesError,
  UDP_ERROR_TYPES,
} from '@libs/utils';

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars(
  'TABLE_NAME',
  'IDENTITY_TABLE_NAME',
);

const { STACK: stack, SERVICE_NAME: serviceName = 'udpCreateUser' } =
  process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({
  serviceName,
  environment: stack,
});

const factory = new ServiceFactory({
  identityTableName: IDENTITY_TABLE_NAME,
  tableName: TABLE_NAME,
  kmsKeyId: process.env.KMS_KEY_ID,
  dynamoDbEndpointUrl: process.env.DYNAMODB_ENDPOINT,
  tracer,
  logger,
});

let idxClient: IdxClient | undefined;

const getIdxClient = (): IdxClient => {
  if (!idxClient) {
    const {
      IDX_CONFIG_SECRET_ARN: configSecretArn,
      IDX_PRINCIPAL_NAME: principalName,
    } = process.env;
    if (!configSecretArn || !principalName) {
      const missing = [
        ...(configSecretArn ? [] : ['IDX_CONFIG_SECRET_ARN']),
        ...(principalName ? [] : ['IDX_PRINCIPAL_NAME']),
      ];
      throw new MissingEnvironmentVariablesError(
        `IDX is enabled but ${missing.join(', ')} not set`,
        UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR,
        missing,
      );
    }
    idxClient = new IdxClient({
      configSecretArn,
      principalName,
      logger,
      roleSessionName: serviceName,
    });
  }
  return idxClient;
};

export const lambdaHandler = async (event: APIGatewayProxyEventV2) => {
  const input = {
    ...(event.body as unknown as CreateUserRequest),
  } as unknown as IdentityInput;

  // The udpId is minted (or the existing one returned) in DynamoDB either way,
  // so the rest of UDP keeps working while identity moves to IDX.
  const { udpId, created } = await factory
    .getService('identity')
    .createAppUser(input);

  if (await isFeatureEnabled('enableIdx', { logger })) {
    // Re-linking an existing user is safe: IDX returns 200 for an existing
    // link, which also repairs a previous attempt that failed after the
    // DynamoDB write.
    const { created: linkCreated } = await getIdxClient().linkIdentifier({
      service: 'app',
      serviceId: input.appId,
      linkedService: 'udp',
      linkedServiceId: udpId,
    });
    logger.info('Linked app user to udp in IDX', {
      userCreated: created,
      linkCreated,
    });
  }

  return {
    statusCode: 204,
    body: {} satisfies CreateUserResponse,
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
  .use(jsonBodyParser())
  .use(zodValidator('createUser', logger))
  .handler(lambdaHandler);
