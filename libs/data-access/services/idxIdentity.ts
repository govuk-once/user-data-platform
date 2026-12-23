import type {
  Logger} from '@libs/utils';
import {
  IdentityRecordNotFoundError,
  isFeatureEnabled,
  MissingEnvironmentVariablesError,
  PairwiseUrnError,
  UDP_ERROR_TYPES,
  withRetry,
} from '@libs/utils';
import type { IdentityRecordEntity } from '../types/Entity';
import { IdxClient } from './IdxClient';
import { decryptDeterministicPairwiseUrn, loadPairwiseUrnSecrets } from './pairwiseUrn';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IdxIdentityResolverOptions {
  configSecretArn: string;
  principalName: string;
  /** Secrets Manager id of the pairwise URN secret. */
  urnSecretId: string;
  logger: Logger;
  roleSessionName?: string;
  /** How long a resolved udpId is reused in this container. 0 = no cache. */
  cacheTtlSeconds?: number;
  /** Most entries kept; the oldest is dropped first. */
  cacheMaxEntries?: number;
}

export type ResolveIdentity = (
  serviceName: string,
  serviceId: string,
) => Promise<IdentityRecordEntity>;

const DEFAULT_CACHE_MAX_ENTRIES = 1000;

/**
 * Returns a function that resolves a service's user to their udpId through
 * IDX: GET /exchange/{service}/{serviceId}/udp, then decrypt the pairwise
 * URN that comes back. It yields the same identity record shape as the
 * DynamoDB lookup, so the data service is unchanged.
 *
 * - No link in IDX: IdentityRecordNotFoundError (404), as before.
 * - URN that fails to decrypt or does not match this environment's sector
 *   config: PairwiseUrnError (500).
 * - IDX failures: retried when transient, then IdxRequestError (500).
 *
 * With cacheTtlSeconds > 0, resolved udpIds are kept in a bounded in-memory
 * map for that long. Each container has its own, so after an unlink a
 * container can keep serving the old mapping until its entry expires.
 */
export function createIdxIdentityResolver(options: IdxIdentityResolverOptions): ResolveIdentity {
  const { logger, urnSecretId } = options;
  const ttlMs = (options.cacheTtlSeconds ?? 0) * 1000;
  const maxEntries = options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
  const cache = new Map<string, { udpId: string; expiresAt: number }>();

  const client = new IdxClient({
    configSecretArn: options.configSecretArn,
    principalName: options.principalName,
    logger,
    roleSessionName: options.roleSessionName,
  });

  const toUdpId = async (exchangedId: string): Promise<string> => {
    if (!exchangedId.startsWith('urn:')) {
      // A link made with a bare udpId, before URNs were introduced.
      if (UUID.test(exchangedId)) return exchangedId;
      throw new PairwiseUrnError('IDX returned an unrecognised udp identifier');
    }

    const secrets = await withRetry(
      'secrets.pairwiseUrn',
      () => loadPairwiseUrnSecrets(urnSecretId, { logger }),
      { logger },
    );
    const payload = decryptDeterministicPairwiseUrn(exchangedId, secrets);

    // Decrypting proves the key; these prove the URN is for this sector.
    const mismatched = (
      ['sectorRef', 'ogdSectorId', 'pairwiseBase', 'constantSalt'] as const
    ).filter((field) => payload[field] !== secrets[field]);
    if (mismatched.length || !UUID.test(payload.udpId)) {
      logger.error('Pairwise URN from IDX does not match this environment', {
        mismatched,
        udpIdValid: UUID.test(payload.udpId),
      });
      throw new PairwiseUrnError('Pairwise URN from IDX failed validation');
    }
    return payload.udpId;
  };

  return async (serviceName, serviceId) => {
    // The DynamoDB lookup lower-cases the service name too.
    const service = serviceName.toLowerCase();
    const key = `${service}#${serviceId}`;
    const now = Date.now();

    let entry = ttlMs > 0 ? cache.get(key) : undefined;
    if (entry && entry.expiresAt <= now) {
      cache.delete(key);
      entry = undefined;
    }

    if (!entry) {
      const started = Date.now();
      const exchangedId = await withRetry(
        'idx.exchangeIdentifier',
        () =>
          client.exchangeIdentifier({
            service,
            serviceId,
            linkedService: 'udp',
          }),
        { logger },
      );
      logger.info('Resolved identity via IDX', {
        cacheHit: false,
        found: exchangedId !== undefined,
        // Includes any retries; for measuring the cost of the extra hop.
        durationMs: Date.now() - started,
      });
      if (exchangedId === undefined) {
        throw new IdentityRecordNotFoundError(
          `Identity not found with service: ${serviceName} and id: ${serviceId}`,
          UDP_ERROR_TYPES.IDENTITY_NOT_FOUND,
          serviceName,
          serviceId,
        );
      }

      entry = { udpId: await toUdpId(exchangedId), expiresAt: now + ttlMs };
      if (ttlMs > 0) {
        if (cache.size >= maxEntries) {
          cache.delete(cache.keys().next().value as string);
        }
        cache.set(key, entry);
      }
    } else {
      logger.info('Resolved identity via IDX', { cacheHit: true, found: true });
    }

    return {
      pk: key,
      sk: entry.udpId,
      serviceName: service,
      serviceId,
      udpId: entry.udpId,
    };
  };
}

/**
 * The identity lookup a data route uses: through IDX when `enableIdx` is on,
 * otherwise the DynamoDB identity table as before. The IDX resolver is built
 * from the environment on first use and kept for the container's lifetime.
 *
 * Env: IDX_CONFIG_SECRET_ARN, IDX_PRINCIPAL_NAME, PAIRWISE_URN_SECRET_ID, and
 * optionally IDX_EXCHANGE_CACHE_TTL_SECONDS (default 0, no cache).
 */
export function createIdentityLookup(options: {
  legacy: ResolveIdentity;
  logger: Logger;
  roleSessionName?: string;
}): ResolveIdentity {
  const { legacy, logger } = options;
  let viaIdx: ResolveIdentity | undefined;

  return async (serviceName, serviceId) => {
    if (!(await isFeatureEnabled('enableIdx', { logger }))) {
      return legacy(serviceName, serviceId);
    }

    if (!viaIdx) {
      const names = [
        'IDX_CONFIG_SECRET_ARN',
        'IDX_PRINCIPAL_NAME',
        'PAIRWISE_URN_SECRET_ID',
      ] as const;
      const missing = names.filter((name) => !process.env[name]);
      if (missing.length) {
        throw new MissingEnvironmentVariablesError(
          `IDX is enabled but ${missing.join(', ')} not set`,
          UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR,
          missing,
        );
      }
      const ttl = Number(process.env.IDX_EXCHANGE_CACHE_TTL_SECONDS ?? 0);
      viaIdx = createIdxIdentityResolver({
        configSecretArn: process.env.IDX_CONFIG_SECRET_ARN as string,
        principalName: process.env.IDX_PRINCIPAL_NAME as string,
        urnSecretId: process.env.PAIRWISE_URN_SECRET_ID as string,
        logger,
        roleSessionName: options.roleSessionName,
        cacheTtlSeconds: Number.isFinite(ttl) && ttl > 0 ? ttl : 0,
      });
    }
    return viaIdx(serviceName, serviceId);
  };
}
