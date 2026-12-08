import { IdxRequestError } from '@libs/utils';
import { IdxClient } from './IdxClient';

const { mockGetSecret, mockFromTemporaryCredentials, mockCredentialProvider } =
  vi.hoisted(() => {
    const mockCredentialProvider = vi.fn();
    return {
      mockGetSecret: vi.fn(),
      mockCredentialProvider,
      mockFromTemporaryCredentials: vi.fn(() => mockCredentialProvider),
    };
  });

vi.mock('@aws-lambda-powertools/parameters/secrets', () => ({
  getSecret: mockGetSecret,
}));

vi.mock('@aws-sdk/credential-providers', () => ({
  fromTemporaryCredentials: mockFromTemporaryCredentials,
}));

describe('IdxClient', () => {
  const configSecretArn =
    'arn:aws:secretsmanager:eu-west-2:222222222222:secret:idx-config-AbCdEf';
  const consumerConfig = {
    region: 'eu-west-2',
    apiAccountId: '222222222222',
    apiUrl: 'https://abc123.execute-api.eu-west-2.amazonaws.com/v1/',
    externalId: 'external-id',
    principals: {
      'create-user': {
        roleArn:
          'arn:aws:iam::222222222222:role/dev-identifier-exchange-consumer-udp-create-user',
      },
      exchange: {
        roleArn:
          'arn:aws:iam::222222222222:role/dev-identifier-exchange-consumer-udp-exchange',
      },
    },
  };
  const principalName = 'create-user';
  const linkInput = {
    service: 'app',
    serviceId: '8538bc99-3596-4eb3-8101-263e70519315',
    linkedService: 'udp',
    linkedServiceId: '0f8c2f5e-9a51-4d63-9a5e-0c7c0b1c6b11',
  };

  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    mockFromTemporaryCredentials.mockImplementation(
      () => mockCredentialProvider,
    );
    mockCredentialProvider.mockResolvedValue({
      accessKeyId: 'AKIA',
      secretAccessKey: 'secret', // pragma: allowlist secret
      sessionToken: 'token',
      expiration: new Date(Date.now() + 60 * 60 * 1000),
    });
    mockGetSecret.mockResolvedValue(consumerConfig);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  it('sends a signed PUT to {apiUrl}link with the link body', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, {}));
    const client = new IdxClient({ configSecretArn, principalName });

    const result = await client.linkIdentifier(linkInput);

    expect(result).toEqual({ created: true });
    expect(mockGetSecret).toHaveBeenCalledWith(
      configSecretArn,
      expect.objectContaining({ transform: 'json' }),
    );
    expect(mockFromTemporaryCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          RoleArn: consumerConfig.principals['create-user'].roleArn,
          ExternalId: consumerConfig.externalId,
        }),
      }),
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url.toString()).toBe(
      'https://abc123.execute-api.eu-west-2.amazonaws.com/v1/link',
    );
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual(linkInput);
    expect(init.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA\/\d{8}\/eu-west-2\/execute-api\/aws4_request/,
    );
    expect(init.headers['x-amz-security-token']).toBe('token');
    expect(init.headers.host).toBe(
      'abc123.execute-api.eu-west-2.amazonaws.com',
    );
  });

  it('treats 200 (already linked) as success', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, {}));
    const client = new IdxClient({ configSecretArn, principalName });

    await expect(client.linkIdentifier(linkInput)).resolves.toEqual({
      created: false,
    });
  });

  it('reuses assumed-role credentials across calls', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, {}));
    const client = new IdxClient({ configSecretArn, principalName });

    await client.linkIdentifier(linkInput);
    await client.linkIdentifier(linkInput);

    expect(mockFromTemporaryCredentials).toHaveBeenCalledTimes(1);
    expect(mockCredentialProvider).toHaveBeenCalledTimes(1);
  });

  it.each([400, 403, 500])(
    'throws IdxRequestError when IDX returns %i',
    async (status) => {
      mockFetch.mockResolvedValue(
        jsonResponse(status, {
          code: 'SOME_ERROR',
          message: 'nope',
          requestId: 'req-1',
        }),
      );
      const client = new IdxClient({ configSecretArn, principalName });

      const error = await client.linkIdentifier(linkInput).catch((e) => e);

      expect(error).toBeInstanceOf(IdxRequestError);
      expect(error).toMatchObject({
        statusCode: status,
        idxErrorCode: 'SOME_ERROR',
        idxRequestId: 'req-1',
      });
    },
  );

  it('throws IdxRequestError when the request itself fails', async () => {
    mockFetch.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const client = new IdxClient({ configSecretArn, principalName });

    await expect(client.linkIdentifier(linkInput)).rejects.toBeInstanceOf(
      IdxRequestError,
    );
  });

  it('throws IdxRequestError when the config secret is invalid', async () => {
    mockGetSecret.mockResolvedValue({ region: 'eu-west-2' });
    const client = new IdxClient({ configSecretArn, principalName });

    await expect(client.linkIdentifier(linkInput)).rejects.toBeInstanceOf(
      IdxRequestError,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("assumes this client's principal's role, not another principal's", async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, {}));
    const client = new IdxClient({
      configSecretArn,
      principalName: 'exchange',
    });

    await client.linkIdentifier(linkInput);

    expect(mockFromTemporaryCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          RoleArn: consumerConfig.principals.exchange.roleArn,
        }),
      }),
    );
  });

  it('throws IdxRequestError when the config has no entry for the principal', async () => {
    const client = new IdxClient({ configSecretArn, principalName: 'unlink' });

    await expect(client.linkIdentifier(linkInput)).rejects.toThrow(
      'IDX config has no principal unlink',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  describe('exchangeIdentifier', () => {
    const exchangeInput = {
      service: 'app',
      serviceId: 'app user/1',
      linkedService: 'udp',
    };

    it('sends a signed GET to {apiUrl}exchange/... and returns the newest exchangedId', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          service: 'app',
          serviceId: 'app user/1',
          linkedService: 'udp',
          linkedIdentifiers: [
            {
              id: '7d0f1c1e-1111-4a4a-8a8a-000000000001',
              service: 'app',
              serviceId: 'app user/1',
              linkedService: 'udp',
              linkedServiceId: 'urn:udp.gov.uk:token',
              scope: null,
              scopeId: null,
              idxId: '7d0f1c1e-1111-4a4a-8a8a-0000000000ff',
              createdAt: '2026-12-03T00:00:00Z',
              exchangedId: 'urn:udp.gov.uk:token',
              exchangedService: 'udp',
              attributes: [],
            },
            {
              id: '7d0f1c1e-1111-4a4a-8a8a-000000000002',
              service: 'app',
              serviceId: 'app user/1',
              linkedService: 'udp',
              linkedServiceId: 'urn:udp.gov.uk:older',
              scope: null,
              scopeId: null,
              idxId: '7d0f1c1e-1111-4a4a-8a8a-0000000000ff',
              createdAt: '2026-12-01T00:00:00Z',
              exchangedId: 'urn:udp.gov.uk:older',
              exchangedService: 'udp',
              attributes: [],
            },
          ],
        }),
      );
      const client = new IdxClient({ configSecretArn, principalName });

      await expect(client.exchangeIdentifier(exchangeInput)).resolves.toBe(
        'urn:udp.gov.uk:token',
      );

      const [url, init] = mockFetch.mock.calls[0];
      expect(url.toString()).toBe(
        'https://abc123.execute-api.eu-west-2.amazonaws.com/v1/exchange/app/app%20user%2F1/udp',
      );
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(init.headers['content-type']).toBeUndefined();
      expect(init.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    });

    it('returns undefined when IDX has no link (404), without an error log', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(404, { code: 'NOT_FOUND', message: 'Resource not found' }),
      );
      const logger = { error: vi.fn() };
      const client = new IdxClient({
        configSecretArn,
        principalName,
        logger: logger as never,
      });

      await expect(
        client.exchangeIdentifier(exchangeInput),
      ).resolves.toBeUndefined();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it.each([400, 403, 409, 500])(
      'throws IdxRequestError on %i',
      async (status) => {
        mockFetch.mockResolvedValue(
          jsonResponse(status, { code: 'X', requestId: 'req-1' }),
        );
        const client = new IdxClient({ configSecretArn, principalName });

        await expect(
          client.exchangeIdentifier(exchangeInput),
        ).rejects.toMatchObject({
          name: 'IdxRequestError',
          statusCode: status,
          idxRequestId: 'req-1',
        });
      },
    );

    it.each([
      ['no linkedIdentifiers', { service: 'app' }],
      ['an empty linkedIdentifiers', { linkedIdentifiers: [] }],
      ['a top-level exchangedId only', { exchangedId: 'urn:udp.gov.uk:x' }],
    ])('throws IdxRequestError when the 200 body has %s', async (_, body) => {
      mockFetch.mockResolvedValue(jsonResponse(200, body));
      const client = new IdxClient({ configSecretArn, principalName });

      await expect(
        client.exchangeIdentifier(exchangeInput),
      ).rejects.toBeInstanceOf(IdxRequestError);
    });
  });
  it('sends link attributes in the body', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, {}));
    const client = new IdxClient({ configSecretArn, principalName });

    await client.linkIdentifier({
      ...linkInput,
      attributes: { expiresAt: '1900000000' },
    });

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
      ...linkInput,
      attributes: { expiresAt: '1900000000' },
    });
  });

  describe('exchangeIdentifiers', () => {
    const exchangeInput = {
      service: 'service2',
      serviceId: '321',
      linkedService: 'app',
    };
    const link = (exchangedId: string) => ({ exchangedId, attributes: [] });

    it('returns every distinct exchangedId, newest first', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          linkedIdentifiers: [link('app-2'), link('app-1'), link('app-2')],
        }),
      );
      const client = new IdxClient({ configSecretArn, principalName });

      await expect(client.exchangeIdentifiers(exchangeInput)).resolves.toEqual([
        'app-2',
        'app-1',
      ]);
    });

    it('returns an empty list on 404', async () => {
      mockFetch.mockResolvedValue(jsonResponse(404, { code: 'NOT_FOUND' }));
      const client = new IdxClient({ configSecretArn, principalName });

      await expect(client.exchangeIdentifiers(exchangeInput)).resolves.toEqual(
        [],
      );
    });
  });

  describe('unlinkIdentifier', () => {
    it('sends a signed DELETE to {apiUrl}unlink/... with no query', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { unlinked: true }));
      const client = new IdxClient({ configSecretArn, principalName });

      await client.unlinkIdentifier({
        service: 'app',
        serviceId: 'app user/1',
        linkedService: 'udp',
      });

      const [url, init] = mockFetch.mock.calls[0];
      expect(url.toString()).toBe(
        'https://abc123.execute-api.eu-west-2.amazonaws.com/v1/unlink/app/app%20user%2F1/udp',
      );
      expect(init.method).toBe('DELETE');
      expect(init.body).toBeUndefined();
      expect(init.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    });

    it('narrows to one linkedServiceId with a signed query parameter', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { unlinked: true }));
      const client = new IdxClient({ configSecretArn, principalName });

      await client.unlinkIdentifier({
        service: 'app',
        serviceId: '123',
        linkedService: 'service2',
        linkedServiceId: '3 2/1',
      });

      const [url] = mockFetch.mock.calls[0];
      expect(url.pathname).toBe('/v1/unlink/app/123/service2');
      expect(url.search).toBe('?linkedServiceId=3%202%2F1');
    });

    it.each([400, 403, 500])('throws IdxRequestError on %i', async (status) => {
      mockFetch.mockResolvedValue(jsonResponse(status, { code: 'X' }));
      const client = new IdxClient({ configSecretArn, principalName });

      await expect(
        client.unlinkIdentifier({
          service: 'app',
          serviceId: '123',
          linkedService: 'udp',
        }),
      ).rejects.toMatchObject({ name: 'IdxRequestError', statusCode: status });
    });
  });
});
