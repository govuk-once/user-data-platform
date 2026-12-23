import middy from '@middy/core';
import jsonBodyParser from '@middy/http-json-body-parser';
import httpResponseSerializer from '@middy/http-response-serializer';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { v4 as uuidv4 } from 'uuid';
import type {
  IdentityInput} from '@libs/data-access';
import {
  ServiceFactory,
  IdxClient,
  buildDeterministicPairwiseUrn,
  loadPairwiseUrnSecrets,
} from '@libs/data-access';
import { DsqlConnection } from '@libs/live-schema';
import type {
  CreateUserRequest,
  CreateUserResponse} from '@libs/utils';
import {
  getTracer,
  captureLambdaHandler,
  getLogger,
  injectLambdaContext,
  udpErrorHandling,
  zodValidator,
  requireEnvVars,
  isFeatureEnabled,
  MissingEnvironmentVariablesError,
  UDP_ERROR_TYPES,
  UdpIdentifierMismatchError,
  withRetry,
} from '@libs/utils';
import { getOrCreateUdpId } from './udpIdentifiers';

/** DSQL role the execution role is mapped to (see the identifiers stack). */
const DSQL_DB_ROLE = 'udp_create_user';

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars('TABLE_NAME', 'IDENTITY_TABLE_NAME');

const { STACK: stack, SERVICE_NAME: serviceName = 'udpCreateUser' } = process.env;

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

/** Env vars the IDX path needs; checked only when the flag is on. */
const requireIdxEnv = () => {
  const names = [
    'IDX_CONFIG_SECRET_ARN',
    'IDX_PRINCIPAL_NAME',
    'DSQL_ENDPOINT',
    'PAIRWISE_URN_SECRET_ID',
  ] as const;
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length) {
    throw new MissingEnvironmentVariablesError(
      `IDX is enabled but ${missing.join(', ')} not set`,
      UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR,
      missing,
    );
  }
  return Object.fromEntries(names.map((name) => [name, process.env[name] as string])) as Record<
    (typeof names)[number],
    string
  >;
};

/** Clients for the IDX path, built on first use and kept warm. */
let idx:
  | {
      env: ReturnType<typeof requireIdxEnv>;
      db: DsqlConnection;
      client: IdxClient;
    }
  | undefined;

const getIdx = () => {
  if (!idx) {
    const env = requireIdxEnv();
    idx = {
      env,
      db: new DsqlConnection({
        endpoint: env.DSQL_ENDPOINT,
        region: process.env.AWS_REGION as string,
        user: DSQL_DB_ROLE,
      }),
      client: new IdxClient({
        configSecretArn: env.IDX_CONFIG_SECRET_ARN,
        principalName: env.IDX_PRINCIPAL_NAME,
        logger,
        roleSessionName: serviceName,
      }),
    };
  }
  return idx;
};

/**
 * DynamoDB and DSQL hold different udpIds for this user. Linking would send
 * the wrong one, so stop; it needs fixing by hand. Logs no identifiers.
 */
const udpIdMismatch = (step: string): never => {
  logger.error('udpId differs between DynamoDB and DSQL', { step });
  throw new UdpIdentifierMismatchError('udpId differs between DynamoDB and DSQL');
};

/**
 * The IDX path, as a dual write. Each step is idempotent and retried on
 * transient failure, so replaying the request finishes whatever an earlier
 * attempt left undone.
 */
const createUserWithIdx = async (appId: string) => {
  const { env, db, client } = getIdx();
  const identity = factory.getService('identity');
  const retry = { logger };

  // 1. Users from before the migration keep their DynamoDB udpId.
  const dynamoUdpId = await withRetry(
    'dynamodb.findAppUserUdpId',
    () => identity.findAppUserUdpId(appId),
    retry,
  );

  // 2. DSQL decides the udpId: concurrent requests all get the same one.
  const { udpId, created: dsqlCreated } = await withRetry(
    'dsql.getOrCreateUdpId',
    () => getOrCreateUdpId(db, `app#${appId}`, dynamoUdpId ?? uuidv4()),
    retry,
  );

  // 3. Keep DynamoDB in step so the rest of UDP keeps working.
  let dynamoCreated = false;
  if (dynamoUdpId === undefined) {
    const result = await withRetry(
      'dynamodb.createAppUser',
      () => identity.createAppUser({ appId }, udpId),
      retry,
    );
    dynamoCreated = result.created;
    // A request on the flag-off path can create the user concurrently.
    if (result.udpId !== udpId) udpIdMismatch('dynamodb.createAppUser');
  } else if (dynamoUdpId !== udpId) {
    udpIdMismatch('dsql.getOrCreateUdpId');
  }

  // 4. Link the app to the udpId's deterministic pairwise URN in IDX.
  const secrets = await withRetry(
    'secrets.pairwiseUrn',
    () => loadPairwiseUrnSecrets(env.PAIRWISE_URN_SECRET_ID, { logger }),
    retry,
  );
  const { created: linkCreated } = await withRetry(
    'idx.linkIdentifier',
    () =>
      client.linkIdentifier({
        service: 'app',
        serviceId: appId,
        linkedService: 'udp',
        linkedServiceId: buildDeterministicPairwiseUrn(udpId, secrets),
      }),
    retry,
  );

  logger.info('Created app user on the IDX path', {
    dynamoCreated,
    dsqlCreated,
    linkCreated,
  });
};

export const lambdaHandler = async (event: APIGatewayProxyEventV2) => {
  const input = {
    ...(event.body as unknown as CreateUserRequest),
  } as unknown as IdentityInput;

  if (await isFeatureEnabled('enableIdx', { logger })) {
    await createUserWithIdx(input.appId);
  } else {
    await factory.getService('identity').createAppUser(input);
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
