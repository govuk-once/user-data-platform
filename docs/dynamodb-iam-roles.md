# DynamoDB IAM Roles — Production

## Application Roles (Lambda Execution Roles)

### Main Stack (`prod-main`)

| Lambda Function                  | IAM Role Pattern                               | Data Table                    | Identity Table                   | Access                     |
| -------------------------------- | ---------------------------------------------- | ----------------------------- | -------------------------------- | -------------------------- |
| `healthCheckLambda-prod`         | `prod-main-healthCheck*-ServiceRole-*`         | DescribeTable                 | DescribeTable                    | Read-only                  |
| `createUserLambda-prod`          | `prod-main-createUser*-ServiceRole-*`          | PutItem, GetItem, Query, Scan | PutItem, GetItem, Query, Scan    | Read/Write both            |
| `createIdentityLambda-prod`      | `prod-main-createIdentity*-ServiceRole-*`      | PutItem, GetItem, Query, Scan | PutItem, GetItem, Query, Scan    | Read/Write both            |
| `exchangeIdentityLambda-prod`    | `prod-main-exchangeIdentity*-ServiceRole-*`    | —                             | GetItem, Query, Scan             | Read identity only         |
| `readIdentityLambda-prod`        | `prod-main-readIdentity*-ServiceRole-*`        | GetItem, Query                | GetItem, Query, Scan             | Read-only both             |
| `deleteIdentityLambda-prod`      | `prod-main-deleteIdentity*-ServiceRole-*`      | DeleteItem, Query             | DeleteItem, GetItem, Query, Scan | Delete both                |
| `getAllLinkedServiceLambda-prod` | `prod-main-getAllLinkedService*-ServiceRole-*` | —                             | GetItem, Query                   | Read identity only         |
| `postDataLambda-prod`            | `prod-main-postData*-ServiceRole-*`            | PutItem, Query                | GetItem, Query                   | Write data, read identity  |
| `patchDataLambda-prod`           | `prod-main-patchData*-ServiceRole-*`           | UpdateItem, GetItem, Query    | GetItem, Query                   | Write data, read identity  |
| `getDataLambda-prod`             | `prod-main-getData*-ServiceRole-*`             | GetItem, Query                | GetItem, Query                   | Read-only both             |
| `deleteDataLambda-prod`          | `prod-main-deleteData*-ServiceRole-*`          | DeleteItem, Query             | GetItem, Query                   | Delete data, read identity |

### SAR Stack (`prod-sar`)

| Lambda Function                      | IAM Role Pattern                                  | Data Table     | Identity Table             | Access          |
| ------------------------------------ | ------------------------------------------------- | -------------- | -------------------------- | --------------- |
| `dsarRequestLambda-prod`             | `prod-sar-dsarRequest*-ServiceRole-*`             | GetItem, Query | GetItem, Query             | Read-only both  |
| `dsarDeleteLambda-prod`              | `prod-sar-dsarDelete*-ServiceRole-*`              | DeleteItem     | DeleteItem, GetItem, Query | Delete both     |
| `createSarFileLambda-prod`           | `prod-sar-createSarFile*-ServiceRole-*`           | GetItem, Query | GetItem, Query             | Read-only both  |
| `generateSarPresignedUrlLambda-prod` | `prod-sar-generateSarPresignedUrl*-ServiceRole-*` | PutItem        | —                          | Write data only |

### DVLA Pilot Stack (`prod-dvla-pilot`)

| Lambda Function         | IAM Role Pattern                  | Data Table | Identity Table   | Access               |
| ----------------------- | --------------------------------- | ---------- | ---------------- | -------------------- |
| `dvla-pilot-purge-prod` | `prod-dvla-pilot-*-ServiceRole-*` | —          | Scan, DeleteItem | Read/Delete identity |

### Metrics Stack (`prod-metrics`)

| Lambda Function              | IAM Role Pattern                      | Data Table | Identity Table       | Access             |
| ---------------------------- | ------------------------------------- | ---------- | -------------------- | ------------------ |
| `pipelineMetricsLambda-prod` | `prod-metrics-Metrics*-ServiceRole-*` | —          | GetItem, Query, Scan | Read identity only |

## Pipeline / CI Roles

| Role                       | Pattern                                  | DynamoDB Access                              |
| -------------------------- | ---------------------------------------- | -------------------------------------------- |
| AWS Backup                 | `prod-backup-BackupRole-*`               | All tables (managed backup/restore policies) |
| E2E test consumer          | Not deployed to prod (`isNotProd` gated) | —                                            |
| External consumers         | Per-consumer IAM roles                   | API Gateway invoke only, no direct DynamoDB  |
| GitHub Actions / CodeBuild | Pipeline deploy roles                    | No direct DynamoDB access                    |
