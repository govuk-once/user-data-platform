import { getOrCreateUdpId } from './udpIdentifiers';

const UDP_ID = '3f0c8b8e-8d55-4b8f-9f5e-2a7d0c1b6e01';
const OTHER_UDP_ID = '6a1d2b3c-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

/** udp_identifiers in memory: ON CONFLICT DO NOTHING returns no row. */
const fakeDb = () => {
  const rows = new Map<string, string>();
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    const [eventSource, udpId] = values as string[];
    if (text.trimStart().startsWith('INSERT')) {
      if (rows.has(eventSource)) return { rows: [], rowCount: 0 };
      rows.set(eventSource, udpId);
      return { rows: [{ udp_id: udpId }], rowCount: 1 };
    }
    const found = rows.get(eventSource);
    return { rows: found ? [{ udp_id: found }] : [], rowCount: 0 };
  });
  return { rows, db: { query } as never as { query: typeof query } };
};

describe('getOrCreateUdpId', () => {
  it('inserts a new event source and returns the candidate', async () => {
    const { db } = fakeDb();

    await expect(
      getOrCreateUdpId(db as never, 'app#a1', UDP_ID),
    ).resolves.toEqual({
      udpId: UDP_ID,
      created: true,
    });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toContain(
      'ON CONFLICT (event_source) DO NOTHING',
    );
  });

  it('returns the stored udpId on replay, ignoring the new candidate', async () => {
    const { db } = fakeDb();
    await getOrCreateUdpId(db as never, 'app#a1', UDP_ID);

    await expect(
      getOrCreateUdpId(db as never, 'app#a1', OTHER_UDP_ID),
    ).resolves.toEqual({ udpId: UDP_ID, created: false });
  });

  it('gives concurrent callers the same udpId', async () => {
    const { db, rows } = fakeDb();

    const results = await Promise.all([
      getOrCreateUdpId(db as never, 'app#a1', UDP_ID),
      getOrCreateUdpId(db as never, 'app#a1', OTHER_UDP_ID),
    ]);

    expect(new Set(results.map((r) => r.udpId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(rows.size).toBe(1);
  });

  it('reads back the committed udpId after a unique violation', async () => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }))
      .mockResolvedValueOnce({ rows: [{ udp_id: UDP_ID }], rowCount: 1 });

    await expect(
      getOrCreateUdpId({ query } as never, 'app#a1', OTHER_UDP_ID),
    ).resolves.toEqual({ udpId: UDP_ID, created: false });
  });

  it('rethrows other database errors', async () => {
    const error = Object.assign(new Error('occ'), { code: '40001' });
    const query = vi.fn().mockRejectedValue(error);

    await expect(
      getOrCreateUdpId({ query } as never, 'app#a1', UDP_ID),
    ).rejects.toBe(error);
  });

  it('throws if the row vanishes between insert and read', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });

    await expect(
      getOrCreateUdpId({ query } as never, 'app#a1', UDP_ID),
    ).rejects.toThrow('udp_identifiers row missing after insert conflict');
  });
});
