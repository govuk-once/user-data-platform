import type { MiddlewareObj, Request } from '@middy/core';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { BaseUDPError, UDP_ERROR_TYPES } from '../Errors';
import { type RouteConfig, routes } from '../schemas';
import type { Logger } from '../logger/Logger';
import { checkResponse, validateRequest } from '../api/validation';

type APIGatewayRequest = Request<APIGatewayProxyEventV2, object, Error>;

const routeFor = (lambdaName: string): RouteConfig => {
  const route = routes[lambdaName];
  if (!route) {
    throw new BaseUDPError(
      `Could not find associated schemas for lambda : ${lambdaName}`,
      UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR,
    );
  }
  return route;
};

/** @deprecated Use createApiHandler, which takes the route config itself. */
export function zodValidator(
  lambdaName: string,
  logger: Logger,
): MiddlewareObj<APIGatewayProxyEventV2> {
  return {
    before: (request: APIGatewayRequest) => {
      validateRequest(routeFor(lambdaName), request.event, logger);
    },
    after: (request: APIGatewayRequest) => {
      checkResponse(routeFor(lambdaName), request.response, logger);
    },
  };
}
