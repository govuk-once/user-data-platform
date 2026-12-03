import { IdxRequestError } from '../Errors';
import { isTransientError, withRetry } from './withRetry';

const noSleep = () => Promise.resolve();

describe('withRetry', () => {
  it('returns the first success without retrying', async () => {
    const fn = vi.fn().mockResolvedValue('ok');

    await expect(withRetry('op', fn, { sleep: noSleep })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries transient failures until one succeeds', async () => {
    const logger = { warn: vi.fn() };
    const fn = vi
      .fn()
      .mockRejectedValueOnce(
        new IdxRequestError('boom', 'link', { statusCode: 503 }),
      )
      .mockRejectedValueOnce(Object.assign(new Error('occ'), { code: '40001' }))
      .mockResolvedValue('ok');

    await expect(
      withRetry('op', fn, { sleep: noSleep, logger: logger as never }),
    ).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      'Retrying after transient failure',
      {
        operation: 'op',
        attempt: 1,
        maxAttempts: 3,
        errorName: 'IdxRequestError',
      },
    );
  });

  it('gives up after maxAttempts and throws the last error', async () => {
    const error = new IdxRequestError('down', 'link');
    const fn = vi.fn().mockRejectedValue(error);

    await expect(
      withRetry('op', fn, { sleep: noSleep, maxAttempts: 4 }),
    ).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('does not retry a non-transient error', async () => {
    const error = new IdxRequestError('bad', 'link', { statusCode: 400 });
    const fn = vi.fn().mockRejectedValue(error);

    await expect(withRetry('op', fn, { sleep: noSleep })).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('backs off with jitter between attempts', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new IdxRequestError('x', 'link'))
      .mockResolvedValue('ok');

    await withRetry('op', fn, { sleep, baseDelayMs: 100 });

    expect(sleep).toHaveBeenCalledTimes(1);
    const [ms] = sleep.mock.calls[0];
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThan(200);
  });
});

describe('isTransientError', () => {
  it.each([
    ['IDX network failure', new IdxRequestError('x', 'link')],
    ['IDX 429', new IdxRequestError('x', 'link', { statusCode: 429 })],
    ['IDX 500', new IdxRequestError('x', 'link', { statusCode: 500 })],
    ['SDK retryable', { name: 'X', $retryable: {} }],
    ['SDK 503', { name: 'X', $metadata: { httpStatusCode: 503 } }],
    ['throttling', { name: 'ThrottlingException' }],
    ['DSQL OCC', { code: '40001' }],
    ['connection reset', { code: 'ECONNRESET' }],
  ])('retries %s', (_, error) => {
    expect(isTransientError(error)).toBe(true);
  });

  it.each([
    ['IDX 400', new IdxRequestError('x', 'link', { statusCode: 400 })],
    ['IDX 403', new IdxRequestError('x', 'link', { statusCode: 403 })],
    ['SDK 400', { name: 'X', $metadata: { httpStatusCode: 400 } }],
    ['unique violation', { code: '23505' }],
    ['plain error', new Error('x')],
    ['non-object', 'x'],
    ['undefined', undefined],
  ])('does not retry %s', (_, error) => {
    expect(isTransientError(error)).toBe(false);
  });
});
