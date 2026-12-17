# CloudWatch log inventory: User Data Platform (UDP)

Every CloudWatch log group that UDP creates or writes to, for the Platform team.
It is taken from the CDK in `cdk/` (December 2026). Update it when a stack adds or
removes a log source.

## Accounts and naming

UDP deploys every stack for an environment into that environment's own AWS account
(`CDK_DEFAULT_ACCOUNT`), in `eu-west-2`.

| Environment | Account (origin) | `<env>` in names | Retention (app, API, WAF logs) |
| ----------- | ---------------- | ---------------- | ------------------------------ |
| Development | udp-dev          | `dev`            | 1 month                        |
| Staging     | udp-staging      | `stag`           | 1 year                         |
| Production  | udp-prod         | `prod`           | 1 year                         |

> Account names: confirm against the Platform team's account list before sharing.

**PR and developer stacks** run in the **udp-dev** account and put a prefix on
their resource names, `<developerId>-`. For example, PR 423's deleteData Lambda logs
to `/aws/lambda/pr-423-deleteDataLambda-dev`. The VPC and its flow logs are shared
per environment and get no prefix.

## Inventory

`<prefix>` is empty for the main environment, or `<developerId>-` (e.g. `pr-423-`)
for a PR/developer stack.

| #   | Type of logs                                                                                                                                                                                                                            | Log group name / pattern                                                                                                                       | Origin / account                 | Environments                            | Retention                     | Source (CDK)                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1   | Lambda application logs: API route handlers (healthCheck, createUser, exchangeIdentity, createIdentity, readIdentity, deleteIdentity, postData, patchData, getData, deleteData, startDsar, startSar, getSarStatus, getAllLinkedService) | `/aws/lambda/<prefix><route>Lambda-<env>`, e.g. `/aws/lambda/getDataLambda-prod`                                                               | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `main-stack.ts`, `lambda-construct.ts`                                                                       |
| 2   | Lambda application logs: subject access requests (DSAR/SAR)                                                                                                                                                                             | `/aws/lambda/<prefix>dsarRequestLambda-<env>`, `…dsarDeleteLambda-<env>`, `…createSarFileLambda-<env>`, `…generateSarPresignedUrlLambda-<env>` | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `sar-stack.ts`                                                                                               |
| 3   | Lambda application logs: DVLA pilot purge                                                                                                                                                                                               | `/aws/lambda/<prefix>dvla-pilot-purge-<env>`                                                                                                   | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `dvla-pilot-stack.ts`                                                                                        |
| 4   | Lambda application logs: pipeline metrics                                                                                                                                                                                               | `/aws/lambda/<prefix>pipelineMetricsLambda-<env>`                                                                                              | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `metrics-stack.ts`                                                                                           |
| 5   | Lambda application logs: live schema (DSQL) extractor and migrator                                                                                                                                                                      | `/aws/lambda/<prefix>liveSchemaExtractorLambda-<env>`, `/aws/lambda/<prefix>liveSchemaMigrationLambda-<env>`                                   | udp-dev / udp-staging            | dev, stag (not prod)                    | 1 month dev, 1 year stag      | `live-schema-stack.ts`                                                                                       |
| 6   | Lambda application logs: udp_identifiers (DSQL) migrator                                                                                                                                                                                | `/aws/lambda/<prefix>udpIdentifiersMigrationLambda-<env>`                                                                                      | udp-dev                          | dev only                                | 1 month                       | `udp-identifiers-stack.ts`                                                                                   |
| 7   | API Gateway (REST, v1) access logs, JSON standard fields                                                                                                                                                                                | `/aws/apigateway/<prefix>api-<env>`, e.g. `/aws/apigateway/api-prod`                                                                           | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `api-gateway-construct.ts`                                                                                   |
| 8   | API Gateway (REST, v1) execution logs                                                                                                                                                                                                   | `API-Gateway-Execution-Logs_<restApiId>/<env>`                                                                                                 | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `api-gateway-construct.ts` (retention set by a LogRetention custom resource)                                 |
| 9   | WAF (web ACL on the API Gateway stage)                                                                                                                                                                                                  | `aws-waf-logs-<prefix>api-<env>`                                                                                                               | udp-dev / udp-staging / udp-prod | all                                     | 1 month dev, 1 year stag/prod | `waf-construct.ts`, `main-stack.ts`                                                                          |
| 10  | VPC flow logs (ALL traffic)                                                                                                                                                                                                             | `/aws/vpc/udp-api-vpc-flow-logs-<env>`                                                                                                         | udp-dev / udp-staging / udp-prod | all (one per environment, no PR prefix) | 6 months                      | `vpc-construct.ts`. Also delivered to the SOC S3 bucket where `socVpcFlowLogs` is set                        |
| 11  | CodeBuild: end-to-end tests                                                                                                                                                                                                             | `/aws/codebuild/<prefix><env>-e2e-cucumber-tests`, e.g. `/aws/codebuild/dev-e2e-cucumber-tests`                                                | udp-dev / udp-staging            | dev, stag (not prod)                    | 1 month dev, 1 year stag      | `codebuild-e2e-construct.ts`                                                                                 |
| 12  | CodeBuild: performance tests                                                                                                                                                                                                            | `/aws/codebuild/<prefix><env>-perf-tests`                                                                                                      | udp-dev / udp-staging            | dev, stag (not prod)                    | 1 month dev, 1 year stag      | `codebuild-perf-construct.ts`                                                                                |
| 13  | Lambda logs: CDK-managed custom resources (AwsCustomResource for Macie set-up and consumer API keys; LogRetention)                                                                                                                      | `/aws/lambda/<stackName>-AWS679f53fac002430cb0da5b7982bd2287-*`, `/aws/lambda/<stackName>-LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a-*`      | udp-dev / udp-staging / udp-prod | all                                     | Not set (never expire)        | Created implicitly by CDK (`macie-stack.ts`, `consumer-usage-plan-construct.ts`, `api-gateway-construct.ts`) |

### Not produced by UDP

- **No ALB, ECS/containers, CloudFront or API Gateway v2 (HTTP API).** UDP is API
  Gateway REST v1 + Lambda only.
- **No CloudWatch logs from S3 or Macie.** S3 server access logs and Macie results
  go to S3 buckets.
- **Identifier exchange (IDX) is not in this list.** UDP's Lambdas call it, but its
  logs (`/aws/lambda/…`, API Gateway, DSQL migrator) live in the IDX account and
  belong to the identity team's inventory.

## Patterns for subscription filters / forwarding

To capture everything UDP writes in an account:

```text
/aws/lambda/*Lambda-<env>               # API, SAR, metrics, schema and identifier Lambdas
/aws/lambda/*dvla-pilot-purge-<env>
/aws/apigateway/*api-<env>
API-Gateway-Execution-Logs_*/<env>
aws-waf-logs-*api-<env>
/aws/vpc/udp-api-vpc-flow-logs-<env>
/aws/codebuild/*<env>-e2e-cucumber-tests  # dev and staging only
/aws/codebuild/*<env>-perf-tests
```

In udp-dev, the same patterns also match every PR/developer stack's log groups
(prefix `pr-<n>-` or `<developerId>-`).
