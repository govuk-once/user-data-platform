import { Sha256 } from '@aws-crypto/sha256-js';
import { getSecret } from '@aws-lambda-powertools/parameters/secrets';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';
import type {
  AwsCredentialIdentity,
  AwsCredentialIdentityProvider,
} from '@smithy/types';
import z from 'zod';
import { IdxRequestError, Logger } from '@libs/utils';

/**
 * Contents of the consumer config secret that the identifier-exchange (IDX)
 * stack shares with each consumer: one secret for all of its principals.
 */
const idxConsumerConfigSchema = z.object({
  region: z.string().min(1),
  apiUrl: z.url(),
  externalId: z.string().min(1),
  apiAccountId: z.string().optional(),
  principals: z.record(z.string(), z.object({ roleArn: z.string().min(1) })),
});

/** The consumer config resolved for this client's principal. */
export interface IdxConsumerConfig {
  region: string;
  apiUrl: string;
  externalId: string;
  roleArn: string;
}

export interface LinkIdentifierInput {
  service: string;
  serviceId: string;
  linkedService: string;
  linkedServiceId: string;
  /** Stored encrypted by IDX against the link, one row per key. */
  attributes?: Record<string, string>;
}

export interface LinkIdentifierResult {
  created: boolean;
}

export interface ExchangeIdentifierInput {
  service: string;
  serviceId: string;
  linkedService: string;
}

export interface UnlinkIdentifierInput {
  service: string;
  serviceId: string;
  linkedService: string;
  /** Omitted: every link from serviceId to linkedService is removed. */
  linkedServiceId?: string;
}

/**
 * IDX's exchangeIdentifier 200 body (only the fields used here). The links
 * come newest first, and exchangedId is the identifier on the linkedService
 * side, whichever side of the link that is.
 */
const exchangeResponseSchema = z.object({
  linkedIdentifiers: z
    .array(z.object({ exchangedId: z.string().min(1) }))
    .min(1),
});

export interface IdxClientOptions {
  /** ARN of the IDX consumer config secret (shared cross-account by IDX). */
  configSecretArn: string;
  /** This caller's principal name in IDX; selects its role from the secret. */
  principalName: string;
  logger?: Logger;
  /** Per-request timeout for calls to IDX. */
  timeoutMs?: number;
  /** How long the consumer config secret is cached, in seconds. */
  configMaxAgeSeconds?: number;
  /** Session name used when assuming the IDX consumer role. */
  roleSessionName?: string;
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CONFIG_MAX_AGE_SECONDS = 300;
const CREDENTIAL_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/**
 * Client for the identifier-exchange (IDX) private API.
 *
 * IDX uses IAM auth. Following its consumer model, the client reads the
 * consumer config secret, assumes its principal's role from it (with the
 * ExternalId) and SigV4-signs each request for `execute-api`.
 */
export class IdxClient {
  private credentials?: {
    roleArn: string;
    provider: AwsCredentialIdentityProvider;
    current?: AwsCredentialIdentity;
  };

  constructor(private readonly options: IdxClientOptions) {}

  public async linkIdentifier(
    input: LinkIdentifierInput,
  ): Promise<LinkIdentifierResult> {
    const response = await this.send('linkIdentifier', 'PUT', 'link', input);

    return { created: response.status === 201 };
  }

  /**
   * Removes links from `serviceId` in `service` to `linkedService`. IDX's
   * unlink is idempotent: it succeeds whether or not a link matched.
   */
  public async unlinkIdentifier(input: UnlinkIdentifierInput): Promise<void> {
    const path = ['unlink', input.service, input.serviceId, input.linkedService]
      .map(encodeURIComponent)
      .join('/');
    await this.send(
      'unlinkIdentifier',
      'DELETE',
      path,
      undefined,
      [200],
      input.linkedServiceId === undefined
        ? undefined
        : { linkedServiceId: input.linkedServiceId },
    );
  }

  /**
   * The identifier `serviceId` in `service` is linked to in `linkedService`
   * (the newest link, when there are several), or undefined when IDX has no
   * such link (404). Any other failure throws.
   */
  public async exchangeIdentifier(
    input: ExchangeIdentifierInput,
  ): Promise<string | undefined> {
    return (await this.exchangeIdentifiers(input))[0];
  }

  /**
   * Every distinct identifier `serviceId` in `service` is linked to in
   * `linkedService`, newest link first; empty when IDX has none (404). Any
   * other failure throws.
   */
  public async exchangeIdentifiers(
    input: ExchangeIdentifierInput,
  ): Promise<string[]> {
    const path = [
      'exchange',
      input.service,
      input.serviceId,
      input.linkedService,
    ]
      .map(encodeURIComponent)
      .join('/');
    const response = await this.send(
      'exchangeIdentifier',
      'GET',
      path,
      undefined,
      [200, 404],
    );
    if (response.status === 404) return [];

    const parsed = exchangeResponseSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    if (!parsed.success) {
      this.options.logger?.error('IDX exchange response is invalid');
      throw new IdxRequestError(
        'IDX exchangeIdentifier returned an invalid body',
        'exchangeIdentifier',
        { statusCode: response.status },
      );
    }
    return [
      ...new Set(parsed.data.linkedIdentifiers.map((link) => link.exchangedId)),
    ];
  }

  private async send(
    operation: string,
    method: string,
    path: string,
    body: unknown,
    okStatuses: number[] = [200, 201],
    query?: Record<string, string>,
  ): Promise<Response> {
    const config = await this.loadConfig();

    // apiUrl ends in the stage (`.../v1/`), so the path must be relative
    // (no leading slash) or URL resolution drops the stage.
    const url = new URL(path, config.apiUrl);
    // Percent-encoded as SigV4 does (URLSearchParams would send a space as
    // `+`, which signs differently).
    url.search = Object.entries(query ?? {})
      .map(
        ([key, value]) =>
          `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
      )
      .join('&');
    const payload = body === undefined ? undefined : JSON.stringify(body);

    const signer = new SignatureV4({
      service: 'execute-api',
      region: config.region,
      sha256: Sha256,
      credentials: () => this.getCredentials(config),
    });

    const signed = await signer.sign(
      new HttpRequest({
        method,
        protocol: url.protocol,
        hostname: url.hostname,
        path: url.pathname,
        // Signed too: SigV4 covers the query string.
        ...(query && { query }),
        headers: {
          host: url.hostname,
          ...(payload !== undefined && { 'content-type': 'application/json' }),
        },
        ...(payload !== undefined && { body: payload }),
      }),
    );

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: signed.headers,
        body: payload,
        signal: AbortSignal.timeout(
          this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ),
      });
    } catch (error) {
      this.options.logger?.error('IDX request failed', {
        operation,
        error,
      });
      throw new IdxRequestError(
        `IDX ${operation} request failed: ${(error as Error).name}`,
        operation,
      );
    }

    if (okStatuses.includes(response.status)) {
      return response;
    }

    const errorBody = await this.readErrorBody(response);
    this.options.logger?.error('IDX returned an error response', {
      operation,
      statusCode: response.status,
      idxErrorCode: errorBody.code,
      idxRequestId: errorBody.requestId,
    });

    throw new IdxRequestError(
      `IDX ${operation} returned status ${response.status}`,
      operation,
      {
        statusCode: response.status,
        idxErrorCode: errorBody.code,
        idxRequestId: errorBody.requestId,
      },
    );
  }

  private async loadConfig(): Promise<IdxConsumerConfig> {
    const raw = await getSecret(this.options.configSecretArn, {
      transform: 'json',
      maxAge:
        this.options.configMaxAgeSeconds ?? DEFAULT_CONFIG_MAX_AGE_SECONDS,
    });

    const parsed = idxConsumerConfigSchema.safeParse(raw);
    if (!parsed.success) {
      // Paths and messages only: never log the secret's values.
      this.options.logger?.error('IDX consumer config secret is invalid', {
        issues: parsed.error.issues.map(
          (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        ),
      });
      throw new IdxRequestError(
        'IDX consumer config secret is missing or invalid',
        'loadConfig',
      );
    }

    const { region, apiUrl, externalId, principals } = parsed.data;
    const principal = principals[this.options.principalName];
    if (!principal) {
      this.options.logger?.error('IDX config has no entry for this principal', {
        principalName: this.options.principalName,
        principals: Object.keys(principals),
      });
      throw new IdxRequestError(
        `IDX config has no principal ${this.options.principalName}`,
        'loadConfig',
      );
    }

    return { region, apiUrl, externalId, roleArn: principal.roleArn };
  }

  /**
   * Assumed-role credentials are cached per container and refreshed shortly
   * before they expire, so STS is not called on every request.
   */
  private async getCredentials(
    config: IdxConsumerConfig,
  ): Promise<AwsCredentialIdentity> {
    if (this.credentials?.roleArn !== config.roleArn) {
      this.credentials = {
        roleArn: config.roleArn,
        provider: fromTemporaryCredentials({
          params: {
            RoleArn: config.roleArn,
            ExternalId: config.externalId,
            RoleSessionName: this.options.roleSessionName ?? 'udp-idx-client',
          },
          clientConfig: { region: config.region },
        }),
      };
    }

    const { current } = this.credentials;
    const stillValid =
      current &&
      (!current.expiration ||
        current.expiration.getTime() - Date.now() >
          CREDENTIAL_REFRESH_WINDOW_MS);

    if (!stillValid) {
      this.credentials.current = await this.credentials.provider();
    }

    return this.credentials.current as AwsCredentialIdentity;
  }

  private async readErrorBody(
    response: Response,
  ): Promise<{ code?: string; requestId?: string }> {
    try {
      const body = (await response.json()) as {
        code?: unknown;
        requestId?: unknown;
      };
      return {
        code: typeof body.code === 'string' ? body.code : undefined,
        requestId:
          typeof body.requestId === 'string' ? body.requestId : undefined,
      };
    } catch {
      return {};
    }
  }
}
