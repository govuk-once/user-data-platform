import type { Construct } from 'constructs';
import type { StackProps } from 'aws-cdk-lib';
import { Stack, CfnOutput, Fn } from 'aws-cdk-lib';
import type * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as signer from 'aws-cdk-lib/aws-signer';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { VpcConstruct } from '../constructs/vpc-construct.js';
import { KmsConstruct } from '../constructs/kms-construct.js';
import { GovUKTag } from '@govuk-connect/tag';
import { ContextHelper } from '../utils/context-helper.js';
import { createCodeSigningConfig } from '../utils/lambda.utils.js';
import { publishParameters } from '../utils/publish-parameters.js';
import { SharedResources } from '../utils/shared-resources.js';

export interface VpcStackProps extends StackProps {
  readonly vpcCidr?: string;
  readonly maxAzs?: number;
  readonly enablePrivateLink?: boolean;
  readonly privateLinkAllowedPrincipalArns?: string[];
}

export class VpcStack extends Stack {
  public readonly vpc: ec2.Vpc;
  public readonly vpcEndpointSecurityGroup: ec2.SecurityGroup;
  public readonly lambdaSecurityGroup: ec2.SecurityGroup;
  public readonly executeApiEndpointId: string;
  public readonly codeBuildSecurityGroup: ec2.SecurityGroup;
  public readonly dynamoDbEndpointUrl: string;
  public readonly lambdaSigningProfile: signer.SigningProfile;

  constructor(scope: Construct, id: string, props: VpcStackProps) {
    super(scope, id, props);
    // One VPC per environment, shared by every developer and PR deployment.
    ContextHelper.shareAcrossDeployments(this);

    const {
      vpcCidr,
      maxAzs,
      // enablePrivateLink = false,
      // privateLinkAllowedPrincipalArns = [],
    } = props;

    const kmsConstruct = new KmsConstruct(this, 'kms', {
      namePrefix: 'vpc',
    });

    const vpcConstuct = new VpcConstruct(this, 'vpc', {
      vpcCidr,
      maxAzs,
      kmsKey: kmsConstruct.key,
      socFlowLogBucketName: this.lookupSocFlowLogBucketName(),
    });

    GovUKTag.of(vpcConstuct).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED().PII.TRUE();

    this.vpc = vpcConstuct.vpc;
    this.vpcEndpointSecurityGroup = vpcConstuct.vpcEndpointSecurityGroup;
    this.lambdaSecurityGroup = vpcConstuct.lambdaSecurityGroup;
    this.executeApiEndpointId = vpcConstuct.executeApiEndpoint.vpcEndpointId;
    this.codeBuildSecurityGroup = vpcConstuct.codebuildSecurityGroup;
    this.dynamoDbEndpointUrl = vpcConstuct.dynamoDbEndpointUrl;

    this.lambdaSigningProfile = new signer.SigningProfile(this, 'LambdaSigningProfile', {
      platform: signer.Platform.AWS_LAMBDA_SHA384_ECDSA,
    });

    this.publishSharedParameters();

    this.retainExports(vpcConstuct.dynamoDbEndpoint);

    new CfnOutput(this, 'LambdaSigningProfileName', {
      value: this.lambdaSigningProfile.signingProfileName,
      exportName: `${id}-LambdaSigningProfileName`,
      description: 'AWS Signer profile name used to sign Lambda deployment packages',
    });

    new CfnOutput(this, 'VpcIdOutput', {
      value: this.vpc.vpcId,
      exportName: `${id}-vpcId`,
      description: 'VPC ID for cross stack reference',
    });

    new CfnOutput(this, 'VpcEndpointSecurityGroupIdOutput', {
      value: this.vpcEndpointSecurityGroup.securityGroupId,
      exportName: `${id}-vpcEndpointSecurityGroupId`,
      description: 'Security group id for VPC Endpoints',
    });

    new CfnOutput(this, 'lambdaSecurityGroupIdOutput', {
      value: this.lambdaSecurityGroup.securityGroupId,
      exportName: `${id}-lambdaSecurityGroupId`,
      description: 'Security group id for VPC Lambda Functions',
    });

    new CfnOutput(this, 'ExcexuteApiEndpointIdOutput', {
      value: this.executeApiEndpointId,
      exportName: `${id}-ExecuteApiEndpointId`,
      description: 'VPC Endpoint ID for api gateway excecute-api',
    });

    const privateSubnets = vpcConstuct.vpc.isolatedSubnets;
    privateSubnets.forEach((subnet, idx) => {
      new CfnOutput(this, `PrivateSubnet${idx}IdOutput`, {
        value: subnet.subnetId,
        exportName: `${id}-PrivateSubnet${idx}Id`,
        description: `Private subnet ${idx} ID`,
      });

      GovUKTag.of(subnet).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED().PII.TRUE();
    });
  }

  /** Publishes what other stacks need via SSM rather than CFN exports. */
  private publishSharedParameters(): void {
    const codeSigningConfig = createCodeSigningConfig(this, this.lambdaSigningProfile);
    // AZs come from the subnets, so both lists stay in the same order.
    const subnets = this.vpc.isolatedSubnets;
    const joined = (values: string[]) => Fn.join(',', values);

    publishParameters(this, SharedResources.networkParameters(this), {
      vpcId: this.vpc.vpcId,
      vpcCidr: this.vpc.vpcCidrBlock,
      isolatedSubnetIds: joined(subnets.map((subnet) => subnet.subnetId)),
      availabilityZones: joined(subnets.map((subnet) => subnet.availabilityZone)),
      lambdaSecurityGroupId: this.lambdaSecurityGroup.securityGroupId,
      codeBuildSecurityGroupId: this.codeBuildSecurityGroup.securityGroupId,
      executeApiEndpointId: this.executeApiEndpointId,
      dynamoDbEndpointUrl: this.dynamoDbEndpointUrl,
      codeSigningConfigArn: codeSigningConfig.codeSigningConfigArn,
    });
  }

  /**
   * Exports the deployed stacks imported before they looked these up in SSM.
   * CloudFormation can't delete an export until its last importer has been
   * redeployed. Remove once `aws cloudformation list-imports` shows none in
   * any environment.
   */
  private retainExports(dynamoDbEndpoint: ec2.InterfaceVpcEndpoint): void {
    for (const value of [
      this.vpc.vpcId,
      this.vpc.vpcCidrBlock,
      ...this.vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
      this.lambdaSecurityGroup.securityGroupId,
      this.codeBuildSecurityGroup.securityGroupId,
      this.executeApiEndpointId,
      this.lambdaSigningProfile.signingProfileVersionArn,
    ]) {
      this.exportValue(value);
    }
    this.exportStringListValue(dynamoDbEndpoint.vpcEndpointDnsEntries);
  }

  /**
   * Central Next Gen SOC bucket for VPC flow logs, from the params repo
   * (`{"bucketName": "..."}`). Looked up at synth time so the SOC flow log is
   * only created once the parameter is set.
   */
  private lookupSocFlowLogBucketName(): string | undefined {
    const param = SharedResources.socVpcFlowLogsParameter(this);
    const ssmValue = StringParameter.valueFromLookup(this, param, '{}');

    try {
      const { bucketName } = JSON.parse(ssmValue) as { bucketName?: string };
      return bucketName || undefined;
    } catch {
      // Also hit on the first synth pass, before the lookup has resolved.
      return undefined;
    }
  }
}
