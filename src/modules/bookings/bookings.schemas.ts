import { z } from 'zod';
import { utcInstantSchema } from '../../shared/time/time.js';
import { emailSchema } from '../auth/auth.schemas.js';
import { phoneSchema } from '../tenancy/tenancy.schemas.js';

export const bookingIdParamSchema = z.uuid();

const customerNameSchema = z.string().trim().min(1).max(100);
const notesSchema = z.string().trim().min(1).max(500);

/**
 * `POST /public/:slug/bookings` (signed-in customer). `staffId` left out =
 * anyone who offers the service. `customer` is how the business will know
 * them: their row in this business is created or updated from it.
 */
export const publicCreateBookingSchema = z
  .object({
    serviceId: z.uuid(),
    staffId: z.uuid().optional(),
    startAt: utcInstantSchema,
    customer: z
      .object({ name: customerNameSchema, phone: phoneSchema.optional() })
      .strict(),
    notes: notesSchema.optional(),
  })
  .strict();
export type PublicCreateBookingDto = z.infer<typeof publicCreateBookingSchema>;

/** A walk-in: matched to an existing customer of the business by email, then phone. */
const walkInSchema = z
  .object({
    name: customerNameSchema,
    email: emailSchema.optional(),
    phone: phoneSchema.optional(),
  })
  .strict();

/** `POST /bookings` (staff side): an existing customer (`customerId`) or a walk-in (`customer`). */
export const staffCreateBookingSchema = z
  .object({
    serviceId: z.uuid(),
    staffId: z.uuid(),
    startAt: utcInstantSchema,
    customerId: z.uuid().optional(),
    customer: walkInSchema.optional(),
    notes: notesSchema.optional(),
    /** Confirm at once even if the service takes a deposit (audited). */
    waiveDeposit: z.boolean().default(false),
  })
  .strict()
  .refine(
    (body) => (body.customerId === undefined) !== (body.customer === undefined),
    { message: 'Send either customerId or customer', path: ['customerId'] },
  );
export type StaffCreateBookingDto = z.infer<typeof staffCreateBookingSchema>;

/** `POST …/reschedule`: same length, new start (and calendar). `version` from the last read. */
export const rescheduleBookingSchema = z
  .object({
    startAt: utcInstantSchema,
    staffId: z.uuid().optional(),
    version: z.number().int().min(0),
  })
  .strict();
export type RescheduleBookingDto = z.infer<typeof rescheduleBookingSchema>;

export const cancelBookingSchema = z
  .object({ reason: notesSchema.optional() })
  .strict();
export type CancelBookingDto = z.infer<typeof cancelBookingSchema>;

/** `GET /bookings`: bookings that overlap `[from, to)`, at most 31 days. */
export const listBookingsQuerySchema = z.object({
  from: utcInstantSchema,
  to: utcInstantSchema,
  staffId: z.uuid().optional(),
});
export type ListBookingsQuery = z.infer<typeof listBookingsQuerySchema>;

export const MyBookingsWhen = { UPCOMING: 'upcoming', PAST: 'past' } as const;
export type MyBookingsWhen =
  (typeof MyBookingsWhen)[keyof typeof MyBookingsWhen];

/** `GET /me/bookings`: upcoming soonest first, or past latest first; keyset pages. */
export const myBookingsQuerySchema = z.object({
  when: z.enum(MyBookingsWhen).default(MyBookingsWhen.UPCOMING),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type MyBookingsQuery = z.infer<typeof myBookingsQuerySchema>;
