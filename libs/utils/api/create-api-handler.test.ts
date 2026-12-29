/* eslint-disable @typescript-eslint/no-explicit-any */
import middy from '@middy/core';
import jsonBodyParser from '@middy/http-json-body-parser';
import httpResponseSerializer from '@middy/http-response-serializer';
import { Tracer } from '@aws-lambda-powertools/tracer';
import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BaseUDPError,
  DataRecordNotFoundError,
  IdentityRecordNotFoundError,
  OutOfSequenceError,
  SarNotFoundError,
  UDP_ERROR_TYPES,
} from '../Errors';
import { Logger } from '../logger/Logger';
import { responseSanitiser, udpErrorHandling, zodValidator } from '../middleware';
import { apiRoutes, routes } from '../schemas';
import type { RouteConfig } from '../schemas/routes/types';
import { createApiHandler, type HandlerResponse } from './create-api-handler';

const logger = new Logger({ serviceName: 'test', environment: 'test' });
const tracer = new Tracer({ serviceName: 'test', enabled: false });

const okSchema = z.object({ id: z.string(), name: z.string() });

/** A route with every part, registered so the old zodValidator can find it by name. */
const route = {
  name: 'createApiHandlerTest',
  method: 'POST',
  path: '/v1/test/{id}',
  summary: 'test',
  tags: [],
  params: z.object({ id: z.string().regex(/^\d+$/) }),
  headers: z.object({ 'requesting-service': z.string() }).loose(),
  body: z.object({ name: z.string() }),
  query: z.object({ verbose: z.enum(['true', 'false']).optional() }),
  successResponses: [{ status: 200, description: 'OK', schema: okSchema }],
  errorResponses: [],
} satisfies RouteConfig;
const bodylessRoute = { ...route, name: 'createApiHandlerTestNoBody', body: undefined };

const registry = routes as Record<string, RouteConfig>;
registry[route.name] = route;
registry[bodylessRoute.name] = bodylessRoute;
afterAll(() => {
  delete registry[route.name];
  delete registry[bodylessRoute.name];
});

type Inner = (event: any) => Promise<HandlerResponse | unknown>;

/** The chain the API handlers build today, in the same order. */
const oldHandler = (
  r: RouteConfig,
  inner: Inner,
  { sanitise = true, emptyBody = null }: { sanitise?: boolean; emptyBody?: null | '' } = {},
) => {
  let chain = middy()
    .use({ before: () => tracer.putAnnotation('stack', 'test') })
    .use(
      httpResponseSerializer({
        serializers: [
          {
            regex: /^application\/json$/,
            serializer: ({ body }) =>
              emptyBody === ''
                ? body && typeof body === 'object'
                  ? JSON.stringify(body)
                  : ''
                : body
                  ? JSON.stringify(body)
                  : null,
          },
        ],
        defaultContentType: 'application/json',
      }),
    );
  if (sanitise) chain = chain.use(responseSanitiser({}));
  chain = chain.use(udpErrorHandling(logger));
  if (r.body) chain = chain.use(jsonBodyParser());
  return chain.use(zodValidator(r.name, logger)).handler(inner as never);
};

const newHandler = (
  r: RouteConfig,
  inner: Inner,
  { sanitise = true, emptyBody = null }: { sanitise?: boolean; emptyBody?: null | '' } = {},
) =>
  createApiHandler(r, inner as never, {
    logger,
    tracer,
    sanitise,
    emptyBody,
  });

const context = { awsRequestId: 'lambda-request-id', functionName: 'test' } as Context;

const event = (overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent =>
  ({
    httpMethod: 'POST',
    path: '/v1/test/42',
    pathParameters: { id: '42' },
    queryStringParameters: null,
    headers: { 'Content-Type': 'application/json', 'Requesting-Service': 'flex' },
    body: JSON.stringify({ name: 'Ada' }),
    isBase64Encoded: false,
    requestContext: { requestId: 'api-request-id' },
    ...overrides,
  }) as APIGatewayProxyEvent;

/** Runs both with fresh copies of the event and the same logger spy. */
async function both(
  r: RouteConfig,
  inner: Inner,
  e: APIGatewayProxyEvent,
  options?: { sanitise?: boolean; emptyBody?: null | '' },
) {
  const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  const before = await oldHandler(r, inner, options)(structuredClone(e) as never, context);
  const beforeLogs = errors.mock.calls.splice(0);
  const after = await newHandler(r, inner, options)(structuredClone(e), context);
  const afterLogs = errors.mock.calls.splice(0);
  errors.mockRestore();
  return { before, after, beforeLogs, afterLogs };
}

const ok = async () => ({
  statusCode: 200,
  body: { id: '42', name: 'Ada', pk: 'internal', udpId: 'internal' },
});

const throws = (error: Error) => async () => {
  throw error;
};

describe('createApiHandler matches the middy chain it replaces', () => {
  beforeEach(() => vi.restoreAllMocks());

  const cases: [string, RouteConfig, Inner, APIGatewayProxyEvent, object?][] = [
    ['success, sanitised', route, ok, event()],
    ['success, not sanitised', route, ok, event(), { sanitise: false }],
    ['empty body as ""', route, async () => ({ statusCode: 204 }), event(), { emptyBody: '' }],
    ['array body', route, async () => ({ statusCode: 200, body: [{ pk: 1, a: 2 }] }), event()],
    [
      'handler sets Content-Type',
      route,
      async () => ({ statusCode: 200, headers: { 'Content-Type': 'text/plain' }, body: 'hi' }),
      event(),
    ],
    [
      'response schema mismatch (logged)',
      route,
      async () => ({ statusCode: 200, body: { id: 1 } }),
      event(),
    ],
    ['invalid path parameter', route, ok, event({ pathParameters: { id: 'abc' } })],
    ['missing header', route, ok, event({ headers: { 'content-type': 'application/json' } })],
    ['invalid body', route, ok, event({ body: JSON.stringify({ name: 7 }) })],
    ['invalid query', route, ok, event({ queryStringParameters: { verbose: 'maybe' } })],
    ['first failing part only', route, ok, event({ pathParameters: { id: 'x' }, body: '{}' })],
    ['malformed JSON', route, ok, event({ body: '{nope' })],
    ['no body', route, ok, event({ body: undefined as never })],
    [
      'wrong Content-Type',
      route,
      ok,
      event({ headers: { 'content-type': 'text/plain', 'requesting-service': 'flex' } }),
    ],
    [
      'base64 body',
      route,
      async (e) => ({ statusCode: 200, body: { id: '42', name: e.body.name } }),
      event({ body: Buffer.from('{"name":"Ada"}').toString('base64'), isBase64Encoded: true }),
    ],
    [
      'no body parsing without a body schema',
      bodylessRoute,
      async (e) => ({ statusCode: 200, body: { id: '42', name: String(e.body) } }),
      event(),
    ],
    [
      'identity not found',
      route,
      throws(
        new IdentityRecordNotFoundError(
          'no identity',
          UDP_ERROR_TYPES.IDENTITY_NOT_FOUND,
          'flex',
          'u1',
        ),
      ),
      event(),
    ],
    [
      'data not found',
      route,
      throws(
        new DataRecordNotFoundError('no data', UDP_ERROR_TYPES.DATA_NOT_FOUND, 'flex', 'u1', 'a/b'),
      ),
      event(),
    ],
    [
      'out of sequence',
      route,
      throws(
        new OutOfSequenceError('conflict', UDP_ERROR_TYPES.CONFLICT, '2026-01-02', '2026-01-01'),
      ),
      event(),
    ],
    ['SAR not found', route, throws(new SarNotFoundError('no sar', 'sar-1')), event()],
    [
      'other UDP error',
      route,
      throws(new BaseUDPError('kms down', UDP_ERROR_TYPES.INTERNAL_SERVER_ERROR)),
      event(),
    ],
    ['unexpected error', route, throws(new TypeError('secret detail')), event()],
  ];

  it.each(cases)('%s', async (_, r, inner, e, options) => {
    const { before, after, beforeLogs, afterLogs } = await both(r, inner, e, options);
    // Recorded with the original middleware (before it moved to ../api), so
    // the refactored middleware is checked as well as the wrapper.
    expect({ response: before, logged: beforeLogs }).toMatchSnapshot();
    expect(after).toEqual(before);
    expect(afterLogs).toEqual(beforeLogs);
  });
});

// Two places the wrapper is deliberately not like the old chain. No current
// handler reaches either: they're bugs in the chain, not contract.
describe('createApiHandler fixes', () => {
  it('sends an empty body (the chain threw "\'body\' in null" and returned a 500)', async () => {
    const response = await newHandler(route, async () => ({ statusCode: 204 }))(event(), context);
    expect(response).toEqual({
      statusCode: 204,
      headers: { 'Content-Type': 'application/json' },
      body: null,
    });
  });

  it('sanitises a bare return value (the chain sent it unsanitised)', async () => {
    const response = await newHandler(route, async () => ({ id: '42', name: 'Ada', sk: 'x' }))(
      event(),
      context,
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ id: '42', name: 'Ada' });
  });
});

describe('createApiHandler', () => {
  it('passes the validated event and a handler context', async () => {
    const inner = vi.fn(async () => ({ statusCode: 200, body: { id: '42', name: 'Ada' } }));
    await newHandler(route, inner)(event({ queryStringParameters: { verbose: 'true' } }), context);

    const [validated, handlerContext] = inner.mock.calls[0] as unknown as [any, any];
    expect(validated.pathParameters).toEqual({ id: '42' });
    expect(validated.headers['requesting-service']).toBe('flex');
    expect(validated.body).toEqual({ name: 'Ada' });
    expect(validated.queryStringParameters).toEqual({ verbose: 'true' });
    expect(handlerContext).toMatchObject({
      logger,
      tracer,
      requestId: 'api-request-id',
      lambdaContext: context,
    });
  });

  it('falls back to the Lambda request ID', async () => {
    const inner = vi.fn(async () => ({ statusCode: 200, body: { id: '42', name: 'Ada' } }));
    await newHandler(route, inner)(event({ requestContext: undefined as never }), context);
    expect((inner.mock.calls[0] as unknown as [unknown, any])[1].requestId).toBe(
      'lambda-request-id',
    );
  });

  it("doesn't change the caller's event", async () => {
    const e = event();
    await newHandler(route, ok)(e, context);
    expect(e.body).toBe(JSON.stringify({ name: 'Ada' }));
    expect(e.headers['Requesting-Service']).toBe('flex');
  });

  it('types the event from the route schemas', () => {
    createApiHandler(
      route,
      async (e) => {
        const id: string = e.pathParameters.id;
        const name: string = e.body.name;
        // @ts-expect-error - not in the body schema
        void e.body.other;
        return { statusCode: 200, body: { id, name } };
      },
      { logger, tracer },
    );
  });

  it('types the event from a registry route', () => {
    createApiHandler(
      apiRoutes.postData,
      async (e) => {
        const resourcePath: string = e.pathParameters.resourcePath;
        const service: string = e.headers['requesting-service'];
        // @ts-expect-error - not a postData path parameter
        void e.pathParameters.sarId;
        return { statusCode: 200, body: { resourcePath, service } };
      },
      { logger, tracer },
    );
    // @ts-expect-error - no such route
    void apiRoutes.getDtaa;
  });

  it('closes the X-Ray subsegment and records errors on it', async () => {
    const tracing = new Tracer({ serviceName: 'test', enabled: false });
    const subsegment = { name: '## handler', close: vi.fn(), addNewSubsegment: vi.fn() };
    const lambdaSegment = { addNewSubsegment: vi.fn(() => subsegment) };
    vi.spyOn(tracing, 'isTracingEnabled').mockReturnValue(true);
    vi.spyOn(tracing, 'getSegment').mockReturnValue(lambdaSegment as never);
    const setSegment = vi.spyOn(tracing, 'setSegment').mockImplementation(() => undefined);
    vi.spyOn(tracing, 'annotateColdStart').mockImplementation(() => undefined);
    vi.spyOn(tracing, 'addServiceNameAnnotation').mockImplementation(() => undefined);
    vi.spyOn(tracing, 'putAnnotation').mockImplementation(() => undefined);
    const addError = vi.spyOn(tracing, 'addErrorAsMetadata').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    const error = new TypeError('boom');
    const response = await createApiHandler(route, throws(error) as never, {
      logger,
      tracer: tracing,
    })(event(), context);

    expect(response.statusCode).toBe(500);
    expect(addError).toHaveBeenCalledWith(error);
    expect(subsegment.close).toHaveBeenCalledOnce();
    expect(setSegment).toHaveBeenNthCalledWith(1, subsegment);
    expect(setSegment).toHaveBeenLastCalledWith(lambdaSegment);
    vi.restoreAllMocks();
  });

  it('keeps the error contract', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const responses = await Promise.all(
      [event({ pathParameters: { id: 'abc' } }), event({ body: '{nope' })].map((e) =>
        newHandler(route, ok)(e, context),
      ),
    );
    const notFound = await newHandler(
      route,
      throws(
        new DataRecordNotFoundError('no data', UDP_ERROR_TYPES.DATA_NOT_FOUND, 'flex', 'u1', 'a/b'),
      ),
    )(event(), context);
    vi.restoreAllMocks();

    expect([...responses, notFound]).toMatchInlineSnapshot(`
      [
        {
          "body": "{"errorCode":400,"errorMessage":"Validation Errors","errorPaths":["id"],"errorType":"BAD_REQUEST"}",
          "headers": {
            "Content-Type": "application/json",
          },
          "statusCode": 400,
        },
        {
          "body": "{"errorCode":500,"errorMessage":"Internal Server Error - unexpected error of name: UnsupportedMediaTypeError","errorType":"INTERNAL_SERVER_ERROR"}",
          "headers": {
            "Content-Type": "application/json",
          },
          "statusCode": 500,
        },
        {
          "body": "{"errorCode":404,"errorMessage":"no data","serviceName":"flex","serviceUserId":"u1","resourcePath":"a/b","errorType":"DATA_NOT_FOUND"}",
          "headers": {
            "Content-Type": "application/json",
          },
          "statusCode": 404,
        },
      ]
    `);
  });
});
