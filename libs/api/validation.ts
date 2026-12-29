import { ZodError } from 'zod';
import { BaseUDPError, UDP_ERROR_TYPES, ZodValidationError } from '../Errors';
import type { Logger } from '../logger/Logger';
import type { RouteConfig } from '../schemas/routes/types';

/** The parts of a request event a route validates. */
export type ValidatableEvent = {
  pathParameters?: unknown;
  headers?: unknown;
  body?: unknown;
  queryStringParameters?: unknown;
};

/** Validation errors report field paths only, never the Zod messages. */
const toValidationError = (error: ZodError): ZodValidationError =>
  new ZodValidationError(
    'Validation Errors',
    UDP_ERROR_TYPES.BAD_REQUEST,
    error.issues.map((issue) => issue.path.join('.')),
  );

/**
 * Validates the event against the route's schemas, replacing each part with
 * its parsed value. Checked in order (path, headers, body, query); the first
 * part that fails is reported. Header names are lowercased first, and absent
 * path and query parameters are validated as `{}`. Mutates `event`.
 *
 * @throws ZodValidationError when a part doesn't match (a 400).
 */
export function validateRequest(route: RouteConfig, event: ValidatableEvent, logger: Logger) {
  try {
    if (route.params) {
      event.pathParameters = route.params.parse(event.pathParameters ?? {});
    }
    if (route.headers) {
      const lowercased: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(
        (event.headers ?? {}) as Record<string, string | undefined>,
      )) {
        lowercased[key.toLowerCase()] = value;
      }
      event.headers = route.headers.parse(lowercased);
    }
    if (route.body) {
      event.body = route.body.parse(event.body);
    }
    if (route.query) {
      event.queryStringParameters = route.query.parse(event.queryStringParameters ?? {});
    }
  } catch (error) {
    if (error instanceof ZodError) {
      const validationError = toValidationError(error);
      logger.error(validationError.message, { errorPaths: validationError.errorPaths });
      throw validationError;
    }

    const errorMessage = (error as Error).message;
    logger.error(errorMessage);
    throw new BaseUDPError(errorMessage, UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR);
  }
}

/**
 * Checks a response body against every schema the route declares for its
 * status. A mismatch is logged, not returned: the response still goes out.
 */
export function checkResponse(
  route: RouteConfig,
  response: { statusCode?: number; body?: unknown },
  logger: Logger,
) {
  const schemas = [...route.successResponses, ...route.errorResponses];
  try {
    for (const { status, schema } of schemas) {
      if (response.statusCode === status) {
        schema.parse(response.body);
      }
    }
  } catch (error) {
    if (error instanceof ZodError) {
      const validationError = toValidationError(error);
      logger.error(validationError.message, { errorPaths: validationError.errorPaths });
      return;
    }

    const errorMessage = (error as Error).message;
    logger.error(errorMessage);
    throw new BaseUDPError(errorMessage, UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR);
  }
}
