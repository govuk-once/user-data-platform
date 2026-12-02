import { AppConfigFeatureFlags } from '../lib/constructs/appconfig-construct';
import { GovUkOnceEnvironments } from './environment';

export const featureFlagsByEnvironment: Record<string, AppConfigFeatureFlags> =
  {
    [GovUkOnceEnvironments.Dev]: {
      version: '1',
      flags: {
        enableNewIdentityFlow: {
          name: 'Enable new identity flow',
          description: 'Turns on the new identity creation flow',
        },
        enableIdx: {
          name: 'Enable IDX',
          description:
            'Links new app users to their udpId in the identifier-exchange (IDX) service',
        },
      },
      values: {
        enableNewIdentityFlow: {
          enabled: true,
        },
        enableIdx: {
          enabled: false,
        },
      },
    },
    [GovUkOnceEnvironments.Stag]: {
      version: '1',
      flags: {
        enableNewIdentityFlow: {
          name: 'Enable new identity flow',
          description: 'Turns on the new identity creation flow',
        },
        enableIdx: {
          name: 'Enable IDX',
          description:
            'Links new app users to their udpId in the identifier-exchange (IDX) service',
        },
      },
      values: {
        enableNewIdentityFlow: {
          enabled: false,
        },
        enableIdx: {
          enabled: false,
        },
      },
    },
    [GovUkOnceEnvironments.Prod]: {
      version: '1',
      flags: {
        enableNewIdentityFlow: {
          name: 'Enable new identity flow',
          description: 'Turns on the new identity creation flow',
        },
        enableIdx: {
          name: 'Enable IDX',
          description:
            'Links new app users to their udpId in the identifier-exchange (IDX) service',
        },
      },
      values: {
        enableNewIdentityFlow: {
          enabled: false,
        },
        enableIdx: {
          enabled: false,
        },
      },
    },
  };
