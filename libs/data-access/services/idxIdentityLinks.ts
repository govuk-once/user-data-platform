import type {
  Logger} from '@libs/utils';
import {
  IdentityLinkingInvalidIdentitesError,
  IdentityRecordNotFoundError,
  MissingEnvironmentVariablesError,
  UDP_ERROR_TYPES,
  withRetry,
  ZodValidationError,
} from '@libs/utils';
import type { IdentityInput } from '../types/Entity';
import { IdxClient } from './IdxClient';

const APP = 'app';
const UDP = 'udp';

/**
 * Service names a caller may never name on the IDX path. `udp` links hold the
 * pairwise URNs the data routes resolve to, so a caller-made `udp` link would
 * point a user at someone else's data; `idx` rows are IDX's own anchors.
 */
const RESERVED_SERVICES = new Set([UDP, 'idx']);

export type IdxIdentityClient = Pick<
  IdxClient,
  'linkIdentifier' | 'unlinkIdentifier' | 'exchangeIdentifier'
>;

/** What the identity routes return for a record: no udpId, no keys. */
export interface IdxIdentityRecord {
  serviceName: string;
  serviceId: string;
}

export interface IdxIdentityLinks {
  /** createIdentity: link a service's user to an existing app user. */
  link(input: IdentityInput): Promise<void>;
  /** readIdentity: the record, if the user resolves to a udpId. */
  read(serviceName: string, serviceId: string): Promise<IdxIdentityRecord>;
  /** exchangeIdentity: the same user's identifier in another service. */
  exchange(
    serviceName: string,
    serviceId: string,
    requiredService: string,
  ): Promise<IdxIdentityRecord>;
  /** deleteIdentity: remove the user's identity record. */
  unlink(serviceName: string, serviceId: string): Promise<void>;
}

const notFound = (serviceName: string, serviceId: string) =>
  new IdentityRecordNotFoundError(
    `Identity not found with service: ${serviceName} and id: ${serviceId}`,
    UDP_ERROR_TYPES.IDENTITY_NOT_FOUND,
    serviceName,
    serviceId,
  );

/**
 * The identity routes on IDX. In IDX a user is a group anchored on their app
 * id: createUser links `app → udp` (the pairwise URN), and every other
 * service is linked from the app id (`app → service`), which is what puts it
 * in the group. So:
 *
 * - a record exists when its id resolves to a udp identifier;
 * - deleting the app record unlinks `app → udp`; deleting any other record
 *   unlinks `app → service` for the app user it is linked from.
 *
 * IDX resolves an exchange to one identifier, or answers 409 if there are
 * several; that surfaces as an IdxRequestError (500), not retried.
 *
 * Every IDX call is retried on transient failure; link and unlink are
 * idempotent in IDX, so a retry is safe. Service names are lower-cased, as
 * the data routes' lookup does.
 */
export function createIdxIdentityLinks(options: {
  client: IdxIdentityClient;
  logger: Logger;
}): IdxIdentityLinks {
  const { client, logger } = options;
  const retry = { logger };

  const exchange = (service: string, serviceId: string, linkedService: string) =>
    withRetry(
      'idx.exchangeIdentifier',
      () => client.exchangeIdentifier({ service, serviceId, linkedService }),
      retry,
    );

  return {
    async link(input) {
      const service = input.serviceName.toLowerCase();
      if (input.appId === input.serviceId) {
        throw new IdentityLinkingInvalidIdentitesError(
          'The provided AppId and ServiceId for linking should not be the same value',
          UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR,
          input.appId,
          input.serviceId,
        );
      }
      if (RESERVED_SERVICES.has(service) || service === APP) {
        throw new ZodValidationError(
          `serviceName cannot be ${service}`,
          UDP_ERROR_TYPES.BAD_REQUEST,
          ['serviceName'],
        );
      }

      // Linking from an unknown app id would make IDX mint a new user.
      if ((await exchange(APP, input.appId, UDP)) === undefined) {
        throw notFound(APP, input.appId);
      }

      await withRetry(
        'idx.linkIdentifier',
        () =>
          client.linkIdentifier({
            service: APP,
            serviceId: input.appId,
            linkedService: service,
            linkedServiceId: input.serviceId,
            // Kept with the link; IDX does not expire links (see the docs).
            ...(input.expiresAt !== undefined && {
              attributes: { expiresAt: String(input.expiresAt) },
            }),
          }),
        retry,
      );
    },

    async read(serviceName, serviceId) {
      const service = serviceName.toLowerCase();
      if (
        RESERVED_SERVICES.has(service) ||
        (await exchange(service, serviceId, UDP)) === undefined
      ) {
        throw notFound(serviceName, serviceId);
      }
      return { serviceName: service, serviceId };
    },

    async exchange(serviceName, serviceId, requiredService) {
      const service = serviceName.toLowerCase();
      const required = requiredService.toLowerCase();
      const linkedId =
        RESERVED_SERVICES.has(service) || RESERVED_SERVICES.has(required)
          ? undefined
          : await exchange(service, serviceId, required);
      if (linkedId === undefined) {
        throw new IdentityRecordNotFoundError(
          `Linked identity not found for service ${requiredService}`,
          UDP_ERROR_TYPES.IDENTITY_NOT_FOUND,
          requiredService,
          serviceId,
        );
      }
      return { serviceName: required, serviceId: linkedId };
    },

    async unlink(serviceName, serviceId) {
      const service = serviceName.toLowerCase();
      if (RESERVED_SERVICES.has(service)) {
        throw notFound(serviceName, serviceId);
      }

      if (service === APP) {
        if ((await exchange(APP, serviceId, UDP)) === undefined) {
          throw notFound(serviceName, serviceId);
        }
        await withRetry(
          'idx.unlinkIdentifier',
          () =>
            client.unlinkIdentifier({
              service: APP,
              serviceId,
              linkedService: UDP,
            }),
          retry,
        );
        return;
      }

      const appId = await exchange(service, serviceId, APP);
      if (appId === undefined) {
        throw notFound(serviceName, serviceId);
      }
      await withRetry(
        'idx.unlinkIdentifier',
        () =>
          client.unlinkIdentifier({
            service: APP,
            serviceId: appId,
            linkedService: service,
            linkedServiceId: serviceId,
          }),
        retry,
      );
    },
  };
}

/**
 * The IDX identity operations for a route, built from the environment on
 * first use (so a route with the flag off never needs IDX configured) and
 * kept for the container's lifetime.
 *
 * Env: IDX_CONFIG_SECRET_ARN, IDX_PRINCIPAL_NAME.
 */
export function lazyIdxIdentityLinks(options: {
  logger: Logger;
  roleSessionName?: string;
}): () => IdxIdentityLinks {
  let links: IdxIdentityLinks | undefined;

  return () => {
    if (!links) {
      const names = ['IDX_CONFIG_SECRET_ARN', 'IDX_PRINCIPAL_NAME'] as const;
      const missing = names.filter((name) => !process.env[name]);
      if (missing.length) {
        throw new MissingEnvironmentVariablesError(
          `IDX is enabled but ${missing.join(', ')} not set`,
          UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR,
          missing,
        );
      }
      links = createIdxIdentityLinks({
        client: new IdxClient({
          configSecretArn: process.env.IDX_CONFIG_SECRET_ARN as string,
          principalName: process.env.IDX_PRINCIPAL_NAME as string,
          logger: options.logger,
          roleSessionName: options.roleSessionName,
        }),
        logger: options.logger,
      });
    }
    return links;
  };
}
