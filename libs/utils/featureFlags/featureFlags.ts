import { getAppConfig } from '@aws-lambda-powertools/parameters/appconfig';
import type { Logger } from '../logger/Logger';

/** Flags defined in cdk/constants/appconfig-feature-flags.ts. */
export type FeatureFlagName = 'enableNewIdentityFlow' | 'enableIdx';

type FeatureFlagValues = Record<string, { enabled?: boolean } | undefined>;

const DEFAULT_MAX_AGE_SECONDS = 60;

const DEPLOY_GATES: Partial<Record<FeatureFlagName, string>> = {
  enableIdx: 'IDX_ALLOWED',
};

/**
 * Reads a feature flag from the stack's AppConfig feature-flags profile.
 *
 * Values are cached per container for `maxAge` seconds. Any problem (missing
 * env vars, AppConfig unavailable, unknown flag) resolves to `false`, so the
 * existing behaviour is always the fallback.
 */
export async function isFeatureEnabled(
  flag: FeatureFlagName,
  options: { logger?: Logger; maxAge?: number } = {},
): Promise<boolean> {
  const gate = DEPLOY_GATES[flag];
  if (gate && process.env[gate] !== 'true') {
    options.logger?.warn('Feature flag is not allowed here, flag is off', {
      flag,
      gate,
    });
    return false;
  }

  const {
    APPCONFIG_APPLICATION_ID: application,
    APPCONFIG_ENVIRONMENT_ID: environment,
    APPCONFIG_PROFILE_ID: profile,
  } = process.env;

  if (!application || !environment || !profile) {
    options.logger?.warn('AppConfig is not configured, feature flag is off', {
      flag,
    });
    return false;
  }

  try {
    const flags = (await getAppConfig(profile, {
      application,
      environment,
      transform: 'json',
      maxAge: options.maxAge ?? DEFAULT_MAX_AGE_SECONDS,
    })) as unknown as FeatureFlagValues | undefined;

    return flags?.[flag]?.enabled === true;
  } catch (error) {
    options.logger?.warn('Failed to read feature flags, feature flag is off', {
      flag,
      error,
    });
    return false;
  }
}
