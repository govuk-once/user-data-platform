import { environmentLongNames } from './environment';

/**
 * Connection details for the identifier-exchange (IDX) service, which runs in
 * its own account. They are stored as a JSON SSM parameter in the UDP account
 * (see idxParameterName) and looked up at synth time. Values come from the IDX
 * stack outputs once UDP is registered as an IDX consumer. Each principal (see
 * identifierExchangePrincipals) has its own role and config secret there:
 *
 *   {
 *     "configKeyArn": "<ConsumerConfigKeyArn>",
 *     "principals": {
 *       "create-user": {
 *         "configSecretArn": "<the principal's ConfigSecretArn, full ARN with suffix>",
 *         "consumerRoleArn": "<the principal's RoleArn>"
 *       }
 *     }
 *   }
 *
 * Leave the parameter unset until the environment is onboarded. The
 * `enableIdx` feature flag must stay off in any environment without it.
 */
export interface IdxPrincipalConfig {
  readonly configSecretArn: string;
  readonly consumerRoleArn: string;
}

export interface IdxConnectionConfig {
  readonly configKeyArn: string;
  /** Keyed by principal name, as in identifierExchangePrincipals. */
  readonly principals: Readonly<Record<string, IdxPrincipalConfig>>;
}

export const idxParameterName = (environment: string): string =>
  `/${environmentLongNames[environment]}/udp-param/udp/idx`;

const isArn = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('arn:');

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

  if (!isObject(parsed) || Object.keys(parsed).length === 0) {
    return undefined;
  }

  const invalid: string[] = [];
  if (!isArn(parsed.configKeyArn)) {
    invalid.push('configKeyArn');
  }

  const principals: Record<string, IdxPrincipalConfig> = {};
  if (!isObject(parsed.principals)) {
    invalid.push('principals');
  } else {
    for (const [name, principal] of Object.entries(parsed.principals)) {
      const config = isObject(principal) ? principal : {};
      const keys = ['configSecretArn', 'consumerRoleArn'] as const; // pragma: allowlist secret
      const bad = keys.filter((key) => !isArn(config[key]));
      invalid.push(...bad.map((key) => `principals.${name}.${key}`));
      if (bad.length === 0) {
        principals[name] = {
          configSecretArn: config.configSecretArn as string,
          consumerRoleArn: config.consumerRoleArn as string,
        };
      }
    }
  }

  if (invalid.length > 0) {
    throw new Error(
      `SSM parameter ${parameterName} is missing or has invalid: ${invalid.join(', ')}`,
    );
  }

  return { configKeyArn: parsed.configKeyArn as string, principals };
}
