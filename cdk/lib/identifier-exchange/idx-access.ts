import { ArnFormat, type Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { GovUKTag } from '@govuk-connect/tag';
import {
  IDENTIFIER_EXCHANGE_CONSUMER_NAME,
  identifierExchangePrincipals,
} from '../constants/identifier-exchange.js';
import { parseIdxConfig, type IdxConnectionConfig } from '../constants/idx.js';
import type { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { DSQL_PORT } from '../utils/dsql.utils.js';
import { SharedResources } from '../utils/shared-resources.js';

export interface AppConfigIds {
  applicationId: string;
  environmentId: string;
  profileId: string;
}

/** Environment variables and IAM to add to one Lambda. */
export interface LambdaAccess {
  environmentVariables: Record<string, string>;
  policyStatements: iam.PolicyStatement[];
}

/**
 * Looks up the IDX connection config from SSM at synth time. Unset means the
 * environment is not onboarded with IDX yet.
 */
export function lookupIdxConfig(stack: Stack): IdxConnectionConfig | undefined {
  const parameterName = SharedResources.idxParameter(stack);
  return parseIdxConfig(StringParameter.valueFromLookup(stack, parameterName, '{}'), parameterName);
}

/**
 * Env vars and IAM for a Lambda that calls the identifier-exchange (IDX)
 * service: read the AppConfig feature flags (enableIdx), and, once the
 * environment is onboarded with IDX, read the consumer config secret and
 * assume this principal's IDX consumer role.
 */
export function idxConsumerAccess(
  stack: Stack,
  appConfig: AppConfigIds,
  routeName: string,
  idxConfig: IdxConnectionConfig | undefined,
): LambdaAccess {
  const environmentVariables: Record<string, string> = {
    APPCONFIG_APPLICATION_ID: appConfig.applicationId,
    APPCONFIG_ENVIRONMENT_ID: appConfig.environmentId,
    APPCONFIG_PROFILE_ID: appConfig.profileId,
  };

  const policyStatements = [
    new iam.PolicyStatement({
      actions: ['appconfig:StartConfigurationSession', 'appconfig:GetLatestConfiguration'],
      resources: [
        stack.formatArn({
          service: 'appconfig',
          resource: 'application',
          resourceName: `${appConfig.applicationId}/environment/${appConfig.environmentId}/configuration/${appConfig.profileId}`,
        }),
      ],
    }),
  ];

  if (idxConfig) {
    const principalName = Object.entries(identifierExchangePrincipals).find(
      ([, principal]) => principal.routeName === routeName,
    )?.[0];
    if (!principalName) {
      throw new Error(
        `Route ${routeName} is an IDX consumer but has no entry in identifierExchangePrincipals`,
      );
    }

    // The secret holds the principal's role ARN (read at runtime), so the
    // key and role are granted by pattern. The key is wherever the secret
    // is; the role is in the IDX account, which need not be the secret's
    // account, so any account. IDX's role trust policy (this exact
    // principal, plus the external ID) limits who can assume it.
    const { configSecretArn, region, accountId } = idxConfig;
    // The pairwise URN secret is provisioned outside CDK, one per
    // environment, so PR stacks share their base environment's and make
    // and read the same URNs.
    const urnSecretName = SharedResources.pairwiseUrnSecretName(stack);
    environmentVariables.IDX_CONFIG_SECRET_ARN = configSecretArn;
    environmentVariables.IDX_PRINCIPAL_NAME = principalName;
    environmentVariables.PAIRWISE_URN_SECRET_ID = urnSecretName;
    policyStatements.push(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        // Secrets Manager appends a random 6-character suffix to the ARN.
        resources: [
          stack.formatArn({
            service: 'secretsmanager',
            resource: 'secret',
            resourceName: `${urnSecretName}-??????`,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ],
      }),
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [configSecretArn],
      }),
      new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [`arn:${stack.partition}:kms:${region}:${accountId}:key/*`],
        conditions: {
          StringEquals: {
            'kms:ViaService': `secretsmanager.${region}.amazonaws.com`,
          },
        },
      }),
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [
          `arn:${stack.partition}:iam::*:role/*-consumer-${IDENTIFIER_EXCHANGE_CONSUMER_NAME}-${principalName}`,
        ],
      }),
    );
  }

  return { environmentVariables, policyStatements };
}

/**
 * DSQL access for createUser's IDX path. The cluster's endpoint and ARN come
 * from SSM, published by UdpIdentifiersStack (which deploys first), resolved
 * at deploy time.
 */
export function udpIdentifiersAccess(
  stack: Stack,
  vpc: ec2.IVpc,
): LambdaAccess & { securityGroup: ec2.SecurityGroup } {
  const params = SharedResources.udpIdentifiersParameters(stack);
  const resolve = (name: string) => StringParameter.valueForStringParameter(stack, name);
  const securityGroup = new ec2.SecurityGroup(stack, 'CreateUserDsqlSg', {
    vpc,
    description: 'createUser - Postgres to the udp_identifiers DSQL endpoint',
    allowAllOutbound: false,
  });
  securityGroup.addEgressRule(
    ec2.Peer.ipv4(vpc.vpcCidrBlock),
    ec2.Port.tcp(DSQL_PORT),
    'Postgres to DSQL',
  );
  GovUKTag.of(securityGroup).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();

  return {
    environmentVariables: {
      DSQL_ENDPOINT: resolve(params.dsqlEndpoint),
    },
    policyStatements: [
      new iam.PolicyStatement({
        actions: ['dsql:DbConnect'],
        resources: [resolve(params.dsqlClusterArn)],
      }),
    ],
    securityGroup,
  };
}

/**
 * What the identifier-exchange API needs to admit UDP as a consumer: our
 * account, VPC endpoint and each calling Lambda's role. Kept in SSM because
 * stack outputs are printed in the public GitHub Actions logs. See
 * docs/identifier-exchange.md.
 */
export function publishIdentifierExchangeConsumer(
  stack: Stack,
  routeLambdas: LambdaApiConstruct[],
  vpcEndpointId: string,
): void {
  const principals: Record<string, { arn: string; endpoints: string[] }> = {};

  for (const [name, { routeName, endpoints }] of Object.entries(identifierExchangePrincipals)) {
    const role = routeLambdas.find((construct) => construct.node.id === routeName)?.function.role;
    if (!role) {
      throw new Error(
        `Identifier exchange principal ${name}: no lambda role for route ${routeName}`,
      );
    }

    principals[name] = { arn: role.roleArn, endpoints };
  }

  const param = new StringParameter(stack, 'IdentifierExchangeConsumer', {
    parameterName: SharedResources.identifierExchangeConsumerParameter(stack),
    stringValue: stack.toJsonString({
      [IDENTIFIER_EXCHANGE_CONSUMER_NAME]: {
        accountId: stack.account,
        vpcEndpointId,
        principals,
      },
    }),
    description: 'Entry for the identifier-exchange CONSUMERS configuration; add an externalId',
  });

  GovUKTag.of(param).DataClassification.OFFICIAL().PII.FALSE();
}
