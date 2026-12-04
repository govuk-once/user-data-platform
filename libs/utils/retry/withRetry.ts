import type { Logger } from '../logger/Logger';
import { IdxRequestError } from '../Errors';

export interface RetryOptions {
  /** Total attempts, including the first. */
  maxAttempts?: number;
  /** Backoff base: attempt n waits up to baseDelayMs * 2^n (full jitter). */
  baseDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
  logger?: Logger;
  /** Waits between attempts; replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 100;

/** SQLSTATE for a serialization failure (DSQL optimistic concurrency). */
const SERIALIZATION_FAILURE = '40001';

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Whether an error is worth retrying: network failures and timeouts, IDX
 * throttling and server errors, AWS SDK errors the SDK marks retryable or
 * that are 5xx or throttles, and DSQL OCC conflicts and dropped connections.
 * Client errors (4xx, validation) are not: retrying cannot fix them.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof IdxRequestError) {
    // No status means the request never completed (network or timeout).
    if (error.statusCode === undefined) return true;
    return error.statusCode === 429 || error.statusCode >= 500;
  }

  const e = error as {
    name?: string;
    code?: string;
    $retryable?: unknown;
    $metadata?: { httpStatusCode?: number };
  };
  if (!e || typeof e !== 'object') return false;

  if (e.$retryable) return true;
  const status = e.$metadata?.httpStatusCode;
  if (status !== undefined) return status === 429 || status >= 500;
  if (e.name === 'ThrottlingException' || e.name === 'TimeoutError') {
    return true;
  }

  if (e.code === SERIALIZATION_FAILURE) return true;
  // Socket-level failures from pg / node.
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(
    e.code ?? '',
  );
}

/**
 * Runs `fn`, retrying transient failures with jittered exponential backoff.
 * Each step of a dual write is idempotent, so retrying one is safe. Logs the
 * operation name and error name only, never the error's message, which can
 * carry request data.
 */
export async function withRetry<T>(
  operation: string,
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    isRetryable = isTransientError,
    logger,
    sleep = delay,
  } = options;

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryable(error)) {
        throw error;
      }
      logger?.warn('Retrying after transient failure', {
        operation,
        attempt,
        maxAttempts,
        errorName: (error as Error)?.name,
      });
      await sleep(Math.random() * baseDelayMs * 2 ** attempt); // NOSONAR - jitter, not security sensitive
    }
  }
}
