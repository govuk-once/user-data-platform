/* eslint-disable @typescript-eslint/no-explicit-any */
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { handler } from './handler';

import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { IdentityRecordEntity } from 'libs/data-access/types/Entity';
import { IdxRequestError } from '@libs/utils';

const { mockIsFeatureEnabled, mockLinkIdentifier } = vi.hoisted(() => {
  process.env['TABLE_NAME'] = 'test-table';
  process.env['IDENTITY_TABLE_NAME'] = 'identity-test-table';
  process.env['IDX_CONFIG_SECRET_ARN'] =
    'arn:aws:secretsmanager:eu-west-2:111111111111:secret:idx-config';
  process.env['IDX_PRINCIPAL_NAME'] = 'create-user';
  return {
    mockIsFeatureEnabled: vi.fn(),
    mockLinkIdentifier: vi.fn(),
  };
});

vi.mock('@libs/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@libs/utils')>()),
  isFeatureEnabled: mockIsFeatureEnabled,
}));

vi.mock('@libs/data-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@libs/data-access')>()),
  IdxClient: class {
    linkIdentifier = mockLinkIdentifier;
  },
}));

vi.mock('uuid', () => ({
  v4: vi.fn(() => 'mock-string-uuid4'),
}));
const dynamoMock = mockClient(DynamoDBDocumentClient);

describe('createItentityHandler', () => {
  const mockContext: Context = {
    callbackWaitsForEmptyEventLoop: true,
    functionName: 'createIdentityLambda',
    functionVersion: '1',
    invokedFunctionArn:
      'arn:aws:lambda:us-east-1:123456789012:function:createIdentityLambda',
    memoryLimitInMB: '128',
    awsRequestId: 'test-request-id',
    logGroupName: '/aws/lambda/createIdentityLambda',
    logStreamName: 'test-stream',
    getRemainingTimeInMillis: () => 5000,
    done: () => {},
    fail: () => {},
    succeed: () => {},
  };

  beforeEach(() => {
    dynamoMock.reset();
    vi.resetAllMocks();
    mockIsFeatureEnabled.mockResolvedValue(false);
  });

  const createUserEvent = (appId: string): APIGatewayProxyEventV2 => ({
    headers: {
      'Content-Type': 'application/json',
    },
    requestContext: {} as any,
    isBase64Encoded: false,
    rawPath: '/v1/user',
    rawQueryString: '',
    version: '2.0',
    routeKey: 'POST /v1/user',
    body: JSON.stringify({ appId }) as any,
  });

  describe('Create App User', () => {
    const mockAppId = 'app123';
    const mockUdpId = 'mock-string-uuid4';
    const mockAppIdentity: IdentityRecordEntity = {
      pk: `app#${mockAppId}`,
      sk: mockUdpId,
      serviceName: 'app',
      serviceId: mockAppId,
      udpId: mockUdpId,
    };

    describe('Validation Errors', () => {
      it('Should throw validation error if the appId is not set in the body', async () => {
        const event: APIGatewayProxyEventV2 = {
          headers: {
            'Content-Type': 'application/json',
          },
          requestContext: {} as any,
          isBase64Encoded: false,
          rawPath: '/v1/user',
          rawQueryString: '',
          version: '2.0',
          routeKey: 'POST /v1/user',
          body: JSON.stringify({}) as any,
        };

        const result = await handler(event, mockContext);

        expect(result.statusCode).toBe(400);
        expect(JSON.parse(result.body)).toMatchObject({
          errorCode: 400,
          errorType: 'BAD_REQUEST',
          errorMessage: 'Validation Errors',
          errorPaths: ['appId'],
        });
      });
    });

    it('Should return a 500 if there is a DB error', async () => {
      const event: APIGatewayProxyEventV2 = {
        headers: {
          'Content-Type': 'application/json',
        },
        requestContext: {} as any,
        isBase64Encoded: false,
        rawPath: '/v1/user',
        rawQueryString: '',
        version: '2.0',
        routeKey: 'POST /v1/user',
        body: JSON.stringify({
          appId: mockAppId,
        }) as any,
      };

      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).rejects(new Error('DB Failure'));

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 500,
        errorType: 'INTERNAL_SERVER_ERROR',
        errorMessage: 'Internal Server Error - unexpected error of name: Error',
      });
    });

    it('Should return a 204 if the user already exists', async () => {
      const event: APIGatewayProxyEventV2 = {
        headers: {
          'Content-Type': 'application/json',
        },
        requestContext: {} as any,
        isBase64Encoded: false,
        rawPath: '/v1/user',
        rawQueryString: '',
        version: '2.0',
        routeKey: 'POST /v1/user',
        body: JSON.stringify({
          appId: mockAppId,
        }) as any,
      };

      dynamoMock.on(QueryCommand).resolves({ Items: [mockAppIdentity] });

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(204);
      expect(JSON.parse(result.body)).toMatchObject({});
    });

    it('Should return a 204 if the user is created', async () => {
      const event: APIGatewayProxyEventV2 = {
        headers: {
          'Content-Type': 'application/json',
        },
        requestContext: {} as any,
        isBase64Encoded: false,
        rawPath: '/v1/user',
        rawQueryString: '',
        version: '2.0',
        routeKey: 'POST /v1/user',
        body: JSON.stringify({
          appId: mockAppId,
        }) as any,
      };

      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(event, mockContext);

      expect(result.statusCode).toBe(204);
      expect(JSON.parse(result.body)).toMatchObject({});
    });
  });

  describe('IDX enabled', () => {
    const appId = '8538bc99-3596-4eb3-8101-263e70519315';
    const udpId = 'mock-string-uuid4';
    const existingUdpId = '0f8c2f5e-9a51-4d63-9a5e-0c7c0b1c6b11';

    beforeEach(() => {
      mockIsFeatureEnabled.mockResolvedValue(true);
    });

    it('does not call IDX when the flag is off', async () => {
      mockIsFeatureEnabled.mockResolvedValue(false);
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(204);
      expect(mockIsFeatureEnabled).toHaveBeenCalledWith(
        'enableIdx',
        expect.anything(),
      );
      expect(mockLinkIdentifier).not.toHaveBeenCalled();
    });

    it('links a newly created user to the minted udpId', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockResolvedValue({ created: true });

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(204);
      expect(JSON.parse(result.body)).toEqual({});
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(mockLinkIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: appId,
        linkedService: 'udp',
        linkedServiceId: udpId,
      });
    });

    it('re-links an existing user with their existing udpId', async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            pk: `app#${appId}`,
            sk: existingUdpId,
            serviceName: 'app',
            serviceId: appId,
            udpId: existingUdpId,
          },
        ],
      });
      mockLinkIdentifier.mockResolvedValue({ created: false });

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(204);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(mockLinkIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: appId,
        linkedService: 'udp',
        linkedServiceId: existingUdpId,
      });
    });

    it('returns a 500 when the IDX call fails', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockRejectedValue(
        new IdxRequestError(
          'IDX linkIdentifier returned status 500',
          'linkIdentifier',
          { statusCode: 500 },
        ),
      );

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 500,
        errorType: 'INTERNAL_SERVER_ERROR',
      });
    });

    it('does not call IDX when the DynamoDB write fails', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).rejects(new Error('DB Failure'));

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(500);
      expect(mockLinkIdentifier).not.toHaveBeenCalled();
    });
  });
});
