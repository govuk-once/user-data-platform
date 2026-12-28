import type { StackProps } from 'aws-cdk-lib';
import { CfnOutput, Duration, Stack } from 'aws-cdk-lib';
import type { ISecurityGroup, IVpc } from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import { ContextHelper } from '../utils/context-helper.js';

import { getRemovalPolicy, GovUkOnceEnvironments } from '../constants/environment.js';
import { CodeBuildE2EConstruct } from '../constructs/codebuild-e2e-construct.js';
import { Checkov } from '../checkov/checkov.js';
import { GovUKTag } from '@govuk-connect/tag';

export interface E2EStackProps extends StackProps {
  readonly vpc: IVpc;
  readonly codeBuildSecurityGroup: ISecurityGroup;
  readonly kmsKeyAlias: string;
  readonly apiEndpoint: string;
  readonly apiId: string;
  readonly e2eTestConsumerRole?: IRole;
  readonly e2eTestConsumerSecret?: ISecret;
  readonly e2eTestConsumerApiKeyValue?: string;
  readonly identityTableName: string;
  readonly kmsKeyArn?: string;
}

export class E2EStack extends Stack {
  public readonly codebuildProject: CodeBuildE2EConstruct;
  public readonly sourceBucket: Bucket;

  constructor(scope: Construct, id: string, props: E2EStackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const {
      vpc,
      codeBuildSecurityGroup,
      kmsKeyAlias,
      apiEndpoint,
      apiId,
      e2eTestConsumerRole,
      e2eTestConsumerSecret,
      e2eTestConsumerApiKeyValue,
      identityTableName,
      kmsKeyArn,
    } = props;

    const resourcePrefix = ContextHelper.get(this, 'prefix');

    const isDev = environment === GovUkOnceEnvironments.Dev;

    // Server access logging (ITHC S3 finding). Skipped in dev: PR stacks are
    // torn down with autoDeleteObjects, and S3 log delivery is best-effort and
    // delayed, so late log objects would make the logs bucket undeletable.
    const accessLogsBucket = isDev
      ? undefined
      : new Bucket(this, 'SourceAccessLogsBucket', {
          bucketName: `${resourcePrefix}-e2e-logs-${this.account}`,
          // Server access log destinations only support SSE-S3.
          encryption: BucketEncryption.S3_MANAGED,
          blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
          enforceSSL: true,
          versioned: true,
          removalPolicy: getRemovalPolicy(environment),
          lifecycleRules: [
            {
              expiration: Duration.days(360),
              noncurrentVersionExpiration: Duration.days(30),
            },
          ],
        });
    if (accessLogsBucket) {
      Checkov.suppressAWS18(accessLogsBucket);
      GovUKTag.of(accessLogsBucket).PII.FALSE().DataClassification.OFFICIAL().Exposure.INTERNAL();
    }

    this.sourceBucket = new Bucket(this, 'SourceBucket', {
      bucketName: `${resourcePrefix}-e2e-source-${this.account}`,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // deliberatly unversioned, holds onlu test source zips CI uploads and expire in 7 days
      versioned: false, // NOSONAR
      removalPolicy: getRemovalPolicy(environment),
      autoDeleteObjects: isDev,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: accessLogsBucket ? 'access-logs/' : undefined,
      lifecycleRules: [
        {
          expiration: Duration.days(7),
        },
      ],
    });
    Checkov.suppressAWS18(this.sourceBucket, !isDev);
    Checkov.suppressAWS21(this.sourceBucket);
    GovUKTag.of(this.sourceBucket).PII.TRUE().DataClassification.OFFICIAL().Exposure.INTERNAL();

    this.codebuildProject = new CodeBuildE2EConstruct(this, 'CodeBuild', {
      vpc,
      securityGroups: [codeBuildSecurityGroup],
      apiEndpoint,
      kmsKeyAlias,
      apiId,
      awsRegion: this.region,
      sourceBucketName: this.sourceBucket.bucketName,
      consumerConfigSecret: e2eTestConsumerSecret,
      e2eTestConsumerRole,
      e2eTestConsumerApiKeyValue,
      identityTableName,
      kmsKeyArn,
    });

    new CfnOutput(this, 'CodeBuildProjectName', {
      value: this.codebuildProject.project.projectName,
      description: 'Codebuild project name for E2E tests',
      exportName: `${id}-CodeBuildProjectName`,
    });

    new CfnOutput(this, 'CodeBuildProjectArn', {
      value: this.codebuildProject.project.projectArn,
      description: 'Codebuild project ARN for E2E tests',
      exportName: `${id}-CodeBuildProjectArn`,
    });

    new CfnOutput(this, 'SourceBucketName', {
      value: this.sourceBucket.bucketName,
      description: 's3 Bucket for codebuild source',
      exportName: `${id}-SourceBucketName`,
    });

    new CfnOutput(this, 'SourcePath', {
      value: `${resourcePrefix}/source.zip`,
      description: 's3 Codebuild Source path',
      exportName: `${id}-SourcePath`,
    });
  }
}
