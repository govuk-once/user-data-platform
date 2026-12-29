import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';

/** An API Gateway metric for one API stage, per minute. */
export function apiMetric(
  apiName: string,
  stage: string,
  metricName: string,
  statistic: string,
): cloudwatch.Metric {
  return new cloudwatch.Metric({
    namespace: 'AWS/ApiGateway',
    metricName,
    dimensionsMap: {
      ApiName: apiName,
      Stage: stage,
    },
    period: Duration.minutes(1),
    statistic,
  });
}

/** `udp-data-dev` -> `Udp-Data-Dev`: alarm construct IDs and widget titles. */
export function formatResource(resourceName: string): string {
  return resourceName
    .split('-')
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('-');
}
