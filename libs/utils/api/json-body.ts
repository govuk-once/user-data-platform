/**
 * The 415 that @middy/http-json-body-parser threw. It isn't a BaseUDPError, so
 * the error contract reports it as a 500 named UnsupportedMediaTypeError; the
 * name is kept so that response doesn't change.
 */
export class UnsupportedMediaTypeError extends Error {
  readonly statusCode = 415;

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedMediaTypeError';
  }
}

const JSON_MEDIA_TYPE = /^application\/(.+\+)?json($|;.+)/;

/**
 * The request body parsed as JSON. The Content-Type must be JSON; a base64
 * body is decoded first.
 *
 * @throws UnsupportedMediaTypeError for another Content-Type, no body, or malformed JSON.
 */
export function parseJsonBody(event: {
  headers?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}): unknown {
  const contentType = event.headers?.['content-type'] ?? event.headers?.['Content-Type'];
  if (!JSON_MEDIA_TYPE.test(String(contentType))) {
    throw new UnsupportedMediaTypeError('Unsupported Media Type');
  }

  const { body } = event;
  if (body === undefined) {
    throw new UnsupportedMediaTypeError('Invalid or malformed JSON was provided');
  }

  try {
    const text = event.isBase64Encoded ? Buffer.from(body as string, 'base64').toString() : body;
    return JSON.parse(text as string);
  } catch {
    throw new UnsupportedMediaTypeError('Invalid or malformed JSON was provided');
  }
}
