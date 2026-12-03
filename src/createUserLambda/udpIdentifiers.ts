import type { DsqlConnection } from '@libs/live-schema';

/** SQLSTATE for a unique violation. */
const UNIQUE_VIOLATION = '23505';

/**
 * Returns the udpId stored in DSQL's udp_identifiers for `eventSource`
 * (`app#<appId>`), inserting `candidateUdpId` first if there is none. The
 * primary key on event_source means concurrent callers all get the same
 * udpId: the loser of an insert race reads back the winner's.
 *
 * DSQL reports a commit-time conflict as an OCC error (40001), which
 * DsqlConnection retries; on the retry the row exists and the insert is a
 * no-op. A unique violation is handled the same way.
 */
export async function getOrCreateUdpId(
  db: Pick<DsqlConnection, 'query'>,
  eventSource: string,
  candidateUdpId: string,
): Promise<{ udpId: string; created: boolean }> {
  try {
    const { rows } = await db.query<{ udp_id: string }>(
      `INSERT INTO udp_identifiers (event_source, udp_id)
       VALUES ($1, $2)
       ON CONFLICT (event_source) DO NOTHING
       RETURNING udp_id`,
      [eventSource, candidateUdpId],
    );
    if (rows[0]) return { udpId: rows[0].udp_id, created: true };
  } catch (error) {
    if ((error as { code?: string }).code !== UNIQUE_VIOLATION) throw error;
  }

  const { rows } = await db.query<{ udp_id: string }>(
    'SELECT udp_id FROM udp_identifiers WHERE event_source = $1',
    [eventSource],
  );
  if (!rows[0]) {
    // Only reachable if the row was deleted between the two statements.
    throw new Error('udp_identifiers row missing after insert conflict');
  }
  return { udpId: rows[0].udp_id, created: false };
}
