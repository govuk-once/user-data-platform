import { App, Stack } from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';
import { ContextHelper } from '../lib/utils/context-helper.js';
import { SharedResources } from '../lib/utils/shared-resources.js';

const stackFor = (environment: string, developerId?: string) => {
  const app = new App();
  ContextHelper.setAll(app, { environment: environment as 'dev', developerId });
  return new Stack(app, 'Test');
};

describe('ContextHelper', () => {
  it('names shared-environment resources without a prefix', () => {
    const stack = stackFor('prod');
    expect(ContextHelper.get(stack, 'prefix')).toBe('prod');
    expect(ContextHelper.get(stack, 'namePrefix')).toBe('');
    expect(ContextHelper.resourceName(stack, 'udp-data')).toBe('udp-data-prod');
    expect(ContextHelper.get(stack, 'longName')).toBe('production');
  });

  it('prefixes developer and PR deployments', () => {
    const stack = stackFor('dev', 'pr-123');
    expect(ContextHelper.get(stack, 'prefix')).toBe('pr-123-dev');
    expect(ContextHelper.resourceName(stack, 'udp-data')).toBe('pr-123-udp-data-dev');
  });

  it.each([
    ['dev', { isProd: false, isDev: true, isStageOrProd: false }],
    ['stag', { isProd: false, isDev: false, isStageOrProd: true }],
    ['prod', { isProd: true, isDev: false, isStageOrProd: true }],
  ])('derives the environment flags for %s', (environment, flags) => {
    const stack = stackFor(environment);
    expect(ContextHelper.get(stack, 'isProd')).toBe(flags.isProd);
    expect(ContextHelper.get(stack, 'isDev')).toBe(flags.isDev);
    expect(ContextHelper.get(stack, 'isStageOrProd')).toBe(flags.isStageOrProd);
  });

  it('drops the developer ID inside a stack shared across deployments', () => {
    const app = new App();
    ContextHelper.setAll(app, { environment: 'dev', developerId: 'pr-123' });
    const shared = new Stack(app, 'Vpc');
    ContextHelper.shareAcrossDeployments(shared);
    expect(ContextHelper.resourceName(shared, 'vpc')).toBe('vpc-dev');
    expect(ContextHelper.resourceName(new Stack(app, 'Other'), 'vpc')).toBe('pr-123-vpc-dev');
  });

  it('refuses an unknown or missing environment', () => {
    expect(() => ContextHelper.get(stackFor('production'), 'environment')).toThrow(
      /Unknown environment/,
    );
    expect(() => ContextHelper.get(new Stack(new App(), 'NoEnv'), 'environment')).toThrow(
      /Missing required CDK context key: "env"/,
    );
  });
});

describe('SharedResources', () => {
  // These names are read outside this repo (CI, FLEX, UNS, IDX): a change here
  // must be deliberate.
  it('keeps the deployed parameter names', () => {
    const stack = stackFor('stag', 'pr-7');
    expect(SharedResources.mainStackParameters(stack)).toEqual({
      dataTableStreamArn: '/udp/pr-7-stag/main/data-table-stream-arn',
      kmsKeyArn: '/udp/pr-7-stag/main/kms-key-arn',
      dbKmsKeyArn: '/udp/pr-7-stag/main/db-kms-key-arn',
      dynamoDbEndpointUrl: '/udp/pr-7-stag/main/dynamodb-endpoint-url',
      apiId: '/udp/pr-7-stag/main/api-id',
      apiUrl: '/udp/pr-7-stag/main/api-url',
      dsarQueueArn: '/udp/pr-7-stag/main/dsar-queue-arn',
      sarQueueArn: '/udp/pr-7-stag/main/sar-queue-arn',
      testConsumerRoleArn: '/udp/pr-7-stag/main/test-consumer-role-arn',
    });
    expect(SharedResources.identifierExchangeConsumerParameter(stack)).toBe(
      '/udp/pr-7-stag/main/identifier-exchange-consumer',
    );
    expect(SharedResources.udpIdentifiersParameters(stack).dsqlEndpoint).toBe(
      '/udp/pr-7-stag/udp-identifiers/dsql-endpoint',
    );
    expect(SharedResources.externalConsumersParameter(stack)).toBe(
      '/staging/udp-param/udp/externalConsumers',
    );
    expect(SharedResources.idxParameter(stack)).toBe('/staging/udp-param/udp/idx');
    expect(SharedResources.pairwiseUrnSecretName(stack)).toBe('/staging/udp/pairwise-urn');
    expect(SharedResources.createUserRoleName(stack)).toBe('pr-7-createUser-lambda-stag');
  });
});
