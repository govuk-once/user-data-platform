import {
  DataRecordNotFoundError,
  OutOfSequenceError,
  UDP_ERROR_TYPES,
} from '../Errors';
import {
  withWriteRetry,
  isAlreadyDeleted,
  isOwnSequencedWrite,
} from './withWriteRetry';

const noSleep = () => Promise.resolve();
const transient = () =>
  Object.assign(new Error('timeout'), { name: 'TimeoutError' });
const outOfSequence = (lastUpdated: string, requestedAt: string) =>
  new OutOfSequenceError(
    'oos',
    UDP_ERROR_TYPES.CONFLICT,
    lastUpdated,
    requestedAt,
  );
const notFound = () =>
  new DataRecordNotFoundError(
    'nf',
    UDP_ERROR_TYPES.DATA_NOT_FOUND,
    'app',
    'a1',
    'path',
  );

describe('withWriteRetry', () => {
  it('retries a transient failure and returns the result', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockResolvedValue('saved');

    await expect(
      withWriteRetry('w', fn, {
        sleep: noSleep,
        alreadyApplied: () => undefined,
      }),
    ).resolves.toBe('saved');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('treats a retry rejected by its own earlier write as success', async () => {
    const requestedAt = '2026-12-03T10:00:00Z';
    const fn = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockRejectedValueOnce(outOfSequence(requestedAt, requestedAt));
    const readBack = vi.fn().mockResolvedValue('stored');

    await expect(
      withWriteRetry('w', fn, {
        sleep: noSleep,
        alreadyApplied: (e) =>
          isOwnSequencedWrite(e, requestedAt) ? readBack() : undefined,
      }),
    ).resolves.toBe('stored');
  });

  it('still fails a genuine conflict on the first attempt', async () => {
    const requestedAt = '2026-12-03T10:00:00Z';
    const error = outOfSequence(requestedAt, requestedAt);
    const fn = vi.fn().mockRejectedValue(error);

    await expect(
      withWriteRetry('w', fn, {
        sleep: noSleep,
        alreadyApplied: (e) =>
          isOwnSequencedWrite(e, requestedAt) ? 'x' : undefined,
      }),
    ).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rethrows errors alreadyApplied does not recognise', async () => {
    const error = new Error('boom');
    const fn = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockRejectedValue(error);

    await expect(
      withWriteRetry('w', fn, {
        sleep: noSleep,
        alreadyApplied: () => undefined,
      }),
    ).rejects.toBe(error);
  });
});

describe('isOwnSequencedWrite', () => {
  it('matches only an out-of-sequence error at exactly our timestamp', () => {
    expect(isOwnSequencedWrite(outOfSequence('t1', 't1'), 't1')).toBe(true);
    expect(isOwnSequencedWrite(outOfSequence('t2', 't1'), 't1')).toBe(false);
    expect(isOwnSequencedWrite(outOfSequence('t1', 't1'), undefined)).toBe(
      false,
    );
    expect(isOwnSequencedWrite(new Error('x'), 't1')).toBe(false);
  });
});

describe('isAlreadyDeleted', () => {
  it('matches a data-not-found error only', () => {
    expect(isAlreadyDeleted(notFound())).toBe(true);
    expect(isAlreadyDeleted(new Error('x'))).toBe(false);
  });
});
