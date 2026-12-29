import type { Tracer } from '@aws-lambda-powertools/tracer';
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import type { z } from 'zod';
import type { Logger } from '../logger/Logger';
import type { RouteConfig } from '../schemas/routes/types';
import { errorResponse } from './error-response';
import { parseJsonBody } from './json-body';
import { sanitiseBody, type SanitiseOptions } from './sanitise';
import { checkResponse, validateRequest } from './validation';

// The shared wrapper for API route handlers, in place of a middy chain.
// Per invocation, in this order, it:
//   1. adds the Lambda context to the logger, opens an X-Ray subsegment and
//      annotates it with the stack;
//   2. parses a JSON body, when the route has a body schema;
//   3. validates the event against the route's schemas (400 on failure);
//   4. calls the handler with the validated event and a HandlerContext;
//   5. checks the response against the route's response schemas (logged only);
//   6. sanitises and serialises the body;
//   7. maps a thrown error to UDP's error contract;
//   8. closes the subsegment.
// It keeps the behaviour of the middy chain it replaces; see
// create-api-handler.test.ts.

export interface HandlerContext {
  logger: Logger;
  tracer: Tracer;
  /** API Gateway's request ID; the Lambda request ID if there isn't one. */
  requestId: string;
  lambdaContext: Context;
}

export interface HandlerResponse {
  statusCode: number;
  /** Serialised as JSON. Omit for an empty body. */
  body?: unknown;
  /** Setting Content-Type skips serialisation: the body is returned as is. */
  headers?: Record<string, string | number | boolean>;
}

type Validated<R, K extends string, Fallback> = R extends { [P in K]: infer S extends z.ZodType }
  ? z.output<S>
  : Fallback;

/** The proxy event after validation: each part the route has a schema for is its parsed value. */
export type ApiEvent<R extends RouteConfig> = Omit<
  APIGatewayProxyEvent,
  'body' | 'headers' | 'pathParameters' | 'queryStringParameters'
> & {
  body: Validated<R, 'body', APIGatewayProxyEvent['body']>;
  headers: Validated<R, 'headers', APIGatewayProxyEvent['headers']>;
  pathParameters: Validated<R, 'params', APIGatewayProxyEvent['pathParameters']>;
  queryStringParameters: Validated<R, 'query', APIGatewayProxyEvent['queryStringParameters']>;
};

export interface ApiHandlerOptions {
  /** Module-scope logger and tracer, shared with the handler's services. */
  logger: Logger;
  tracer: Tracer;
  /**
   * Strip internal keys (pk, sk, udpId...) from success bodies. On by
   * default; pass options to change the keys, or false to skip.
   */
  sanitise?: boolean | SanitiseOptions;
  /** The body sent when the handler returns none. Defaults to null. */
  emptyBody?: null | '';
}

type MutableResponse = {
  statusCode: number;
  headers: Record<string, string | number | boolean>;
  body?: unknown;
  [key: string]: unknown;
};

/**
 * A handler's return value as an HTTP response: a value that isn't
 * `{ statusCode, body, headers }` becomes a 200 body.
 */
const normaliseResponse = (response: unknown): MutableResponse => {
  if (response === undefined) {
    return { statusCode: 500, headers: {} };
  }
  const isHttpResponse =
    typeof response === 'object' &&
    response !== null &&
    ('statusCode' in response || 'body' in response || 'headers' in response);
  const normalised = (
    isHttpResponse ? response : { statusCode: 200, body: response }
  ) as Partial<MutableResponse>;
  normalised.statusCode ??= 500;
  normalised.headers ??= {};
  return normalised as MutableResponse;
};

/** JSON-serialises the body, unless the handler set its own Content-Type. */
const serialise = (response: MutableResponse, emptyBody: null | ''): APIGatewayProxyResult => {
  if (!(response.headers['Content-Type'] ?? response.headers['content-type'])) {
    response.headers['Content-Type'] = 'application/json';
    response.body = response.body ? JSON.stringify(response.body) : emptyBody;
  }
  return response as unknown as APIGatewayProxyResult;
};

/** Undefined when sanitising is off; the default options unless some are given. */
const resolveSanitiseOptions = (
  sanitise: ApiHandlerOptions['sanitise'],
): SanitiseOptions | undefined => {
  if (sanitise === false) return undefined;
  return typeof sanitise === 'object' ? sanitise : {};
};

export const createApiHandler = <R extends RouteConfig>(
  route: R,
  fn: (event: ApiEvent<R>, context: HandlerContext) => Promise<HandlerResponse>,
  options: ApiHandlerOptions,
) => {
  const { logger, tracer, emptyBody = null } = options;
  const sanitiseOptions = resolveSanitiseOptions(options.sanitise);

  return async (
    rawEvent: APIGatewayProxyEvent,
    lambdaContext: Context,
  ): Promise<APIGatewayProxyResult> => {
    const requestId = rawEvent.requestContext?.requestId ?? lambdaContext?.awsRequestId;

    logger.refreshSampleRateCalculation();
    logger.addContext(lambdaContext);
    logger.logEventIfEnabled(rawEvent);

    const tracing = tracer.isTracingEnabled();
    const lambdaSegment = tracing ? tracer.getSegment() : undefined;
    const handlerSegment = lambdaSegment?.addNewSubsegment(`## ${process.env._HANDLER}`);
    if (tracing) {
      if (handlerSegment) {
        tracer.setSegment(handlerSegment);
      }
      tracer.annotateColdStart();
      tracer.addServiceNameAnnotation();
    }
    tracer.putAnnotation('stack', process.env.STACK ?? 'unknown');

    let response: MutableResponse;
    try {
      // A copy, so validation can replace parts without touching the caller's event.
      const event = { ...rawEvent } as Record<string, unknown> & APIGatewayProxyEvent;
      if (route.body) {
        event.body = parseJsonBody(rawEvent) as string;
      }
      validateRequest(route, event, logger);

      response = normaliseResponse(
        await fn(event as unknown as ApiEvent<R>, { logger, tracer, requestId, lambdaContext }),
      );

      checkResponse(route, response, logger);
      if (sanitiseOptions && 'body' in response) {
        response.body = sanitiseBody(response.body, sanitiseOptions);
      }
    } catch (error) {
      if (tracing) {
        tracer.addErrorAsMetadata(error as Error);
      }
      response = normaliseResponse(errorResponse(error as Error, logger));
    } finally {
      logger.clearBuffer();
      if (tracing && handlerSegment && lambdaSegment) {
        try {
          handlerSegment.close();
        } catch (error) {
          console.warn('Failed to close segment %s.', handlerSegment.name, error);
        }
        tracer.setSegment(lambdaSegment);
      }
    }

    return serialise(response, emptyBody);
  };
};
