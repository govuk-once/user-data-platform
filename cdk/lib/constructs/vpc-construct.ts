import { Construct } from 'constructs';
import { CfnOutput, Fn, Stack } from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Checkov } from '../checkov/checkov';

import {
  getS3ObjectLockDefaultRetentionPeriod,
  getRemovalPolicy,
  GovUkOnceEnvironments,
} from 'cdk/constants/environment';

export interface VpcConstructProps {
  readonly environment: string;
  readonly vpcCidr?: string;
  readonly maxAzs?: number;
  readonly kmsKey?: kms.IKey;
  /**
   * Central Next Gen SOC bucket that receives a copy of all VPC flow logs
   * (from SSM, set via the params repo). When unset, no SOC flow log is created.
   */
  readonly socFlowLogBucketName?: string;
}

/** Local CloudWatch copy of VPC flow logs is kept for 6 months (SOC requirement). */
const FLOW_LOG_RETENTION = logs.RetentionDays.SIX_MONTHS;

const ADMIN_PORTS: Record<string, { port: number; ruleNumber: number }> = {
  SSH: { port: 22, ruleNumber: 50 },
  RDP: { port: 3389, ruleNumber: 51 },
  // Other Admin ports to consider...
  // Telnet: { port: 23, ruleNumber: 52 },
  // AltWebAdmin8080: { port: 8080, ruleNumber: 53 },
  // AltWebAdmin8443: { port: 8443, ruleNumber: 54 },
  // WebminControlPanel: { port: 10000, ruleNumber: 54 },
};

export class VpcConstruct extends Construct {
  public vpc!: ec2.Vpc;
  public vpcEndpointSecurityGroup!: ec2.SecurityGroup;
  public lambdaSecurityGroup!: ec2.SecurityGroup;
  public dynamoDbEndpoint!: ec2.InterfaceVpcEndpoint;
  public s3Endpoint!: ec2.InterfaceVpcEndpoint;
  public kmsEndpoint!: ec2.InterfaceVpcEndpoint;
  public cognitoEndpoint!: ec2.InterfaceVpcEndpoint;
  public cloudwatchEndpoint!: ec2.InterfaceVpcEndpoint;
  public executeApiEndpoint!: ec2.InterfaceVpcEndpoint;
  public codebuildSecurityGroup!: ec2.SecurityGroup;
  public codeBuildEndpoint!: ec2.InterfaceVpcEndpoint;
  public ecrApiEndpoint!: ec2.InterfaceVpcEndpoint;
  public secretsManagerEndpoint!: ec2.InterfaceVpcEndpoint;
  public sqsEndpoint!: ec2.InterfaceVpcEndpoint;
  public ecrDockerEndpoint!: ec2.InterfaceVpcEndpoint;
  public stsEndpoint!: ec2.InterfaceVpcEndpoint;
  public appConfigDataEndpoint!: ec2.InterfaceVpcEndpoint;
  public nacl!: ec2.NetworkAcl;
  public flowLogGroup!: logs.LogGroup;
  public flowLogBucket!: s3.Bucket;
  private readonly stack: Stack;
  private readonly environment: string;
  private readonly maxAzs: number | undefined;
  private readonly kmsKey: kms.IKey | undefined;
  private readonly vpcCidr: string;
  private readonly socFlowLogBucketName: string | undefined;
  public readonly dynamoDbEndpointUrl: string;

  constructor(scope: Construct, id: string, props: VpcConstructProps) {
    super(scope, id);

    this.stack = Stack.of(this);

    this.environment = props.environment;
    this.maxAzs = props.maxAzs ?? 2;
    this.vpcCidr = props.vpcCidr ?? '10.0.0.0/16'; // NOSONAR - safe default CIDR for internal VPC, overridable via props
    this.kmsKey = props.kmsKey;
    this.socFlowLogBucketName = props.socFlowLogBucketName;

    /**
     * VPC: isolated private subnets, no NAT gateway, DNS enabled,
     * endpoint security group allowing HTTPS from VPC CIDR.
     */
    this.setupVPC();

    /**
     * Lambda security group: DNS and HTTPS ingress from VPC CIDR,
     * egress restricted to VPC endpoints and DNS resolver.
     */
    this.setupLambdaSecurityGroup();

    /**
     * CodeBuild security group: egress restricted to VPC endpoints
     * and DNS resolver only, no inbound allowed.
     */
    this.setupcCodebuildSecurityGroup();

    /**
     * Private interface endpoints for KMS, API Gateway, Cognito,
     * CloudWatch, ECR, SQS, DynamoDB, S3, STS, and Secrets Manager.
     */
    this.setupVpcEndpoints();

    /**
     * NACL for isolated subnets: denies inbound admin ports (SSH, RDP),
     * allows all traffic within the VPC CIDR.
     */
    this.setupPrivateIsolatedNacl();

    /**
     * S3 for VPC flow logs with environment-scoped removal policy
     * and KMS encryption.
     */
    this.setupLogS3Bucket();

    /**
     * Flow logs to a local CloudWatch log group (6 month retention), and to
     * the central Next Gen SOC S3 bucket if configured, else the local bucket.
     */
    this.setupFlowLogs();

    /**
     * Outputs
     */
    this.emitOutputs();

    this.dynamoDbEndpointUrl = this.extractEndpointUrl(this.dynamoDbEndpoint);
  }

  private setupVPC() {
    this.vpc = new ec2.Vpc(this, 'vpc', {
      vpcName: `udp-api-vpc-${this.environment}`,
      ipAddresses: ec2.IpAddresses.cidr(this.vpcCidr),
      maxAzs: this.maxAzs,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'private-egres',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
        {
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
    });

    // VPC Security Group and Rules
    this.vpcEndpointSecurityGroup = new ec2.SecurityGroup(
      this,
      'vpcEndpointSg',
      {
        vpc: this.vpc,
        securityGroupName: `vpc-endpoint-sg-${this.environment}`,
        description:
          'Security Group for VPC endpoint - allows https from VPC CIDR',
        allowAllOutbound: true,
      },
    );

    this.vpcEndpointSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(443),
      'Allow Https From VPC CIDR',
    );
  }

  private setupLambdaSecurityGroup() {
    this.lambdaSecurityGroup = new ec2.SecurityGroup(this, 'lambdaSg', {
      vpc: this.vpc,
      securityGroupName: `vpc-lambda-sg-${this.environment}`,
      description:
        'Security Group for lambda functions in VPC - outbound to VPC only',
      allowAllOutbound: false,
    });

    this.lambdaSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.udp(53),
      'Allow DNS (tcp) to vcp resolver',
    );

    this.lambdaSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(53),
      'Allow DNS (tcp) to vcp resolver',
    );

    this.lambdaSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Allow HTTPS to VPC endpoints',
    );

    this.lambdaSecurityGroup.addEgressRule(
      this.vpcEndpointSecurityGroup,
      ec2.Port.tcp(443),
      'Allow HTTPS to VPC interface endpoints',
    );

    this.lambdaSecurityGroup.addEgressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.udp(53),
      'Allow DNS (UDP) to VPC resolver',
    );

    this.lambdaSecurityGroup.addEgressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(53),
      'Allow DNS (TCP) to VPC resolver',
    );

    this.vpcEndpointSecurityGroup.addIngressRule(
      this.lambdaSecurityGroup,
      ec2.Port.tcp(443),
      'Allow Http from lambda security group',
    );
  }

  private setupcCodebuildSecurityGroup() {
    this.codebuildSecurityGroup = new ec2.SecurityGroup(this, 'CodeBuildSG', {
      vpc: this.vpc,
      securityGroupName: `codebuild-sg-${this.environment}`,
      description:
        this.environment === GovUkOnceEnvironments.Prod
          ? 'Security group for CodeBuild with NAT gateway access' // Keep the existing description to avoid replacing the named security group during prod deployment.
          : 'Security group for CodeBuild e2e, outbound to VPC endpoints only',
      allowAllOutbound: false,
    });

    this.codebuildSecurityGroup.addEgressRule(
      this.vpcEndpointSecurityGroup,
      ec2.Port.tcp(443),
      'Allow HTTPS to VPC interface endpoints',
    );

    this.codebuildSecurityGroup.addEgressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.udp(53),
      'Allow DNS (UDP) to VPC resolver',
    );

    this.codebuildSecurityGroup.addEgressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(53),
      'Allow DNS (TCP) to VPC resolver',
    );

    this.vpcEndpointSecurityGroup.addIngressRule(
      this.codebuildSecurityGroup,
      ec2.Port.tcp(443),
      'Allow HTTPS from CodeBuild security group',
    );
  }

  private setupVpcEndpoints() {
    this.kmsEndpoint = this.vpc.addInterfaceEndpoint('kmsEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.KMS,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    this.executeApiEndpoint = this.vpc.addInterfaceEndpoint(
      'ExcecuteApiEndpoint',
      {
        service: ec2.InterfaceVpcEndpointAwsService.APIGATEWAY,
        securityGroups: [this.vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
        subnets: {
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      },
    );

    this.cognitoEndpoint = this.vpc.addInterfaceEndpoint('CognitoIdpEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.COGNITO_IDP,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    this.cloudwatchEndpoint = this.vpc.addInterfaceEndpoint(
      'CloudwatchEndpoint',
      {
        service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
        securityGroups: [this.vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
        subnets: {
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      },
    );

    this.codeBuildEndpoint = this.vpc.addInterfaceEndpoint(
      'CodeBuildEndpoint',
      {
        service: ec2.InterfaceVpcEndpointAwsService.CODEBUILD,
        securityGroups: [this.vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
        subnets: {
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      },
    );

    this.ecrApiEndpoint = this.vpc.addInterfaceEndpoint('EcrApiEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.ECR,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    this.secretsManagerEndpoint = this.vpc.addInterfaceEndpoint(
      'SecretManagerEndpoint',
      {
        service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
        securityGroups: [this.vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
        subnets: {
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      },
    );

    this.sqsEndpoint = this.vpc.addInterfaceEndpoint('SqsEnpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.SQS,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    this.dynamoDbEndpoint = this.vpc.addInterfaceEndpoint('dynamoDbEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.DYNAMODB,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: false, // DynamoDB PrivateLink does not support private/hybrid DNS
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    this.dynamoDbEndpoint.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: [
          'dynamodb:BatchGetItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:Scan',
          'dynamodb:UpdateItem',
        ],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:PrincipalAccount': this.stack.account,
          },
        },
      }),
    );

    this.s3Endpoint = this.vpc.addInterfaceEndpoint('s3Endpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.S3,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
      privateDnsOnlyForInboundResolverEndpoint:
        ec2.VpcEndpointPrivateDnsOnlyForInboundResolverEndpoint.ALL_RESOLVERS,
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    this.s3Endpoint.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: [
          's3:GetObject',
          's3:GetObjectVersion',
          's3:PutObject',
          's3:DeleteObject',
          's3:ListBucket',
          's3:GetBucketLocation',
          's3:GetBucketAcl',
        ],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:PrincipalAccount': this.stack.account,
          },
        },
      }),
    );

    this.ecrDockerEndpoint = this.vpc.addInterfaceEndpoint(
      'EcrDockerEndpoint',
      {
        service: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
        securityGroups: [this.vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
        subnets: {
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      },
    );

    this.stsEndpoint = this.vpc.addInterfaceEndpoint('StsEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.STS,
      securityGroups: [this.vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
      subnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
    });

    // Lambdas read feature flags from AppConfig at runtime.
    this.appConfigDataEndpoint = this.vpc.addInterfaceEndpoint(
      'AppConfigDataEndpoint',
      {
        service: ec2.InterfaceVpcEndpointAwsService.APPCONFIGDATA,
        securityGroups: [this.vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
        subnets: {
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      },
    );
  }

  private setupPrivateIsolatedNacl() {
    this.nacl = new ec2.NetworkAcl(this, 'RestrictedNacl', {
      vpc: this.vpc,
      networkAclName: `udp-restricted-nacl-${this.environment}`,
    });

    for (const [service, config] of Object.entries(ADMIN_PORTS)) {
      this.nacl.addEntry(`DenyInbound${service}`, {
        ruleNumber: config.ruleNumber,
        cidr: ec2.AclCidr.anyIpv4(),
        traffic: ec2.AclTraffic.tcpPort(config.port),
        direction: ec2.TrafficDirection.INGRESS,
        ruleAction: ec2.Action.DENY,
      });
    }

    this.nacl.addEntry('AllowAllInbound', {
      ruleNumber: 100,
      cidr: ec2.AclCidr.ipv4(this.vpcCidr),
      traffic: ec2.AclTraffic.allTraffic(),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: ec2.Action.ALLOW,
    });

    this.nacl.addEntry('AllowAllOutbound', {
      ruleNumber: 100,
      cidr: ec2.AclCidr.ipv4(this.vpcCidr),
      traffic: ec2.AclTraffic.allTraffic(),
      direction: ec2.TrafficDirection.EGRESS,
      ruleAction: ec2.Action.ALLOW,
    });

    this.vpc.isolatedSubnets.forEach((subnet, index) => {
      new ec2.SubnetNetworkAclAssociation(
        this,
        `IsolatedSubnetNaclAssoc${index}`,
        {
          subnet,
          networkAcl: this.nacl,
        },
      );
    });

    this.setupUnusedSubnetsDenyAllNacl();
  }

  /**
   * The public and private-egres subnets are kept only to reserve their CIDR
   * ranges (removing them would shift the isolated subnet CIDRs and force
   * replacement). Nothing is deployed into them, so they are associated with
   * a custom NACL that has no entries: only the implicit "*" DENY rules apply,
   * blocking all ingress and egress instead of the default NACL's allow-all.
   */
  private setupUnusedSubnetsDenyAllNacl() {
    const denyAllNacl = new ec2.NetworkAcl(this, 'DenyAllNacl', {
      vpc: this.vpc,
      networkAclName: `udp-deny-all-nacl-${this.environment}`,
    });

    this.vpc.publicSubnets.forEach((subnet, index) => {
      new ec2.SubnetNetworkAclAssociation(
        this,
        `PublicSubnetDenyAllNaclAssoc${index}`,
        { subnet, networkAcl: denyAllNacl },
      );
    });

    this.vpc.privateSubnets.forEach((subnet, index) => {
      new ec2.SubnetNetworkAclAssociation(
        this,
        `PrivateEgressSubnetDenyAllNaclAssoc${index}`,
        { subnet, networkAcl: denyAllNacl },
      );
    });
  }

  private setupLogS3Bucket() {
    this.flowLogBucket = new s3.Bucket(this, 'VpcFlowLogsBucket', {
      bucketName: `udp-vpc-flow-logs-${this.environment}-${this.stack.account}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.kmsKey, // SSE-KMS using stack KMS key
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, // No public access
      enforceSSL: true,
      versioned: true, // Required for ObjectLock
      objectLockEnabled: true, // Immutable logs
      objectLockDefaultRetention: getS3ObjectLockDefaultRetentionPeriod(
        this.environment,
      ),
      removalPolicy: getRemovalPolicy(this.environment),
    });

    Checkov.suppressAWS18(this.flowLogBucket);
  }

  private setupFlowLogs() {
    // Not `/aws/vpc/flow-logs-{env}`: that group was retained in stag/prod when
    // the original CloudWatch flow log was removed, so the name is taken.
    this.flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogGroup', {
      logGroupName: `/aws/vpc/udp-api-vpc-flow-logs-${this.environment}`,
      retention: FLOW_LOG_RETENTION,
      removalPolicy: getRemovalPolicy(this.environment),
      encryptionKey: this.kmsKey,
    });

    this.vpc.addFlowLog('FlowLogCloudWatch', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(this.flowLogGroup),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });

    if (this.socFlowLogBucketName) {
      // Cross-account bucket owned by SOC: its bucket policy grants
      // delivery.logs.amazonaws.com write access, so nothing to grant here.
      const socBucket = s3.Bucket.fromBucketName(
        this,
        'SocFlowLogBucket',
        this.socFlowLogBucketName,
      );

      this.vpc.addFlowLog('FlowLogSoc', {
        destination: ec2.FlowLogDestination.toS3(socBucket),
        trafficType: ec2.FlowLogTrafficType.ALL,
      });
      return;
    }

    // Until SOC is configured, keep an S3 copy in the local bucket.
    this.vpc.addFlowLog('FlowLogS3', {
      destination: ec2.FlowLogDestination.toS3(
        this.flowLogBucket,
        'vpc-flow-logs/',
      ),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });
  }

  private emitOutputs() {
    new CfnOutput(this, 'VpcId', {
      value: this.vpc.vpcId,
      description: 'VPC ID',
    });

    new CfnOutput(this, 'VpcCidr', {
      value: this.vpc.vpcCidrBlock,
      description: 'VPC Cidr Block',
    });

    new CfnOutput(this, 'excecuteApiEnpointId', {
      value: this.executeApiEndpoint.vpcEndpointId,
      description: 'VPC Endpoint Id for Api Gateway execute-api',
    });
  }

  private extractEndpointUrl(endpoint: ec2.InterfaceVpcEndpoint): string {
    const dnsEntry = Fn.select(0, endpoint.vpcEndpointDnsEntries);
    const dnsName = Fn.select(1, Fn.split(':', dnsEntry));
    return `https://${dnsName}`;
  }
}
