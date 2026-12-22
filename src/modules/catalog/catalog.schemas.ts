import { z } from 'zod';
import { paiseSchema } from '../../shared/money/money.js';
import { utcInstantSchema } from '../../shared/time/time.js';
import { TIME_OF_DAY_PATTERN } from './working-hours.js';

export const idParamSchema = z.uuid();

const nameSchema = z.string().trim().min(1).max(100);

/** ₹1 crore: well inside the `integer` column, and above any real service. */
export const MAX_PRICE_MINOR = 1_000_000_000;
/** Integer paise only: `199.99` (rupees as a float) is a 400. */
const servicePaiseSchema = paiseSchema.max(MAX_PRICE_MINOR);

export const SERVICE_DURATION_MIN = { min: 15, max: 480 } as const;
export const MAX_BUFFER_AFTER_MIN = 240;

// ----------------------------------------------------------------------------
// Services
// ----------------------------------------------------------------------------

const serviceFields = {
  name: nameSchema,
  durationMin: z
    .number()
    .int()
    .min(SERVICE_DURATION_MIN.min)
    .max(SERVICE_DURATION_MIN.max),
  bufferAfterMin: z.number().int().min(0).max(MAX_BUFFER_AFTER_MIN),
  priceMinor: servicePaiseSchema,
  /** Fixed deposit in paise, `0..priceMinor` (422 `DEPOSIT_EXCEEDS_PRICE`). */
  depositMinor: servicePaiseSchema,
  active: z.boolean(),
};

export const createServiceSchema = z
  .object({
    ...serviceFields,
    bufferAfterMin: serviceFields.bufferAfterMin.default(0),
    depositMinor: serviceFields.depositMinor.default(0),
    active: serviceFields.active.default(true),
  })
  .strict();
export type CreateServiceDto = z.infer<typeof createServiceSchema>;

export const updateServiceSchema = z
  .object(serviceFields)
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');
export type UpdateServiceDto = z.infer<typeof updateServiceSchema>;

export const listServicesQuerySchema = z.object({
  /** `false` lists deactivated services instead. */
  active: z.stringbool().default(true),
});
export type ListServicesQuery = z.infer<typeof listServicesQuerySchema>;

export const replaceStaffServicesSchema = z
  .object({
    serviceIds: z
      .array(z.uuid())
      .max(200)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        'Service ids must be unique',
      ),
  })
  .strict();
export type ReplaceStaffServicesDto = z.infer<
  typeof replaceStaffServicesSchema
>;

// ----------------------------------------------------------------------------
// Working hours (UTC weekday + UTC time + duration)
// ----------------------------------------------------------------------------

export const workingHoursRowSchema = z
  .object({
    /** UTC ISO weekday: 1 = Monday … 7 = Sunday. */
    weekday: z.number().int().min(1).max(7),
    /** UTC time of day, `HH:MM`. */
    startTime: z.string().regex(TIME_OF_DAY_PATTERN, 'Expected HH:MM (UTC)'),
    /** 1..1440; may run past UTC midnight. */
    durationMin: z.number().int().min(1).max(1_440),
    validFrom: utcInstantSchema.nullish(),
    validTo: utcInstantSchema.nullish(),
  })
  .strict()
  .refine(
    (row) => !row.validFrom || !row.validTo || row.validTo > row.validFrom,
    {
      message: 'validTo must be after validFrom',
      path: ['validTo'],
    },
  );

export const MAX_WORKING_HOURS_ROWS = 100;

export const replaceWorkingHoursSchema = z
  .object({
    /** The whole week: replaces every existing row. `[]` clears it. */
    items: z.array(workingHoursRowSchema).max(MAX_WORKING_HOURS_ROWS),
  })
  .strict();
export type ReplaceWorkingHoursDto = z.infer<typeof replaceWorkingHoursSchema>;

// ----------------------------------------------------------------------------
// Time off & holidays (exact UTC ranges)
// ----------------------------------------------------------------------------

export const MAX_TIME_OFF_DAYS = 90;
export const MAX_HOLIDAY_DAYS = 366;

const reasonSchema = z.string().trim().max(500);

export const createTimeOffSchema = z
  .object({
    startsAt: utcInstantSchema,
    endsAt: utcInstantSchema,
    reason: reasonSchema.nullish(),
  })
  .strict();
export type CreateTimeOffDto = z.infer<typeof createTimeOffSchema>;

export const updateTimeOffSchema = createTimeOffSchema
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');
export type UpdateTimeOffDto = z.infer<typeof updateTimeOffSchema>;

export const createHolidaySchema = z
  .object({
    name: nameSchema,
    startsAt: utcInstantSchema,
    endsAt: utcInstantSchema,
  })
  .strict();
export type CreateHolidayDto = z.infer<typeof createHolidaySchema>;

export const updateHolidaySchema = createHolidaySchema
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');
export type UpdateHolidayDto = z.infer<typeof updateHolidaySchema>;

/** `?from=…Z&to=…Z`: entries overlapping `[from, to)`. Both optional. */
export const rangeQuerySchema = z
  .object({
    from: utcInstantSchema.optional(),
    to: utcInstantSchema.optional(),
  })
  .refine((q) => !q.from || !q.to || q.to > q.from, {
    message: 'to must be after from',
    path: ['to'],
  });
export type RangeQuery = z.infer<typeof rangeQuerySchema>;
