/* eslint-disable @typescript-eslint/no-explicit-any */
// The enableIdx switch for deleteIdentity: flag off keeps the DynamoDB path, flag on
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
  process.env['IDX_PRINCIPAL_NAME'] = 'unlink';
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

const request = (serviceName = 'service2', identifier = '321') =>
  event({ pathParameters: { serviceName, identifier } });

describe('deleteIdentity enableIdx switch', () => {
  it('flag off: deletes in DynamoDB and never calls IDX', async () => {
    idx.isFeatureEnabled.mockResolvedValue(false);
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        {
          pk: 'service2#321',
          sk: 'udp-1',
          udpId: 'udp-1',
          serviceName: 'service2',
          serviceId: '321',
        },
      ],
    });
    dynamoMock.on(DeleteCommand).resolves({});

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(1);
    expect(idx.unlinkIdentifier).not.toHaveBeenCalled();
  });

  it('flag on: unlinks app → service in IDX, same response', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockResolvedValue(['123']);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      message: 'Successfully Deleted Identity',
    });
    expect(idx.unlinkIdentifier).toHaveBeenCalledWith({
      service: 'app',
      serviceId: '123',
      linkedService: 'service2',
      linkedServiceId: '321',
    });
    unused();
  });

  it('flag on: deleting the app user unlinks app → udp', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockResolvedValue([URN]);

    const response = await handler(request('app', '123'), context);

    expect(response.statusCode).toBe(200);
    expect(idx.unlinkIdentifier).toHaveBeenCalledWith({
      service: 'app',
      serviceId: '123',
      linkedService: 'udp',
    });
  });

  it('flag on: 404 when IDX has no record', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body)).toMatchObject({
      errorType: 'IDENTITY_NOT_FOUND',
      serviceName: 'service2',
      serviceUserId: '321',
    });
    expect(idx.unlinkIdentifier).not.toHaveBeenCalled();
  });

  it('flag on: retries a transient unlink failure', async () => {
    idx.isFeatureEnabled.mockResolvedValue(true);
    idx.exchangeIdentifiers.mockResolvedValue(['123']);
    idx.unlinkIdentifier
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValue(undefined);

    const response = await handler(request(), context);

    expect(response.statusCode).toBe(200);
    expect(idx.unlinkIdentifier).toHaveBeenCalledTimes(2);
  });
});
