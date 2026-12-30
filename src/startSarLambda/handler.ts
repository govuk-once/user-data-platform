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
import type { StartSarResponse } from 'libs/utils/schemas/endpoints/sar-dsar/sar';

const { QUEUE_URL } = requireEnvVars('QUEUE_URL');

const { STACK: stack, SERVICE_NAME: serviceName = 'udpSar' } = process.env;

const tracer = getTracer({ serviceName });
const logger = getLogger({
  serviceName,
  environment: stack,
});

const client = new SQSClient({});

export const lambdaHandler = async (event: ApiEvent<typeof apiRoutes.startSar>) => {
  const sarID = uuidv4();

  const sarRequest = {
    sarID,
    serviceName: event.headers['requesting-service'],
    serviceUserId: event.headers['requesting-service-user-id'],
  };

  const command = new SendMessageCommand({
    QueueUrl: QUEUE_URL,
    DelaySeconds: 0,
    MessageBody: JSON.stringify(sarRequest),
  });

  await client.send(command);
  tracer.putAnnotation('sarRequestSuccess', true);
  return {
    statusCode: 202,
    body: { sarID } satisfies StartSarResponse,
  };
};

export const handler = createApiHandler(apiRoutes.startSar, lambdaHandler, { logger, tracer });
