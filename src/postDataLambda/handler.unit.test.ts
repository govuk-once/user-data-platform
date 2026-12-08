/* eslint-disable @typescript-eslint/no-explicit-any */
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { IdentityRecordEntity } from 'libs/data-access/types/Entity';
import { handler } from './handler';
import { buildDeterministicPairwiseUrn } from '@libs/data-access';

vi.hoisted(() => {
  process.env['TABLE_NAME'] = 'test-table';
  process.env['IDENTITY_TABLE_NAME'] = 'identity-table';
});

const idxMocks = vi.hoisted(() => {
  process.env['IDX_CONFIG_SECRET_ARN'] =
    'arn:aws:secretsmanager:eu-west-2:111111111111:secret:idx-config';
  process.env['IDX_PRINCIPAL_NAME'] = 'data';
  process.env['PAIRWISE_URN_SECRET_ID'] = '/development/udp/pairwise-urn';
  return {
    isFeatureEnabled: vi.fn(),
    exchange: vi.fn(),
    getSecret: vi.fn(),
  };
});

vi.mock('@libs/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@libs/utils')>()),
  isFeatureEnabled: idxMocks.isFeatureEnabled,
}));

vi.mock('@aws-lambda-powertools/parameters/secrets', () => ({
  getSecret: idxMocks.getSecret,
}));

vi.mock('../../libs/data-access/services/IdxClient', () => ({
  IdxClient: class {
    exchangeIdentifier = idxMocks.exchange;
  },
}));

const urnSecrets = {
  encryptionSecret: 'k'.repeat(48),
  pairwiseBase: 'pairwise-base',
  constantSalt: 'constant-salt',
  ogdSectorId: 'ogd-sector-1',
  sectorRef: 'udp.gov.uk',
};
const idxUdpId = '3f0c8b8e-8d55-4b8f-9f5e-2a7d0c1b6e01';

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockAppService = 'app';
const mockAppId = 'app123';
const mockUdpId = 'abc123';
const mockAppIdentity: IdentityRecordEntity = {
  pk: `app#${mockAppId}`,
  sk: mockUdpId,
  serviceName: mockAppService,
  serviceId: mockAppId,
  udpId: mockUdpId,
};

process.env['TABLE_NAME'] = 'dynamo';
process.env['IDENTITY_TABLE_NAME'] = 'identity-table';

describe('postDataLambda handler', () => {
  const mockContext: Context = {
    callbackWaitsForEmptyEventLoop: true,
    functionName: 'postDataLambda',
    functionVersion: '1',
    invokedFunctionArn:
      'arn:aws:lambda:us-east-1:123456789012:function:postDataLambda',
    memoryLimitInMB: '128',
    awsRequestId: 'test-request-id',
    logGroupName: '/aws/lambda/postDataLambda',
    logStreamName: 'test-stream',
    getRemainingTimeInMillis: () => 5000,
    done: () => {},
    fail: () => {},
    succeed: () => {},
  };

  beforeEach(() => {
    dynamoMock.reset();
    vi.clearAllMocks();
  });

  const createEvent = (
    headers,
    pathParameters,
    body,
  ): APIGatewayProxyEventV2 => ({
    headers: {
      'requesting-service': mockAppService,
      'requested-at': new Date().toISOString(),
      'Content-Type': 'application/json',
      ...headers,
    },
    requestContext: {} as any,
    isBase64Encoded: false,
    rawPath: '',
    pathParameters,
    rawQueryString: '',
    version: '2.0',
    routeKey: '$default',
    body: JSON.stringify(body),
  });

  describe('successful operations', () => {
    it('should return 200 and save entity with valid data', async () => {
      const body = { data: { status: 'active', count: 5 } };
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: 'topics' },
        body,
      );

      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock.on(PutCommand).resolves({});

      const response = (await handler(event, mockContext)) as any;

      expect(response.statusCode).toEqual(200);
      const parsed = JSON.parse(response.body);
      expect(parsed.data).toEqual(body.data);
      expect(parsed.last_updated).toBeDefined();
    });

    it('should return 200 and save entity with TTL', async () => {
      const ttl = Math.floor(Date.now() / 1000) + 3600;
      const body = {
        configuration: { expiryMechanism: 'DELETE', expiresAt: ttl },
        data: { status: 'active', count: 5 },
      };
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: 'topics' },
        body,
      );

      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock.on(PutCommand).resolves({});

      const response = (await handler(event, mockContext)) as any;

      expect(response.statusCode).toEqual(200);
      const parsed = JSON.parse(response.body);
      expect(parsed.data).toEqual(body.data);
      expect(parsed.last_updated).toBeDefined();
    });

    it('should return 200 and save entity with only pk and sk (no data field)', async () => {
      const body = { data: {} };
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: 'topics' },
        body,
      );

      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock.on(PutCommand).resolves({});

      const response = (await handler(event, mockContext)) as any;

      expect(response.statusCode).toEqual(200);
      expect(JSON.parse(response.body)).toMatchObject({
        data: {},
      });
    });
  });

  describe('validation errors', () => {
    it('should return 400 when required header is not present', async () => {
      const body = { data: { status: 'active', count: 5 } };
      const event = createEvent({}, { resourcePath: 'topics' }, body);
      event.headers = { 'Content-Type': 'application/json' };

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 400,
        errorType: 'BAD_REQUEST',
        errorMessage: 'Validation Errors',
      });
      const errorPaths = JSON.parse(result.body).errorPaths;
      expect(errorPaths).toContain('requesting-service');
      expect(errorPaths).toContain('requesting-service-user-id');
    });

    it('should return 400 when required header is invalid', async () => {
      const body = { data: { status: 'active', count: 5 } };
      const event = createEvent(
        { 'requesting-service-user-id': 123 },
        { resourcePath: 'topics' },
        body,
      );

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 400,
        errorType: 'BAD_REQUEST',
        errorMessage: 'Validation Errors',
        errorPaths: ['requesting-service-user-id'],
      });
    });

    it('should return 400 when path paremeter is missing', async () => {
      const body = { data: { status: 'active', count: 5 } };
      const event = createEvent(
        { 'requesting-service-user-id': 123 },
        { resourcePath: undefined },
        body,
      );

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 400,
        errorType: 'BAD_REQUEST',
        errorMessage: 'Validation Errors',
        errorPaths: ['resourcePath'],
      });
    });

    it('should return 400 when the request body is invalid missing', async () => {
      const invalidExpiry = Math.floor(new Date('01/01/2000').getTime() / 1000);
      const body = {
        data: { status: 'active', count: 5 },
        configuration: { expiryMechanism: 'DELETE', expiresAt: invalidExpiry },
      };
      const event = createEvent(
        { 'requesting-service-user-id': 'abc123' },
        { resourcePath: 'topics' },
        body,
      );

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 400,
        errorType: 'BAD_REQUEST',
        errorMessage: 'Validation Errors',
        errorPaths: ['configuration.expiresAt'],
      });
    });

    it('should return 400 when body is missing', async () => {
      const event = createEvent(
        { 'requesting-service-user-id': 'app123' },
        { resourcePath: 'topics' },
        {},
      );

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 400,
        errorType: 'BAD_REQUEST',
        errorMessage: 'Validation Errors',
        errorPaths: ['data'],
      });
    });
  });

  describe('out-of-sequence detection', () => {
    it('should return 409 when requested-at is older than stored last_updated', async () => {
      const oldTimestamp = '2020-01-01T00:00:00.000Z';
      const body = { data: { status: 'active' } };
      const event = createEvent(
        {
          'requesting-service-user-id': mockAppId,
          'requested-at': oldTimestamp,
        },
        { resourcePath: 'topics' },
        body,
      );

      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: mockUdpId,
          sk: 'topics',
          data: { old: 'data' },
          last_updated: '2026-04-09T12:00:00.000Z',
        },
      });

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(409);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 409,
        errorType: 'CONFLICT',
      });
    });

    it('should save without concurrency check when requested-at header is missing', async () => {
      const body = { data: { status: 'active' } };
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: 'topics' },
        body,
      );
      delete event.headers['requested-at'];

      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(GetCommand).length).toBe(0);
    });
  });

  describe('error handling', () => {
    it('should return 500 when save operation fails', async () => {
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: 'topics' },
        { data: { status: 'active', count: 5 } },
      );

      const mockError = new Error('DynamoDB Failure');
      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock.on(PutCommand).rejects(mockError);

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 500,
        errorType: 'INTERNAL_SERVER_ERROR',
        errorMessage: 'Internal Server Error - unexpected error of name: Error',
      });
    });

    it('should return 404 when identity is not found', async () => {
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: 'topics' },
        { data: { status: 'active', count: 5 } },
      );

      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(404);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 404,
        errorType: 'IDENTITY_NOT_FOUND',
        errorMessage: `Identity not found with service: ${mockAppService} and id: ${mockAppId}`,
        serviceName: mockAppService,
        serviceUserId: mockAppId,
      });
    });
  });

  describe('IDX enabled', () => {
    beforeEach(() => {
      idxMocks.isFeatureEnabled.mockResolvedValue(true);
      idxMocks.getSecret.mockResolvedValue(urnSecrets);
      idxMocks.exchange.mockResolvedValue(
        buildDeterministicPairwiseUrn(idxUdpId, urnSecrets),
      );
    });

    afterEach(() => {
      idxMocks.isFeatureEnabled.mockReset();
      idxMocks.exchange.mockReset();
    });

    it('saves under the udpId resolved via IDX', async () => {
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock.on(PutCommand).resolves({});

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
          { data: { a: 1 } },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(
        dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item,
      ).toMatchObject({
        pk: idxUdpId,
        sk: 'topics',
      });
    });

    it('retries a transient write failure', async () => {
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock
        .on(PutCommand)
        .rejectsOnce(
          Object.assign(new Error('throttled'), {
            name: 'ThrottlingException',
          }),
        )
        .resolves({});

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
          { data: { a: 1 } },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(2);
    });

    it('returns 200, not 409, when a retry finds its own earlier write', async () => {
      const requestedAt = '2026-12-03T10:00:00.000Z';
      const stored = {
        pk: idxUdpId,
        sk: 'topics',
        data: { a: 1 },
        last_updated: requestedAt,
      };
      dynamoMock.on(GetCommand).resolvesOnce({}).resolves({ Item: stored });
      dynamoMock
        .on(PutCommand)
        .rejectsOnce(
          Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
        );

      const response = await handler(
        createEvent(
          {
            'requesting-service-user-id': mockAppId,
            'requested-at': requestedAt,
          },
          { resourcePath: 'topics' },
          { data: { a: 1 } },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    it('returns 404 without writing when IDX has no link', async () => {
      idxMocks.exchange.mockResolvedValue(undefined);

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
          { data: { a: 1 } },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(404);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });
  });
});
