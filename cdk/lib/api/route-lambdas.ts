import { Tags, type Stack } from 'aws-cdk-lib';
import type * as apigateway from 'aws-cdk-lib/aws-apigateway';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as ec2 from 'aws-cdk-lib/aws-ec2';
import type * as kms from 'aws-cdk-lib/aws-kms';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import { GovUKTag } from '@govuk-connect/tag';
import { getLogRetentionPeriod } from '../constants/environment.js';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import {
  type AppConfigIds,
  idxConsumerAccess,
  lookupIdxConfig,
  udpIdentifiersAccess,
} from '../identifier-exchange/idx-access.js';
import { ContextHelper } from '../utils/context-helper.js';
import type { RoutesConfig } from './routes.js';

export interface RouteLambdasProps {
  routes: RoutesConfig;
  api: apigateway.RestApi;
  kmsKey: kms.IKey;
  dbKmsKey: kms.IKey;
  dataTable: dynamodb.Table;
  identityTable: dynamodb.Table;
  eventQueues: Map<string, sqs.Queue>;
  vpc: ec2.IVpc | undefined;
  lambdaSecurityGroup: ec2.ISecurityGroup | undefined;
  cachingEnabled: boolean;
  dynamoDbEndpointUrl?: string;
  codeSigningConfig: lambda.CodeSigningConfig;
  /** Whether UdpIdentifiersStack is deployed, so createUser can use DSQL. */
  udpIdentifiersDeployed: boolean;
  appConfig: AppConfigIds;
}

/**
 * One Lambda per API route, wired to its API Gateway method, tables, queue,
 * and (for IDX consumers) the identifier-exchange service.
 */
export function createRouteLambdas(stack: Stack, props: RouteLambdasProps): LambdaApiConstruct[] {
  const {
    routes,
    vpc,
    eventQueues,
    udpIdentifiersDeployed,
    appConfig,
    dynamoDbEndpointUrl,
    lambdaSecurityGroup,
  } = props;

  const idxConfig = Object.values(routes).some((route) => route.idxConsumer)
    ? lookupIdxConfig(stack)
    : undefined;

  const routeLambdas = [];
  for (const route of Object.values(routes)) {
    const routeQueue = route.queueName ? eventQueues.get(route.queueName) : undefined;

    const idxAccess = route.idxConsumer
      ? idxConsumerAccess(stack, appConfig, route.name, idxConfig)
      : undefined;

    // createUser's IDX path keeps udpIds in the udp_identifiers DSQL cluster.
    const identifiersAccess =
      route.name === 'createUser' && idxConfig && vpc && udpIdentifiersDeployed
        ? udpIdentifiersAccess(stack, vpc)
        : undefined;

    const lambdaConstruct = new LambdaApiConstruct(stack, route.name, {
      functionName: `${route.name}Lambda`,
      sourcePath: `${route.name}Lambda`,
      kmsKey: props.kmsKey,
      dbKmsKey: props.dbKmsKey,
      dynamoDBtable: props.dataTable,
      identityDbTable: props.identityTable,
      identityDbActions: route.identityTableActions ?? ['dynamodb:GetItem'],
      dynamoDbActions: route.dynamoDbActions ?? ['dynamodb:GetItem'],
      api: props.api,
      disableRoute: route.disableRoute ?? false,
      httpMethod: route.method,
      routePath: route.path,
      environmentVariables: {
        STACK: ContextHelper.get(stack, 'prefix'),
        SERVICE_NAME: route.name,
        POWERTOOLS_SERVICE_NAME: route.name,
        IDX_ALLOWED: String(udpIdentifiersDeployed),
        ...(dynamoDbEndpointUrl ? { DYNAMODB_ENDPOINT: dynamoDbEndpointUrl } : {}),
        ...idxAccess?.environmentVariables,
        ...identifiersAccess?.environmentVariables,
      },
      ...(idxAccess
        ? {
            // Fixed, so IDX can name the role as a principal.
            roleName: ContextHelper.resourceName(stack, `${route.name}-lambda`),
            additionalPolicyStatements: [
              ...idxAccess.policyStatements,
              ...(identifiersAccess?.policyStatements ?? []),
            ],
          }
        : {}),
      ...(routeQueue
        ? {
            sqsQueueUrl: routeQueue.queueUrl,
            sqsQueueArn: routeQueue.queueArn,
          }
        : {}),
      vpc,
      securityGroups: [
        ...(lambdaSecurityGroup ? [lambdaSecurityGroup] : []),
        ...(identifiersAccess ? [identifiersAccess.securityGroup] : []),
      ],
      cachingEnabled: props.cachingEnabled,
      logRetentionDays: getLogRetentionPeriod(ContextHelper.get(stack, 'environment')),
      codeSigningConfig: props.codeSigningConfig,
    });

    if (!route.disableRoute) {
      Tags.of(lambdaConstruct.function).add('Monitor', 'true');
    }

    routeLambdas.push(lambdaConstruct);

    // Retain export while downstream stacks remove their imports.
    stack.exportValue(lambdaConstruct.function.functionName);
  }

  for (const routeLambda of routeLambdas) {
    GovUKTag.of(routeLambda).DataClassification.OFFICIAL_SENSITIVE().PII.TRUE().Exposure.ISOLATED();
  }

  return routeLambdas;
}
