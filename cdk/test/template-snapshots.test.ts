/**
 * Template snapshot tests: they synth the real app (bin/app.ts) for each
 * environment and compare every stack's CloudFormation template with the
 * committed copy under __snapshots__/. They are a safety net for refactors:
 * if a change was meant to be behaviour-neutral, nothing here should change.
 *
 * After an intended infrastructure change, update the snapshots
 *   pnpm test:cdk -u
 * and review the diff of __snapshots__/ like any other change.
 *
 * Needs the lambda bundles in build/ (pnpm build:lambdas), because
 * Code.fromAsset reads them. Their contents don't matter: asset hashes are
 * normalised away below.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { version } from '../../package.json';
import { ssmParameterFixtures } from './fixtures/ssm-parameters';

const execFileAsync = promisify(execFile);

const CDK_DIR = path.resolve(__dirname, '..');
const TSX = path.resolve(CDK_DIR, '../node_modules/.bin/tsx');
const SNAPSHOT_DIR = path.resolve(__dirname, '__snapshots__');
const INVENTORY_FIXTURE = path.resolve(__dirname, 'fixtures/monitoring-inventory.json');

const ACCOUNT = '123456789012';
const REGION = 'eu-west-2';

const longEnvironmentNames: Record<string, string> = {
  dev: 'development',
  stag: 'staging',
  prod: 'production',
};

interface SynthCase {
  /** Snapshot folder name. */
  name: string;
  environment: 'dev' | 'stag' | 'prod';
  developerId?: string;
  /** Whether the SSM lookups resolve to the fixtures or stay unset. */
  withSsmParameters: boolean;
}

const cases: SynthCase[] = [
  { name: 'dev', environment: 'dev', withSsmParameters: true },
  {
    name: 'dev-developer',
    environment: 'dev',
    developerId: 'snapshot',
    withSsmParameters: true,
  },
  { name: 'dev-no-ssm-params', environment: 'dev', withSsmParameters: false },
  { name: 'stag', environment: 'stag', withSsmParameters: true },
  { name: 'prod', environment: 'prod', withSsmParameters: true },
];

/** The context key CDK gives an SSM lookup (ContextProvider.getKey). */
const ssmContextKey = (parameterName: string): string =>
  `ssm:account=${ACCOUNT}:parameterName=${parameterName}:region=${REGION}`;

function buildContext(c: SynthCase): Record<string, unknown> {
  // The CLI merges cdk.json's context (the feature flags) into every synth.
  const cdkJson = JSON.parse(fs.readFileSync(path.join(CDK_DIR, 'cdk.json'), 'utf8'));

  const context: Record<string, unknown> = {
    ...cdkJson.context,
    env: c.environment,
    // Keep CDK's own bookkeeping out of the templates.
    'aws:cdk:version-reporting': false,
    'aws:cdk:enable-path-metadata': false,
    'aws:cdk:enable-asset-metadata': false,
  };

  if (c.withSsmParameters) {
    for (const [name, value] of Object.entries(ssmParameterFixtures)) {
      const parameterName = name.replace('{env}', longEnvironmentNames[c.environment]);
      context[ssmContextKey(parameterName)] = value;
    }
  }

  return context;
}

interface SynthResult {
  templates: Record<string, string>;
  manifest: string;
}

/**
 * Replaces what changes between builds without changing the infrastructure:
 * asset hashes (lambda bundle contents), the hash in a lambda version's
 * logical ID (derived from the function's properties, asset hash included; the
 * other properties are still compared on the function itself) and the package
 * version, which semantic-release bumps on every release.
 */
function normalise(text: string): string {
  return text
    .replace(/[a-f0-9]{64}/g, '<asset-hash>')
    .replace(/(CurrentVersion[A-F0-9]{8})[a-f0-9]{32}/g, '$1<version-hash>')
    .split(version)
    .join('<package-version>');
}

async function synth(c: SynthCase): Promise<SynthResult> {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), `cdk-snap-${c.name}-`));

  // A clean environment, so local variables (GIT_COMMIT_SHA, DEVELOPER_ID,
  // CDK_DEPLOYMENT_ROLE_ARN...) can't leak into the templates.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CDK_DEFAULT_ACCOUNT: ACCOUNT,
    CDK_DEFAULT_REGION: REGION,
    CDK_OUTDIR: outdir,
    CDK_CONTEXT_JSON: JSON.stringify(buildContext(c)),
    MONITORING_INVENTORY_PATH: INVENTORY_FIXTURE,
    ...(c.developerId && { DEVELOPER_ID: c.developerId }),
  };

  try {
    // Same command as cdk.json's "app", run from the same directory.
    await execFileAsync(TSX, ['bin/app.ts'], {
      cwd: CDK_DIR,
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    throw new Error(
      `Synth failed for ${c.name}. Is build/ up to date (pnpm build:lambdas)?\n${stderr ?? ''}${stdout ?? ''}`,
      { cause: error },
    );
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(outdir, 'manifest.json'), 'utf8'));

  const templates: Record<string, string> = {};
  const stacks: Record<string, unknown> = {};

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const [id, artifact] of Object.entries<any>(manifest.artifacts)) {
    if (artifact.type !== 'aws:cloudformation:stack') continue;

    const template = fs.readFileSync(path.join(outdir, artifact.properties.templateFile), 'utf8');
    templates[id] = normalise(JSON.stringify(JSON.parse(template), null, 2) + '\n');

    // Stack-level settings a refactor could change without touching a
    // template: deployment order, termination protection, tags.
    stacks[id] = {
      dependencies: (artifact.dependencies ?? [])
        .filter((d: string) => !d.endsWith('.assets'))
        .toSorted(),
      terminationProtection: artifact.properties.terminationProtection,
      tags: artifact.properties.tags,
    };
  }

  // Lookups that weren't given a value. Expected ones (VPC lookups) synth
  // with CDK's dummy values; an SSM fixture showing up here means its
  // context key is wrong.
  const missing = (manifest.missing ?? []).map((m: { key: string }) => m.key).toSorted();

  fs.rmSync(outdir, { recursive: true, force: true });

  return {
    templates,
    manifest: normalise(JSON.stringify({ stacks, missing }, null, 2) + '\n'),
  };
}

const results = new Map<string, SynthResult>();

beforeAll(async () => {
  const synthesised = await Promise.all(cases.map(synth));
  cases.forEach((c, i) => results.set(c.name, synthesised[i]));
}, 600_000);

describe.each(cases)('$name', (c) => {
  it('uses every SSM fixture', () => {
    if (!c.withSsmParameters) return;

    const { missing } = JSON.parse(results.get(c.name)!.manifest);
    expect(missing.filter((key: string) => key.startsWith('ssm:'))).toEqual([]);
  });

  it('matches the stack manifest snapshot', async () => {
    await expect(results.get(c.name)!.manifest).toMatchFileSnapshot(
      path.join(SNAPSHOT_DIR, c.name, 'manifest.json'),
    );
  });

  it('has no stacks added or removed', () => {
    const snapshotted = fs.existsSync(path.join(SNAPSHOT_DIR, c.name))
      ? fs
          .readdirSync(path.join(SNAPSHOT_DIR, c.name))
          .filter((f) => f.endsWith('.template.json'))
          .map((f) => f.replace('.template.json', ''))
          .toSorted()
      : [];
    const synthesised = Object.keys(results.get(c.name)!.templates).toSorted();

    // On the first run, or with -u, the template tests below write them.
    if (snapshotted.length === 0) return;
    expect(
      synthesised,
      `stacks differ from __snapshots__/${c.name}/: if intended, delete that folder and rerun with -u`,
    ).toEqual(snapshotted);
  });

  it('matches every stack template snapshot', async () => {
    for (const [stack, template] of Object.entries(results.get(c.name)!.templates)) {
      await expect(template, stack).toMatchFileSnapshot(
        path.join(SNAPSHOT_DIR, c.name, `${stack}.template.json`),
      );
    }
  });
});
