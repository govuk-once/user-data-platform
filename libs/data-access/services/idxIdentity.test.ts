import {
  IdentityRecordNotFoundError,
  IdxRequestError,
  PairwiseUrnError,
} from '@libs/utils';
import {
  buildDeterministicPairwiseUrn,
  PairwiseUrnSecrets,
} from './pairwiseUrn';
import { createIdentityLookup, createIdxIdentityResolver } from './idxIdentity';

const { mockExchange, mockGetSecret, mockIsFeatureEnabled } = vi.hoisted(
  () => ({
    mockExchange: vi.fn(),
    mockGetSecret: vi.fn(),
    mockIsFeatureEnabled: vi.fn(),
  }),
);

vi.mock('./IdxClient', () => ({
  IdxClient: class {
    exchangeIdentifier = mockExchange;
  },
}));

vi.mock('@aws-lambda-powertools/parameters/secrets', () => ({
  getSecret: mockGetSecret,
}));

vi.mock('@libs/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@libs/utils')>()),
  isFeatureEnabled: mockIsFeatureEnabled,
}));

const UDP_ID = '3f0c8b8e-8d55-4b8f-9f5e-2a7d0c1b6e01';

const secrets: PairwiseUrnSecrets = {
  encryptionSecret: 'k'.repeat(48),
  pairwiseBase: 'pairwise-base',
  constantSalt: 'constant-salt',
  ogdSectorId: 'ogd-sector-1',
  sectorRef: 'udp.gov.uk',
};

const urnFor = (udpId: string, overrides: Partial<PairwiseUrnSecrets> = {}) =>
  buildDeterministicPairwiseUrn(udpId, { ...secrets, ...overrides });

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const resolver = (cacheTtlSeconds = 0, log = logger()) =>
  createIdxIdentityResolver({
    configSecretArn: 'arn:idx-config', // pragma: allowlist secret`
    principalName: 'get-data',
    urnSecretId: '/development/udp/pairwise-urn',
    logger: log as never,
    cacheTtlSeconds,
    cacheMaxEntries: 2,
  });

describe('createIdxIdentityResolver', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGetSecret.mockResolvedValue(secrets);
  });

  it('exchanges the identifier and decrypts the URN to the udpId', async () => {
    mockExchange.mockResolvedValue(urnFor(UDP_ID));

    await expect(resolver()('App', 'app-1')).resolves.toEqual({
      pk: 'app#app-1',
      sk: UDP_ID,
      serviceName: 'app',
      serviceId: 'app-1',
      udpId: UDP_ID,
    });
    expect(mockExchange).toHaveBeenCalledWith({
      service: 'app',
      serviceId: 'app-1',
      linkedService: 'udp',
    });
  });

  it('accepts a bare udpId from a link made before URNs', async () => {
    mockExchange.mockResolvedValue(UDP_ID);

    await expect(resolver()('app', 'app-1')).resolves.toMatchObject({
      udpId: UDP_ID,
    });
    expect(mockGetSecret).not.toHaveBeenCalled();
  });

  it('throws IdentityRecordNotFoundError (404) when IDX has no link', async () => {
    mockExchange.mockResolvedValue(undefined);

    const error = await resolver()('app', 'app-1').catch((e) => e);
    expect(error).toBeInstanceOf(IdentityRecordNotFoundError);
    expect(error.message).toBe(
      'Identity not found with service: app and id: app-1',
    );
  });

  it.each([
    ['an unrecognised identifier', 'not-a-urn-or-uuid'],
    [
      'a URN made with another key',
      urnFor(UDP_ID, { encryptionSecret: 'j'.repeat(48) }),
    ],
    ['a malformed URN', 'urn:udp.gov.uk'],
  ])('throws PairwiseUrnError for %s', async (_, exchangedId) => {
    mockExchange.mockResolvedValue(exchangedId);

    await expect(resolver()('app', 'app-1')).rejects.toBeInstanceOf(
      PairwiseUrnError,
    );
  });

  it.each([
    ['sectorRef', { sectorRef: 'other.gov.uk' }],
    ['ogdSectorId', { ogdSectorId: 'ogd-sector-2' }],
    ['pairwiseBase', { pairwiseBase: 'other-base' }],
  ])(
    'rejects a URN whose %s differs from this environment',
    async (field, overrides) => {
      mockExchange.mockResolvedValue(urnFor(UDP_ID, overrides));
      const log = logger();

      await expect(resolver(0, log)('app', 'app-1')).rejects.toThrow(
        'Pairwise URN from IDX failed validation',
      );
      expect(log.error).toHaveBeenCalledWith(
        'Pairwise URN from IDX does not match this environment',
        { mismatched: [field], udpIdValid: true },
      );
      expect(JSON.stringify(log.error.mock.calls)).not.toContain(UDP_ID);
    },
  );

  it('rejects a URN whose payload is not a UUID udpId', async () => {
    mockExchange.mockResolvedValue(urnFor('not-a-uuid'));

    await expect(resolver()('app', 'app-1')).rejects.toBeInstanceOf(
      PairwiseUrnError,
    );
  });

  it('retries a transient IDX failure', async () => {
    mockExchange
      .mockRejectedValueOnce(
        new IdxRequestError('down', 'exchangeIdentifier', { statusCode: 503 }),
      )
      .mockResolvedValue(urnFor(UDP_ID));

    await expect(resolver()('app', 'app-1')).resolves.toMatchObject({
      udpId: UDP_ID,
    });
    expect(mockExchange).toHaveBeenCalledTimes(2);
  });

  it('does not retry an IDX client error', async () => {
    const error = new IdxRequestError('conflict', 'exchangeIdentifier', {
      statusCode: 409,
    });
    mockExchange.mockRejectedValue(error);

    await expect(resolver()('app', 'app-1')).rejects.toBe(error);
    expect(mockExchange).toHaveBeenCalledTimes(1);
  });

  describe('cache', () => {
    it('calls IDX every time when the TTL is 0', async () => {
      mockExchange.mockResolvedValue(urnFor(UDP_ID));
      const resolve = resolver(0);

      await resolve('app', 'app-1');
      await resolve('app', 'app-1');

      expect(mockExchange).toHaveBeenCalledTimes(2);
    });

    it('reuses a resolved udpId within the TTL and logs the hit', async () => {
      mockExchange.mockResolvedValue(urnFor(UDP_ID));
      const log = logger();
      const resolve = resolver(60, log);

      await resolve('app', 'app-1');
      await expect(resolve('APP', 'app-1')).resolves.toMatchObject({
        udpId: UDP_ID,
      });

      expect(mockExchange).toHaveBeenCalledTimes(1);
      expect(log.info).toHaveBeenLastCalledWith('Resolved identity via IDX', {
        cacheHit: true,
        found: true,
      });
    });

    it('calls IDX again once the entry expires', async () => {
      vi.useFakeTimers();
      try {
        mockExchange.mockResolvedValue(urnFor(UDP_ID));
        const resolve = resolver(60);

        await resolve('app', 'app-1');
        vi.advanceTimersByTime(61_000);
        await resolve('app', 'app-1');

        expect(mockExchange).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never caches a not-found result', async () => {
      mockExchange
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue(urnFor(UDP_ID));
      const resolve = resolver(60);

      await expect(resolve('app', 'app-1')).rejects.toBeInstanceOf(
        IdentityRecordNotFoundError,
      );
      await expect(resolve('app', 'app-1')).resolves.toMatchObject({
        udpId: UDP_ID,
      });
    });

    it('drops the oldest entry when full', async () => {
      mockExchange.mockResolvedValue(urnFor(UDP_ID));
      const resolve = resolver(60); // cacheMaxEntries: 2

      await resolve('app', 'a');
      await resolve('app', 'b');
      await resolve('app', 'c'); // evicts 'a'
      await resolve('app', 'a');

      expect(mockExchange).toHaveBeenCalledTimes(4);
    });
  });
});

describe('createIdentityLookup', () => {
  const legacyIdentity = {
    pk: 'app#app-1',
    sk: 'legacy-udp-id',
    serviceName: 'app',
    serviceId: 'app-1',
    udpId: 'legacy-udp-id',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockGetSecret.mockResolvedValue(secrets);
    process.env['IDX_CONFIG_SECRET_ARN'] = 'arn:idx-config'; // pragma: allowlist secret`
    process.env['IDX_PRINCIPAL_NAME'] = 'get-data';
    process.env['PAIRWISE_URN_SECRET_ID'] = '/development/udp/pairwise-urn';
  });

  afterEach(() => {
    delete process.env['IDX_CONFIG_SECRET_ARN'];
    delete process.env['IDX_PRINCIPAL_NAME'];
    delete process.env['PAIRWISE_URN_SECRET_ID'];
  });

  it('uses the DynamoDB lookup when the flag is off', async () => {
    mockIsFeatureEnabled.mockResolvedValue(false);
    const legacy = vi.fn().mockResolvedValue(legacyIdentity);
    const lookup = createIdentityLookup({ legacy, logger: logger() as never });

    await expect(lookup('app', 'app-1')).resolves.toBe(legacyIdentity);
    expect(legacy).toHaveBeenCalledWith('app', 'app-1');
    expect(mockExchange).not.toHaveBeenCalled();
  });

  it('uses IDX, not DynamoDB, when the flag is on', async () => {
    mockIsFeatureEnabled.mockResolvedValue(true);
    mockExchange.mockResolvedValue(urnFor(UDP_ID));
    const legacy = vi.fn();
    const lookup = createIdentityLookup({ legacy, logger: logger() as never });

    await expect(lookup('app', 'app-1')).resolves.toMatchObject({
      udpId: UDP_ID,
    });
    expect(legacy).not.toHaveBeenCalled();
  });

  it('switches with the flag between calls', async () => {
    mockIsFeatureEnabled
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    mockExchange.mockResolvedValue(urnFor(UDP_ID));
    const legacy = vi.fn().mockResolvedValue(legacyIdentity);
    const lookup = createIdentityLookup({ legacy, logger: logger() as never });

    await expect(lookup('app', 'app-1')).resolves.toMatchObject({
      udpId: UDP_ID,
    });
    await expect(lookup('app', 'app-1')).resolves.toBe(legacyIdentity);
  });

  it('fails with a 500 error naming missing env vars when the flag is on', async () => {
    mockIsFeatureEnabled.mockResolvedValue(true);
    delete process.env['PAIRWISE_URN_SECRET_ID'];
    const lookup = createIdentityLookup({
      legacy: vi.fn(),
      logger: logger() as never,
    });

    await expect(lookup('app', 'app-1')).rejects.toThrow(
      'IDX is enabled but PAIRWISE_URN_SECRET_ID not set',
    );
  });
});
