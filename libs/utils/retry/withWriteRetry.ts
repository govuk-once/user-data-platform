import type { Logger } from '../logger/Logger';
import { DataRecordNotFoundError, OutOfSequenceError } from '../Errors';
import type { RetryOptions } from './withRetry';
import { withRetry } from './withRetry';

/**
 * withRetry for a write or delete. If a retry fails in a way that only
 * happens because an earlier attempt already committed (for example the
 * response was lost after the write landed), `alreadyApplied` turns that
 * error into the result instead of failing a write that succeeded.
 * `alreadyApplied` returns undefined for any other error, which is rethrown.
 */
export async function withWriteRetry<T>(
  operation: string,
  fn: () => Promise<T>,
  options: RetryOptions & {
    logger?: Logger;
    alreadyApplied: (error: unknown) => T | Promise<T> | undefined;
  },
): Promise<T> {
  const { alreadyApplied, ...retryOptions } = options;
  let attempt = 0;

  return withRetry(
    operation,
    async () => {
      attempt++;
      try {
        return await fn();
      } catch (error) {
        if (attempt > 1) {
          const result = await alreadyApplied(error);
          if (result !== undefined) {
            options.logger?.info('Retried write had already been applied', {
              operation,
              attempt,
            });
            return result;
          }
        }
        throw error;
      }
    },
    retryOptions,
  );
}

/**
 * A conditional write rejected as out of sequence because the stored
 * last_updated is exactly this request's requested-at: our own earlier
 * attempt wrote it.
 */
export const isOwnSequencedWrite = (error: unknown, requestedAt: string | undefined): boolean =>
  !!requestedAt && error instanceof OutOfSequenceError && error.lastUpdated === requestedAt;

/** A conditional delete found nothing: an earlier attempt deleted it. */
export const isAlreadyDeleted = (error: unknown): boolean =>
  error instanceof DataRecordNotFoundError;
