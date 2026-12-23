import type { StackProps } from 'aws-cdk-lib';
import { CfnOutput, Duration, Stack, Tags } from 'aws-cdk-lib';
import { CfnCluster } from 'aws-cdk-lib/aws-dsql';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import { FilterCriteria, FilterRule, StartingPosition } from 'aws-cdk-lib/aws-lambda';
import type * as signer from 'aws-cdk-lib/aws-signer';
import type { IQueue } from 'aws-cdk-lib/aws-sqs';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import { Key, KeySpec, KeyUsage } from 'aws-cdk-lib/aws-kms';
import { Table } from 'aws-cdk-lib/aws-dynamodb';
import type { InterfaceVpcEndpoint, IVpc, SubnetSelection } from 'aws-cdk-lib/aws-ec2';
import { SecurityGroup, SubnetType, Vpc } from 'aws-cdk-lib/aws-ec2';
import { getLogRetentionPeriod, getRemovalPolicy } from '../constants/environment.js';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { SharedResources } from '../utils/shared-resources.js';
import { SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources';
import { GovUKTag } from '@govuk-connect/tag';
import { Trigger } from 'aws-cdk-lib/triggers';
import type { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Checkov } from '../checkov/checkov.js';
import { ContextHelper } from '../utils/context-helper.js';
import {
  addDsqlClientEgressRules,
  createDsqlVpcEndpoint,
  dsqlPrivateLinkHostname,
} from '../utils/dsql.utils.js';
import { createCodeSigningConfig, lambdaServiceEnvironment } from '../utils/lambda.utils.js';

export interface LiveSchemaStackProps extends StackProps {
  createDsqlVpcEndpoint?: boolean;
  signingProfile: signer.SigningProfile;
}

export type CommonProps = {
  kmsKey: IKey;
  vpc: IVpc;
  vpcSubnets: SubnetSelection;
  securityGroups: SecurityGroup[];
  logRetentionDays: RetentionDays;
  codeSigningConfig: lambda.CodeSigningConfig;
};

export class LiveSchemaStack extends Stack {
  public readonly schemaExtractorLambda: IFunction;

  public readonly lambdas: IFunction[];
  public readonly cluster: CfnCluster;
  public readonly failureQueue: IQueue;

  public readonly commonLambdaProps: CommonProps;

  constructor(scope: Construct, id: string, props: LiveSchemaStackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const {
      // Shared environments only: one private-DNS endpoint per DSQL service per VPC.
      createDsqlVpcEndpoint: withVpcEndpoint = !ContextHelper.get(this, 'developerId'),
      signingProfile,
    } = props;

    const params = SharedResources.mainStackParameters(this);
    const resolve = (name: string) => StringParameter.valueForStringParameter(this, name);

    const kmsKey = Key.fromKeyArn(this, 'KmsKey', resolve(params.kmsKeyArn));
    const dbKmsKey = Key.fromKeyArn(this, 'DbKmsKey', resolve(params.dbKmsKeyArn));

    const dataTable = Table.fromTableAttributes(this, 'DataTable', {
      tableName: ContextHelper.resourceName(this, 'udp-data'),
      tableStreamArn: resolve(params.dataTableStreamArn),
      encryptionKey: kmsKey,
    });

    const vpc = Vpc.fromLookup(this, 'Vpc', {
      vpcName: `udp-api-vpc-${environment}`,
      tags: { 'aws:cloudformation:stack-name': `${environment}-vpc` },
    });

    const isolatedSubnets = { subnetType: SubnetType.PRIVATE_ISOLATED };

    const lambdaSecurityGroup = this.createLambdaSecurityGroup(
      vpc,
      ContextHelper.resourceName(this, 'live-schema-lambda-dg'),
    );

    this.cluster = new CfnCluster(this, 'Cluster', {
      deletionProtectionEnabled: ContextHelper.get(this, 'isStageOrProd'),
      tags: [{ key: 'Name', value: ContextHelper.resourceName(this, 'live-schema') }],
    });

    this.cluster.applyRemovalPolicy(getRemovalPolicy(environment));

    const dsqlEndpoint = withVpcEndpoint
      ? createDsqlVpcEndpoint(this, {
          cluster: this.cluster,
          vpc,
          subnets: isolatedSubnets,
          securityGroupId: 'DSQLEndpointSg',
          endpointId: 'DSQLEndpoint',
          // (sic) deployed name; renaming would replace the security group.
          securityGroupName: `dsql-endpojnt-sg-${environment}`,
          securityGroupDescription: 'DSQL VPC endpoint - Postgres from VPC CIDR',
        })
      : undefined;

    const codeSigningConfig = createCodeSigningConfig(this, signingProfile);

    this.commonLambdaProps = {
      kmsKey,
      vpc,
      vpcSubnets: isolatedSubnets,
      securityGroups: [lambdaSecurityGroup],
      logRetentionDays: getLogRetentionPeriod(environment),
      codeSigningConfig,
    };

    const userIdHmacKey = new Key(this, 'UserIdHmacKey', {
      description: `${ContextHelper.resourceName(this, 'live-user-id-hmac')} udpUserId key`,
      keySpec: KeySpec.HMAC_256,
      keyUsage: KeyUsage.GENERATE_VERIFY_MAC,
      alias: ContextHelper.resourceName(this, 'live-user-id-hmac'),
      removalPolicy: getRemovalPolicy(environment),
    });

    GovUKTag.of(userIdHmacKey).DataClassification.OFFICIAL_SENSITIVE();
    Checkov.suppressKmsKeyRotation(userIdHmacKey);

    const schemaExtractorConstruct = new LambdaApiConstruct(this, 'LiveSchemaExtractor', {
      ...this.commonLambdaProps,
      functionName: 'liveSchemaExtractorLambda',
      sourcePath: 'liveSchemaExtractorLambda',
      dbKmsKey,
      timeout: Duration.seconds(60),
      environmentVariables: {
        ...this.lambdaEnv('liveSchemaExtractor'),
        DATA_TABLE_NAME: dataTable.tableName,
        DYNAMO_ENDPOINT: resolve(params.dynamoDbEndpointUrl),
        USER_ID_HMAC_KEY_ID: userIdHmacKey.keyArn,
      },
    });

    GovUKTag.of(schemaExtractorConstruct)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    const schemaExtractor = schemaExtractorConstruct.function;

    Tags.of(schemaExtractor).add('Monitor', 'true');

    this.setupMigration(dsqlEndpoint, schemaExtractor.role?.roleArn);

    this.grantDsql(schemaExtractor, 'dsql:DbConnect');
    userIdHmacKey.grant(schemaExtractor, 'kms:GenerateMac');

    this.failureQueue = new Queue(this, 'StreamFailurQueue', {
      queueName: ContextHelper.resourceName(this, 'live-schema-stream-failures'),
      encryption: QueueEncryption.KMS,
      encryptionMasterKey: kmsKey,
      retentionPeriod: Duration.days(14),
    });

    GovUKTag.of(this.failureQueue)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.FALSE()
      .Exposure.INTERNAL();

    dataTable.grantStreamRead(schemaExtractor);
    dataTable.grant(schemaExtractor, 'dynamodb:UpdateItem');
    schemaExtractor.addEventSourceMapping('DataTableStream', {
      eventSourceArn: dataTable.tableStreamArn,
      startingPosition: StartingPosition.LATEST,
      batchSize: 100,
      maxBatchingWindow: Duration.seconds(5),
      bisectBatchOnError: true,
      reportBatchItemFailures: true,
      retryAttempts: 5,
      maxRecordAge: Duration.days(1),
      onFailure: new SqsDlq(this.failureQueue),
      filters: [
        FilterCriteria.filter({
          eventName: FilterRule.or('INSERT', 'MODIFY'),
          dynamodb: {
            NewImage: { schemaEvaluationRequired: { BOOL: [true] } },
          },
        }),
      ],
    });

    this.schemaExtractorLambda = schemaExtractor;
    this.lambdas = [schemaExtractor];

    /// Temporary retain export while downstream stacks remove their imports.
    this.exportValue(schemaExtractor.functionName);

    new CfnOutput(this, 'DsqlClusterEndpoint', {
      value: this.cluster.attrEndpoint,
      description: 'Aurora DSQL cluster endpoint for live schmeas',
    });

    new CfnOutput(this, 'DsqlClusterArn', {
      value: this.cluster.attrResourceArn,
      description: 'Aurora DSQL cluster Arn for live schmeas',
    });
  }

  private lambdaEnv(serviceName: string): Record<string, string> {
    return {
      ...lambdaServiceEnvironment(this, serviceName),
      DSQL_ENDPOINT: dsqlPrivateLinkHostname(this.cluster),
    };
  }

  private setupMigration(dsqlEndpoint?: InterfaceVpcEndpoint, roleArn?: string) {
    const migration = new LambdaApiConstruct(this, 'LiveSchemaMigration', {
      ...this.commonLambdaProps,
      functionName: 'liveSchemaMigrationLambda',
      sourcePath: 'liveSchemaMigrationLambda',
      timeout: Duration.minutes(5),
      environmentVariables: {
        ...this.lambdaEnv('liveSchemaMigration'),
        ...(roleArn && { SCHEMA_EXTRACTOR_ROLE_ARN: roleArn }),
      },
    });

    GovUKTag.of(migration).DataClassification.OFFICIAL_SENSITIVE().PII.TRUE().Exposure.INTERNAL();

    Tags.of(migration).add('Monitor', 'true');

    this.grantDsql(migration.function, 'dsql:DbConnectAdmin');

    new Trigger(this, 'MigrationTrigger', {
      handler: migration.function,
      timeout: Duration.minutes(5),
      executeAfter: dsqlEndpoint ? [this.cluster, dsqlEndpoint] : [this.cluster],
    });
  }

  private grantDsql(fn: IFunction, action: string): void {
    fn.addToRolePolicy(
      new PolicyStatement({
        actions: [action],
        resources: [this.cluster.attrResourceArn],
      }),
    );
  }
  private createLambdaSecurityGroup(vpc: IVpc, securityGroupName: string): SecurityGroup {
    const sg = new SecurityGroup(this, 'LambdaSg', {
      vpc,
      securityGroupName,
      description: 'Live Schema lambdas - outbound to VPX endpoints and DSQL',
      allowAllOutbound: false,
    });
    addDsqlClientEgressRules(sg, vpc, 'POSTgress tp DSQL');
    GovUKTag.of(sg).DataClassification.OFFICIAL_SENSITIVE().Exposure.ISOLATED();

    return sg;
  }
}
