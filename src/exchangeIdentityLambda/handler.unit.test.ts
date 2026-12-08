/* eslint-disable @typescript-eslint/no-explicit-any */
// The enableIdx switch for exchangeIdentity: flag off keeps the DynamoDB path, flag on
// goes to IDX (with retries) and DynamoDB is not touched.
import { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { IdxRequestError } from '@libs/utils';
import { handler } from './handler';

const idx = vi.hoisted(() => {
  process.env['TABLE_NAME'] = 'test-table';
  process.env['IDENTITY_TABLE_NAME'] = 'identity-table';
  process.env['IDX_CONFIG_SECRET_ARN'] =
    'arn:aws:secretsmanager:eu-west-2:111111111111:secret:idx-config';
  process.env['IDX_PRINCIPAL_NAME'] = 'exchange';
  return {
    isFeatureEnabled: vi.fn(),
    exchangeIdentifiers: vi.fn(),
    linkIdentifier: vi.fn(),
    unlinkIdentifier: vi.fn(),
  };
});

vi.mock('@libs/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@libs/utils')>()),
  isFeatureEnabled: idx.isFeatureEnabled,
}));

vi.mock('../../libs/data-access/services/IdxClient', () => ({
  IdxClient: class {
    exchangeIdentifiers = idx.exchangeIdentifiers;
    linkIdentifier = idx.linkIdentifier;
    unlinkIdentifier = idx.unlinkIdentifier;
  },
}));

const dynamoMock = mockClient(DynamoDBDocumentClient);
const context = {} as Context;
// const URN = 'urn:udp.gov.uk:token';
const unavailable = () =>
  new IdxRequestError('IDX returned 503', 'op', { statusCode: 503 });

const event = (
  overrides: Partial<APIGatewayProxyEventV2>,
): APIGatewayProxyEventV2 =>
  ({
    headers: { 'content-type': 'application/json' },
    requestContext: {} as any,
    isBase64Encoded: false,
    rawPath: '',
    rawQueryString: '',
    version: '2.0',
    routeKey: '$default',
    ...overrides,
  }) as APIGatewayProxyEventV2;

beforeEach(() => {
  vi.resetAllMocks();
  dynamoMock.reset();
  idx.linkIdentifier.mockResolvedValue({ created: true });
  idx.unlinkIdentifier.mockResolvedValue(undefined);
  idx.exchangeIdentifiers.mockResolvedValue([]);
});

const unused = () => {
  expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
  expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
};

const request = (userId = 'ex-456') =>
  event({
    headers: {
      'requesting-service': 'exchange-service',
      'requesting-service-user-id': userId,
    },
    queryStringParameters: { requiredService: 'app' },
  });

describe('exchangeIdentity enableIdx switch', () => {
  it('flag off: exchanges in DynamoDB and never calls IDX', async () => {
    idx.isFeatureEnabled.mockResolvedValue(false);
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        {
          pk: 'app#123',
          sk: 'udp-1',
          udpId: 'udp-1',
          serviceName: 'app',
          serviceId: '123',
        },
      ],
    });

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(idx.exchangeIdentifiers).not.toHaveBeenCalled();
  });

  it('flag on: exchanges through IDX, same response shape', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockResolvedValue(['123']);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      serviceName: 'app',
      serviceId: '123',
    });
    expect(idx.exchangeIdentifiers).toHaveBeenCalledWith({
      service: 'exchange-service',
      serviceId: 'ex-456',
      linkedService: 'app',
    });
    unused();
  });

  it('flag on: 404 for an unknown identity', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);

    const response = await handler(request('unknown'), context);

    expect(response.statusCode).toBe(404);
  });

  it('flag on: retries a transient failure', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValue(['123']);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(idx.exchangeIdentifiers).toHaveBeenCalledTimes(2);
  });
});
