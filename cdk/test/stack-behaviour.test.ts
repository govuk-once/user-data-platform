/**
 * Behaviour the stacks must keep, asserted against the templates the snapshot
 * suite synthesises (template-snapshots.test.ts). The snapshots catch any
 * change; these say which changes matter, so a snapshot update (`-u`) can't
 * quietly drop encryption, retention or least-privilege IAM.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

type Resource = {
  Type: string;
  DeletionPolicy?: string;
  Properties?: Record<string, any>;
};

const SNAPSHOTS = path.join(__dirname, '__snapshots__');

function templates(snapshotCase: string): Record<string, Resource[]> {
  const dir = path.join(SNAPSHOTS, snapshotCase);
  return Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.template.json'))
      .map((f) => {
        const template = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        return [f.replace('.template.json', ''), Object.values(template.Resources ?? {})];
      }),
  );
}

const ofType = (resources: Resource[], type: string) => resources.filter((r) => r.Type === type);

function allStatements(resources: Resource[]) {
  return resources.flatMap((r) => {
    const docs = [
      r.Properties?.PolicyDocument,
      ...(r.Properties?.Policies ?? []).map((p: any) => p.PolicyDocument),
    ].filter(Boolean);
    return docs.flatMap((doc: any) => [].concat(doc.Statement));
  });
}

// Pre-existing gaps, kept visible here; fix each in its own ticket and
// delete the entry.
const KNOWN_GAPS = {
  // DSQL cluster key in LiveSchemaStack has no rotation set.
  keysWithoutRotation: ['live-schema'],
  // One Macie bucket has no PublicAccessBlockConfiguration.
  bucketsWithoutPublicAccessBlock: ['macie'],
};
const isKnownGap = (stack: string, gaps: string[]) => gaps.some((g) => stack.endsWith(`-${g}`));

describe.each(['dev', 'stag', 'prod', 'dev-developer'])('%s', (snapshotCase) => {
  const stacks = templates(snapshotCase);
  const isStageOrProd = snapshotCase === 'stag' || snapshotCase === 'prod';

  it.each(Object.keys(stacks))('%s: data at rest is encrypted', (stack) => {
    const resources = stacks[stack];
    for (const table of ofType(resources, 'AWS::DynamoDB::Table')) {
      expect(table.Properties?.SSESpecification).toMatchObject({
        SSEEnabled: true,
        SSEType: 'KMS',
      });
      expect(table.Properties?.PointInTimeRecoverySpecification).toBeTruthy();
    }
    for (const queue of ofType(resources, 'AWS::SQS::Queue')) {
      expect(queue.Properties?.KmsMasterKeyId).toBeTruthy();
    }
    for (const bucket of ofType(resources, 'AWS::S3::Bucket')) {
      expect(bucket.Properties?.BucketEncryption).toBeTruthy();
      if (!isKnownGap(stack, KNOWN_GAPS.bucketsWithoutPublicAccessBlock)) {
        expect(bucket.Properties?.PublicAccessBlockConfiguration).toBeTruthy();
      }
    }
    if (!isKnownGap(stack, KNOWN_GAPS.keysWithoutRotation)) {
      for (const key of ofType(resources, 'AWS::KMS::Key')) {
        expect(key.Properties?.EnableKeyRotation).toBe(true);
      }
    }
  });

  it.each(Object.keys(stacks))('%s: no IAM statement allows every action', (stack) => {
    const wildcard = allStatements(stacks[stack]).filter(
      (s: any) => s.Effect === 'Allow' && [].concat(s.Action).includes('*' as never),
    );
    expect(wildcard).toEqual([]);
  });

  if (isStageOrProd) {
    it.each(Object.keys(stacks))('%s: tables, keys and buckets are retained', (stack) => {
      const stateful = [
        ...ofType(stacks[stack], 'AWS::DynamoDB::Table'),
        ...ofType(stacks[stack], 'AWS::KMS::Key'),
        ...ofType(stacks[stack], 'AWS::S3::Bucket'),
      ];
      for (const resource of stateful) {
        expect(resource.DeletionPolicy).toBe('Retain');
      }
    });

    it('main: routes marked disableRoute are not deployed', () => {
      const main = stacks[`${snapshotCase}-main`];
      const queueNames = ofType(main, 'AWS::SQS::Queue').map((q) => q.Properties?.QueueName);
      expect(queueNames).toEqual([]);
    });
  } else {
    it('main: tables are deleted with the stack', () => {
      const main = Object.entries(stacks).find(([name]) => name.endsWith('-main'))![1];
      for (const table of ofType(main, 'AWS::DynamoDB::Table')) {
        expect(table.DeletionPolicy).toBe('Delete');
      }
    });
  }

  if (snapshotCase === 'dev-developer') {
    it('PR stacks prefix every named Lambda, table and queue with the developer id', () => {
      const named = Object.entries(stacks)
        .filter(([stack]) => stack.startsWith('snapshot-') && !stack.endsWith('-macie'))
        .flatMap(([, resources]) => [
          ...ofType(resources, 'AWS::Lambda::Function').map((r) => r.Properties?.FunctionName),
          ...ofType(resources, 'AWS::DynamoDB::Table').map((r) => r.Properties?.TableName),
          ...ofType(resources, 'AWS::SQS::Queue').map((r) => r.Properties?.QueueName),
        ])
        .filter((name): name is string => typeof name === 'string');

      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((name) => !name.startsWith('snapshot-'))).toEqual([]);
    });

    it('PR stacks share the environment VPC', () => {
      expect(Object.keys(stacks)).toContain('dev-vpc');
      expect(Object.keys(stacks)).not.toContain('snapshot-dev-vpc');
    });
  }
});
