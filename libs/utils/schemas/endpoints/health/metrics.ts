import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import z from 'zod';

extendZodWithOpenApi(z);

export const metricsResponseSchema = z.object({
  totalRecords: z
    .number()
    .openapi({ description: 'Total identity records', example: 311000 }),
  distinctLinkTypes: z
    .number()
    .openapi({ description: 'Number of distinct service names', example: 2 }),
  linkTypes: z
    .array(
      z.object({
        serviceName: z.string().openapi({ example: 'dvla' }),
        count: z.number().openapi({ example: 310500 }),
      }),
    )
    .openapi({ description: 'Counts per service name' }),
});
