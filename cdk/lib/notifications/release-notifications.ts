import type { Stack } from 'aws-cdk-lib';
import { SlackChannelConfiguration } from 'aws-cdk-lib/aws-chatbot';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { GovUKTag } from '@govuk-connect/tag';
import { ContextHelper } from '../utils/context-helper.js';
import { SharedResources } from '../utils/shared-resources.js';

/**
 * The release notifications topic, and, once the Slack workspace and channel
 * are set in SSM, a Chatbot channel that posts it to Slack. One per
 * environment: PR deployments don't create it.
 */
export function createReleaseNotifications(stack: Stack, kmsKey: kms.IKey): void {
  const environment = ContextHelper.get(stack, 'environment');

  const releaseTopic = new sns.Topic(stack, 'ReleaseTopic', {
    topicName: `${environment}-release-notifications`,
    displayName: `${environment}-release-notifications`,
    masterKey: kmsKey,
  });
  GovUKTag.of(releaseTopic).DataClassification.OFFICIAL().Exposure.INTERNET_FACING().PII.FALSE();

  const ssmValue = StringParameter.valueFromLookup(
    stack,
    SharedResources.releaseParameter(stack),
    '{}',
  );

  let releaseConfig: { workspaceId?: string; channelId?: string } = {};
  try {
    releaseConfig = JSON.parse(ssmValue);
  } catch {
    console.log('JSON.parse(releaseConfig) error in MainStack');
  }

  if (!releaseConfig.workspaceId || !releaseConfig.channelId) {
    return;
  }

  const slack = new SlackChannelConfiguration(stack, `ReleaseSlackChannel`, {
    slackChannelConfigurationName: `${environment}-release-notifications`,
    slackWorkspaceId: releaseConfig.workspaceId,
    slackChannelId: releaseConfig.channelId,
    notificationTopics: [releaseTopic],
    guardrailPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('ReadOnlyAccess')],
  });
  GovUKTag.of(slack).DataClassification.OFFICIAL().Exposure.INTERNET_FACING().PII.FALSE();
  GovUKTag.buriedOf(slack, 'ReleaseSlackChannel/ConfigurationRole/Resource')
    .DataClassification.OFFICIAL()
    .Exposure.INTERNET_FACING()
    .PII.FALSE();

  slack.role?.addToPrincipalPolicy(
    new iam.PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: [kmsKey.keyArn],
    }),
  );
}
