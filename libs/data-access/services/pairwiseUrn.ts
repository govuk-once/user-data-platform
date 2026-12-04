import crypto from 'node:crypto';
import { getSecret } from '@aws-lambda-powertools/parameters/secrets';
import z from 'zod';
import { Logger, PairwiseUrnError } from '@libs/utils';
import { aessiv } from '@noble/ciphers/aes.js';

/**
 * Deterministic, reversible pairwise identifiers: `urn:{sectorRef}:{token}`.
 *
 * The token is AES-256-SIV (RFC 5297, via @noble/ciphers `aessiv`; not
 * `gcmsiv`, which is a different algorithm) over a JSON payload carrying the
 * udpId, with the sectorRef bound as associated data. SIV is deterministic, so the same
 * inputs always give the same URN, and the holder of the key can decrypt it
 * back to the udpId without a lookup table.
 */

const HKDF_INFO = 'udp-pairwise-urn-v1';
/** AES-256-SIV: 32 bytes for S2V plus 32 for CTR. */
const SIV_KEY_BYTES = 64;

/** sectorRef sits between colons in the URN, so it must not contain one. */
const SECTOR_REF = /^[A-Za-z0-9._~-]+$/;

export interface PairwiseUrnSecrets {
  encryptionSecret: string;
  pairwiseBase: string;
  constantSalt: string;
  ogdSectorId: string;
  sectorRef: string;
}

export interface PairwiseTokenPayload {
  udpId: string;
  pairwiseBase: string;
  constantSalt: string;
  ogdSectorId: string;
}

export const pairwiseUrnSecretsSchema = z.object({
  encryptionSecret: z.string().min(32),
  pairwiseBase: z.string().min(1),
  constantSalt: z.string().min(1),
  ogdSectorId: z.string().min(1),
  sectorRef: z.string().regex(SECTOR_REF),
});

const payloadSchema = z.object({
  udpId: z.string().min(1),
  pairwiseBase: z.string(),
  constantSalt: z.string(),
  ogdSectorId: z.string(),
});

const deriveSivKey = (secret: string, salt: string): Buffer =>
  Buffer.from(
    crypto.hkdfSync('sha256', secret, salt, HKDF_INFO, SIV_KEY_BYTES),
  );

export function buildDeterministicPairwiseUrn(
  udpId: string,
  secrets: PairwiseUrnSecrets,
): string {
  const {
    encryptionSecret,
    pairwiseBase,
    constantSalt,
    ogdSectorId,
    sectorRef,
  } = secrets;
  if (!SECTOR_REF.test(sectorRef)) {
    throw new PairwiseUrnError('sectorRef is not URN-safe');
  }

  // Fixed key order, so the JSON (and so the URN) is the same every time.
  const payload: PairwiseTokenPayload = {
    udpId,
    pairwiseBase,
    constantSalt,
    ogdSectorId,
  };

  const ciphertext = aessiv(
    deriveSivKey(encryptionSecret, constantSalt),
    Buffer.from(sectorRef, 'utf8'),
  ).encrypt(Buffer.from(JSON.stringify(payload), 'utf8'));
  const token = Buffer.from(ciphertext).toString('base64url');

  return `urn:${sectorRef}:${token}`;
}

export function decryptDeterministicPairwiseUrn(
  urn: string,
  secrets: Pick<PairwiseUrnSecrets, 'encryptionSecret' | 'constantSalt'>,
): PairwiseTokenPayload & { sectorRef: string } {
  const parts = urn.split(':');
  if (parts.length !== 3 || parts[0] !== 'urn' || !parts[1] || !parts[2]) {
    throw new PairwiseUrnError('Invalid URN format');
  }
  const [, sectorRef, token] = parts;

  let decrypted: Buffer;
  try {
    decrypted = Buffer.from(
      aessiv(
        deriveSivKey(secrets.encryptionSecret, secrets.constantSalt),
        Buffer.from(sectorRef, 'utf8'),
      ).decrypt(Buffer.from(token, 'base64url')),
    );
  } catch {
    throw new PairwiseUrnError('Failed to decrypt pairwise URN');
  }

  const parsed = payloadSchema.safeParse(
    JSON.parse(decrypted.toString('utf8')),
  );
  if (!parsed.success) {
    throw new PairwiseUrnError('Pairwise URN payload is invalid');
  }

  return { ...parsed.data, sectorRef };
}

const DEFAULT_MAX_AGE_SECONDS = 300;

/**
 * Reads the URN secrets from Secrets Manager (cached by Powertools). An
 * invalid secret is logged by field path only, never by value.
 */
export async function loadPairwiseUrnSecrets(
  secretId: string,
  options: { logger?: Logger; maxAgeSeconds?: number } = {},
): Promise<PairwiseUrnSecrets> {
  let raw: unknown;
  try {
    raw = await getSecret(secretId, {
      transform: 'json',
      maxAge: options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS,
    });
  } catch (error) {
    // The secret id is a name, not a value: safe to log.
    options.logger?.error('Could not read pairwise URN secret', {
      secretId,
      errorName: (error as Error)?.name,
    });
    throw error;
  }

  const parsed = pairwiseUrnSecretsSchema.safeParse(raw);
  if (!parsed.success) {
    options.logger?.error('Pairwise URN secret is invalid', {
      issues: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || '(root)'}: ${issue.code}`,
      ),
    });
    throw new PairwiseUrnError('Pairwise URN secret is missing or invalid');
  }

  return parsed.data;
}
