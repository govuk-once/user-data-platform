import {
  IdentityLinkingInvalidIdentitesError,
  IdentityRecordNotFoundError,
  IdxRequestError,
  MissingEnvironmentVariablesError,
  ZodValidationError,
} from '@libs/utils';
import {
  createIdxIdentityLinks,
  lazyIdxIdentityLinks,
} from './idxIdentityLinks';

const URN = 'urn:udp.gov.uk:token';

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const setup = () => {
  const client = {
    linkIdentifier: vi.fn().mockResolvedValue({ created: true }),
    unlinkIdentifier: vi.fn().mockResolvedValue(undefined),
    exchangeIdentifier: vi.fn().mockResolvedValue(undefined),
  };
  const log = logger();
  const links = createIdxIdentityLinks({ client, logger: log as never });
  return { client, links, log };
};

/** A transient failure: retried by withRetry. */
const unavailable = () =>
  new IdxRequestError('IDX returned 503', 'op', { statusCode: 503 });

describe('createIdxIdentityLinks', () => {
  describe('link (createIdentity)', () => {
    const input = {
      appId: '123',
      serviceName: 'Service2',
      serviceId: '321',
    };

    it('checks the app user exists, then links app → service', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue(URN);

      await links.link(input);

      expect(client.exchangeIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: '123',
        linkedService: 'udp',
      });
      expect(client.linkIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: '123',
        linkedService: 'service2',
        linkedServiceId: '321',
      });
    });

    it('keeps expiresAt as a link attribute', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue(URN);

      await links.link({ ...input, expiresAt: 1900000000 });

      expect(client.linkIdentifier).toHaveBeenCalledWith(
        expect.objectContaining({
          attributes: { expiresAt: '1900000000' },
        }),
      );
    });

    it('does not send tokens to IDX (the DynamoDB path never stored them)', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue(URN);

      await links.link({ ...input, accessToken: 'secret-token' });

      expect(JSON.stringify(client.linkIdentifier.mock.calls)).not.toContain(
        'secret-token',
      );
    });

    it('404s, without linking, when the app user is not in IDX', async () => {
      const { client, links } = setup();

      await expect(links.link(input)).rejects.toMatchObject({
        name: 'IdentityNotFoundError',
        serviceName: 'app',
        serviceUserId: '123',
      });
      expect(client.linkIdentifier).not.toHaveBeenCalled();
    });

    it('rejects an appId equal to the serviceId', async () => {
      const { client, links } = setup();

      await expect(
        links.link({ ...input, serviceId: '123' }),
      ).rejects.toBeInstanceOf(IdentityLinkingInvalidIdentitesError);
      expect(client.exchangeIdentifier).not.toHaveBeenCalled();
    });

    it.each(['udp', 'UDP', 'idx', 'app'])(
      'rejects the reserved service name %s with a 400',
      async (serviceName) => {
        const { client, links } = setup();

        await expect(
          links.link({ ...input, serviceName }),
        ).rejects.toBeInstanceOf(ZodValidationError);
        expect(client.linkIdentifier).not.toHaveBeenCalled();
      },
    );

    it('retries transient IDX failures on both calls', async () => {
      const { client, links, log } = setup();
      client.exchangeIdentifier
        .mockRejectedValueOnce(unavailable())
        .mockResolvedValue(URN);
      client.linkIdentifier
        .mockRejectedValueOnce(unavailable())
        .mockResolvedValue({ created: true });

      await links.link(input);

      expect(client.exchangeIdentifier).toHaveBeenCalledTimes(2);
      expect(client.linkIdentifier).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledWith(
        'Retrying after transient failure',
        expect.objectContaining({ operation: 'idx.linkIdentifier' }),
      );
    });

    it('does not retry client errors', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue(URN);
      client.linkIdentifier.mockRejectedValue(
        new IdxRequestError('IDX returned 400', 'linkIdentifier', {
          statusCode: 400,
        }),
      );

      await expect(links.link(input)).rejects.toBeInstanceOf(IdxRequestError);
      expect(client.linkIdentifier).toHaveBeenCalledTimes(1);
    });

    it('gives up after the retry limit', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockRejectedValue(unavailable());

      await expect(links.link(input)).rejects.toBeInstanceOf(IdxRequestError);
      expect(client.exchangeIdentifier).toHaveBeenCalledTimes(3);
    });
  });

  describe('read (readIdentity)', () => {
    it('returns the record when it resolves to a udp identifier', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue(URN);

      await expect(links.read('Service2', '321')).resolves.toEqual({
        serviceName: 'service2',
        serviceId: '321',
      });
      expect(client.exchangeIdentifier).toHaveBeenCalledWith({
        service: 'service2',
        serviceId: '321',
        linkedService: 'udp',
      });
    });

    it('404s when IDX has no link', async () => {
      const { links } = setup();

      await expect(links.read('service2', 'unknown')).rejects.toBeInstanceOf(
        IdentityRecordNotFoundError,
      );
    });

    it('404s for a reserved service without asking IDX', async () => {
      const { client, links } = setup();

      await expect(links.read('udp', URN)).rejects.toBeInstanceOf(
        IdentityRecordNotFoundError,
      );
      expect(client.exchangeIdentifier).not.toHaveBeenCalled();
    });
  });

  describe('exchange (exchangeIdentity)', () => {
    it('returns the linked identifier in the required service', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue('123');

      await expect(
        links.exchange('exchange-service', 'ex-456', 'APP'),
      ).resolves.toEqual({ serviceName: 'app', serviceId: '123' });
      expect(client.exchangeIdentifier).toHaveBeenCalledWith({
        service: 'exchange-service',
        serviceId: 'ex-456',
        linkedService: 'app',
      });
    });

    it('404s when there is no linked identity', async () => {
      const { links } = setup();

      await expect(
        links.exchange('exchange-service', 'unknown', 'app'),
      ).rejects.toMatchObject({
        name: 'IdentityNotFoundError',
        serviceName: 'app',
        serviceUserId: 'unknown',
      });
    });

    it.each(['udp', 'idx'])(
      'never exchanges to %s (pairwise URNs and anchors stay internal)',
      async (requiredService) => {
        const { client, links } = setup();

        await expect(
          links.exchange('app', '123', requiredService),
        ).rejects.toBeInstanceOf(IdentityRecordNotFoundError);
        expect(client.exchangeIdentifier).not.toHaveBeenCalled();
      },
    );

    it('retries a transient failure', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier
        .mockRejectedValueOnce(unavailable())
        .mockResolvedValue('123');

      await expect(
        links.exchange('exchange-service', 'ex-456', 'app'),
      ).resolves.toEqual({ serviceName: 'app', serviceId: '123' });
    });
  });

  describe('unlink (deleteIdentity)', () => {
    it('removes app → service for the app user the id is linked from', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue('123');

      await links.unlink('Service2', '321');

      expect(client.exchangeIdentifier).toHaveBeenCalledWith({
        service: 'service2',
        serviceId: '321',
        linkedService: 'app',
      });
      expect(client.unlinkIdentifier.mock.calls).toEqual([
        [
          {
            service: 'app',
            serviceId: '123',
            linkedService: 'service2',
            linkedServiceId: '321',
          },
        ],
      ]);
    });

    it('fails, without unlinking or retrying, when IDX finds several app users (409)', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockRejectedValue(
        new IdxRequestError('IDX returned 409', 'exchangeIdentifier', {
          statusCode: 409,
          idxErrorCode: 'MULTIPLE_LINKED_IDENTIFIERS',
        }),
      );

      await expect(links.unlink('service2', '321')).rejects.toMatchObject({
        statusCode: 409,
        idxErrorCode: 'MULTIPLE_LINKED_IDENTIFIERS',
      });
      expect(client.exchangeIdentifier).toHaveBeenCalledTimes(1);
      expect(client.unlinkIdentifier).not.toHaveBeenCalled();
    });

    it('removes app → udp when deleting the app user', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue(URN);

      await links.unlink('app', '123');

      expect(client.exchangeIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: '123',
        linkedService: 'udp',
      });
      expect(client.unlinkIdentifier).toHaveBeenCalledWith({
        service: 'app',
        serviceId: '123',
        linkedService: 'udp',
      });
    });

    it.each(['app', 'service2'])(
      '404s, without unlinking, when %s has no record',
      async (service) => {
        const { client, links } = setup();

        await expect(links.unlink(service, 'unknown')).rejects.toBeInstanceOf(
          IdentityRecordNotFoundError,
        );
        expect(client.unlinkIdentifier).not.toHaveBeenCalled();
      },
    );

    it('404s for a reserved service without asking IDX', async () => {
      const { client, links } = setup();

      await expect(links.unlink('udp', URN)).rejects.toBeInstanceOf(
        IdentityRecordNotFoundError,
      );
      expect(client.exchangeIdentifier).not.toHaveBeenCalled();
    });

    it('retries a transient unlink failure', async () => {
      const { client, links } = setup();
      client.exchangeIdentifier.mockResolvedValue('123');
      client.unlinkIdentifier
        .mockRejectedValueOnce(unavailable())
        .mockResolvedValue(undefined);

      await links.unlink('service2', '321');

      expect(client.unlinkIdentifier).toHaveBeenCalledTimes(2);
    });
  });
});

describe('lazyIdxIdentityLinks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws on first use when the IDX env vars are missing', () => {
    vi.stubEnv('IDX_CONFIG_SECRET_ARN', '');
    vi.stubEnv('IDX_PRINCIPAL_NAME', '');
    const getLinks = lazyIdxIdentityLinks({ logger: logger() as never });

    expect(() => getLinks()).toThrow(MissingEnvironmentVariablesError);
  });

  it('builds once and reuses the instance', () => {
    vi.stubEnv('IDX_CONFIG_SECRET_ARN', 'arn:idx-config'); // pragma: allowlist secret
    vi.stubEnv('IDX_PRINCIPAL_NAME', 'link');
    const getLinks = lazyIdxIdentityLinks({ logger: logger() as never });

    expect(getLinks()).toBe(getLinks());
  });
});
