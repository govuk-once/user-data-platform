import { Tags, type Stack } from 'aws-cdk-lib';
import type * as apigateway from 'aws-cdk-lib/aws-apigateway';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as ec2 from 'aws-cdk-lib/aws-ec2';
import type * as kms from 'aws-cdk-lib/aws-kms';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import { GovUKTag } from '@govuk-connect/tag';
import type { RouteConfig } from '../../../libs/utils/schemas/index.js';
import { getLogRetentionPeriod } from '../constants/environment.js';
import type { IdxConnectionConfig } from '../constants/idx.js';
import { LambdaApiConstruct } from '../constructs/lambda-construct.js';
import {
  type AppConfigIds,
  type LambdaAccess,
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
  vpc: ec2.IVpc;
  lambdaSecurityGroup: ec2.ISecurityGroup;
  cachingEnabled: boolean;
  dynamoDbEndpointUrl: string;
  codeSigningConfig: lambda.ICodeSigningConfig;
  /** Whether UdpIdentifiersStack is deployed, so createUser can use DSQL. */
  udpIdentifiersDeployed: boolean;
  appConfig: AppConfigIds;
}

/** What a route's Lambda needs to reach IDX and the udp_identifiers cluster. */
interface RouteAccess extends LambdaAccess {
  securityGroups: ec2.ISecurityGroup[];
}

/**
 * One Lambda per API route, wired to its API Gateway method, tables, queue,
 * and (for IDX consumers) the identifier-exchange service.
 */
export function createRouteLambdas(stack: Stack, props: RouteLambdasProps): LambdaApiConstruct[] {
  const routes = Object.values(props.routes);
  const idxConfig = routes.some((route) => route.idxConsumer) ? lookupIdxConfig(stack) : undefined;

  const routeLambdas = routes.map((route) => createRouteLambda(stack, route, props, idxConfig));

  for (const routeLambda of routeLambdas) {
    GovUKTag.of(routeLambda).DataClassification.OFFICIAL_SENSITIVE().PII.TRUE().Exposure.ISOLATED();
  }

  return routeLambdas;
}

function createRouteLambda(
  stack: Stack,
  route: RouteConfig,
  props: RouteLambdasProps,
  idxConfig: IdxConnectionConfig | undefined,
): LambdaApiConstruct {
  const { eventQueues, lambdaSecurityGroup, dynamoDbEndpointUrl } = props;
  const routeQueue = route.queueName ? eventQueues.get(route.queueName) : undefined;
  const access = routeAccess(stack, route, props, idxConfig);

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
      IDX_ALLOWED: String(props.udpIdentifiersDeployed),
      DYNAMODB_ENDPOINT: dynamoDbEndpointUrl,
      ...access.environmentVariables,
    },
    // IDX registers its consumers by role ARN, so their roles need fixed names.
    roleName: route.idxConsumer
      ? ContextHelper.resourceName(stack, `${route.name}-lambda`)
      : undefined,
    additionalPolicyStatements: access.policyStatements,
    sqsQueueUrl: routeQueue?.queueUrl,
    sqsQueueArn: routeQueue?.queueArn,
    vpc: props.vpc,
    securityGroups: [lambdaSecurityGroup, ...access.securityGroups],
    cachingEnabled: props.cachingEnabled,
    logRetentionDays: getLogRetentionPeriod(ContextHelper.get(stack, 'environment')),
    codeSigningConfig: props.codeSigningConfig,
  });

  if (!route.disableRoute) {
    Tags.of(lambdaConstruct.function).add('Monitor', 'true');
  }

  // Retain export while downstream stacks remove their imports.
  stack.exportValue(lambdaConstruct.function.functionName);

  return lambdaConstruct;
}

/** Empty unless the route is an IDX consumer. */
function routeAccess(
  stack: Stack,
  route: RouteConfig,
  { appConfig, vpc, udpIdentifiersDeployed }: RouteLambdasProps,
  idxConfig: IdxConnectionConfig | undefined,
): RouteAccess {
  if (!route.idxConsumer) {
    return {
      environmentVariables: {},
      policyStatements: [],
      securityGroups: [],
    };
  }

  const idxAccess = idxConsumerAccess(stack, appConfig, route.name, idxConfig);

  // createUser's IDX path keeps udpIds in the udp_identifiers DSQL cluster.
  if (route.name !== 'createUser' || !idxConfig || !udpIdentifiersDeployed) {
    return { ...idxAccess, securityGroups: [] };
  }

  const identifiersAccess = udpIdentifiersAccess(stack, vpc);
  return {
    environmentVariables: {
      ...idxAccess.environmentVariables,
      ...identifiersAccess.environmentVariables,
    },
    policyStatements: [...idxAccess.policyStatements, ...identifiersAccess.policyStatements],
    securityGroups: [identifiersAccess.securityGroup],
  };
}
