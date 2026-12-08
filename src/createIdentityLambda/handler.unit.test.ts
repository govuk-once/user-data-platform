/* eslint-disable @typescript-eslint/no-explicit-any */
// The enableIdx switch for createIdentity: flag off keeps the DynamoDB path, flag on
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
  process.env['IDX_PRINCIPAL_NAME'] = 'link';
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
const URN = 'urn:udp.gov.uk:token';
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

const request = () =>
  event({
    pathParameters: { serviceName: 'service2', identifier: '321' },
    body: JSON.stringify({ appId: '123' }),
  });

describe('createIdentity enableIdx switch', () => {
  it('flag off: links in DynamoDB and never calls IDX', async () => {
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
    dynamoMock.on(PutCommand).resolves({});

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(idx.linkIdentifier).not.toHaveBeenCalled();
  });

  it('flag on: links app → service in IDX, same response', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockResolvedValue([URN]);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      message: 'Identity successfully created',
    });
    expect(idx.linkIdentifier).toHaveBeenCalledWith({
      service: 'app',
      serviceId: '123',
      linkedService: 'service2',
      linkedServiceId: '321',
    });
    unused();
  });

  it('flag on: 404 when the app user is not in IDX', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body)).toMatchObject({
      errorType: 'IDENTITY_NOT_FOUND',
      serviceName: 'app',
      serviceUserId: '123',
    });
    expect(idx.linkIdentifier).not.toHaveBeenCalled();
  });

  it('flag on: 400 for a reserved service name', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);

    const response = await handler(
      event({
        pathParameters: { serviceName: 'udp', identifier: '321' },
        body: JSON.stringify({ appId: '123' }),
      }),
      context,
    );

    expect(response.statusCode).toBe(400);
    expect(idx.exchangeIdentifiers).not.toHaveBeenCalled();
  });

  it('flag on: retries a transient failure, then succeeds', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockResolvedValue([URN]);
    idx.linkIdentifier
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValue({ created: true });

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(idx.linkIdentifier).toHaveBeenCalledTimes(2);
  });

  it('flag on: 500 when IDX stays unavailable', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockRejectedValue(unavailable());

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(500);
    expect(idx.exchangeIdentifiers).toHaveBeenCalledTimes(3);
  });
});
