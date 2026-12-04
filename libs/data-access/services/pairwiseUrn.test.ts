import { aessiv } from '@noble/ciphers/aes.js';
import {
  buildDeterministicPairwiseUrn,
  decryptDeterministicPairwiseUrn,
  loadPairwiseUrnSecrets,
  PairwiseUrnSecrets,
} from './pairwiseUrn';

const { mockGetSecret } = vi.hoisted(() => ({ mockGetSecret: vi.fn() }));

vi.mock('@aws-lambda-powertools/parameters/secrets', () => ({
  getSecret: mockGetSecret,
}));

const UDP_ID = '3f0c8b8e-8d55-4b8f-9f5e-2a7d0c1b6e01';

const secrets: PairwiseUrnSecrets = {
  encryptionSecret: 'k'.repeat(48),
  pairwiseBase: 'pairwise-base',
  constantSalt: 'constant-salt',
  ogdSectorId: 'ogd-sector-1',
  sectorRef: 'udp.gov.uk',
};

const hex = (value: string) => Buffer.from(value.replace(/\s+/g, ''), 'hex');

/**
 * Pins @noble/ciphers `aessiv` to RFC 5297. If an upgrade (or a swap to
 * `gcmsiv`, a different algorithm) changed the output, every URN would
 * change and existing ones would stop decrypting.
 */
describe('aessiv (RFC 5297)', () => {
  it('matches the deterministic test vector (A.1)', () => {
    const key = hex(`fffefdfc fbfaf9f8 f7f6f5f4 f3f2f1f0
                     f0f1f2f3 f4f5f6f7 f8f9fafb fcfdfeff`);
    const ad = hex(`10111213 14151617 18191a1b 1c1d1e1f
                    20212223 24252627`);
    const plaintext = hex('11223344 55667788 99aabbcc ddee');
    const expected = hex(`85632d07 c6e8f37f 950acd32 0a2ecc93
                          40c02b96 90c4dc04 daef7f6a fe5c`);

    expect(Buffer.from(aessiv(key, ad).encrypt(plaintext))).toEqual(expected);
    expect(Buffer.from(aessiv(key, ad).decrypt(expected))).toEqual(plaintext);
  });

  it('matches the nonce-based test vector (A.2)', () => {
    const key = hex(`7f7e7d7c 7b7a7978 77767574 73727170
                     40414243 44454647 48494a4b 4c4d4e4f`);
    const ad1 = hex(`00112233 44556677 8899aabb ccddeeff
                     deaddada deaddada ffeeddcc bbaa9988
                     77665544 33221100`);
    const ad2 = hex('10203040 50607080 90a0');
    const nonce = hex('09f91102 9d74e35b d84156c5 635688c0');
    const plaintext = hex(`74686973 20697320 736f6d65 20706c61
                           696e7465 78742074 6f20656e 63727970
                           74207573 696e6720 5349562d 414553`);
    const expected = hex(`7bdb6e3b 432667eb 06f4d14b ff2fbd0f
                          cb900f2f ddbe4043 26601965 c889bf17
                          dba77ceb 094fa663 b7a3f748 ba8af829
                          ea64ad54 4a272e9c 485b62a3 fd5c0d`);

    expect(
      Buffer.from(aessiv(key, ad1, ad2, nonce).encrypt(plaintext)),
    ).toEqual(expected);
  });
});

describe('pairwise URN', () => {
  it('produces the pinned URN for known inputs', () => {
    // Computed with an independent RFC 5297 implementation. If this changes,
    // URNs already sent to IDX would no longer match or decrypt.
    expect(buildDeterministicPairwiseUrn(UDP_ID, secrets)).toBe(
      'urn:udp.gov.uk:--FDNu-TdTsLB1zTcIMd7lGcNGxHlTwHuW_k8KPRB2FfdHGjBOtg19U7NM1zaRK-8iLaFqZh7wlXJQkpMLH0C94LbJqX3qdLU0TRrKHl4LEaWyK2G4f1cX1_7e2kDRDQoNwIpM94tDJ0WkVxOUxQhwAnvqAgM_tBpGue5H7__UAD_yEdzmDUUD8yEGqbic46LftHHuJ7e1awwxw',
    );
  });

  it('builds an edge-safe urn:{sectorRef}:{token}', () => {
    const urn = buildDeterministicPairwiseUrn(UDP_ID, secrets);

    expect(urn).toMatch(/^urn:udp\.gov\.uk:[A-Za-z0-9_-]+$/);
  });

  it('is deterministic for the same inputs', () => {
    expect(buildDeterministicPairwiseUrn(UDP_ID, secrets)).toBe(
      buildDeterministicPairwiseUrn(UDP_ID, secrets),
    );
  });

  it.each([
    ['udpId', () => buildDeterministicPairwiseUrn('other-udp-id', secrets)],
    [
      'sectorRef',
      () =>
        buildDeterministicPairwiseUrn(UDP_ID, {
          ...secrets,
          sectorRef: 'other',
        }),
    ],
    [
      'encryptionSecret',
      () =>
        buildDeterministicPairwiseUrn(UDP_ID, {
          ...secrets,
          encryptionSecret: 'j'.repeat(48),
        }),
    ],
    [
      'ogdSectorId',
      () =>
        buildDeterministicPairwiseUrn(UDP_ID, {
          ...secrets,
          ogdSectorId: 'ogd-sector-2',
        }),
    ],
  ])('changes when %s changes', (_, build) => {
    const token = (urn: string) => urn.split(':')[2];
    expect(token(build())).not.toBe(
      token(buildDeterministicPairwiseUrn(UDP_ID, secrets)),
    );
  });

  it('decrypts back to the udpId and payload', () => {
    const urn = buildDeterministicPairwiseUrn(UDP_ID, secrets);

    expect(decryptDeterministicPairwiseUrn(urn, secrets)).toEqual({
      udpId: UDP_ID,
      pairwiseBase: 'pairwise-base',
      constantSalt: 'constant-salt',
      ogdSectorId: 'ogd-sector-1',
      sectorRef: 'udp.gov.uk',
    });
  });

  it('refuses a URN whose sectorRef was swapped (bound as associated data)', () => {
    const [, , token] = buildDeterministicPairwiseUrn(UDP_ID, secrets).split(
      ':',
    );

    expect(() =>
      decryptDeterministicPairwiseUrn(`urn:other:${token}`, secrets),
    ).toThrow('Failed to decrypt pairwise URN');
  });

  it('refuses the wrong secret or salt', () => {
    const urn = buildDeterministicPairwiseUrn(UDP_ID, secrets);

    expect(() =>
      decryptDeterministicPairwiseUrn(urn, {
        ...secrets,
        encryptionSecret: 'j'.repeat(48),
      }),
    ).toThrow('Failed to decrypt pairwise URN');
    expect(() =>
      decryptDeterministicPairwiseUrn(urn, { ...secrets, constantSalt: 'x' }),
    ).toThrow('Failed to decrypt pairwise URN');
  });

  it.each(['not-a-urn', 'urn:only-two', 'urn::token', 'urn:a:b:c', 'x:a:b'])(
    'rejects malformed URN %s',
    (urn) => {
      expect(() => decryptDeterministicPairwiseUrn(urn, secrets)).toThrow(
        'Invalid URN format',
      );
    },
  );

  it('refuses a sectorRef that would break the URN format', () => {
    expect(() =>
      buildDeterministicPairwiseUrn(UDP_ID, { ...secrets, sectorRef: 'a:b' }),
    ).toThrow('sectorRef is not URN-safe');
  });
});

describe('loadPairwiseUrnSecrets', () => {
  beforeEach(() => mockGetSecret.mockReset());

  it('returns the parsed secret', async () => {
    mockGetSecret.mockResolvedValue(secrets);

    await expect(loadPairwiseUrnSecrets('arn:secret')).resolves.toEqual(
      secrets,
    );
    expect(mockGetSecret).toHaveBeenCalledWith('arn:secret', {
      transform: 'json',
      maxAge: 300,
    });
  });

  it('logs field paths, never values, for an invalid secret', async () => {
    const logger = { error: vi.fn() };
    mockGetSecret.mockResolvedValue({
      ...secrets, // pragma: allowlist secret
      encryptionSecret: 'too-short-secret-value', // pragma: allowlist secret
      sectorRef: undefined,
    });

    await expect(
      loadPairwiseUrnSecrets('arn:secret', { logger: logger as never }),
    ).rejects.toThrow('Pairwise URN secret is missing or invalid');

    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain('encryptionSecret');
    expect(logged).toContain('sectorRef');
    expect(logged).not.toContain('too-short-secret-value');
    expect(logged).not.toContain('pairwise-base');
  });

  it('logs which secret it could not read, and rethrows', async () => {
    const logger = { error: vi.fn() };
    const error = Object.assign(
      new Error("Secrets Manager can't find the specified secret."),
      { name: 'ResourceNotFoundException' },
    );
    mockGetSecret.mockRejectedValue(error);

    await expect(
      loadPairwiseUrnSecrets('/development/udp/pairwise-urn', {
        logger: logger as never,
      }),
    ).rejects.toBe(error);
    expect(logger.error).toHaveBeenCalledWith(
      'Could not read pairwise URN secret',
      {
        secretId: '/development/udp/pairwise-urn',
        errorName: 'ResourceNotFoundException',
      },
    );
  });
});
