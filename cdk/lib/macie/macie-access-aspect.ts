import type { IAspect } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import type * as kms from 'aws-cdk-lib/aws-kms';

import { MacieAccess } from './macie-access.js';

export class MacieAccessAspect implements IAspect {
  visit(node: IConstruct): void {
    const wants = node.node.metadata.some((m) => m.type === 'macie:grant-key-decrypt');
    if (!wants) return;
    MacieAccess.grantKeyDecrypt(node as kms.IKey);
  }
}
