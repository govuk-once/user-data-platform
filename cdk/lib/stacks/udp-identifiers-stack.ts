import { Aws, Duration, Fn, Stack, StackProps, Tags } from 'aws-cdk-lib';
import { CfnCluster } from 'aws-cdk-lib/aws-dsql';
import {
  InterfaceVpcEndpoint,
  InterfaceVpcEndpointService,
  IVpc,
  Peer,
  Port,
  SecurityGroup,
  SubnetSelection,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as signer from 'aws-cdk-lib/aws-signer';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Trigger } from 'aws-cdk-lib/triggers';
import { Construct } from 'constructs';
import { GovUKTag } from '@govuk-connect/tag';
import { GovUkOnceEnvironments } from '../macie';
import {
  getLogRetentionPeriod,
  getRemovalPolicy,
} from 'cdk/constants/environment';
import {
  createUserRoleName,
  udpIdentifiersParameterNames,
} from 'cdk/constants/shared-parameters';
import { LambdaApiConstruct } from '../constructs/lambda-construct';
import { KmsConstruct } from '../constructs/kms-construct';

const DSQL_PORT = 5432;

export interface UdpIdentifiersStackProps extends StackProps {
  developerId?: string;
  environment: string;
  stackPrefix: string;
  /**
   * Whether to create the PrivateLink endpoint for this cluster. Only one
   * private-DNS endpoint per DSQL service name can exist in a VPC, and the
   * live-schema cluster's endpoint already covers it where that stack is
   * deployed, if both clusters share a service identifier.
   */
  createDsqlVpcEndpoint: boolean;
  signingProfile: signer.SigningProfile;
}

/**
 * The Aurora DSQL cluster holding udp_identifiers (event source -> udpId),
 * the store of record for udpIds on the IDX path of createUser.
 *
 * Deploys before MainStack. It publishes the cluster's endpoint and ARN to
 * SSM for MainStack to read, and maps the createUser execution role (by its
 * fixed name) to a DSQL role, so neither stack exports anything.
 */
export class UdpIdentifiersStack extends Stack {
  public readonly cluster: CfnCluster;

  constructor(scope: Construct, id: string, props: UdpIdentifiersStackProps) {
    super(scope, id, props);

    const {
      developerId,
      environment,
      stackPrefix,
      createDsqlVpcEndpoint,
      signingProfile,
    } = props;

    if (environment === GovUkOnceEnvironments.Prod) {
      return;
    }

    const namePrefix = developerId ? `${developerId}-` : '';
    const isStageOrProd =
      environment === GovUkOnceEnvironments.Prod ||
      environment === GovUkOnceEnvironments.Stag;

    const vpc = Vpc.fromLookup(this, 'Vpc', {
      vpcName: `udp-api-vpc-${environment}`,
      tags: { 'aws:cloudformation:stack-name': `${environment}-vpc` },
    });
    const isolatedSubnets = { subnetType: SubnetType.PRIVATE_ISOLATED };

    this.cluster = new CfnCluster(this, 'Cluster', {
      deletionProtectionEnabled: isStageOrProd,
      tags: [
        { key: 'Name', value: `${namePrefix}udp-identifiers-${environment}` },
      ],
    });
    this.cluster.applyRemovalPolicy(getRemovalPolicy(environment));
    GovUKTag.of(this.cluster)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.ISOLATED();

    const dsqlEndpoint = createDsqlVpcEndpoint
      ? this.createDsqlEndpoint(vpc, isolatedSubnets, environment)
      : undefined;

    const hostname = this.privateLinkHostname();
    const params = udpIdentifiersParameterNames(stackPrefix);
    const endpointParam = new StringParameter(this, 'DsqlEndpointParam', {
      parameterName: params.dsqlEndpoint,
      stringValue: hostname,
      description: 'PrivateLink hostname of the udp_identifiers DSQL cluster',
    });
    const clusterArnParam = new StringParameter(this, 'DsqlClusterArnParam', {
      parameterName: params.dsqlClusterArn,
      stringValue: this.cluster.attrResourceArn,
      description: 'ARN of the udp_identifiers DSQL cluster',
    });
    for (const param of [endpointParam, clusterArnParam]) {
      GovUKTag.of(param).DataClassification.OFFICIAL().PII.FALSE();
    }

    const createUserRoleArn = `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/${createUserRoleName(developerId, environment)}`;

    const migration = new LambdaApiConstruct(this, 'UdpIdentifiersMigration', {
      developerId,
      environment,
      functionName: 'udpIdentifiersMigrationLambda',
      sourcePath: 'udpIdentifiersMigrationLambda',
      // Own key: this stack deploys before MainStack, so cannot use its key.
      kmsKey: new KmsConstruct(this, 'Kms', {
        developerId,
        environment,
        namePrefix: 'udp-identifiers',
      }).key,
      vpc,
      vpcSubnets: isolatedSubnets,
      securityGroups: [
        this.createLambdaSecurityGroup(vpc, namePrefix, environment),
      ],
      logRetentionDays: getLogRetentionPeriod(environment),
      codeSigningConfig: new lambda.CodeSigningConfig(
        this,
        'CodeSigningConfig',
        {
          signingProfiles: [signingProfile],
          untrustedArtifactOnDeployment:
            lambda.UntrustedArtifactOnDeployment.ENFORCE,
        },
      ),
      timeout: Duration.minutes(5),
      environmentVariables: {
        STACK: stackPrefix,
        SERVICE_NAME: 'udpIdentifiersMigration',
        POWERTOOLS_SERVICE_NAME: 'udpIdentifiersMigration',
        DSQL_ENDPOINT: hostname,
        CREATE_USER_ROLE_ARN: createUserRoleArn,
      },
    });
    GovUKTag.of(migration)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.FALSE()
      .Exposure.INTERNAL();
    Tags.of(migration).add('Monitor', 'true');

    migration.function.addToRolePolicy(
      new PolicyStatement({
        actions: ['dsql:DbConnectAdmin'],
        resources: [this.cluster.attrResourceArn],
      }),
    );

    new Trigger(this, 'MigrationTrigger', {
      handler: migration.function,
      timeout: Duration.minutes(5),
      executeAfter: dsqlEndpoint
        ? [this.cluster, dsqlEndpoint]
        : [this.cluster],
    });
  }

  /**
   * Over PrivateLink, connect and sign with
   * `<cluster-id>.<service-identifier>.<region>.on.aws`, never attrEndpoint
   * (the public name, unreachable from the isolated subnets).
   */
  private privateLinkHostname(): string {
    const serviceIdentifier = Fn.select(
      3,
      Fn.split('.', this.cluster.attrVpcEndpointServiceName),
    );
    return `${this.cluster.attrIdentifier}.${serviceIdentifier}.${Aws.REGION}.on.aws`;
  }

  private createLambdaSecurityGroup(
    vpc: IVpc,
    namePrefix: string,
    environment: string,
  ): SecurityGroup {
    const sg = new SecurityGroup(this, 'LambdaSg', {
      vpc,
      securityGroupName: `${namePrefix}udp-identifiers-lambda-sg-${environment}`,
      description:
        'udp_identifiers migration - outbound to VPC endpoints and DSQL',
      allowAllOutbound: false,
    });
    const vpcCidr = Peer.ipv4(vpc.vpcCidrBlock);
    sg.addEgressRule(vpcCidr, Port.tcp(443), 'HTTPS to VPC endpoints');
    sg.addEgressRule(vpcCidr, Port.tcp(DSQL_PORT), 'Postgres to DSQL');
    sg.addEgressRule(vpcCidr, Port.udp(53), 'DNS (UDP) to VPC resolver');
    sg.addEgressRule(vpcCidr, Port.tcp(53), 'DNS (TCP) to VPC resolver');
    GovUKTag.of(sg).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();
    return sg;
  }

  private createDsqlEndpoint(
    vpc: IVpc,
    subnets: SubnetSelection,
    environment: string,
  ): InterfaceVpcEndpoint {
    const sg = new SecurityGroup(this, 'DsqlEndpointSg', {
      vpc,
      securityGroupName: `udp-identifiers-dsql-endpoint-sg-${environment}`,
      description: 'udp_identifiers DSQL VPC endpoint - Postgres from VPC CIDR',
      allowAllOutbound: false,
    });
    sg.addIngressRule(
      Peer.ipv4(vpc.vpcCidrBlock),
      Port.tcp(DSQL_PORT),
      'Postgres from VPC CIDR',
    );
    GovUKTag.of(sg).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();

    const endpoint = new InterfaceVpcEndpoint(this, 'DsqlEndpoint', {
      vpc,
      service: new InterfaceVpcEndpointService(
        this.cluster.attrVpcEndpointServiceName,
        DSQL_PORT,
      ),
      privateDnsEnabled: true,
      subnets,
      securityGroups: [sg],
    });
    GovUKTag.of(endpoint)
      .DataClassification.OFFICIAL_SENSITIVE()
      .Exposure.ISOLATED();
    return endpoint;
  }
}
