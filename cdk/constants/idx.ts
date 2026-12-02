import { environmentLongNames } from './environment';

/**
 * Connection details for the identifier-exchange (IDX) service, which runs in
 * its own account. They are stored as a JSON SSM parameter in the UDP account
 * (see idxParameterName) and looked up at synth time. Values come from the IDX
 * stack outputs once UDP is registered as an IDX consumer (principal: the
 * createUser Lambda role):
 *
 * - configSecretArn: the principal's `ConfigSecretArn` (full ARN, with suffix)
 * - configKeyArn:    `ConsumerConfigKeyArn`
 * - consumerRoleArn: the principal's `RoleArn`
 *
 *
 * Leave the parameter unset until the environment is onboarded. The
 * `enableIdx` feature flag must stay off in any environment without it.
 */
export interface IdxConnectionConfig {
  readonly configSecretArn: string;
  readonly configKeyArn: string;
  readonly consumerRoleArn: string;
}

export const idxParameterName = (environment: string): string =>
  `/${environmentLongNames[environment]}/udp-param/udp/idx`;

const requiredKeys: (keyof IdxConnectionConfig)[] = [
  'configSecretArn', // pragma: allowlist secret
  'configKeyArn',
  'consumerRoleArn',
];

/**
 * Parses the IDX SSM parameter value. Returns undefined when the parameter is
 * unset (the lookup default '{}'), and throws when it is set but malformed so
 * a bad value fails the synth instead of silently dropping IDX access.
 */
export function parseIdxConfig(
  value: string,
  parameterName: string,
): IdxConnectionConfig | undefined {
  // Placeholder CDK returns before a lookup has been resolved.
  if (value.startsWith('dummy-value-for-')) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`SSM parameter ${parameterName} is not valid JSON`);
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Object.keys(parsed).length === 0
  ) {
    return undefined;
  }

  const config = parsed as Record<string, unknown>;
  const invalid = requiredKeys.filter(
    (key) =>
      typeof config[key] !== 'string' ||
      !(config[key] as string).startsWith('arn:'),
  );
  if (invalid.length > 0) {
    throw new Error(
      `SSM parameter ${parameterName} is missing or has invalid: ${invalid.join(', ')}`,
    );
  }

  return {
    configSecretArn: config.configSecretArn as string,
    configKeyArn: config.configKeyArn as string,
    consumerRoleArn: config.consumerRoleArn as string,
  };
}
