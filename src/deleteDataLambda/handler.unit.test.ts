/* eslint-disable @typescript-eslint/no-explicit-any */
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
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

describe('deleteDataLambda handler', () => {
  const mockContext: Context = {
    callbackWaitsForEmptyEventLoop: true,
    functionName: 'getDataLambda',
    functionVersion: '1',
    invokedFunctionArn:
      'arn:aws:lambda:us-east-1:123456789012:function:deleteDataLambda',
    memoryLimitInMB: '128',
    awsRequestId: 'test-request-id',
    logGroupName: '/aws/lambda/deleteDataLambda',
    logStreamName: 'test-stream',
    getRemainingTimeInMillis: () => 5000,
    done: () => {},
    fail: () => {},
    succeed: () => {},
  };

  const mockUdpId = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
  const mockAppId = 'app123';
  const mockResolvedIdentity: IdentityRecordEntity = {
    pk: `app#${mockAppId}`,
    sk: mockUdpId,
    serviceId: mockAppId,
    serviceName: 'app',
    udpId: mockUdpId,
  };

  const mockResourcePath = 'topics';

  beforeEach(() => {
    dynamoMock.reset();
    vi.clearAllMocks();
  });

  const createEvent = (headers, pathParameters): APIGatewayProxyEventV2 => ({
    headers: { ...headers, 'requesting-service': 'app' },
    requestContext: {} as any,
    isBase64Encoded: false,
    rawPath: `/v1/${mockResourcePath}`,
    pathParameters,
    rawQueryString: '',
    version: '2.0',
    routeKey: `DELETE /v1/${mockResourcePath}`,
  });

  describe('successful operations', () => {
    it('should return 200 when successfully deleted', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [mockResolvedIdentity] });

      const event = createEvent(
        {
          'requesting-service-user-id': mockAppId,
        },
        { resourcePath: 'topics' },
      );
      const response = await handler(event, mockContext);

      expect(response.statusCode).toEqual(200);
      expect(JSON.parse(response.body)).toMatchObject({
        message: 'Entity deleted successfully',
      });
    });
  });

  describe('validation errors', () => {
    it('should return 400 when required header is not present', async () => {
      const event = createEvent({}, { resourcePath: 'topics' });
      event.headers = {};

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 400,
        errorType: 'BAD_REQUEST',
        errorMessage: 'Validation Errors',
        errorPaths: ['requesting-service', 'requesting-service-user-id'],
      });
    });

    it('should return 400 when required header is invalid', async () => {
      const event = createEvent(
        { 'requesting-service-user-id': 123 },
        { resourcePath: 'topics' },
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

    it('should return 400 when path parameters are invalid', async () => {
      const event = createEvent(
        { 'requesting-service-user-id': mockAppId },
        { resourcePath: undefined },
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
  });

  describe('error handling', () => {
    it('should return 404 if identity is not found', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const event = createEvent(
        {
          'requesting-service-user-id': mockAppId,
        },
        { resourcePath: 'topics' },
      );

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(404);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 404,
        errorType: 'IDENTITY_NOT_FOUND',
        errorMessage: 'Identity not found with service: app and id: app123',
        serviceName: mockResolvedIdentity.serviceName,
        serviceUserId: mockAppId,
      });
    });

    it('should return 500 for unexpected errors', async () => {
      const unexpectedError = new Error('Database connection failed');

      dynamoMock.on(QueryCommand).resolves({ Items: [mockResolvedIdentity] });
      dynamoMock.on(DeleteCommand).rejects(unexpectedError);

      const event = createEvent(
        {
          'requesting-service-user-id': 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        },
        { resourcePath: 'topics' },
      );

      const result = await handler(event, mockContext);
      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 500,
        errorType: 'INTERNAL_SERVER_ERROR',
        errorMessage: 'Internal Server Error - unexpected error of name: Error',
      });
    });

    it('should return 500 for condition errors when deleting', async () => {
      const expectedError = new Error('Database connection failed');
      expectedError.name = 'ConditionalCheckFailedException';

      dynamoMock.on(QueryCommand).resolves({ Items: [mockResolvedIdentity] });
      dynamoMock.on(DeleteCommand).rejects(expectedError);

      const event = createEvent(
        {
          'requesting-service-user-id': 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        },
        { resourcePath: 'topics' },
      );

      const result = await handler(event, mockContext);
      expect(result.statusCode).toBe(404);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 404,
        errorType: 'DATA_NOT_FOUND',
        errorMessage:
          'Resource not found on path topics: for identity app#app123',
        serviceName: mockResolvedIdentity.serviceName,
        serviceUserId: mockAppId,
        resourcePath: 'topics',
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

    it('deletes under the udpId resolved via IDX', async () => {
      dynamoMock.on(DeleteCommand).resolves({});

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(
        dynamoMock.commandCalls(DeleteCommand)[0].args[0].input.Key,
      ).toEqual({
        pk: idxUdpId,
        sk: 'topics',
      });
    });

    it('returns 200 when a retried delete finds the record already gone', async () => {
      dynamoMock
        .on(DeleteCommand)
        .rejectsOnce(
          Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
        )
        .rejects(
          Object.assign(new Error('gone'), {
            name: 'ConditionalCheckFailedException',
          }),
        );

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2);
    });

    it('still returns 404 when the record never existed', async () => {
      dynamoMock.on(DeleteCommand).rejects(
        Object.assign(new Error('gone'), {
          name: 'ConditionalCheckFailedException',
        }),
      );

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(404);
    });

    it('returns 404 without deleting when IDX has no link', async () => {
      idxMocks.exchange.mockResolvedValue(undefined);

      const response = await handler(
        createEvent(
          { 'requesting-service-user-id': mockAppId },
          { resourcePath: 'topics' },
        ),
        mockContext,
      );

      expect(response.statusCode).toBe(404);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });
  });
});
