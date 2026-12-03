import { Arn, ArnFormat } from 'aws-cdk-lib';
import { environmentLongNames } from './environment';

/**
 * Connection details for the identifier-exchange (IDX) service, which runs in
 * its own account. The SSM parameter (see idxParameterName) holds a single
 * value: the ARN of the consumer config secret IDX shares with us (its
 * `ConfigSecretArn` stack output, full ARN with suffix), e.g.
 *
 *   arn:aws:secretsmanager:eu-west-2:<idx-account>:secret:/<prefix>/consumers/udp/config-AbC123
 *
 * The secret holds the API URL, external ID and every principal's role ARN,
 * and is read at runtime, so IDX can add principals without any change here.
 * The IAM this needs is derived from the ARN.
 *
 * Leave the parameter unset until the environment is onboarded. The
 * `enableIdx` feature flag must stay off in any environment without it.
 */
export interface IdxConnectionConfig {
  readonly configSecretArn: string;
  /** Region and account of the IDX deployment, from the secret ARN. */
  readonly region: string;
  readonly accountId: string;
}

export const idxParameterName = (environment: string): string =>
  `/${environmentLongNames[environment]}/udp-param/udp/idx`;

/**
 * Parses the IDX SSM parameter value. Returns undefined when the parameter is
 * unset (the lookup default), and throws when it is set but not a Secrets
 * Manager ARN, so a bad value fails the synth instead of silently dropping
 * IDX access.
 */
export function parseIdxConfig(
  value: string,
  parameterName: string,
): IdxConnectionConfig | undefined {
  const configSecretArn = value.trim();

  // Unset: the lookup default, or the placeholder CDK returns before a
  // lookup has been resolved.
  if (
    configSecretArn === '' ||
    configSecretArn === '{}' ||
    configSecretArn.startsWith('dummy-value-for-')
  ) {
    return undefined;
  }

  const invalid = () =>
    new Error(
      `SSM parameter ${parameterName} must be the full ARN of the IDX consumer config secret, got: ${configSecretArn}`,
    );

  if (!configSecretArn.startsWith('arn:')) {
    throw invalid();
  }

  let components: ReturnType<typeof Arn.split>;
  try {
    components = Arn.split(configSecretArn, ArnFormat.COLON_RESOURCE_NAME);
  } catch {
    throw invalid();
  }

  const { service, resource, region, account, resourceName } = components;
  if (
    service !== 'secretsmanager' ||
    resource !== 'secret' ||
    !region ||
    !account ||
    !resourceName
  ) {
    throw invalid();
  }

  return { configSecretArn, region, accountId: account };
}
