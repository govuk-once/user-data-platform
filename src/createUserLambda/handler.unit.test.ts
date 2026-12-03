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
import { decryptDeterministicPairwiseUrn } from '@libs/data-access';

const {
  mockIsFeatureEnabled,
  mockLinkIdentifier,
  dsqlRows,
  dsqlFailures,
  mockGetSecret,
} = vi.hoisted(() => {
  process.env['TABLE_NAME'] = 'test-table';
  process.env['IDENTITY_TABLE_NAME'] = 'identity-test-table';
  process.env['IDX_CONFIG_SECRET_ARN'] =
    'arn:aws:secretsmanager:eu-west-2:111111111111:secret:idx-config';
  process.env['IDX_PRINCIPAL_NAME'] = 'create-user';
  process.env['DSQL_ENDPOINT'] = 'cluster.dsql-test.eu-west-2.on.aws';
  process.env['PAIRWISE_URN_SECRET_ID'] =
    'arn:aws:secretsmanager:eu-west-2:111111111111:secret:pairwise-urn';
  return {
    mockIsFeatureEnabled: vi.fn(),
    mockLinkIdentifier: vi.fn(),
    dsqlRows: new Map<string, string>(),
    dsqlFailures: [] as Error[],
    mockGetSecret: vi.fn(),
  };
});

const urnSecrets = {
  encryptionSecret: 'k'.repeat(48),
  pairwiseBase: 'pairwise-base',
  constantSalt: 'constant-salt',
  ogdSectorId: 'ogd-sector-1',
  sectorRef: 'udp.gov.uk',
};

vi.mock('@aws-lambda-powertools/parameters/secrets', () => ({
  getSecret: mockGetSecret,
}));

// udp_identifiers in memory, behaving like DSQL's primary key.
vi.mock('@libs/live-schema', () => ({
  DsqlConnection: class {
    async query(text: string, values: unknown[] = []) {
      const failure = dsqlFailures.shift();
      if (failure) throw failure;
      const [eventSource, udpId] = values as string[];
      if (text.trimStart().startsWith('INSERT')) {
        if (dsqlRows.has(eventSource)) return { rows: [], rowCount: 0 };
        dsqlRows.set(eventSource, udpId);
        return { rows: [{ udp_id: udpId }], rowCount: 1 };
      }
      const found = dsqlRows.get(eventSource);
      return { rows: found ? [{ udp_id: found }] : [], rowCount: 0 };
    }
  },
}));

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
    dsqlRows.clear();
    dsqlFailures.length = 0;
    mockIsFeatureEnabled.mockResolvedValue(false);
    mockGetSecret.mockResolvedValue(urnSecrets);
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

    it('creates the user in DSQL and DynamoDB and links its pairwise URN', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockResolvedValue({ created: true });

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(204);
      expect(JSON.parse(result.body)).toEqual({});
      expect(dsqlRows.get(`app#${appId}`)).toBe(udpId);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(
        dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item,
      ).toMatchObject({ pk: `app#${appId}`, udpId });
      expect(mockLinkIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: appId,
        linkedService: 'udp',
        linkedServiceId: expect.stringMatching(/^urn:udp\.gov\.uk:[\w-]+$/),
      });
      const urn = mockLinkIdentifier.mock.calls[0][0].linkedServiceId;
      expect(decryptDeterministicPairwiseUrn(urn, urnSecrets).udpId).toBe(
        udpId,
      );
    });

    it('re-links an existing user with the URN of their existing udpId', async () => {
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
      expect(dsqlRows.get(`app#${appId}`)).toBe(existingUdpId);
      const urn = mockLinkIdentifier.mock.calls[0][0].linkedServiceId;
      expect(decryptDeterministicPairwiseUrn(urn, urnSecrets).udpId).toBe(
        existingUdpId,
      );
    });

    it('sends the same URN on replay', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockResolvedValue({ created: true });

      await handler(createUserEvent(appId), mockContext);
      await handler(createUserEvent(appId), mockContext);

      const [first, second] = mockLinkIdentifier.mock.calls.map(
        ([input]) => input.linkedServiceId,
      );
      expect(second).toBe(first);
      expect(dsqlRows.size).toBe(1);
    });

    it('gives concurrent requests the same udpId and URN', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockResolvedValue({ created: true });

      const results = await Promise.all([
        handler(createUserEvent(appId), mockContext),
        handler(createUserEvent(appId), mockContext),
      ]);

      expect(results.map((r) => r.statusCode)).toEqual([204, 204]);
      expect(dsqlRows.size).toBe(1);
      const [first, second] = mockLinkIdentifier.mock.calls.map(
        ([input]) => input.linkedServiceId,
      );
      expect(second).toBe(first);
    });

    it('retries a DSQL OCC conflict', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockResolvedValue({ created: true });
      dsqlFailures.push(Object.assign(new Error('occ'), { code: '40001' }));

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(204);
      expect(dsqlRows.get(`app#${appId}`)).toBe(udpId);
      expect(mockLinkIdentifier).toHaveBeenCalledTimes(1);
    });

    it('retries a transient IDX failure', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier
        .mockRejectedValueOnce(
          new IdxRequestError('down', 'linkIdentifier', { statusCode: 503 }),
        )
        .mockResolvedValue({ created: true });

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(204);
      expect(mockLinkIdentifier).toHaveBeenCalledTimes(2);
    });

    it('returns a 500 without linking when DSQL and DynamoDB disagree', async () => {
      dsqlRows.set(`app#${appId}`, udpId);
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

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(500);
      expect(mockLinkIdentifier).not.toHaveBeenCalled();
    });

    it('returns a 500 when the IDX call fails', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockLinkIdentifier.mockRejectedValue(
        new IdxRequestError(
          'IDX linkIdentifier returned status 400',
          'linkIdentifier',
          { statusCode: 400 },
        ),
      );

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body)).toMatchObject({
        errorCode: 500,
        errorType: 'INTERNAL_SERVER_ERROR',
      });
    });

    it('returns a 500 when the URN secret is invalid, without calling IDX', async () => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(PutCommand).resolves({});
      mockGetSecret.mockResolvedValue({ sectorRef: 'udp.gov.uk' });

      const result = await handler(createUserEvent(appId), mockContext);

      expect(result.statusCode).toBe(500);
      expect(mockLinkIdentifier).not.toHaveBeenCalled();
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
