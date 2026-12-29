import type { Stack } from 'aws-cdk-lib';
import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import { NFR } from '../constants/nfr.js';
import { apiMetric, formatResource } from './metrics.js';

export interface PerformanceDashboardProps {
  resourcePrefix: string;
  tables: dynamodb.ITable[];
  apiName: string;
  stage: string;
  lambdas: lambda.IFunction[];
}

/**
 * `<prefix>-performance`: the NFR summary (p95 latency, error rate,
 * throttling) with the NFR thresholds drawn on, then API, Lambda and
 * DynamoDB detail.
 */
export function createPerformanceDashboard(
  stack: Stack,
  { resourcePrefix, tables, apiName, stage, lambdas }: PerformanceDashboardProps,
): cloudwatch.Dashboard {
  const perfDashboard = new cloudwatch.Dashboard(stack, 'PerformanceDashboard', {
    dashboardName: `${resourcePrefix}-performance`,
  });

  const lambdaEntries = lambdas.map((fn) => ({
    fn,
    title: formatResource(fn.functionName),
  }));
  const tableEntries = tables.map((table) => ({
    table,
    title: formatResource(table.tableName),
  }));

  const nfrLatencyAnnotation: cloudwatch.HorizontalAnnotation = {
    value: NFR.P95_LATENCY_MS,
    label: `NFR P95 (${NFR.P95_LATENCY_MS}ms)`,
    color: '#d62728',
  };

  const nfrErrorRateAnnotation: cloudwatch.HorizontalAnnotation = {
    value: NFR.MAX_ERROR_RATE_PERCENT,
    label: `NFR Error Rate (${NFR.MAX_ERROR_RATE_PERCENT}%)`,
    color: '#d62728',
  };

  const nfrThrottleAnnotation: cloudwatch.HorizontalAnnotation = {
    value: 1,
    label: 'Throttle Threshold (1)',
    color: '#d62728',
  };

  const errorRateExpression = new cloudwatch.MathExpression({
    expression: '(errors / requests) * 100',
    usingMetrics: {
      errors: apiMetric(apiName, stage, '5xxError', 'Sum'),
      requests: apiMetric(apiName, stage, 'Count', 'Sum'),
    },
    period: Duration.minutes(1),
    label: '5xx Error Rate (%)',
  });

  // ── Section 1: NFR Summary ──────────────────────────────────────────
  perfDashboard.addWidgets(
    new cloudwatch.TextWidget({
      markdown: '# NFR Summary',
      width: 24,
      height: 1,
    }),
  );

  perfDashboard.addWidgets(
    new cloudwatch.SingleValueWidget({
      title: 'P95 Latency (ms)',
      metrics: [apiMetric(apiName, stage, 'Latency', 'p95')],
      width: 8,
      height: 4,
    }),
    new cloudwatch.SingleValueWidget({
      title: 'Error Rate (%)',
      metrics: [errorRateExpression],
      width: 8,
      height: 4,
    }),
    new cloudwatch.SingleValueWidget({
      title: 'Request Throughput (rpm)',
      metrics: [apiMetric(apiName, stage, 'Count', 'Sum')],
      width: 8,
      height: 4,
    }),
  );

  // ── Section 2: Latency Breakdown ────────────────────────────────────
  perfDashboard.addWidgets(
    new cloudwatch.TextWidget({
      markdown: '# Latency Breakdown',
      width: 24,
      height: 1,
    }),
  );

  perfDashboard.addWidgets(
    new cloudwatch.GraphWidget({
      title: 'API Gateway - End-to-End Latency',
      left: [
        apiMetric(apiName, stage, 'Latency', 'p50'),
        apiMetric(apiName, stage, 'Latency', 'p95'),
        apiMetric(apiName, stage, 'Latency', 'p99'),
      ],
      leftAnnotations: [nfrLatencyAnnotation],
      width: 12,
    }),
    new cloudwatch.GraphWidget({
      title: 'API Gateway - Integration Latency',
      left: [
        apiMetric(apiName, stage, 'IntegrationLatency', 'p50'),
        apiMetric(apiName, stage, 'IntegrationLatency', 'p95'),
        apiMetric(apiName, stage, 'IntegrationLatency', 'p99'),
      ],
      leftAnnotations: [nfrLatencyAnnotation],
      width: 12,
    }),
  );

  perfDashboard.addWidgets(
    ...lambdaEntries.map(
      ({ fn, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title} - Duration`,
          left: [
            fn.metricDuration({
              period: Duration.minutes(1),
              statistic: 'p50',
            }),
            fn.metricDuration({
              period: Duration.minutes(1),
              statistic: 'p95',
            }),
            fn.metricDuration({
              period: Duration.minutes(1),
              statistic: 'p99',
            }),
          ],
          leftAnnotations: [
            {
              value: NFR.LAMBDA_DURATION_P95_MS,
              label: `NFR Lambda P95 (${NFR.LAMBDA_DURATION_P95_MS}ms)`,
              color: '#d62728',
            },
          ],
          width: 12,
        }),
    ),
  );

  perfDashboard.addWidgets(
    ...tableEntries.map(
      ({ table, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title}-Dynamo - Request Latency`,
          left: [
            table.metricSuccessfulRequestLatency({
              dimensionsMap: {
                TableName: table.tableName,
                Operation: 'GetItem',
              },
              period: Duration.minutes(1),
              statistic: 'p50',
            }),
            table.metricSuccessfulRequestLatency({
              dimensionsMap: {
                TableName: table.tableName,
                Operation: 'PutItem',
              },
              period: Duration.minutes(1),
              statistic: 'p50',
            }),
            table.metricSuccessfulRequestLatency({
              dimensionsMap: {
                TableName: table.tableName,
                Operation: 'Query',
              },
              period: Duration.minutes(1),
              statistic: 'p50',
            }),
            table.metricSuccessfulRequestLatency({
              dimensionsMap: {
                TableName: table.tableName,
                Operation: 'GetItem',
              },
              period: Duration.minutes(1),
              statistic: 'Average',
            }),
            table.metricSuccessfulRequestLatency({
              dimensionsMap: {
                TableName: table.tableName,
                Operation: 'PutItem',
              },
              period: Duration.minutes(1),
              statistic: 'Average',
            }),
          ],
          width: 12,
        }),
    ),
  );

  // ── Section 3: Error Analysis ───────────────────────────────────────
  perfDashboard.addWidgets(
    new cloudwatch.TextWidget({
      markdown: '# Error Analysis',
      width: 24,
      height: 1,
    }),
  );

  perfDashboard.addWidgets(
    new cloudwatch.GraphWidget({
      title: 'Error Rate Over Time (%)',
      left: [errorRateExpression],
      leftAnnotations: [nfrErrorRateAnnotation],
      width: 12,
    }),
    new cloudwatch.GraphWidget({
      title: 'Error Counts by Type',
      left: [
        apiMetric(apiName, stage, '4xxError', 'Sum'),
        apiMetric(apiName, stage, '5xxError', 'Sum'),
      ],
      stacked: true,
      width: 12,
    }),
  );

  perfDashboard.addWidgets(
    ...lambdaEntries.map(
      ({ fn, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title} - Errors`,
          left: [fn.metricErrors({ period: Duration.minutes(1) })],
          width: 12,
        }),
    ),
  );

  perfDashboard.addWidgets(
    ...tableEntries.map(
      ({ table, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title}-Dynamo - System Errors`,
          left: [
            table.metricSystemErrorsForOperations({
              operations: [
                dynamodb.Operation.GET_ITEM,
                dynamodb.Operation.PUT_ITEM,
                dynamodb.Operation.QUERY,
              ],
              period: Duration.minutes(1),
              statistic: 'Sum',
            }),
          ],
          width: 12,
        }),
    ),
  );

  // ── Section 4: Throttling & Capacity ────────────────────────────────
  perfDashboard.addWidgets(
    new cloudwatch.TextWidget({
      markdown: '# Throttling & Capacity',
      width: 24,
      height: 1,
    }),
  );

  tableEntries.forEach(({ table, title }) => {
    perfDashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: `${title}-Dynamo - Consumed Capacity`,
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
        title: `${title}-Dynamo - Throttled Requests`,
        left: [
          table.metricThrottledRequestsForOperations({
            operations: [dynamodb.Operation.GET_ITEM, dynamodb.Operation.QUERY],
            period: Duration.minutes(1),
            statistic: 'Sum',
            label: 'Read Throttles',
          }),
          table.metricThrottledRequestsForOperations({
            operations: [dynamodb.Operation.PUT_ITEM, dynamodb.Operation.UPDATE_ITEM],
            period: Duration.minutes(1),
            statistic: 'Sum',
            label: 'Write Throttles',
          }),
        ],
        leftAnnotations: [nfrThrottleAnnotation],
        width: 12,
      }),
    );
  });

  perfDashboard.addWidgets(
    ...lambdaEntries.map(
      ({ fn, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title} - Throttles`,
          left: [fn.metricThrottles({ period: Duration.minutes(1) })],
          leftAnnotations: [nfrThrottleAnnotation],
          width: 12,
        }),
    ),
  );

  // ── Section 5: Lambda Scaling & Cold Starts ─────────────────────────
  perfDashboard.addWidgets(
    new cloudwatch.TextWidget({
      markdown: '# Lambda Scaling & Cold Starts',
      width: 24,
      height: 1,
    }),
  );

  perfDashboard.addWidgets(
    ...lambdaEntries.map(
      ({ fn, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title} - Concurrent Executions`,
          left: [
            new cloudwatch.Metric({
              namespace: 'AWS/Lambda',
              metricName: 'ConcurrentExecutions',
              dimensionsMap: { FunctionName: fn.functionName },
              period: Duration.minutes(1),
              statistic: 'Maximum',
            }),
          ],
          width: 12,
        }),
    ),
  );

  perfDashboard.addWidgets(
    ...lambdaEntries.map(
      ({ fn, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title} - Init Duration (Cold Start)`,
          left: [
            new cloudwatch.Metric({
              namespace: 'AWS/Lambda',
              metricName: 'InitDuration',
              dimensionsMap: { FunctionName: fn.functionName },
              period: Duration.minutes(1),
              statistic: 'p50',
              label: 'Init Duration p50',
            }),
            new cloudwatch.Metric({
              namespace: 'AWS/Lambda',
              metricName: 'InitDuration',
              dimensionsMap: { FunctionName: fn.functionName },
              period: Duration.minutes(1),
              statistic: 'p95',
              label: 'Init Duration p95',
            }),
          ],
          width: 12,
        }),
    ),
  );

  perfDashboard.addWidgets(
    ...lambdaEntries.map(
      ({ fn, title }) =>
        new cloudwatch.GraphWidget({
          title: `${title} - Invocations`,
          left: [fn.metricInvocations({ period: Duration.minutes(1) })],
          width: 12,
        }),
    ),
  );

  return perfDashboard;
}
