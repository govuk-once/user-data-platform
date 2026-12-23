import type { StackProps } from 'aws-cdk-lib';
import { CfnOutput, Stack } from 'aws-cdk-lib';
import type { ISecurityGroup, IVpc } from 'aws-cdk-lib/aws-ec2';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { CodeBuildPerfConstruct } from '../constructs/codebuild-perf-construct';
import type { Construct } from 'constructs';
import { Rule } from 'aws-cdk-lib/aws-events';
import { SnsTopic } from 'aws-cdk-lib/aws-events-targets';
import { GovUKTag } from '@govuk-connect/tag';

export interface PerfStackProps extends StackProps {
  readonly developerId?: string;
  readonly environment: string;
  readonly vpc: IVpc;
  readonly codeBuildSecurityGroup: ISecurityGroup;
  readonly apiEndpoint: string;
  readonly apiId: string;
  readonly e2eTestConsumerRole?: IRole;
  readonly e2eTestConsumerApiKeyValue?: string;
  readonly sourceBucketName: string;
  readonly identityTableName: string;
  readonly dataTableName: string;
}

export class PerfStack extends Stack {
  public readonly codebuildProject: CodeBuildPerfConstruct;

  constructor(scope: Construct, id: string, props: PerfStackProps) {
    super(scope, id, props);

    const {
      developerId,
      environment,
      vpc,
      codeBuildSecurityGroup,
      apiEndpoint,
      apiId,
      e2eTestConsumerRole,
      e2eTestConsumerApiKeyValue,
      sourceBucketName,
      identityTableName,
      dataTableName,
    } = props;

    const resourcePrefix = developerId ? `${developerId}-${environment}` : environment;

    this.codebuildProject = new CodeBuildPerfConstruct(this, 'CodeBuild', {
      developerId,
      environment,
      vpc,
      securityGroups: [codeBuildSecurityGroup],
      apiEndpoint,
      apiId,
      awsRegion: this.region,
      sourceBucket: sourceBucketName,
      e2eTestConsumerRole,
      e2eTestConsumerApiKeyValue,
      identityTableName,
      dataTableName,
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
