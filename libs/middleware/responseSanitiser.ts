import type { MiddlewareObj } from '@middy/core';
import { sanitiseBody, type SanitiseOptions } from '../api/sanitise';

/** @deprecated Use createApiHandler, which sanitises by default. */
export function responseSanitiser(options: SanitiseOptions): MiddlewareObj {
  return {
    after: (request) => {
      const response = request.response;
      if (!response || !('body' in response)) return;
      response.body = sanitiseBody(response.body, options);
    },
  };
}
