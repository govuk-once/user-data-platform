import type { Stack } from 'aws-cdk-lib';
import type * as apigateway from 'aws-cdk-lib/aws-apigateway';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import {
  ConsumerConfigConstruct,
  type ExternalConsumerConfig,
} from '../constructs/consumer-config-construct.js';
import {
  type IamConsumerConfig,
  IamConsumerConstruct,
} from '../constructs/iam-consumer-construct.js';
import {
  type ConsumerThrottleConfig,
  ConsumerUsagePlanConstruct,
} from '../constructs/consumer-usage-plan-construct.js';
import { SharedResources } from '../utils/shared-resources.js';

export type ExternalConsumers = Record<string, ExternalConsumerConfig & { vpcEndpointId?: string }>;

/**
 * External API consumers (FLEX, UNS...), from the shared SSM parameter at
 * synth time. Empty when the parameter is unset or not valid JSON.
 */
export function loadExternalConsumers(stack: Stack): ExternalConsumers {
  const ssmValue = StringParameter.valueFromLookup(
    stack,
    SharedResources.externalConsumersParameter(stack),
    '{}',
  );
  try {
    return JSON.parse(ssmValue) as ExternalConsumers;
  } catch {
    console.log('JSON.parse(externalConsumers) error externalConsumers in MainStack');
    return {};
  }
}

/** VPC endpoints external consumers call the private API through. */
export const consumerVpcEndpointIds = (consumers: ExternalConsumers): string[] =>
  Object.values(consumers)
    .map((c) => c.vpcEndpointId)
    .filter((id): id is string => !!id);

/** IAM and throttling for every consumer, plus the internal e2e `test` consumer. */
export function consumerConfigs(externalConsumers: ExternalConsumers): {
  iam: Record<string, IamConsumerConfig>;
  throttle: Record<string, ConsumerThrottleConfig>;
} {
  const iam: Record<string, IamConsumerConfig> = {
    test: {
      permissions: ['read', 'write', 'delete'],
      description: 'Internal E2E test consumer {codebuild}',
    },
  };

  const throttle: Record<string, ConsumerThrottleConfig> = {
    test: { rateLimit: 500, burstLimit: 1000 },
  };

  for (const [consumerName, consumerConfig] of Object.entries(externalConsumers)) {
    iam[consumerName] = {
      permissions: consumerConfig.permissions,
      accountId: consumerConfig.accountId,
      principalArns: consumerConfig.principalArns,
      externalId: consumerConfig.externalId,
      description: consumerConfig.description,
    };

    throttle[consumerName] = {
      rateLimit: consumerConfig.rateLimit,
      burstLimit: consumerConfig.burstLimit,
    };
  }

  return { iam, throttle };
}

export interface Consumers {
  e2eTestConsumerRole?: IRole;
  e2eTestConsumerApiKeyValue?: string;
  e2eTestConsumerSecret?: ISecret;
}

/**
 * Per-consumer IAM roles, usage plans and API keys, and (when there are
 * external consumers) the config secret each consumer reads.
 */
export function createConsumers(
  stack: Stack,
  api: apigateway.RestApi,
  externalConsumers: ExternalConsumers,
): Consumers {
  const configs = consumerConfigs(externalConsumers);

  const iamConsumers = new IamConsumerConstruct(stack, 'IamConsumers', {
    api,
    consumers: configs.iam,
  });

  const usagePlans = new ConsumerUsagePlanConstruct(stack, `UsagePlans`, {
    api,
    consumers: configs.throttle,
  });

  const consumers: Consumers = {
    e2eTestConsumerApiKeyValue: usagePlans.apiKeyValues.get('test'),
    e2eTestConsumerRole: iamConsumers.consumerRoles.get('test'),
  };

  if (Object.keys(externalConsumers).length > 0) {
    const consumerConfig = new ConsumerConfigConstruct(stack, 'ConsumerConfig', {
      region: stack.region,
      accountId: stack.account,
      consumerRoles: iamConsumers.consumerRoles,
      externalConsumers,
      apiUrl: api.url,
      apiKeyValues: usagePlans.apiKeyValues,
    });

    consumers.e2eTestConsumerSecret = consumerConfig.consumerSecrets.get('flex');
  }

  return consumers;
}
