import { Duration, type Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import { NFR } from '../constants/nfr.js';
import { SLO_MIN_REQUESTS } from '../constants/slo.js';
import { type AlarmRouting, AlarmSeverity } from '../constructs/alarm-routing.js';
import { apiMetric, formatResource } from './metrics.js';

/**
 * Operational alarms. They are warnings: useful, but they should not page
 * anyone on their own. The critical set lives in CriticalAlarms.
 */
export class WarningAlarms {
  constructor(
    private readonly stack: Stack,
    private readonly routing: AlarmRouting,
  ) {}

  private alarm(id: string, props: cloudwatch.AlarmProps): void {
    const alarm = new cloudwatch.Alarm(this.stack, id, {
      ...props,
      alarmName: this.routing.alarmName(props.alarmName ?? id, AlarmSeverity.Warning),
    });
    this.routing.route(alarm, AlarmSeverity.Warning);
  }

  forTable(table: dynamodb.ITable): void {
    const id = formatResource(table.tableName); // Udp-Data-Dev

    this.alarm(`${id}-Dynamo-ReadThrottled`, {
      alarmName: `${table.tableName}-dynamo-read-throttled`,
      alarmDescription: 'Dynamodb read requests are being throttled',
      metric: table.metricThrottledRequestsForOperations({
        operations: [dynamodb.Operation.GET_ITEM, dynamodb.Operation.QUERY],
        period: Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.alarm(`${id}-Dynamo-WriteThrottled`, {
      alarmName: `${table.tableName}-dynamo-write-throttled`,
      alarmDescription: 'Dynamodb write requests are being throttled',
      metric: table.metricThrottledRequestsForOperations({
        operations: [dynamodb.Operation.PUT_ITEM, dynamodb.Operation.UPDATE_ITEM],
        period: Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.alarm(`${id}-Dynamo-SystemErrors`, {
      alarmName: `${table.tableName}-dynamo-system-errors`,
      alarmDescription: 'Dynamodb system errors detected',
      metric: table.metricSystemErrorsForOperations({
        operations: [
          dynamodb.Operation.GET_ITEM,
          dynamodb.Operation.PUT_ITEM,
          dynamodb.Operation.QUERY,
        ],
        period: Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }

  forApi(apiName: string, stage: string, resourcePrefix: string): void {
    const errorRateMatric = new cloudwatch.MathExpression({
      expression: '(errors / requests) * 100',
      usingMetrics: {
        errors: apiMetric(apiName, stage, '5xxError', 'Sum'),
        requests: apiMetric(apiName, stage, 'Count', 'Sum'),
      },
      period: Duration.minutes(1),
      label: '%xx Error Rate (%)',
    });

    this.alarm('ApiGateway5xxErrors', {
      alarmName: `${resourcePrefix}-api-5xx-errors`,
      alarmDescription: `API Gateway 5xx error rate exceeds ${NFR.MAX_ERROR_RATE_PERCENT}%`,
      metric: errorRateMatric,
      threshold: NFR.MAX_ERROR_RATE_PERCENT,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.alarm('ApiGateway4xxErrors', {
      alarmName: `${resourcePrefix}-api-4xx-errors`,
      alarmDescription: 'API Gateway 4xx error rate is high',
      metric: apiMetric(apiName, stage, '4xxError', 'Sum'),
      threshold: 50,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Cold-start filter: in a low-traffic minute one cold start owns the p95,
    // so only evaluate latency when there is enough traffic for it to mean
    // something.
    this.alarm('ApiGatewayLatency', {
      alarmName: `${resourcePrefix}-api-latency`,
      alarmDescription: `API Gateway p95 latency exceeds ${NFR.P95_LATENCY_MS}ms (minutes with < ${SLO_MIN_REQUESTS} requests ignored to filter cold starts)`,
      metric: new cloudwatch.MathExpression({
        expression: `IF(requests >= ${SLO_MIN_REQUESTS}, latency, 0)`,
        usingMetrics: {
          latency: apiMetric(apiName, stage, 'Latency', 'p95'),
          requests: apiMetric(apiName, stage, 'Count', 'Sum'),
        },
        period: Duration.minutes(1),
        label: 'p95 latency (warm traffic)',
      }),
      threshold: NFR.P95_LATENCY_MS,
      evaluationPeriods: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }

  forLambda(fn: lambda.IFunction): void {
    const id = formatResource(fn.functionName);

    this.alarm(`${id}-Errors`, {
      alarmName: `${fn.functionName}-errors`,
      alarmDescription: 'Lambda error count excceeds threashold',
      metric: fn.metricErrors({ period: Duration.minutes(1) }),
      threshold: 2,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.alarm(`${id}-Duration`, {
      alarmName: `${fn.functionName}-duration`,
      alarmDescription: `Lambda p95 duration exceeds ${NFR.LAMBDA_DURATION_P95_MS}ms (minutes with < ${SLO_MIN_REQUESTS} invocations ignored to filter cold starts)`,
      metric: new cloudwatch.MathExpression({
        expression: `IF(invocations >= ${SLO_MIN_REQUESTS}, duration, 0)`,
        usingMetrics: {
          duration: fn.metricDuration({
            period: Duration.minutes(1),
            statistic: 'p95',
          }),
          invocations: fn.metricInvocations({ period: Duration.minutes(1) }),
        },
        period: Duration.minutes(1),
        label: 'p95 duration (warm traffic)',
      }),
      threshold: NFR.LAMBDA_DURATION_P95_MS,
      evaluationPeriods: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.alarm(`${id}-Throttles`, {
      alarmName: `${fn.functionName}-throttles`,
      alarmDescription: 'Lambda is being throttled',
      metric: fn.metricThrottles({
        period: Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}
