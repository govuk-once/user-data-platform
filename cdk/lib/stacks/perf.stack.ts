import type { StackProps } from 'aws-cdk-lib';
import { CfnOutput, Stack } from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import { CodeBuildPerfConstruct } from '../constructs/codebuild-perf-construct.js';
import type { Construct } from 'constructs';
import { Rule } from 'aws-cdk-lib/aws-events';
import { SnsTopic } from 'aws-cdk-lib/aws-events-targets';
import { GovUKTag } from '@govuk-connect/tag';
import { ContextHelper } from '../utils/context-helper.js';
import {
  importCodeBuildSecurityGroup,
  importSharedVpc,
  lookup,
} from '../utils/import-shared-resources.js';
import { SharedResources } from '../utils/shared-resources.js';

export class PerfStack extends Stack {
  public readonly codebuildProject: CodeBuildPerfConstruct;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const mainParameters = SharedResources.mainStackParameters(this);

    const resourcePrefix = ContextHelper.get(this, 'prefix');

    this.codebuildProject = new CodeBuildPerfConstruct(this, 'CodeBuild', {
      vpc: importSharedVpc(this),
      securityGroups: [importCodeBuildSecurityGroup(this)],
      apiEndpoint: lookup(this, mainParameters.apiUrl),
      apiId: lookup(this, mainParameters.apiId),
      awsRegion: this.region,
      sourceBucket: SharedResources.e2eSourceBucketName(this),
      testConsumerRoleArn: lookup(this, mainParameters.testConsumerRoleArn),
      testConsumerApiKeySecretName: SharedResources.testConsumerApiKeySecretName(this),
      identityTableName: SharedResources.identityTableName(this),
      dataTableName: SharedResources.dataTableName(this),
    });

    const warningTopic = sns.Topic.fromTopicArn(
      this,
      'WarningTopic',
      `arn:aws:sns:${this.region}:${this.account}:${resourcePrefix}-warning-alarms`,
    );

    const perfTestFailureRule = new Rule(this, `PerfTestFailureRule`, {
      ruleName: `${resourcePrefix}-perf-test-failure`,
      description: `Alert on performance test failures for ${resourcePrefix}`,
      eventPattern: {
        source: ['aws.codebuild'],
        detailType: ['CodeBuild Build State Change'],
        detail: {
          'build-status': ['FAILED', 'STOPED', 'TIMED_OUT'],
          'project-name': [this.codebuildProject.project.projectName],
        },
      },
      targets: [new SnsTopic(warningTopic)],
    });
    GovUKTag.of(perfTestFailureRule).DataClassification.OFFICIAL().PII.FALSE();

    new CfnOutput(this, 'PerfCodeBuildProjectName', {
      value: this.codebuildProject.project.projectName,
      description: 'Codebuild project name for performance test',
      exportName: `${id}-PerfCodeBuildProjectName`,
    });

    new CfnOutput(this, 'PerfCodeBuildProjectArn', {
      value: this.codebuildProject.project.projectArn,
      description: 'Codebuild project ARN for performance test',
      exportName: `${id}-PerfCodeBuildProjectArn`,
    });
  }
}
