import type { Stack } from 'aws-cdk-lib';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { ContextHelper } from '../utils/context-helper.js';
import type { RoutesConfig } from './routes.js';

/** One encrypted queue per distinct `queueName` in the routes, keyed by that name. */
export function createEventQueues(
  stack: Stack,
  kmsKey: kms.IKey,
  routes: RoutesConfig,
): Map<string, sqs.Queue> {
  const eventQueueNames = [
    ...new Set(
      Object.values(routes)
        .map((r) => r.queueName)
        .filter((q): q is string => !!q),
    ),
  ];

  const eventQueues = new Map<string, sqs.Queue>();
  for (const eventQueueName of eventQueueNames) {
    const constructId = `${eventQueueName.replaceAll('-', '')}Queue`;
    const queue = new sqs.Queue(stack, constructId, {
      queueName: ContextHelper.resourceName(stack, `${eventQueueName}-queue`),
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: kmsKey,
    });
    eventQueues.set(eventQueueName, queue);
    // Retain export while downstream stacks remove their imports.
    stack.exportValue(queue.queueArn);
  }
  return eventQueues;
}
