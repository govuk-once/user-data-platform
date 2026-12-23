import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as kms from 'aws-cdk-lib/aws-kms';
import { getRemovalPolicy, GovUkOnceEnvironments } from '../constants/environment.js';
import { ContextHelper } from '../utils/context-helper.js';

export interface LocalSecondaryIndexeConfig {
  readonly indexName: string;
  readonly sortKeyName: string;
  readonly sortKeyType?: dynamodb.AttributeType;
  readonly projectionType?: dynamodb.ProjectionType;
  readonly nonKeyAttributes?: string[];
}

export interface GlobalSecondaryIndexeConfig {
  readonly indexName: string;
  readonly partitionKeyName: string;
  readonly partitionKeyType?: dynamodb.AttributeType;
  readonly sortKeyName?: string;
  readonly sortKeyType?: dynamodb.AttributeType;
  readonly projectionType?: dynamodb.ProjectionType;
  readonly nonKeyAttributes?: string[];
}

export interface DynamoDBConstructProps {
  readonly tableName?: string;
  readonly partitionKey?: string;
  readonly sortKey?: string;
  readonly kmsKey?: kms.IKey;
  readonly pointInTimeRecovery?: boolean;
  readonly localSecondaryIndexes?: LocalSecondaryIndexeConfig[];
  readonly globalSecondaryIndexes?: GlobalSecondaryIndexeConfig[];
  readonly ttlAttributeName?: string;
  readonly stream?: dynamodb.StreamViewType;
}

export class DynamoDBConstruct extends Construct {
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: DynamoDBConstructProps) {
    super(scope, id);
    const developerId = ContextHelper.get(this, 'developerId');
    const environment = ContextHelper.get(this, 'environment');

    const {
      tableName = 'user-data-store',
      partitionKey = 'pk',
      sortKey = 'sk',
      kmsKey,
      pointInTimeRecovery = true,
      localSecondaryIndexes = [],
      globalSecondaryIndexes = [],
      ttlAttributeName,
      stream,
    } = props;

    const fullTableName = ContextHelper.resourceName(this, tableName);

    this.table = new dynamodb.Table(this, 'Table', {
      tableName: fullTableName,
      partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
      sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: kmsKey
        ? dynamodb.TableEncryption.CUSTOMER_MANAGED
        : dynamodb.TableEncryption.AWS_MANAGED,
      encryptionKey: kmsKey,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: pointInTimeRecovery,
      },
      deletionProtection: environment !== GovUkOnceEnvironments.Dev && !developerId,
      removalPolicy: getRemovalPolicy(environment),
      timeToLiveAttribute: ttlAttributeName,
      stream,
    });

    for (const lsiConfig of localSecondaryIndexes) {
      this.table.addLocalSecondaryIndex({
        indexName: lsiConfig.indexName,
        sortKey: {
          name: lsiConfig.sortKeyName,
          type: dynamodb.AttributeType.STRING,
        },
        ...(lsiConfig.projectionType && {
          projectionType: lsiConfig.projectionType,
        }),
        ...(lsiConfig.nonKeyAttributes && {
          nonKeyAttributes: lsiConfig.nonKeyAttributes,
        }),
      });
    }

    for (const gsiConfig of globalSecondaryIndexes) {
      this.table.addGlobalSecondaryIndex({
        indexName: gsiConfig.indexName,
        partitionKey: {
          name: gsiConfig.partitionKeyName,
          type: dynamodb.AttributeType.STRING,
        },
        ...(gsiConfig.sortKeyName && {
          sortKey: {
            name: gsiConfig.sortKeyName,
            type: dynamodb.AttributeType.STRING,
          },
        }),
        ...(gsiConfig.projectionType && {
          projectionType: gsiConfig.projectionType,
        }),
        ...(gsiConfig.nonKeyAttributes && {
          nonKeyAttributes: gsiConfig.nonKeyAttributes,
        }),
      });
    }
  }
}
