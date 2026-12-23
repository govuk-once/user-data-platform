import type { Environment } from 'aws-cdk-lib';

/**
 * Process-level settings for the app. Everything else (environment, names)
 * comes from CDK context through ContextHelper.
 */

/** Isolates a deployment, e.g. a developer's or `pr-123`. Unset for shared environments. */
export const developerId: string | undefined = process.env.DEVELOPER_ID || undefined;

export const awsEnv: Required<Environment> = {
  account: process.env.CDK_DEFAULT_ACCOUNT!,
  region: process.env.CDK_DEFAULT_REGION!,
};

/** Role the pipeline deploys with; SAR needs it to read results. */
export const deploymentRoleArn: string | undefined = process.env.CDK_DEPLOYMENT_ROLE_ARN;

/** Appended to stack descriptions, e.g. ` for pr-123`. */
export const stackDescriptionSuffix = developerId ? ` for ${developerId}` : '';
