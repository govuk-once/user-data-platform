import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import { apiMetric, formatResource } from './metrics.js';

/** Widgets for the `<prefix>-dashboard` operational dashboard. */
export const OperationalWidgets = {
  forTable(dashboard: cloudwatch.Dashboard, table: dynamodb.ITable): void {
    const title = formatResource(table.tableName);
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: `${title}-Dynamo - Read/Write Capacity`,
        left: [
          table.metricConsumedReadCapacityUnits({
            period: Duration.minutes(1),
          }),
          table.metricConsumedWriteCapacityUnits({
            period: Duration.minutes(1),
          }),
        ],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: `${title}-Dynamo - Latency`,
        left: [
          table.metricSuccessfulRequestLatency({
            dimensionsMap: { TableName: table.tableName, Operation: 'GetItem' },
            period: Duration.minutes(1),
            statistic: 'Average',
          }),
          table.metricSuccessfulRequestLatency({
            dimensionsMap: { TableName: table.tableName, Operation: 'PutItem' },
            period: Duration.minutes(1),
            statistic: 'Average',
          }),
        ],
        width: 12,
      }),
    );
  },

  forApi(dashboard: cloudwatch.Dashboard, apiName: string, stage: string): void {
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Api Gateway - Requests & Errors',
        left: [
          apiMetric(apiName, stage, 'Count', 'Sum'),
          apiMetric(apiName, stage, '4xxError', 'Sum'),
          apiMetric(apiName, stage, '5xxError', 'Sum'),
        ],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: 'Api Gateway - Latency',
        left: [
          apiMetric(apiName, stage, 'Latency', 'Average'),
          apiMetric(apiName, stage, 'Latency', 'p99'),
          apiMetric(apiName, stage, 'IntegrationLatency', 'Average'),
        ],
        width: 12,
      }),
    );
  },

  forLambdas(dashboard: cloudwatch.Dashboard, lambdas: lambda.IFunction[]): void {
    dashboard.addWidgets(
      ...lambdas.map(
        (fn) =>
          new cloudwatch.GraphWidget({
            title: formatResource(fn.functionName),
            left: [
              fn.metricInvocations({ period: Duration.minutes(1) }),
              fn.metricErrors({ period: Duration.minutes(1) }),
              fn.metricThrottles({ period: Duration.minutes(1) }),
            ],
            right: [
              fn.metricDuration({
                period: Duration.minutes(1),
                statistic: 'Average',
              }),
            ],
            width: 12,
          }),
      ),
    );
  },
};
