import type { StackProps } from 'aws-cdk-lib';
import { Duration, Stack } from 'aws-cdk-lib';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as signer from 'aws-cdk-lib/aws-signer';
import type { Construct } from 'constructs';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Key } from 'aws-cdk-lib/aws-kms';
import { Table } from 'aws-cdk-lib/aws-dynamodb';
import type { SubnetSelection } from 'aws-cdk-lib/aws-ec2';
import { SecurityGroup, SubnetType, Vpc } from 'aws-cdk-lib/aws-ec2';
import { getLogRetentionPeriod } from '../constants/environment.js';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { SharedResources } from '../utils/shared-resources.js';
import { ContextHelper } from '../utils/context-helper.js';
import { createCodeSigningConfig, lambdaServiceEnvironment } from '../utils/lambda.utils.js';

export interface MetricsStackProps extends StackProps {
  signingProfile: signer.SigningProfile;
}

export class MetricsStack extends Stack {
  public readonly pipelineMetricsLambda: lambda.IFunction;

  constructor(scope: Construct, id: string, props: MetricsStackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const { signingProfile } = props;

    const params = SharedResources.mainStackParameters(this);
    const resolve = (name: string) => StringParameter.valueForStringParameter(this, name);

    const kmsKey = Key.fromKeyArn(this, 'KmsKey', resolve(params.kmsKeyArn));
    const dynamoDbEndpointUrl = resolve(params.dynamoDbEndpointUrl);

    const identityTable = Table.fromTableAttributes(this, 'IdentityTable', {
      tableName: ContextHelper.resourceName(this, 'udp-identity'),
    });

    const vpc = Vpc.fromLookup(this, 'Vpc', {
      vpcName: `udp-api-vpc-${environment}`,
      tags: { 'aws:cloudformation:stack-name': `${environment}-vpc` },
    });

    const isolatedSubnets: SubnetSelection = {
      subnetType: SubnetType.PRIVATE_ISOLATED,
    };

    const lambdaSecurityGroup = new SecurityGroup(this, 'MetricsLambdaSg', {
      vpc,
      description: 'Security group for metrics lambda',
      securityGroupName: ContextHelper.resourceName(this, 'metrics-lambda-sg'),
    });

    const codeSigningConfig = createCodeSigningConfig(this, signingProfile);

    const metricsConstruct = new LambdaApiConstruct(this, 'Metrics', {
      functionName: 'pipelineMetricsLambda',
      sourcePath: 'pipelineMetricsLambda',
      kmsKey,
      timeout: Duration.minutes(5),
      memorySize: 1024,
      vpc,
      vpcSubnets: isolatedSubnets,
      securityGroups: [lambdaSecurityGroup],
      logRetentionDays: getLogRetentionPeriod(environment),
      codeSigningConfig,
      disableRoute: true,
      environmentVariables: {
        ...lambdaServiceEnvironment(this, 'udpMetrics'),
        IDENTITY_TABLE_NAME: identityTable.tableName,
        DYNAMODB_ENDPOINT: dynamoDbEndpointUrl,
      },
    });

    identityTable.grantReadData(metricsConstruct.function);

    this.pipelineMetricsLambda = metricsConstruct.function;
  }
}
