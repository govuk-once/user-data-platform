import { Fn, Names, type Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Construct, RootConstruct } from 'constructs';
import { ContextHelper } from './context-helper.js';
import { SharedResources } from './shared-resources.js';

/**
 * Other stacks' resources, found by the names in SharedResources instead of
 * being passed in as props. CloudFormation resolves the SSM parameters at
 * deploy time, so the owning stack must be deployed first, but no export ties
 * the two together.
 */

/** Must match the number of isolated subnets VpcStack creates (VpcConstruct's maxAzs). */
const ISOLATED_SUBNET_COUNT = 2;

/** An SSM parameter's value, resolved at deploy time. */
export const lookup = (stack: Stack, parameterName: string): string =>
  StringParameter.valueForStringParameter(stack, parameterName);

export interface SharedNetwork {
  vpc: ec2.IVpc;
  lambdaSecurityGroup: ec2.ISecurityGroup;
  dynamoDbEndpointUrl: string;
}

export function importSharedVpc(stack: Stack): ec2.IVpc {
  const names = SharedResources.networkParameters(stack);
  const list = (name: string) => Fn.split(',', lookup(stack, name), ISOLATED_SUBNET_COUNT);

  return ec2.Vpc.fromVpcAttributes(stack, 'SharedVpc', {
    vpcId: lookup(stack, names.vpcId),
    vpcCidrBlock: lookup(stack, names.vpcCidr),
    availabilityZones: list(names.availabilityZones),
    isolatedSubnetIds: list(names.isolatedSubnetIds),
  });
}

/** What a Lambda in the shared VPC needs. */
export function importSharedNetwork(stack: Stack): SharedNetwork {
  const names = SharedResources.networkParameters(stack);
  return {
    vpc: importSharedVpc(stack),
    // Immutable: its rules belong to VpcStack.
    lambdaSecurityGroup: ec2.SecurityGroup.fromSecurityGroupId(
      stack,
      'SharedLambdaSecurityGroup',
      lookup(stack, names.lambdaSecurityGroupId),
      { mutable: false },
    ),
    dynamoDbEndpointUrl: lookup(stack, names.dynamoDbEndpointUrl),
  };
}

export function importCodeBuildSecurityGroup(stack: Stack): ec2.ISecurityGroup {
  return ec2.SecurityGroup.fromSecurityGroupId(
    stack,
    'SharedCodeBuildSecurityGroup',
    lookup(stack, SharedResources.networkParameters(stack).codeBuildSecurityGroupId),
    { mutable: false },
  );
}

/** Rejects any Lambda package not signed by the pipeline's signing profile. */
export function importCodeSigningConfig(stack: Stack): lambda.ICodeSigningConfig {
  return lambda.CodeSigningConfig.fromCodeSigningConfigArn(
    stack,
    'SharedCodeSigningConfig',
    lookup(stack, SharedResources.networkParameters(stack).codeSigningConfigArn),
  );
}

/** MainStack's keys: `kmsKey` for resources, `dbKmsKey` for encrypting fields. */
export function importMainKeys(stack: Stack): { kmsKey: kms.IKey; dbKmsKey: kms.IKey } {
  const names = SharedResources.mainStackParameters(stack);
  return {
    kmsKey: kms.Key.fromKeyArn(stack, 'SharedKmsKey', lookup(stack, names.kmsKeyArn)),
    dbKmsKey: kms.Key.fromKeyArn(stack, 'SharedDbKmsKey', lookup(stack, names.dbKmsKeyArn)),
  };
}

export function importDataTable(stack: Stack): dynamodb.ITable {
  return dynamodb.Table.fromTableName(
    stack,
    'SharedDataTable',
    SharedResources.dataTableName(stack),
  );
}

export function importIdentityTable(stack: Stack): dynamodb.ITable {
  return dynamodb.Table.fromTableName(
    stack,
    'SharedIdentityTable',
    SharedResources.identityTableName(stack),
  );
}

/**
 * Triggers a Lambda from one of MainStack's event queues.
 *
 * SqsEventSource would name the mapping after the queue's path in this stack.
 * The deployed mappings are named after its path in MainStack, and Lambda
 * rejects a second mapping for the same queue and function, so a new name
 * would fail to deploy. This keeps the deployed one.
 */
export function consumeMainQueue(
  fn: lambda.Function,
  queueName: 'dsarQueue' | 'sarQueue',
  props: { stack: Stack; queueArn: string; kmsKey: kms.IKey; batchSize: number },
): void {
  const { stack, queueArn, kmsKey, batchSize } = props;
  const queue = sqs.Queue.fromQueueAttributes(stack, `Shared-${queueName}`, {
    queueArn,
    keyArn: kmsKey.keyArn,
  });

  const mainStack = new Construct(
    new RootConstruct(),
    `${ContextHelper.get(stack, 'prefix')}-main`,
  );
  const deployedQueue = new Construct(mainStack, `${queueName}Queue`);
  fn.addEventSourceMapping(`SqsEventSource:${Names.nodeUniqueId(deployedQueue.node)}`, {
    batchSize,
    eventSourceArn: queue.queueArn,
  });
  queue.grantConsumeMessages(fn);
}
