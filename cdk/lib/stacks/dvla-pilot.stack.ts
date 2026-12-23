import type { StackProps } from 'aws-cdk-lib';
import { Stack } from 'aws-cdk-lib';
import type { Table } from 'aws-cdk-lib/aws-dynamodb';
import type { ISecurityGroup, IVpc } from 'aws-cdk-lib/aws-ec2';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import * as kms from 'aws-cdk-lib/aws-kms';
import type * as signer from 'aws-cdk-lib/aws-signer';
import type { Construct } from 'constructs';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { getLogRetentionPeriod } from '../constants/environment.js';
import { SharedResources } from '../utils/shared-resources.js';
import { GovUKTag } from '@govuk-connect/tag';
import { ContextHelper } from '../utils/context-helper.js';
import { createCodeSigningConfig } from '../utils/lambda.utils.js';

export interface DvlaPilotStackProps extends StackProps {
  identityTable: Table;
  kmsKey: IKey;
  dbKmsKey: IKey;
  vpc?: IVpc;
  lambdaSecurityGroups?: ISecurityGroup;
  dynamoDbEndpointUrl?: string;
  signingProfile: signer.SigningProfile;
}

export class DvlaPilotStack extends Stack {
  constructor(scope: Construct, id: string, props: DvlaPilotStackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const {
      identityTable,
      kmsKey,
      dbKmsKey,
      vpc,
      lambdaSecurityGroups,
      dynamoDbEndpointUrl,
      signingProfile,
    } = props;

    const codeSigningConfig = createCodeSigningConfig(this, signingProfile);

    const purgeKeySecret = Secret.fromSecretNameV2(
      this,
      'DvlaPilotPurgeKeySecret',
      '/identity/dvla/pilot/purge-key',
    );

    const dvlaPilotPurgeLambda = new LambdaApiConstruct(this, 'dvlaPilotPurge', {
      functionName: 'dvla-pilot-purge',
      sourcePath: 'dvlaPilotPurgeLambda',
      kmsKey,
      dbKmsKey,
      identityDbTable: identityTable,
      identityDbActions: ['dynamodb:Scan', 'dynamodb:DeleteItem'],
      environmentVariables: {
        STACK: ContextHelper.get(this, 'prefix'),
        SERVICE_NAME: 'dvlaPilotPurge',
        PURGE_KEY_SECRET_NAME: purgeKeySecret.secretName,
        ...(dynamoDbEndpointUrl ? { DYNAMODB_ENDPOINT: dynamoDbEndpointUrl } : {}),
      },
      vpc,
      securityGroups: lambdaSecurityGroups ? [lambdaSecurityGroups] : [],
      logRetentionDays: getLogRetentionPeriod(environment),
      codeSigningConfig,
    });
    GovUKTag.of(dvlaPilotPurgeLambda)
      .DataClassification.OFFICIAL_SENSITIVE()
      .PII.TRUE()
      .Exposure.INTERNAL();

    purgeKeySecret.grantRead(dvlaPilotPurgeLambda.function);

    const udpParamsSecretsEncryptionKey = kms.Alias.fromAliasName(
      this,
      'UDPParamsSecretsEncryptionKey',
      SharedResources.paramsSecretsKeyAlias(this),
    );

    udpParamsSecretsEncryptionKey.grantDecrypt(dvlaPilotPurgeLambda.function);
  }
}
