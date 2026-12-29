import type { Construct } from 'constructs';
import type { StackProps } from 'aws-cdk-lib';
import { Stack, Tags } from 'aws-cdk-lib';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import type { Function } from 'aws-cdk-lib/aws-lambda';
import type { Bucket } from 'aws-cdk-lib/aws-s3';
import { EventType } from 'aws-cdk-lib/aws-s3';
import { LambdaDestination } from 'aws-cdk-lib/aws-s3-notifications';
import { ContextHelper } from '../utils/context-helper.js';
import {
  consumeMainQueue,
  importCodeSigningConfig,
  importDataTable,
  importIdentityTable,
  importMainKeys,
  importSharedNetwork,
  lookup,
} from '../utils/import-shared-resources.js';
import { SharedResources } from '../utils/shared-resources.js';

import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { S3Construct } from '../constructs/s3-construct.js';
import { getLogRetentionPeriod } from '../constants/environment.js';
import { GovUKTag } from '@govuk-connect/tag';

export interface SarStackProps extends StackProps {
  deploymentRoleArn?: string;
}

export class SarStack extends Stack {
  public readonly lambdas: Function[] = [];
  public readonly sarBucket: Bucket;

  constructor(scope: Construct, id: string, props: SarStackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const { deploymentRoleArn } = props;

    const { vpc, lambdaSecurityGroup, dynamoDbEndpointUrl } = importSharedNetwork(this);
    const { kmsKey, dbKmsKey } = importMainKeys(this);
    const table = importDataTable(this);
    const identityTable = importIdentityTable(this);
    const mainParameters = SharedResources.mainStackParameters(this);
    // MainStack only has the event queues where the SAR / DSAR routes are deployed.
    const hasEventQueues = !ContextHelper.get(this, 'isStageOrProd');

    const sarName = ContextHelper.resourceName(this, 'sar');

    const codeSigningConfig = importCodeSigningConfig(this);

    // Props every SAR / DSAR Lambda shares.
    const lambdaDefaults = {
      kmsKey,
      dbKmsKey,
      dynamoDBtable: table,
      vpc,
      securityGroups: [lambdaSecurityGroup],
      logRetentionDays: getLogRetentionPeriod(environment),
      codeSigningConfig,
    };
    const lambdaEnvironment = (serviceName: string, extra: Record<string, string> = {}) => ({
      STACK: ContextHelper.get(this, 'prefix'),
      SERVICE_NAME: serviceName,
      ...extra,
      DYNAMODB_ENDPOINT: dynamoDbEndpointUrl,
    });

    const dsarDeleteDLQueue = new Queue(this, 'dsarDeleteDLQueue', {
      queueName: `${sarName}-delete-dl-queue`,
      encryption: QueueEncryption.KMS,
      encryptionMasterKey: kmsKey,
    });
    GovUKTag.of(dsarDeleteDLQueue)
      .PII.FALSE()
      .DataClassification.OFFICIAL_SENSITIVE()
      .Exposure.INTERNAL();

    const dsarDeleteQueue = new Queue(this, 'dsarDeleteQueue', {
      queueName: `${sarName}-delete-queue`,
      encryption: QueueEncryption.KMS,
      encryptionMasterKey: kmsKey,
      deadLetterQueue: {
        queue: dsarDeleteDLQueue,
        maxReceiveCount: 3,
      },
    });
    GovUKTag.of(dsarDeleteQueue).PII.FALSE().DataClassification.OFFICIAL().Exposure.INTERNAL();

    const dsarRequestLambda = new LambdaApiConstruct(this, 'dsarRequest', {
      functionName: 'dsarRequestLambda',
      sourcePath: 'dsarRequestLambda',
      ...lambdaDefaults,
      dynamoDbActions: ['dynamodb:GetItem', 'dynamodb:Query'],
      identityDbTable: identityTable,
      identityDbActions: ['dynamodb:GetItem', 'dynamodb:Query'],
      sqsQueueUrl: dsarDeleteQueue.queueUrl,
      sqsQueueArn: dsarDeleteQueue.queueArn,
      environmentVariables: lambdaEnvironment('dsarRequest'),
    });
    GovUKTag.of(dsarRequestLambda)
      // dsarRequestLambda/Function
      // dsarRequestLambda/Function/ServiceRole
      // dsarRequestLambda/LogGroup
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    if (hasEventQueues) {
      consumeMainQueue(dsarRequestLambda.function, 'dsarQueue', {
        stack: this,
        queueArn: lookup(this, mainParameters.dsarQueueArn),
        kmsKey,
        batchSize: 1,
      });
    }

    this.lambdas.push(dsarRequestLambda.function);

    const dsarDeleteLambda = new LambdaApiConstruct(this, 'dsarDelete', {
      functionName: 'dsarDeleteLambda',
      sourcePath: 'dsarDeleteLambda',
      ...lambdaDefaults,
      dynamoDbActions: ['dynamodb:DeleteItem'],
      identityDbTable: identityTable,
      identityDbActions: ['dynamodb:DeleteItem', 'dynamodb:Query', 'dynamodb:GetItem'],
      environmentVariables: lambdaEnvironment('dsarRequest'),
    });
    GovUKTag.of(dsarDeleteLambda)
      // dsarDeleteLambda/Function
      // dsarDeleteLambda/Function/ServiceRole
      // dsarDeleteLambda/LogGroup
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    if (hasEventQueues) {
      dsarDeleteLambda.function.addEventSource(
        new SqsEventSource(dsarDeleteQueue, { batchSize: 1 }),
      );
    }

    this.lambdas.push(dsarDeleteLambda.function);

    // SAR File Creation Infrastructure
    const sarDLQueue = new Queue(this, 'sarDLQueue', {
      queueName: `${sarName}-file-dl-queue`,
      encryption: QueueEncryption.KMS,
      encryptionMasterKey: kmsKey,
    });
    GovUKTag.of(sarDLQueue).PII.TRUE().DataClassification.OFFICIAL_SENSITIVE().Exposure.INTERNAL();

    // Create S3 bucket for SAR files
    const sarBucketConstruct = new S3Construct(this, 'sarBucket', {
      bucketName: 'govuk-udpsar-bucket',
      kmsKey,
      vpcId: vpc.vpcId,
      deploymentRoleArn,
    });
    this.sarBucket = sarBucketConstruct.bucket;
    GovUKTag.of(sarBucketConstruct)
      // sarDLQueue
      // sarBucket/AccessLogsBucket
      // sarBucket/Bucket
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNET_FACING();

    // Create SAR file lambda
    const createSarFileLambda = new LambdaApiConstruct(this, 'createSarFile', {
      functionName: 'createSarFileLambda',
      sourcePath: 'createSarFileLambda',
      ...lambdaDefaults,
      dynamoDbActions: ['dynamodb:GetItem', 'dynamodb:Query'],
      identityDbTable: identityTable,
      identityDbActions: ['dynamodb:GetItem', 'dynamodb:Query'],
      sqsQueueUrl: sarDLQueue.queueUrl,
      sqsQueueArn: sarDLQueue.queueArn,
      environmentVariables: lambdaEnvironment('createSarFile', {
        BUCKET_NAME: this.sarBucket.bucketName,
        DLQ_URL: sarDLQueue.queueUrl,
      }),
    });
    GovUKTag.of(createSarFileLambda)
      // createSarFile/Function
      // createSarFile/Function/ServiceRole
      // createSarFile/LogGroup
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    if (hasEventQueues) {
      consumeMainQueue(createSarFileLambda.function, 'sarQueue', {
        stack: this,
        queueArn: lookup(this, mainParameters.sarQueueArn),
        kmsKey,
        batchSize: 1,
      });
    }

    // Grant S3 write permissions to the lambda
    this.sarBucket.grantWrite(createSarFileLambda.function);

    // Grant DLQ send message permissions
    sarDLQueue.grantSendMessages(createSarFileLambda.function);

    this.lambdas.push(createSarFileLambda.function);

    // Create Generate SAR Pre-signed URL lambda
    const generateSarPresignedUrlLambda = new LambdaApiConstruct(this, 'generateSarPresignedUrl', {
      functionName: 'generateSarPresignedUrlLambda',
      sourcePath: 'generateSarPresignedUrlLambda',
      ...lambdaDefaults,
      dynamoDbActions: ['dynamodb:PutItem'],
      environmentVariables: lambdaEnvironment('generateSarPresignedUrl'),
    });
    GovUKTag.of(generateSarPresignedUrlLambda)
      // generateSarPresignedUrl/Function
      // generateSarPresignedUrl/Function/ServiceRole
      // generateSarPresignedUrl/LogGroup
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.FALSE()
      .Exposure.INTERNET_FACING();

    // Grant S3 read permissions to the lambda
    this.sarBucket.grantRead(generateSarPresignedUrlLambda.function);

    // Add S3 event notification for object created events
    this.sarBucket.addEventNotification(
      EventType.OBJECT_CREATED,
      new LambdaDestination(generateSarPresignedUrlLambda.function),
    );

    this.lambdas.push(generateSarPresignedUrlLambda.function);

    for (const fn of this.lambdas) {
      Tags.of(fn).add('Monitor', 'true');
      /// Temporary Retain export while downstream stacks remove their imports.
      this.exportValue(fn.functionName);
    }
    GovUKTag.buriedOf(this, `${environment}-sar/BucketNotificationsHandler`)
      .DataClassification.OFFICIAL()
      .PII.TRUE()
      .Exposure.INTERNAL();
  }
}
