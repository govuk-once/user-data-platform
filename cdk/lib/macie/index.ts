import type { App } from 'aws-cdk-lib';
import { Aspects } from 'aws-cdk-lib';

import { MacieStack } from './macie.stack.js';
import { MacieAccessAspect } from './macie-access-aspect.js';
import { ContextHelper } from '../utils/context-helper.js';

export interface MacieInstallProps {
  env: { account: string; region: string };
  description?: string;
}

export function Macie(app: App, props: MacieInstallProps): void {
  new MacieStack(app, `${ContextHelper.get(app, 'prefix')}-macie`, {
    env: props.env,
    description: props.description ?? 'Macie sensitive data discovery',
  });

  Aspects.of(app).add(new MacieAccessAspect());
}
