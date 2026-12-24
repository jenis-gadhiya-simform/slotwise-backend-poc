import { z } from 'zod';
import { utcInstantSchema } from '../../shared/time/time.js';

export const slugParamSchema = z.string().regex(/^[a-z0-9-]{3,40}$/);

/**
 * `GET /public/:slug/availability`: UTC instants only (no timezone
 * parameter). Range rules (`to > from`, at most 31 days) are checked in the
 * service: 422 `INVALID_TIME_RANGE`, like F05.
 */
export const availabilityQuerySchema = z.object({
  serviceId: z.uuid(),
  from: utcInstantSchema,
  to: utcInstantSchema,
  staffId: z.uuid().optional(),
});
export type AvailabilityQueryDto = z.infer<typeof availabilityQuerySchema>;
