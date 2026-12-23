import { App, Aspects } from 'aws-cdk-lib';
import {
  BackupStack,
  MainStack,
  MonitoringStack,
  SarStack,
  DvlaPilotStack,
  VpcStack,
  E2EStack,
  PerfStack,
  LiveSchemaStack,
  UdpIdentifiersStack,
  MetricsStack,
} from '../lib/stacks/index.js';
import { repoMetaData } from '../lib/constants/environment.js';
import { ContextHelper } from '../lib/utils/context-helper.js';
import {
  awsEnv,
  deploymentRoleArn,
  developerId,
  stackDescriptionSuffix as stackDescription,
} from './app.const.js';
import { CheckovSuppressionAspect } from '../lib/checkov/checkov-suppression-aspect.js';
import { GovUKTag } from '@govuk-connect/tag';
import { Macie } from '../lib/macie/index.js';

// App
const app = new App();

// Context: everything below reads the environment and developer ID from it.
ContextHelper.setAll(app, {
  environment: app.node.tryGetContext('env') || 'dev',
  developerId,
});
const environment = ContextHelper.get(app, 'environment');
const isNotProd = ContextHelper.get(app, 'isNotProd');
const isNotDev = ContextHelper.get(app, 'isNotDev');
const isDev = ContextHelper.get(app, 'isDev');
const isStageOrProd = ContextHelper.get(app, 'isStageOrProd');
const stackPrefix = ContextHelper.get(app, 'prefix');

const crossAccountPrincipals: string[] = (() => {
  const ctx = app.node.tryGetContext('crossAccountPrincipals');
  if (!ctx) return [];
  if (Array.isArray(ctx)) return ctx;
  try {
    return JSON.parse(ctx);
  } catch {
    return [];
  }
})();

// Setup
const skipMainStack = app.node.tryGetContext('skipMainStack') === 'true';
const skipMonitoringStack = app.node.tryGetContext('skipMonitoringStack') === 'true';

// VPC Stack
const vpcStack = new VpcStack(app, `${environment}-vpc`, {
  env: awsEnv,
  description: `Shared VPC Stack for ${environment} environment`,
});

// Skip main stack until VPC is deployed
if (!skipMainStack) {
  // Macie stack and Aspect
  Macie(app, {
    env: awsEnv,
  });

  // udp_identifiers DSQL cluster. Not in prod until DSQL is approved there
  // (enableIdx stays off in prod until then). Deploys before the main stack,
  // which reads its endpoint from SSM. Only one private-DNS endpoint per DSQL
  // service can exist in a VPC, and the live-schema stack makes its own, so
  // the endpoint is only created with -c udpIdentifiersDsqlEndpoint=true.
  let udpIdentifiersStack;
  if (isDev) {
    udpIdentifiersStack = new UdpIdentifiersStack(app, `${stackPrefix}-udp-identifiers`, {
      env: awsEnv,
      description: `udp_identifiers DSQL stack ${stackDescription}`,
      createDsqlVpcEndpoint: app.node.tryGetContext('udpIdentifiersDsqlEndpoint') === 'true',
      signingProfile: vpcStack.lambdaSigningProfile,
    });

    udpIdentifiersStack.node.addDependency(vpcStack);
  }

  // Main stack
  const mainStack = new MainStack(app, `${stackPrefix}-main`, {
    env: awsEnv,
    description: `Main infrastructure stack ${stackDescription}`,
    vpc: vpcStack.vpc,
    lambdaSecurityGroup: vpcStack.lambdaSecurityGroup,
    codebuildSecurityGroup: vpcStack.codeBuildSecurityGroup,
    vpcEndpointId: vpcStack.executeApiEndpointId,
    crossAccountPrincipals,
    availabilityZones: vpcStack.vpc.availabilityZones,
    dynamoDbEndpointUrl: vpcStack.dynamoDbEndpointUrl,
    signingProfile: vpcStack.lambdaSigningProfile,
    udpIdentifiersDeployed: isDev,
    ...repoMetaData,
  });

  mainStack.node.addDependency(vpcStack);
  if (udpIdentifiersStack) {
    mainStack.node.addDependency(udpIdentifiersStack);
  }

  // SAR stack
  const sarStack = new SarStack(app, `${stackPrefix}-sar`, {
    env: awsEnv,
    description: `DSAR procession stack ${stackDescription}`,
    table: mainStack.table,
    identityTable: mainStack.identityTable,
    kmsKey: mainStack.kmsKey,
    dbKmsKey: mainStack.dbKmsKey,
    ...(!isStageOrProd && { dsarQueue: mainStack.dsarQueue }),
    ...(!isStageOrProd && { sarQueue: mainStack.sarQueue }),
    vpc: vpcStack.vpc,
    lambdaSecurityGroups: vpcStack.lambdaSecurityGroup,
    deploymentRoleArn,
    dynamoDbEndpointUrl: vpcStack.dynamoDbEndpointUrl,
    signingProfile: vpcStack.lambdaSigningProfile,
  });

  sarStack.node.addDependency(mainStack);

  const dvlaPilotStack = new DvlaPilotStack(app, `${stackPrefix}-dvla-pilot`, {
    env: awsEnv,
    description: `DVLA pilot purge stack ${stackDescription}`,
    identityTable: mainStack.identityTable,
    kmsKey: mainStack.kmsKey,
    dbKmsKey: mainStack.dbKmsKey,
    vpc: vpcStack.vpc,
    lambdaSecurityGroups: vpcStack.lambdaSecurityGroup,
    dynamoDbEndpointUrl: vpcStack.dynamoDbEndpointUrl,
    signingProfile: vpcStack.lambdaSigningProfile,
  });

  dvlaPilotStack.node.addDependency(mainStack);

  // Live schemas. Consumes main stack resources via SSM parameters, so this
  // dependency only orders deployment - no exports.
  let liveSchemaStack;
  if (isNotProd) {
    liveSchemaStack = new LiveSchemaStack(app, `${stackPrefix}-live-schema`, {
      env: awsEnv,
      description: `Live schema extraction stack ${stackDescription}`,
      signingProfile: vpcStack.lambdaSigningProfile,
    });

    liveSchemaStack.node.addDependency(mainStack);
  }

  const kmsKeyAlias = ContextHelper.resourceName(app, 'encryption');

  // Testing
  if (isNotProd) {
    const e2eStack = new E2EStack(app, `${stackPrefix}-e2e`, {
      env: awsEnv,
      description: `E2E testing stack ${stackDescription}`,
      vpc: vpcStack.vpc,
      codeBuildSecurityGroup: vpcStack.codeBuildSecurityGroup,
      kmsKeyAlias,
      apiEndpoint: mainStack.api.url,
      e2eTestConsumerRole: mainStack.e2eTestConsumerRole,
      apiId: mainStack.api.restApiId,
      identityTableName: mainStack.identityTable.tableName,
      kmsKeyArn: mainStack.kmsKey.keyArn,
      e2eTestConsumerApiKeyValue: mainStack.e2eTestConsumerApiKeyValue,
    });

    e2eStack.node.addDependency(mainStack);

    const perStack = new PerfStack(app, `${stackPrefix}-perf`, {
      env: awsEnv,
      description: `Performance test stack ${stackDescription}`,
      vpc: vpcStack.vpc,
      codeBuildSecurityGroup: vpcStack.codeBuildSecurityGroup,
      apiEndpoint: mainStack.api.url,
      apiId: mainStack.api.restApiId,
      e2eTestConsumerRole: mainStack.e2eTestConsumerRole,
      e2eTestConsumerApiKeyValue: mainStack.e2eTestConsumerApiKeyValue,
      sourceBucketName: e2eStack.sourceBucket.bucketName,
      identityTableName: mainStack.identityTable.tableName,
      dataTableName: mainStack.table.tableName,
    });

    perStack.node.addDependency(mainStack);
  }

  const metricsStack = new MetricsStack(app, `${stackPrefix}-metrics`, {
    env: awsEnv,
    description: `Metrics stack ${stackDescription}`,
    signingProfile: vpcStack.lambdaSigningProfile,
  });

  metricsStack.node.addDependency(mainStack);

  GovUKTag.of(metricsStack).PII.FALSE().DataClassification.OFFICIAL().Exposure.INTERNAL();
}

// Monitoring
if (!skipMonitoringStack) {
  new MonitoringStack(app, `${stackPrefix}-monitoring`, {
    env: awsEnv,
    description: `Monitoring stack ${stackDescription}`,
    notificationEmails: [],
  });
}

// Backup
if (isNotDev) {
  new BackupStack(app, `${stackPrefix}-backup`, {
    env: awsEnv,
    description: `Backup infrastructure stack ${stackDescription}`,
  });
}

// Checkov Aspect
Aspects.of(app).add(new CheckovSuppressionAspect());

// GovUKTag Aspect
GovUKTag.applyAspect(app, {
  mandatoryAppTags: {
    Product: GovUKTag.Once.Suggested.UDP.Product,
    Service: GovUKTag.Once.Suggested.UDP.Service,
    Component: GovUKTag.Once.Suggested.UDP.Component,
    Environment: GovUKTag.Once.mapEnvironment(environment),
    Owner: GovUKTag.Once.Suggested.UDP.Owner,
    Source: GovUKTag.Once.Suggested.UDP.Source,
  },
  optionalAppTags: {
    RepositoryUrl: GovUKTag.Once.Suggested.UDP.RepositoryUrl,
    BillingProject: GovUKTag.Once.Suggested.UDP.BillingProject,
  },
});

app.synth();
