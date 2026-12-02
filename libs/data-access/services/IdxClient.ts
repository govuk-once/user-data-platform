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
 * stack creates for each registered consumer principal.
 */
const idxConsumerConfigSchema = z.object({
  region: z.string().min(1),
  apiUrl: z.url(),
  consumerRoleArn: z.string().min(1),
  externalId: z.string().min(1),
  apiAccountId: z.string().optional(),
});

export type IdxConsumerConfig = z.infer<typeof idxConsumerConfigSchema>;

export interface LinkIdentifierInput {
  service: string;
  serviceId: string;
  linkedService: string;
  linkedServiceId: string;
}

export interface LinkIdentifierResult {
  created: boolean;
}

export interface IdxClientOptions {
  /** ARN of the IDX consumer config secret (shared cross-account by IDX). */
  configSecretArn: string;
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
 * IDX uses IAM auth. Following its consumer model, the client reads its
 * consumer config secret, assumes the consumer role (with ExternalId) and
 * SigV4-signs each request for `execute-api`.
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

  private async send(
    operation: string,
    method: string,
    path: string,
    body: unknown,
  ): Promise<Response> {
    const config = await this.loadConfig();

    // apiUrl ends in the stage (`.../v1/`), so the path must be relative
    // (no leading slash) or URL resolution drops the stage.
    const url = new URL(path, config.apiUrl);
    const payload = JSON.stringify(body);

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
        headers: {
          host: url.hostname,
          'content-type': 'application/json',
        },
        body: payload,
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

    if (response.status === 200 || response.status === 201) {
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
      throw new IdxRequestError(
        'IDX consumer config secret is missing or invalid',
        'loadConfig',
      );
    }

    return parsed.data;
  }

  /**
   * Assumed-role credentials are cached per container and refreshed shortly
   * before they expire, so STS is not called on every request.
   */
  private async getCredentials(
    config: IdxConsumerConfig,
  ): Promise<AwsCredentialIdentity> {
    if (this.credentials?.roleArn !== config.consumerRoleArn) {
      this.credentials = {
        roleArn: config.consumerRoleArn,
        provider: fromTemporaryCredentials({
          params: {
            RoleArn: config.consumerRoleArn,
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
