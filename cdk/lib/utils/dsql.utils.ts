import { Aws, Fn } from 'aws-cdk-lib';
import type { CfnCluster } from 'aws-cdk-lib/aws-dsql';
import {
  InterfaceVpcEndpoint,
  InterfaceVpcEndpointService,
  type IVpc,
  Peer,
  Port,
  SecurityGroup,
  type SubnetSelection,
} from 'aws-cdk-lib/aws-ec2';
import { GovUKTag } from '@govuk-connect/tag';
import type { Construct } from 'constructs';

export const DSQL_PORT = 5432;

/**
 * Over PrivateLink, connect and sign with
 * `<cluster-id>.<service-identifier>.<region>.on.aws`, never attrEndpoint
 * (the public name, unreachable from the isolated subnets). The service
 * identifier is per cluster, so it is read from the cluster's endpoint
 * service name.
 */
export function dsqlPrivateLinkHostname(cluster: CfnCluster): string {
  const serviceIdentifier = Fn.select(3, Fn.split('.', cluster.attrVpcEndpointServiceName));
  return `${cluster.attrIdentifier}.${serviceIdentifier}.${Aws.REGION}.on.aws`;
}

/**
 * Egress a Lambda in the isolated subnets needs to reach DSQL: HTTPS to the
 * VPC endpoints (IAM auth token, KMS...), Postgres, and DNS to the resolver.
 */
export function addDsqlClientEgressRules(
  sg: SecurityGroup,
  vpc: IVpc,
  postgresDescription = 'Postgres to DSQL',
): void {
  const vpcCidr = Peer.ipv4(vpc.vpcCidrBlock);
  sg.addEgressRule(vpcCidr, Port.tcp(443), 'HTTPS to VPC endpoints');
  sg.addEgressRule(vpcCidr, Port.tcp(DSQL_PORT), postgresDescription);
  sg.addEgressRule(vpcCidr, Port.udp(53), 'DNS (UDP) to VPC resolver');
  sg.addEgressRule(vpcCidr, Port.tcp(53), 'DNS (TCP) to VPC resolver');
}

export interface DsqlVpcEndpointProps {
  cluster: CfnCluster;
  vpc: IVpc;
  subnets: SubnetSelection;
  /** Construct IDs, unchanged from when each stack built its own endpoint. */
  securityGroupId: string;
  endpointId: string;
  securityGroupName: string;
  securityGroupDescription: string;
}

/**
 * A private-DNS interface endpoint for one DSQL cluster, with a security
 * group that admits Postgres from the VPC. Only one private-DNS endpoint per
 * DSQL service can exist in a VPC.
 */
export function createDsqlVpcEndpoint(
  scope: Construct,
  props: DsqlVpcEndpointProps,
): InterfaceVpcEndpoint {
  const { cluster, vpc, subnets } = props;
  const sg = new SecurityGroup(scope, props.securityGroupId, {
    vpc,
    securityGroupName: props.securityGroupName,
    description: props.securityGroupDescription,
    allowAllOutbound: false,
  });
  sg.addIngressRule(Peer.ipv4(vpc.vpcCidrBlock), Port.tcp(DSQL_PORT), 'Postgres from VPC CIDR');
  GovUKTag.of(sg).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();

  const endpoint = new InterfaceVpcEndpoint(scope, props.endpointId, {
    vpc,
    service: new InterfaceVpcEndpointService(cluster.attrVpcEndpointServiceName, DSQL_PORT),
    privateDnsEnabled: true,
    subnets,
    securityGroups: [sg],
  });
  GovUKTag.of(endpoint).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();

  return endpoint;
}
