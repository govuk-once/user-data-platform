import middy from '@middy/core';
import {
  getTracer,
  captureLambdaHandler,
  getLogger,
  injectLambdaContext,
  requireEnvVars,
} from '@libs/utils';
import { DsqlConnection } from '@libs/live-schema';

const { DSQL_ENDPOINT, AWS_REGION, CREATE_USER_ROLE_ARN } = requireEnvVars(
  'DSQL_ENDPOINT',
  'AWS_REGION',
  'CREATE_USER_ROLE_ARN',
);

const { STACK: stack, SERVICE_NAME: serviceName = 'udpIdentifiersMigration' } =
  process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({ serviceName, environment: stack });

/** Must match DSQL_DB_ROLE in the createUser handler. */
const CREATE_USER_DB_ROLE = 'udp_create_user';

const DDL = `CREATE TABLE IF NOT EXISTS udp_identifiers (
  event_source text PRIMARY KEY,
  udp_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

/** The ARN is spliced into `AWS IAM GRANT`, which cannot bind parameters. */
const IAM_ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/;

const db = new DsqlConnection({
  endpoint: DSQL_ENDPOINT,
  region: AWS_REGION,
  user: 'admin',
});

/**
 * Runs once per deployment (via a CDK Trigger) as the DSQL `admin` role:
 * creates udp_identifiers and lets the createUser Lambda read and insert
 * rows. Every step is idempotent.
 */
export const lambdaHandler = async () => {
  if (!IAM_ROLE_ARN.test(CREATE_USER_ROLE_ARN)) {
    throw new Error('Refusing to map an invalid createUser role ARN');
  }

  try {
    await db.query(DDL);

    const role = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      CREATE_USER_DB_ROLE,
    ]);
    if (!role.rowCount) {
      await db.query(`CREATE ROLE ${CREATE_USER_DB_ROLE} WITH LOGIN`);
    }
    // No UPDATE or DELETE: a user's udpId never changes.
    await db.query(
      `GRANT SELECT, INSERT ON udp_identifiers TO ${CREATE_USER_DB_ROLE}`,
    );

    const { rows } = await db.query<{ arn: string }>(
      'SELECT arn FROM sys.iam_pg_role_mappings WHERE pg_role_name = $1',
      [CREATE_USER_DB_ROLE],
    );
    const mapped = rows.map((r) => r.arn);
    if (!mapped.includes(CREATE_USER_ROLE_ARN)) {
      await db.query(
        `AWS IAM GRANT ${CREATE_USER_DB_ROLE} TO '${CREATE_USER_ROLE_ARN}'`,
      );
    }
    for (const stale of mapped.filter((arn) => arn !== CREATE_USER_ROLE_ARN)) {
      if (IAM_ROLE_ARN.test(stale)) {
        await db.query(`AWS IAM REVOKE ${CREATE_USER_DB_ROLE} FROM '${stale}'`);
      }
    }

    logger.info('udp_identifiers migration complete');
  } finally {
    await db.close();
  }
};

export const handler = middy()
  .use(injectLambdaContext(logger))
  .use(captureLambdaHandler(tracer, { captureResponse: false }))
  .use({
    before: async () => {
      tracer.putAnnotation('stack', stack);
    },
  })
  .handler(lambdaHandler);
