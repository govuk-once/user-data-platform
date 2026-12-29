import type { Stack } from 'aws-cdk-lib';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { GovUKTag } from '@govuk-connect/tag';

/**
 * Publishes values other stacks need to SSM, under the names SharedResources
 * gives them, so those stacks can look them up instead of importing
 * CloudFormation exports. Values left undefined are not published.
 */
export function publishParameters<K extends string>(
  stack: Stack,
  names: Record<K, string>,
  values: Partial<Record<K, string>>,
): void {
  for (const key of Object.keys(values) as K[]) {
    const value = values[key];
    if (!value) continue;

    const param = new StringParameter(stack, `SharedParam-${key}`, {
      parameterName: names[key],
      stringValue: value,
    });
    GovUKTag.of(param).DataClassification.OFFICIAL().PII.FALSE();
  }
}
