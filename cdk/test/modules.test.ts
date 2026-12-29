import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Key } from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { describe, expect, it } from 'vitest';
import { routes as allRoutes } from '../../libs/utils/schemas/index.js';
import { routesFor } from '../lib/api/routes.js';
import { consumerConfigs, consumerVpcEndpointIds } from '../lib/consumers/consumers.js';
import { GovUkOnceEnvironments } from '../lib/constants/environment.js';
import { formatResource } from '../lib/monitoring/metrics.js';
import { VpcStack } from '../lib/stacks/vpc.stack.js';
import { ContextHelper } from '../lib/utils/context-helper.js';
import { consumeMainQueue, importSharedVpc } from '../lib/utils/import-shared-resources.js';
import { publishParameters } from '../lib/utils/publish-parameters.js';
import { SharedResources } from '../lib/utils/shared-resources.js';

const stackIn = (environment: 'dev' | 'stag' | 'prod') => {
  const app = new App();
  ContextHelper.setAll(app, { environment });
  return new Stack(app, 'Test');
};

describe('routesFor', () => {
  const disabled = Object.values(allRoutes).filter((r) => r.disableRoute);

  it('deploys every route in dev', () => {
    expect(routesFor(stackIn('dev'))).toEqual(allRoutes);
  });

  it.each(['stag', 'prod'] as const)('leaves disabled routes out of %s', (environment) => {
    const names = Object.values(routesFor(stackIn(environment))).map((r) => r.name);
    expect(disabled.length).toBeGreaterThan(0);
    for (const route of disabled) {
      expect(names).not.toContain(route.name);
    }
  });
});

describe('consumerConfigs', () => {
  it('always includes the internal e2e test consumer', () => {
    const { iam, throttle } = consumerConfigs({});
    expect(Object.keys(iam)).toEqual(['test']);
    expect(throttle.test).toEqual({ rateLimit: 500, burstLimit: 1000 });
  });

  it('maps each external consumer to IAM and throttle config', () => {
    const { iam, throttle } = consumerConfigs({
      flex: {
        permissions: ['read'],
        accountId: '111111111111',
        description: 'FLEX',
        rateLimit: 10,
        burstLimit: 20,
        vpcEndpointId: 'vpce-1',
      } as never,
    });
    expect(iam.flex).toMatchObject({ permissions: ['read'], accountId: '111111111111' });
    expect(throttle.flex).toEqual({ rateLimit: 10, burstLimit: 20 });
  });
});

describe('consumerVpcEndpointIds', () => {
  it('lists only consumers with an endpoint', () => {
    expect(consumerVpcEndpointIds({ a: { vpcEndpointId: 'vpce-1' }, b: {} } as never)).toEqual([
      'vpce-1',
    ]);
  });
});

describe('formatResource', () => {
  it('title-cases each segment', () => {
    expect(formatResource('udp-data-dev')).toBe('Udp-Data-Dev');
  });
});

describe('publishParameters', () => {
  it('publishes each value under its shared name and skips unset ones', () => {
    const stack = stackIn('dev');
    publishParameters(stack, SharedResources.mainStackParameters(stack), {
      apiId: 'abc123',
      sarQueueArn: undefined,
    });

    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::SSM::Parameter', 1);
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/udp/dev/main/api-id',
      Value: 'abc123',
    });
  });
});

describe('networkParameters', () => {
  it('ignores the developer ID, because every deployment shares the VPC', () => {
    const app = new App();
    ContextHelper.setAll(app, {
      environment: GovUkOnceEnvironments.Dev,
      developerId: 'pr-1',
    });

    const names = SharedResources.networkParameters(new Stack(app, 'Test'));
    expect(names.vpcId).toBe('/udp/dev/network/vpc-id');
  });
});

describe('shared resource lookups', () => {
  it('reads as many subnets as VpcStack publishes', () => {
    const app = new App();
    ContextHelper.setAll(app, { environment: 'dev' });
    const vpcStack = new VpcStack(app, 'dev-vpc', {
      env: { account: '123456789012', region: 'eu-west-2' },
    });
    const consumer = new Stack(app, 'Consumer');

    expect(importSharedVpc(consumer).isolatedSubnets).toHaveLength(
      vpcStack.vpc.isolatedSubnets.length,
    );
  });

  it('keeps the logical ID of the deployed queue mappings', () => {
    const stack = stackIn('dev');
    const fn = new lambda.Function(new Construct(stack, 'dsarRequest'), 'Function', {
      code: lambda.Code.fromInline('//'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
    });
    const queueArn = 'arn:aws:sqs:eu-west-2:123456789012:dsar';
    const kmsKey = Key.fromKeyArn(stack, 'Key', 'arn:aws:kms:eu-west-2:123456789012:key/abc');

    consumeMainQueue(fn, 'dsarQueue', { stack, queueArn, kmsKey, batchSize: 1 });

    const mappings = Template.fromStack(stack).findResources('AWS::Lambda::EventSourceMapping');
    // As deployed: a new ID would create a duplicate mapping, which Lambda rejects.
    expect(Object.keys(mappings)).toEqual([
      'dsarRequestFunctionSqsEventSourcedevmaindsarQueueQueueB81E83ADACF85CC9', // pragma: allowlist secret
    ]);
  });
});
