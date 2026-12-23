import { Tracer } from '@aws-lambda-powertools/tracer';

export { captureLambdaHandler } from '@aws-lambda-powertools/tracer/middleware';
export { Tracer } from '@aws-lambda-powertools/tracer';

type TracerOptions = ConstructorParameters<typeof Tracer>[0];

export const getTracer = (options?: TracerOptions): Tracer => new Tracer(options);
