/**
 * Compares the CloudFormation templates of two synthesised versions of the CDK
 * app (base and head) with each other, and head with the stacks deployed in
 * the AWS account the credentials are for. scripts/diff-envs.sh runs it once
 * per environment; run that rather than this.
 *
 *   node scripts/diff-envs-report.mjs --env prod --account 123456789012 \
 *     --base <cloud assembly dir> [--base <dir>] --base-version 1.25.1 \
 *     --head <cloud assembly dir> [--head <dir>] --head-version 1.26.0 \
 *     [--base-diff <cdk diff output>] [--head-diff <cdk diff output>] \
 *     --out <report.md> [--offline]
 *
 * Exit code: 0 nothing to review, 1 something would break or be lost on
 * deploy, 2 changes to review. Only reads from AWS (get-template,
 * describe-stacks, list-imports); --offline skips AWS entirely.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    env: { type: 'string' },
    region: { type: 'string', default: 'eu-west-2' },
    account: { type: 'string', default: '' },
    base: { type: 'string', multiple: true, default: [] },
    head: { type: 'string', multiple: true, default: [] },
    'base-label': { type: 'string', default: 'base' },
    'head-label': { type: 'string', default: 'head' },
    'base-version': { type: 'string', default: '' },
    'head-version': { type: 'string', default: '' },
    'base-diff': { type: 'string' },
    'head-diff': { type: 'string' },
    out: { type: 'string' },
    offline: { type: 'boolean', default: false },
  },
});

if (!args.env || !args.out || args.base.length === 0 || args.head.length === 0) {
  console.error('usage: diff-envs-report.mjs --env ENV --base DIR --head DIR --out FILE');
  process.exit(64);
}

/** Resource types whose replacement or deletion loses data or breaks consumers. */
const STATEFUL = new Set([
  'AWS::DynamoDB::Table',
  'AWS::DynamoDB::GlobalTable',
  'AWS::S3::Bucket',
  'AWS::KMS::Key',
  'AWS::DSQL::Cluster',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::Logs::LogGroup',
  'AWS::SecretsManager::Secret',
  'AWS::SQS::Queue',
  'AWS::Cognito::UserPool',
  'AWS::Backup::BackupVault',
  'AWS::EC2::VPC',
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::VPCEndpointService',
  'AWS::ApiGateway::RestApi',
  'AWS::ApiGateway::DomainName',
  'AWS::Route53::HostedZone',
  'AWS::Signer::SigningProfile',
]);

// ---------------------------------------------------------------------------
// Loading

/** Reads every stack of one or more cloud assemblies; the first copy of a stack wins. */
function loadAssemblies(dirs) {
  const stacks = new Map();
  for (const dir of dirs) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    for (const [id, artifact] of Object.entries(manifest.artifacts ?? {})) {
      if (artifact.type !== 'aws:cloudformation:stack') continue;
      const name = artifact.properties?.stackName ?? id;
      if (stacks.has(name)) continue;
      const templateFile = path.join(dir, artifact.properties.templateFile);
      stacks.set(name, {
        template: JSON.parse(fs.readFileSync(templateFile, 'utf8')),
        terminationProtection: artifact.properties.terminationProtection ?? false,
        tags: artifact.properties.tags ?? {},
      });
    }
  }
  return stacks;
}

function aws(...cliArgs) {
  return JSON.parse(
    execFileSync('aws', [...cliArgs, '--region', args.region, '--output', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    }),
  );
}

function awsError(error) {
  return String(error.stderr ?? error.message ?? error);
}

/** The deployed stacks with the given names: template, exports and status. */
function loadDeployed(names) {
  const stacks = new Map();
  const missing = [];
  const unreadable = [];
  for (const name of names) {
    let description;
    try {
      description = aws('cloudformation', 'describe-stacks', '--stack-name', name).Stacks[0];
    } catch (error) {
      if (/does not exist/.test(awsError(error))) missing.push(name);
      else unreadable.push(`${name}: ${awsError(error).trim()}`);
      continue;
    }
    let body;
    try {
      body = aws(
        'cloudformation',
        'get-template',
        '--stack-name',
        name,
        '--template-stage',
        'Original',
      ).TemplateBody;
    } catch (error) {
      unreadable.push(`${name}: ${awsError(error).trim()}`);
      continue;
    }
    // The CLI decodes JSON templates into objects; YAML ones stay strings.
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        unreadable.push(`${name}: template is not JSON`);
        continue;
      }
    }
    stacks.set(name, {
      template: body,
      status: description.StackStatus,
      terminationProtection: description.EnableTerminationProtection ?? false,
      exports: new Map(
        (description.Outputs ?? [])
          .filter((o) => o.ExportName)
          .map((o) => [o.ExportName, o.OutputValue]),
      ),
    });
  }
  return { stacks, missing, unreadable };
}

const importsCache = new Map();
/** Stacks importing the export, or null when they can't be read. */
function importersOf(exportName) {
  if (args.offline) return null;
  if (!importsCache.has(exportName)) {
    try {
      importsCache.set(
        exportName,
        aws('cloudformation', 'list-imports', '--export-name', exportName).Imports ?? [],
      );
    } catch (error) {
      importsCache.set(exportName, /is not imported/.test(awsError(error)) ? [] : null);
    }
  }
  return importsCache.get(exportName);
}

// ---------------------------------------------------------------------------
// Comparing

/**
 * Makes two builds of the same infrastructure compare equal: asset hashes
 * (bundle contents), Lambda version logical IDs (a hash of the function) and
 * the package version, which every release bumps.
 */
function normaliser(...versions) {
  return (value) => {
    let text = JSON.stringify(value ?? null)
      .replace(/[a-f0-9]{64}/g, '<asset-hash>')
      .replace(/CurrentVersion[A-F0-9]{8}[a-f0-9]{32}/g, 'CurrentVersion<hash>');
    for (const v of versions.filter(Boolean)) text = text.split(v).join('<package-version>');
    return text;
  };
}
const norm = normaliser(args['base-version'], args['head-version']);
const normId = (id) => id.replace(/CurrentVersion[A-F0-9]{8}[a-f0-9]{32}$/, 'CurrentVersion<hash>');

function byNormalisedId(resources = {}) {
  const map = new Map();
  for (const [id, resource] of Object.entries(resources)) map.set(normId(id), { id, ...resource });
  return map;
}

/** Fields of a resource that matter to CloudFormation (Metadata is CDK bookkeeping). */
function relevant(resource) {
  const { Metadata: _metadata, id: _id, ...rest } = resource;
  return rest;
}

function changedKeys(from, to) {
  const keys = new Set();
  const fromProps = from.Properties ?? {};
  const toProps = to.Properties ?? {};
  for (const k of new Set([...Object.keys(fromProps), ...Object.keys(toProps)])) {
    if (norm(fromProps[k]) !== norm(toProps[k])) keys.add(`Properties.${k}`);
  }
  for (const k of ['DependsOn', 'Condition', 'DeletionPolicy', 'UpdateReplacePolicy']) {
    if (norm(from[k]) !== norm(to[k])) keys.add(k);
  }
  return [...keys];
}

const retained = (resource) => ['Retain', 'RetainExceptOnCreate'].includes(resource.DeletionPolicy);

/** Exports by name, for names that are plain strings in the template. */
function templateExports(template) {
  const exports = new Map();
  const unresolved = [];
  for (const [key, output] of Object.entries(template.Outputs ?? {})) {
    const name = output.Export?.Name;
    if (name === undefined) continue;
    if (typeof name === 'string') exports.set(name, { key, value: output.Value });
    else unresolved.push(key);
  }
  return { exports, unresolved };
}

/**
 * What changes going from one set of templates to another.
 * Each finding: { level: 'block' | 'review' | 'info', stack, text }.
 */
function compare(from, to, { fromDeployed = false } = {}) {
  const findings = [];
  const add = (level, stack, text) => findings.push({ level, stack, text });
  let lambdaCode = 0;
  let lambdaVersions = 0;

  for (const name of [...new Set([...from.keys(), ...to.keys()])].toSorted()) {
    const a = from.get(name);
    const b = to.get(name);
    if (!a) {
      if (fromDeployed) add('info', name, 'not deployed yet: would be created');
      else add('review', name, 'stack added');
      continue;
    }
    if (!b) {
      // CDK never deletes a stack that leaves the app, but it stops updating it.
      add('review', name, 'stack no longer in the app: it would be left as it is, not deleted');
      continue;
    }

    if (!fromDeployed && a.terminationProtection !== b.terminationProtection) {
      add(
        'review',
        name,
        `termination protection ${a.terminationProtection} → ${b.terminationProtection}`,
      );
    }
    if (!fromDeployed && norm(a.tags) !== norm(b.tags)) add('review', name, 'stack tags changed');

    const fromResources = byNormalisedId(a.template.Resources);
    const toResources = byNormalisedId(b.template.Resources);

    for (const [key, r] of fromResources) {
      if (toResources.has(key)) continue;
      const stateful = STATEFUL.has(r.Type);
      if (r.Type === 'AWS::Lambda::Version' && retained(r)) continue;
      if (stateful && !retained(r)) add('block', name, `**deletes** ${r.Type} \`${r.id}\``);
      else if (stateful)
        add('review', name, `removes ${r.Type} \`${r.id}\` (retained: orphaned, not deleted)`);
      else add('review', name, `removes ${r.Type} \`${r.id}\``);
    }
    for (const [key, r] of toResources) {
      if (fromResources.has(key)) continue;
      if (fromDeployed && r.Type === 'AWS::Lambda::Version') continue;
      add('review', name, `adds ${r.Type} \`${r.id}\``);
    }
    for (const [key, r] of toResources) {
      const old = fromResources.get(key);
      if (!old) continue;
      if (old.Type !== r.Type) {
        add('block', name, `\`${r.id}\` changes type ${old.Type} → ${r.Type} (replacement)`);
        continue;
      }
      if (r.Type === 'AWS::Lambda::Version' && old.id !== r.id) lambdaVersions++;
      if (norm(relevant(old)) === norm(relevant(r))) {
        if (
          r.Type === 'AWS::Lambda::Function' &&
          JSON.stringify(old.Properties?.Code) !== JSON.stringify(r.Properties?.Code)
        ) {
          lambdaCode++;
        }
        continue;
      }
      if (fromDeployed) continue; // left to cdk diff, which knows what replaces
      const keys = changedKeys(old, r);
      const onlyCode =
        r.Type === 'AWS::Lambda::Function' && keys.every((k) => k === 'Properties.Code');
      if (onlyCode) lambdaCode++;
      else
        add(
          'review',
          name,
          `changes ${r.Type} \`${r.id}\`: ${keys.join(', ') || 'see the cdk diff'}`,
        );
    }

    // Exports: removing or changing one another stack imports fails the deploy.
    const toExports = templateExports(b.template);
    for (const key of toExports.unresolved) {
      add('info', name, `export of output \`${key}\` has a computed name: not checked`);
    }
    const fromExports = fromDeployed ? a.exports : templateExports(a.template).exports;
    for (const [exportName, before] of fromExports) {
      const after = toExports.exports.get(exportName);
      const valueChanged = after && !fromDeployed && norm(before.value) !== norm(after.value);
      if (after && !valueChanged) continue;
      const what = after ? 'changes the value of' : 'removes';
      const importers = importersOf(exportName);
      if (importers === null)
        add('review', name, `${what} export \`${exportName}\` (importers not checked)`);
      else if (importers.length > 0) {
        add(
          'block',
          name,
          `${what} export \`${exportName}\`, imported by ${importers.join(', ')}: the deploy would fail`,
        );
      } else add('review', name, `${what} export \`${exportName}\` (not imported anywhere)`);
    }
    if (!fromDeployed) {
      for (const section of ['Parameters', 'Conditions', 'Mappings', 'Rules']) {
        if (norm(a.template[section]) !== norm(b.template[section]))
          add('review', name, `${section} changed`);
      }
    }
  }
  if (lambdaCode)
    findings.push({
      level: 'info',
      stack: '',
      text: `Lambda code changes in ${lambdaCode} function(s)`,
    });
  if (lambdaVersions)
    findings.push({
      level: 'info',
      stack: '',
      text: `${lambdaVersions} Lambda version(s) published`,
    });
  return findings;
}

/** Replacements cdk diff found, as { stack, line }; it knows which properties replace. */
function replacementsIn(file) {
  if (!file || !fs.existsSync(file)) return [];
  const found = [];
  let stack = '';
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const header = line.match(/^Stack (\S+)/);
    if (header) stack = header[1];
    const resource = line.match(
      /^\[[~+-]\] (AWS::\S+|Custom::\S+) .*\b(replace|may be replaced)\s*$/,
    );
    if (resource) found.push({ stack, type: resource[1], line: line.trim() });
  }
  return found;
}

// ---------------------------------------------------------------------------
// Report

const base = loadAssemblies(args.base);
const head = loadAssemblies(args.head);
const report = [];
const levels = new Set();

const section = (title, findings, emptyText) => {
  report.push(`### ${title}`, '');
  if (findings.length === 0) report.push(emptyText, '');
  const icon = { block: '⛔', review: '⚠️', info: 'ℹ️' };
  for (const f of findings) {
    report.push(`- ${icon[f.level]} ${f.stack ? `**${f.stack}**: ` : ''}${f.text}`);
  }
  if (findings.length) report.push('');
};

report.push(`## ${args.env}${args.account ? ` (account ${args.account})` : ''}`, '');

// 1. What the branch changes, independent of what's deployed.
const branchFindings = compare(base, head);
for (const f of branchFindings) levels.add(f.level);
section(
  `${args['base-label']} → ${args['head-label']}: what the branch changes`,
  branchFindings,
  'No template changes.',
);

// 2. What deploying head would do to the deployed stacks.
if (!args.offline) {
  const names = [...new Set([...head.keys(), ...base.keys()])].toSorted();
  const deployed = loadDeployed(names);
  const deployFindings = compare(deployed.stacks, head, { fromDeployed: true });
  const fromBase = new Set(
    compare(deployed.stacks, base, { fromDeployed: true }).map((f) => `${f.stack}|${f.text}`),
  );

  for (const text of deployed.unreadable) {
    deployFindings.push({ level: 'review', stack: '', text: `could not read ${text}` });
  }
  for (const [name, stack] of deployed.stacks) {
    if (!stack.status.endsWith('_COMPLETE') || /ROLLBACK_COMPLETE$|DELETE/.test(stack.status)) {
      deployFindings.push({
        level: 'review',
        stack: name,
        text: `stack status is ${stack.status}`,
      });
    }
  }

  const headReplacements = replacementsIn(args['head-diff']);
  const baseReplacements = new Set(
    replacementsIn(args['base-diff']).map((r) => `${r.stack}|${r.line}`),
  );
  for (const r of headReplacements) {
    deployFindings.push({
      level: STATEFUL.has(r.type) ? 'block' : 'review',
      stack: r.stack,
      text: `cdk diff: \`${r.line}\``,
      fromBase: baseReplacements.has(`${r.stack}|${r.line}`),
    });
  }

  for (const f of deployFindings) {
    f.fromBase ??= fromBase.has(`${f.stack}|${f.text}`);
    if (f.fromBase) f.text += ` _(${args['base-label']} would do this too)_`;
    levels.add(f.level);
  }
  section(
    `deployed → ${args['head-label']}: what a deploy would do`,
    deployFindings,
    'Nothing destructive, no export problems.',
  );
}

const files = [args['base-diff'], args['head-diff']].filter((f) => f && fs.existsSync(f));
if (files.length) {
  report.push('Full `cdk diff` output against the deployed stacks:', '');
  for (const f of files) report.push(`- \`${f}\``);
  report.push('');
}

fs.writeFileSync(args.out, report.join('\n'));
process.exit(levels.has('block') ? 1 : levels.has('review') ? 2 : 0);
