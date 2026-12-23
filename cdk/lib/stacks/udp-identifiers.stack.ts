import type { StackProps } from 'aws-cdk-lib';
import { Aws, Duration, Stack, Tags } from 'aws-cdk-lib';
import { CfnCluster } from 'aws-cdk-lib/aws-dsql';
import type { IVpc } from 'aws-cdk-lib/aws-ec2';
import { SecurityGroup, SubnetType, Vpc } from 'aws-cdk-lib/aws-ec2';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import type * as signer from 'aws-cdk-lib/aws-signer';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Trigger } from 'aws-cdk-lib/triggers';
import type { Construct } from 'constructs';
import { GovUKTag } from '@govuk-connect/tag';
import { getLogRetentionPeriod, getRemovalPolicy } from '../constants/environment.js';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { KmsConstruct } from '../constructs/kms-construct.js';
import { ContextHelper } from '../utils/context-helper.js';
import {
  addDsqlClientEgressRules,
  createDsqlVpcEndpoint,
  dsqlPrivateLinkHostname,
} from '../utils/dsql.utils.js';
import { createCodeSigningConfig, lambdaServiceEnvironment } from '../utils/lambda.utils.js';
import { SharedResources } from '../utils/shared-resources.js';

export interface UdpIdentifiersStackProps extends StackProps {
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

    const { createDsqlVpcEndpoint: withVpcEndpoint, signingProfile } = props;
    const environment = ContextHelper.get(this, 'environment');

    const vpc = Vpc.fromLookup(this, 'Vpc', {
      vpcName: `udp-api-vpc-${environment}`,
      tags: { 'aws:cloudformation:stack-name': `${environment}-vpc` },
    });
    const isolatedSubnets = { subnetType: SubnetType.PRIVATE_ISOLATED };

    this.cluster = new CfnCluster(this, 'Cluster', {
      deletionProtectionEnabled: ContextHelper.get(this, 'isStageOrProd'),
      tags: [{ key: 'Name', value: ContextHelper.resourceName(this, 'udp-identifiers') }],
    });
    this.cluster.applyRemovalPolicy(getRemovalPolicy(environment));
    GovUKTag.of(this.cluster)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.ISOLATED();

    const dsqlEndpoint = withVpcEndpoint
      ? createDsqlVpcEndpoint(this, {
          cluster: this.cluster,
          vpc,
          subnets: isolatedSubnets,
          securityGroupId: 'DsqlEndpointSg',
          endpointId: 'DsqlEndpoint',
          securityGroupName: `udp-identifiers-dsql-endpoint-sg-${environment}`,
          securityGroupDescription: 'udp_identifiers DSQL VPC endpoint - Postgres from VPC CIDR',
        })
      : undefined;

    const hostname = dsqlPrivateLinkHostname(this.cluster);
    const params = SharedResources.udpIdentifiersParameters(this);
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

    const createUserRoleArn = `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/${SharedResources.createUserRoleName(this)}`;

    const migration = new LambdaApiConstruct(this, 'UdpIdentifiersMigration', {
      functionName: 'udpIdentifiersMigrationLambda',
      sourcePath: 'udpIdentifiersMigrationLambda',
      // Own key: this stack deploys before MainStack, so cannot use its key.
      kmsKey: new KmsConstruct(this, 'Kms', {
        namePrefix: 'udp-identifiers',
      }).key,
      vpc,
      vpcSubnets: isolatedSubnets,
      securityGroups: [this.createLambdaSecurityGroup(vpc)],
      logRetentionDays: getLogRetentionPeriod(environment),
      codeSigningConfig: createCodeSigningConfig(this, signingProfile),
      timeout: Duration.minutes(5),
      environmentVariables: {
        ...lambdaServiceEnvironment(this, 'udpIdentifiersMigration'),
        DSQL_ENDPOINT: hostname,
        CREATE_USER_ROLE_ARN: createUserRoleArn,
      },
    });
    GovUKTag.of(migration).DataClassification.OFFICIAL_SENSITIVE().PII.FALSE().Exposure.INTERNAL();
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
      executeAfter: dsqlEndpoint ? [this.cluster, dsqlEndpoint] : [this.cluster],
    });
  }

  private createLambdaSecurityGroup(vpc: IVpc): SecurityGroup {
    const sg = new SecurityGroup(this, 'LambdaSg', {
      vpc,
      securityGroupName: ContextHelper.resourceName(this, 'udp-identifiers-lambda-sg'),
      description: 'udp_identifiers migration - outbound to VPC endpoints and DSQL',
      allowAllOutbound: false,
    });
    addDsqlClientEgressRules(sg, vpc);
    GovUKTag.of(sg).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();
    return sg;
  }
}
