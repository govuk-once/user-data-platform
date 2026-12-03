import type { Context } from 'aws-lambda';

const ROLE_ARN = 'arn:aws:iam::123456789012:role/createUser-lambda-dev';

const { query } = vi.hoisted(() => {
  process.env['DSQL_ENDPOINT'] = 'abc.dsql.eu-west-2.on.aws';
  process.env['AWS_REGION'] = 'eu-west-2';
  process.env['CREATE_USER_ROLE_ARN'] =
    'arn:aws:iam::123456789012:role/createUser-lambda-dev';
  return { query: vi.fn() };
});

vi.mock('@libs/live-schema', () => ({
  DsqlConnection: class {
    query = query;
    close = vi.fn().mockResolvedValue(undefined);
  },
}));

import { handler } from './handler';

const context = { functionName: 'udpIdentifiersMigration' } as Context;
const sql = () => query.mock.calls.map(([text]) => text as string);

const respond = ({ roleExists = false, mappedArns = [] as string[] } = {}) =>
  query.mockImplementation(async (text: string) => {
    if (!text) return { rowCount: 0, rows: [] };
    if (text.includes('pg_roles')) {
      return { rowCount: roleExists ? 1 : 0, rows: [] };
    }
    if (text.includes('iam_pg_role_mappings')) {
      return {
        rowCount: mappedArns.length,
        rows: mappedArns.map((arn) => ({ arn })),
      };
    }
    return { rowCount: 0, rows: [] };
  });

describe('udpIdentifiersMigrationLambda', () => {
  beforeEach(() => query.mockReset());

  it('creates the table, role, grant and IAM mapping on a new cluster', async () => {
    respond();

    await handler({}, context);

    expect(sql()[0]).toContain('CREATE TABLE IF NOT EXISTS udp_identifiers');
    expect(sql()[0]).toContain('event_source text PRIMARY KEY');
    expect(sql()).toContain('CREATE ROLE udp_create_user WITH LOGIN');
    expect(sql()).toContain(
      'GRANT SELECT, INSERT ON udp_identifiers TO udp_create_user',
    );
    expect(sql()).toContain(`AWS IAM GRANT udp_create_user TO '${ROLE_ARN}'`);
  });

  it('is idempotent on an existing cluster', async () => {
    respond({ roleExists: true, mappedArns: [ROLE_ARN] });

    await handler({}, context);

    expect(sql().some((s) => s.startsWith('CREATE ROLE'))).toBe(false);
    expect(sql().some((s) => s.startsWith('AWS IAM'))).toBe(false);
  });

  it('revokes a stale role mapping', async () => {
    const stale = 'arn:aws:iam::123456789012:role/old-createUser-role';
    respond({ roleExists: true, mappedArns: [stale] });

    await handler({}, context);

    expect(sql()).toContain(`AWS IAM GRANT udp_create_user TO '${ROLE_ARN}'`);
    expect(sql()).toContain(`AWS IAM REVOKE udp_create_user FROM '${stale}'`);
  });
});
