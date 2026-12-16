import { Construct } from 'constructs';
import { Stack, StackProps, CfnOutput } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as signer from 'aws-cdk-lib/aws-signer';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { VpcConstruct } from '../constructs/vpc-construct';
import { KmsConstruct } from '../constructs/kms-construct';
import { GovUKTag } from '@govuk-connect/tag';
import {
  environmentLongNames,
  GovUkOnceEnvironments,
} from 'cdk/constants/environment';

export interface VpcStackProps extends StackProps {
  readonly environment: string;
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

    const {
      environment,
      vpcCidr,
      maxAzs,
      // enablePrivateLink = false,
      // privateLinkAllowedPrincipalArns = [],
    } = props;

    const kmsConstruct = new KmsConstruct(this, 'kms', {
      environment,
      namePrefix: 'vpc',
    });

    const vpcConstuct = new VpcConstruct(this, 'vpc', {
      environment,
      vpcCidr,
      maxAzs,
      kmsKey: kmsConstruct.key,
      socFlowLogBucketName: this.lookupSocFlowLogBucketName(environment),
    });

    GovUKTag.of(vpcConstuct)
      .DataClassification.OFFICIAL_SENSITIVE()
      .Exposure.ISOLATED()
      .PII.TRUE();

    this.vpc = vpcConstuct.vpc;
    this.vpcEndpointSecurityGroup = vpcConstuct.vpcEndpointSecurityGroup;
    this.lambdaSecurityGroup = vpcConstuct.lambdaSecurityGroup;
    this.executeApiEndpointId = vpcConstuct.executeApiEndpoint.vpcEndpointId;
    this.codeBuildSecurityGroup = vpcConstuct.codebuildSecurityGroup;
    this.dynamoDbEndpointUrl = vpcConstuct.dynamoDbEndpointUrl;

    this.lambdaSigningProfile = new signer.SigningProfile(
      this,
      'LambdaSigningProfile',
      {
        platform: signer.Platform.AWS_LAMBDA_SHA384_ECDSA,
      },
    );

    // Temporary migration safeguard: the currently deployed prod-sar stack
    // still imports this CDK-generated VPC ID export.
    // Remove once prod-sar has been updated and no longer imports it.
    if (environment === GovUkOnceEnvironments.Prod) {
      this.exportValue(this.vpc.vpcId);
    }

    new CfnOutput(this, 'LambdaSigningProfileName', {
      value: this.lambdaSigningProfile.signingProfileName,
      exportName: `${id}-LambdaSigningProfileName`,
      description:
        'AWS Signer profile name used to sign Lambda deployment packages',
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

      GovUKTag.of(subnet)
        .DataClassification.OFFICIAL_SENSITIVE()
        .Exposure.ISOLATED()
        .PII.TRUE();
    });
  }

  /**
   * Central Next Gen SOC bucket for VPC flow logs, from the params repo
   * (`{"bucketName": "..."}`). Looked up at synth time so the SOC flow log is
   * only created once the parameter is set.
   */
  private lookupSocFlowLogBucketName(environment: string): string | undefined {
    const param = `/${environmentLongNames[environment]}/udp-param/udp/socVpcFlowLogs`;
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
