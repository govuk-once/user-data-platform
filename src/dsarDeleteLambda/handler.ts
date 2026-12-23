import middy from '@middy/core';
import type { SQSEvent } from 'aws-lambda';
import {
  getTracer,
  captureLambdaHandler,
  getLogger,
  injectLambdaContext,
  requireEnvVars,
} from '@libs/utils';

import { ServiceFactory } from '@libs/data-access';

const { TABLE_NAME, IDENTITY_TABLE_NAME } = requireEnvVars('TABLE_NAME', 'IDENTITY_TABLE_NAME');

const { STACK: stack, SERVICE_NAME: lambdaServiceName = 'udpDsarRequest' } = process.env;

const tracer = getTracer({ serviceName: lambdaServiceName });
const logger = getLogger({
  serviceName: lambdaServiceName,
  environment: stack,
});

const factory = new ServiceFactory({
  tableName: TABLE_NAME,
  identityTableName: IDENTITY_TABLE_NAME,
  kmsKeyId: process.env.KMS_KEY_ID,
  dynamoDbEndpointUrl: process.env.DYNAMODB_ENDPOINT,
  tracer,
  logger,
});

export const lambdaHandler = async (event: SQSEvent) => {
  for (const record of event.Records) {
    const { dsarID, batchNumber, totalBatches, keys } = JSON.parse(record.body);

    logger.info('Processing DSAR request', {
      dsarID,
      batchNumber,
      totalBatches,
    });

    let deletedCount = 0;

    const dataService = factory.getService('data');

    for (const key of keys) {
      try {
        // NOSONAR: sequential deletes intentional — rethrows on unexpected errors to stop early
        await dataService.deleteByKey(
          {
            pk: '',
            sk: '',
            udpId: key.pk,
            serviceId: '',
            serviceName: '',
          },
          key.sk,
        );
      } catch (error) {
        if (error.name === 'DataNotFoundError') {
          logger.warn('Items not found during DSAR delete', {
            dsarID,
            ...key,
          });
        } else {
          throw error;
        }
      }

      deletedCount++;
    }

    logger.info('Completed DSAR delete batch', {
      dsarID,
      batchNumber,
      totalBatches,
      deletedCount,
    });

    const identityService = factory.getService('identity');
    const udpId = keys[0].pk;

    // NOSONAR: sequential per-record processing intentional — stops on first failure to allow SQS retry
    await identityService.deleteAllByUdpId(udpId);
    logger.info('Deleted identity records', {
      dsarID,
      udpId,
    });
  }
};

export const handler = middy()
  .use(injectLambdaContext(logger))
  .use(captureLambdaHandler(tracer, { captureResponse: false }))
  .use({
    before: () => {
      tracer.putAnnotation('stack', stack);
    },
  })
  .handler(lambdaHandler);
