import type { Logger } from '../logger/Logger';
import {
  BaseUDPError,
  DataRecordNotFoundError,
  IdentityRecordNotFoundError,
  OutOfSequenceError,
  SarNotFoundError,
  ZodValidationError,
} from '../Errors';
import type {
  BadRequestResponse,
  ConflictResponse,
  DataNotFoundResponse,
  IdentityNotFoundResponse,
  InternalServerErrorResponse,
  SarNotFoundResponse,
} from '../schemas';

export type ErrorResponse = {
  statusCode: number;
  body:
    | BadRequestResponse
    | ConflictResponse
    | DataNotFoundResponse
    | IdentityNotFoundResponse
    | InternalServerErrorResponse
    | SarNotFoundResponse;
};

/**
 * Maps a thrown error to UDP's error contract (`errorCode`, `errorMessage`,
 * `errorType` and the per-error fields). FLEX, UNS and the OpenAPI docs
 * depend on this shape. Errors that aren't BaseUDPErrors are reported by
 * name only, so their message can't leak.
 */
export function errorResponse(error: Error, logger: Logger): ErrorResponse {
  if (!(error instanceof BaseUDPError)) {
    logger.error(error.message);
    return {
      statusCode: 500,
      body: {
        errorCode: 500,
        errorMessage: `Internal Server Error - unexpected error of name: ${error.name}`,
        errorType: 'INTERNAL_SERVER_ERROR',
      },
    };
  }

  const errorMessage = error.message;

  if (error instanceof ZodValidationError) {
    return {
      statusCode: 400,
      body: {
        errorCode: 400,
        errorMessage,
        errorPaths: error.errorPaths,
        errorType: 'BAD_REQUEST',
      },
    };
  }

  if (error instanceof IdentityRecordNotFoundError) {
    return {
      statusCode: 404,
      body: {
        errorCode: 404,
        errorMessage,
        serviceName: error.serviceName,
        serviceUserId: error.serviceUserId,
        errorType: 'IDENTITY_NOT_FOUND',
      },
    };
  }

  if (error instanceof DataRecordNotFoundError) {
    return {
      statusCode: 404,
      body: {
        errorCode: 404,
        errorMessage,
        serviceName: error.serviceName,
        serviceUserId: error.serviceUserId,
        resourcePath: error.resourcePath,
        errorType: 'DATA_NOT_FOUND',
      },
    };
  }

  if (error instanceof OutOfSequenceError) {
    return {
      statusCode: 409,
      body: {
        errorCode: 409,
        errorMessage,
        errorType: 'CONFLICT',
        lastUpdated: error.lastUpdated,
        requestedAt: error.requestedAt,
      },
    };
  }

  if (error instanceof SarNotFoundError) {
    return {
      statusCode: 404,
      body: {
        errorCode: 404,
        errorMessage,
        sarId: error.sarId || '',
        errorType: 'SAR_NOT_FOUND',
      },
    };
  }

  logger.error(errorMessage, { errorName: error.name });
  return {
    statusCode: 500,
    body: {
      errorCode: 500,
      errorMessage,
      errorType: 'INTERNAL_SERVER_ERROR',
    },
  };
}
