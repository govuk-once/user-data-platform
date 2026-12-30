import {
  getTracer,
  getLogger,
  requireEnvVars,
  createApiHandler,
  apiRoutes,
  type ApiEvent,
} from '@libs/utils';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

import { v4 as uuidv4 } from 'uuid';
import type { StartDsarResponse } from 'libs/utils/schemas/endpoints/sar-dsar/dsar';

const { QUEUE_URL } = requireEnvVars('QUEUE_URL');

const { STACK: stack, SERVICE_NAME: serviceName = 'udpDsar' } = process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({
  serviceName,
  environment: stack,
});

const client = new SQSClient({});

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.startDsar>) => {
  const dsarID = uuidv4();

  const dsarRequest = {
    dsarID,
    serviceName: event.headers['requesting-service'],
    serviceUserId: event.headers['requesting-service-user-id'],
  };

  const command = new SendMessageCommand({
    QueueUrl: QUEUE_URL,
    DelaySeconds: 0,
    MessageBody: JSON.stringify(dsarRequest),
  });

  await client.send(command);
  tracer.putAnnotation('dsarRequestSuccess', true);
  return {
    statusCode: 202,
    body: { dsarID } satisfies StartDsarResponse,
  };
};

export const handler = createApiHandler(apiRoutes.startDsar, lambdaHandler, { logger, tracer });
