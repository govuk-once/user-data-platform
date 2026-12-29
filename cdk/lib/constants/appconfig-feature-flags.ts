import type { AppConfigFeatureFlags } from '../constructs/appconfig-construct.js';
import { GovUkOnceEnvironments } from './environment.js';

export const featureFlagsByEnvironment: Record<string, AppConfigFeatureFlags> = {
  [GovUkOnceEnvironments.Dev]: {
    version: '1',
    flags: {
      enableNewIdentityFlow: {
        name: 'Enable new identity flow',
        description: 'Turns on the new identity creation flow',
      },
      enableIdx: {
        name: 'Enable IDX',
        description: 'Links new app users to their udpId in the identifier-exchange (IDX) service',
      },
    },
    values: {
      enableNewIdentityFlow: {
        enabled: true,
      },
      enableIdx: {
        enabled: true,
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
        description: 'Links new app users to their udpId in the identifier-exchange (IDX) service',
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
        description: 'Links new app users to their udpId in the identifier-exchange (IDX) service',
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
