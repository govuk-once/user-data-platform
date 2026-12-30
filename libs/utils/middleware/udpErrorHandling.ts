import type { MiddlewareObj, Request } from '@middy/core';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import type { Logger } from '../logger/Logger';
import { errorResponse } from '../api/error-response';

type APIGatewayRequest = Request<APIGatewayProxyEventV2, object, Error>;

/**
 * UDP's error contract for middy handlers that aren't API routes
 * (pipelineMetrics). API routes use createApiHandler, which maps errors the
 * same way.
 */
export function udpErrorHandling(logger: Logger): MiddlewareObj<APIGatewayProxyEventV2> {
  return {
    onError: (request: APIGatewayRequest) => {
      if (request.response !== undefined) {
        return;
      }
      request.response = errorResponse(request.error, logger);
    },
  };
}
