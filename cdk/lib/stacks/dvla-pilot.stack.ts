import type { StackProps } from 'aws-cdk-lib';
import { Stack } from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import { getLogRetentionPeriod } from '../constants/environment.js';
import { SharedResources } from '../utils/shared-resources.js';
import { GovUKTag } from '@govuk-connect/tag';
import { ContextHelper } from '../utils/context-helper.js';
import {
  importCodeSigningConfig,
  importIdentityTable,
  importMainKeys,
  importSharedNetwork,
} from '../utils/import-shared-resources.js';

export class DvlaPilotStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const environment = ContextHelper.get(this, 'environment');

    const { vpc, lambdaSecurityGroup, dynamoDbEndpointUrl } = importSharedNetwork(this);
    const { kmsKey, dbKmsKey } = importMainKeys(this);
    const identityTable = importIdentityTable(this);

    const codeSigningConfig = importCodeSigningConfig(this);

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
        DYNAMODB_ENDPOINT: dynamoDbEndpointUrl,
      },
      vpc,
      securityGroups: [lambdaSecurityGroup],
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
