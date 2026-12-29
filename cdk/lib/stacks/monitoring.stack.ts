import type { Construct } from 'constructs';
import { Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as xray from 'aws-cdk-lib/aws-xray';
import * as kms from 'aws-cdk-lib/aws-kms';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { GovUKTag } from '@govuk-connect/tag';
import { routes } from '../../../libs/utils/schemas/index.js';
import { AlarmRouting } from '../constructs/alarm-routing.js';
import { CriticalAlarms } from '../constructs/critical-alarms-construct.js';
import { loadMonitoringInventory } from '../monitoring/inventory.js';
import { OperationalWidgets } from '../monitoring/operational-dashboard.js';
import { createPerformanceDashboard } from '../monitoring/performance-dashboard.js';
import { WarningAlarms } from '../monitoring/warning-alarms.js';
import { ContextHelper } from '../utils/context-helper.js';
import { SharedResources } from '../utils/shared-resources.js';

export interface MonitorStackProps extends StackProps {
  readonly notificationEmails?: string[];
}

/**
 * Alarms and dashboards for one deployment. Critical alarms (CriticalAlarms)
 * page; operational alarms (WarningAlarms) are warnings. The Lambdas and
 * tables come from the discovered monitoring inventory, so this stack has no
 * references to MainStack.
 */
export class MonitoringStack extends Stack {
  public readonly criticalTopic: sns.Topic;
  public readonly warningTopic: sns.Topic;
  public readonly dashboard: cloudwatch.Dashboard;
  public readonly performanceDashboard: cloudwatch.Dashboard;
  public readonly xrayTraceGroup?: xray.CfnGroup;
  public readonly criticalAlarms: CriticalAlarms;
  private readonly routing: AlarmRouting;

  constructor(scope: Construct, id: string, props: MonitorStackProps) {
    super(scope, id, props);
    const developerId = ContextHelper.get(this, 'developerId');
    const environment = ContextHelper.get(this, 'environment');
    const resourcePrefix = ContextHelper.get(this, 'prefix');

    const { notificationEmails = [] } = props;

    const inventory = loadMonitoringInventory();

    const tables = inventory.tableNames.map((name) =>
      dynamodb.Table.fromTableName(this, `MonitoredTable-${name}`, name),
    );

    const lambdas = inventory.lambdaNames.map((name) =>
      lambda.Function.fromFunctionName(this, `MonitoredLambda-${name}`, name),
    );

    const apiName = ContextHelper.resourceName(this, 'api');

    const kmsKey = kms.Alias.fromAliasName(
      this,
      'EncryptionKey',
      `alias/${ContextHelper.resourceName(this, 'encryption')}`,
    );

    this.criticalTopic = new sns.Topic(this, 'CriticalTopic', {
      topicName: `${resourcePrefix}-critical-alarms`,
      displayName: `${resourcePrefix} Critical Alerts`,
      masterKey: kmsKey,
    });
    GovUKTag.of(this.criticalTopic)
      .PII.TRUE()
      .DataClassification.OFFICIAL_SENSITIVE()
      .Exposure.INTERNET_FACING();

    this.warningTopic = new sns.Topic(this, 'WarningTopic', {
      topicName: `${resourcePrefix}-warning-alarms`,
      displayName: `${resourcePrefix} Warning Alerts`,
      masterKey: kmsKey,
    });
    GovUKTag.of(this.warningTopic)
      .PII.TRUE()
      .DataClassification.OFFICIAL_SENSITIVE()
      .Exposure.INTERNET_FACING();

    this.xrayTraceGroup = new xray.CfnGroup(this, developerId || environment, {
      groupName: resourcePrefix,
      filterExpression: `annotation[stack] = "${resourcePrefix}"`,
      insightsConfiguration: {
        insightsEnabled: true,
        notificationsEnabled: true,
      },
    });

    for (const email of notificationEmails) {
      new sns.Subscription(this, `Email-${email.replace(/[^a-zA-Z0-9]/g, '')}`, {
        topic: this.criticalTopic,
        protocol: sns.SubscriptionProtocol.EMAIL,
        endpoint: email,
      });
    }

    if (!developerId) {
      this.subscribePagerDuty();
    }

    this.routing = new AlarmRouting(this, 'AlarmRouting', {
      criticalTopic: this.criticalTopic,
      warningTopic: this.warningTopic,
    });

    this.criticalAlarms = new CriticalAlarms(this, 'CriticalAlarms', {
      routing: this.routing,
      resourcePrefix,
      apiAccessLogGroupName: `/aws/apigateway/${apiName}`,
      routes: Object.values(routes),
    });

    this.dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `${resourcePrefix}-dashboard`,
    });

    // Alarms and widgets are interleaved in this order so the dashboard
    // layout (part of the template) stays the same.
    const warnings = new WarningAlarms(this, this.routing);
    for (const table of tables) {
      warnings.forTable(table);
      OperationalWidgets.forTable(this.dashboard, table);
    }

    warnings.forApi(apiName, environment, resourcePrefix);
    OperationalWidgets.forApi(this.dashboard, apiName, environment);

    for (const fn of lambdas) {
      warnings.forLambda(fn);
    }
    OperationalWidgets.forLambdas(this.dashboard, lambdas);

    this.performanceDashboard = createPerformanceDashboard(this, {
      resourcePrefix,
      tables,
      apiName,
      stage: environment,
      lambdas,
    });
  }

  /**
   * Slack delivery is handled by the platform notifications hub (see
   * AlarmRouting); the monitoring parameter only carries the PagerDuty URL.
   */
  private subscribePagerDuty(): void {
    const ssmValue = StringParameter.valueFromLookup(
      this,
      SharedResources.monitoringParameter(this),
      '{}',
    );

    let monitoringConfig: { pagerDutyUrl?: string } = {};
    try {
      monitoringConfig = JSON.parse(ssmValue);
    } catch {
      console.log('JSON.parse(monitoringConfig) error externalConsumers in MonitoringStack');
    }

    if (monitoringConfig.pagerDutyUrl) {
      new sns.Subscription(this, 'PagerDutySubscription', {
        topic: this.criticalTopic,
        protocol: sns.SubscriptionProtocol.HTTPS,
        endpoint: monitoringConfig.pagerDutyUrl,
      });
    }
  }
}
