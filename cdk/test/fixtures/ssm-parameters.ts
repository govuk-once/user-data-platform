/**
 * Fixed values for the SSM parameters the stacks look up at synth time
 * (StringParameter.valueFromLookup). Without them every lookup returns its
 * '{}' default and the code paths that depend on them never reach a template.
 *
 * Keyed by parameter name, with {env} standing for the long environment name
 * (development, staging, production). The values are fake but shaped like the
 * real ones in the params repo.
 */
export const ssmParameterFixtures: Record<string, string> = {
  '/{env}/udp-param/udp/externalConsumers': JSON.stringify({
    'snapshot-consumer-read': {
      accountId: '111111111111',
      permissions: ['read'],
      description: 'Snapshot test consumer with read access',
      vpcEndpointId: 'vpce-0a1b2c3d4e5f60001',
    },
    'snapshot-consumer-write': {
      accountId: '222222222222',
      principalArns: ['arn:aws:iam::222222222222:role/snapshot-consumer-role'],
      permissions: ['read', 'write', 'delete'],
      externalId: 'snapshot-external-id',
      rateLimit: 50,
      burstLimit: 100,
    },
  }),
  '/{env}/udp-param/udp/idx':
    'arn:aws:secretsmanager:eu-west-2:333333333333:secret:/snapshot/consumers/udp/config-AbC123',
  '/{env}/udp-param/udp/release': JSON.stringify({
    workspaceId: 'T0SNAPSHOT',
    channelId: 'C0SNAPSHOT',
  }),
  '/{env}/udp-param/udp/socVpcFlowLogs': JSON.stringify({
    bucketName: 'snapshot-soc-vpc-flow-logs',
  }),
  '/{env}/udp-param/udp/monitoring': JSON.stringify({
    pagerDutyUrl: 'https://events.pagerduty.com/integration/snapshot/enqueue',
  }),
};
