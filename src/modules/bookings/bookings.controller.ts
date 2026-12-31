import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { Idempotent } from '@nestjs/idempotency';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { UsePolicy } from '../authorization/authorization.decorators.js';
import { BookingPolicy } from '../authorization/policies/booking.policy.js';
import { TenantScoped } from '../tenancy/tenant-resolver.js';
import {
  bookingIdParamSchema,
  type CancelBookingDto,
  cancelBookingSchema,
  type ListBookingsQuery,
  listBookingsQuerySchema,
  type RescheduleBookingDto,
  rescheduleBookingSchema,
  type StaffCreateBookingDto,
  staffCreateBookingSchema,
} from './bookings.schemas.js';
import { BookingsService } from './bookings.service.js';
import { staffBookingView } from './booking.views.js';

export const staffBookingExample = {
  id: '0193…',
  status: 'CONFIRMED',
  startAt: '2026-12-10T04:30:00.000Z',
  endAt: '2026-12-10T05:30:00.000Z',
  holdExpiresAt: null,
  priceMinor: 50000,
  depositMinor: 0,
  depositWaived: false,
  source: 'STAFF',
  notes: null,
  version: 0,
  cancelledAt: null,
  cancelReason: null,
  createdAt: '2026-12-06T08:00:00.000Z',
  staff: { id: '0193…', displayName: 'Maya' },
  service: { id: '0193…', name: 'Haircut', durationMin: 45 },
  customer: {
    id: '0193…',
    name: 'Priya',
    email: 'priya@example.com',
    phone: '+919876543210',
  },
};

const CHANGE_ERRORS =
  'BOOKING_NOT_MODIFIABLE (only HELD/CONFIRMED), STALE_BOOKING (version), SLOT_TAKEN or SLOT_UNAVAILABLE';

/**
 * The business's bookings (F07), for members. Staff see and act on their own
 * calendar only (another's booking is a 404, rule A1); Owner, Manager and
 * Receptionist on every calendar. Times are UTC; `endAt` includes the buffer.
 */
@ApiTags('Bookings')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description:
    'NOT_A_MEMBER, TENANT_SUSPENDED, FORBIDDEN or PAST_BOOKING_LOCKED',
})
@TenantScoped()
@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  @UsePolicy(BookingPolicy, 'access')
  @ApiOperation({
    summary: 'Calendar: bookings overlapping [from, to) (at most 31 days)',
    description: 'Every status, by start. Staff get their own calendar only.',
  })
  @ApiOkResponse({ schema: { example: { items: [staffBookingExample] } } })
  @ApiUnprocessableEntityResponse({ description: 'INVALID_TIME_RANGE' })
  async list(
    @Query({ schema: listBookingsQuerySchema }) query: ListBookingsQuery,
  ) {
    const now = new Date();
    const rows = await this.bookings.list(query);
    return { items: rows.map((row) => staffBookingView(row, now)) };
  }

  @Get(':id')
  @UsePolicy(BookingPolicy, 'access')
  @ApiOperation({ summary: 'One booking' })
  @ApiOkResponse({ schema: { example: staffBookingExample } })
  @ApiNotFoundResponse({ description: 'Booking not found' })
  async get(@Param('id', { schema: bookingIdParamSchema }) id: string) {
    return staffBookingView(await this.bookings.get(id), new Date());
  }

  @Post()
  @UsePolicy(BookingPolicy, 'access')
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Optional: a retry with the same key gets the first response.',
  })
  @ApiOperation({
    summary: 'Book on behalf of a customer',
    description:
      'Any whole minute inside the calendar’s working hours, from now on. `customerId` for an existing customer, or `customer` for a walk-in (matched by email, then phone). HELD for 10 minutes if the service takes a deposit, unless `waiveDeposit` confirms it at once (audited). Staff book only their own calendar.',
  })
  @ApiCreatedResponse({ schema: { example: staffBookingExample } })
  @ApiConflictResponse({ description: 'SLOT_TAKEN or SLOT_UNAVAILABLE' })
  @ApiNotFoundResponse({ description: 'Service, staff or customer not found' })
  async create(
    @Body({ schema: staffCreateBookingSchema }) body: StaffCreateBookingDto,
  ) {
    const now = new Date();
    return staffBookingView(await this.bookings.createByStaff(body, now), now);
  }

  @Post(':id/reschedule')
  @HttpCode(HttpStatus.OK)
  @UsePolicy(BookingPolicy, 'access')
  @ApiOperation({
    summary: 'Move to a new start (and calendar), same length',
    description:
      'Send the `version` you last read: if someone changed the booking since, 409 STALE_BOOKING. On SLOT_TAKEN the booking is unchanged.',
  })
  @ApiOkResponse({ schema: { example: staffBookingExample } })
  @ApiConflictResponse({ description: CHANGE_ERRORS })
  async reschedule(
    @Param('id', { schema: bookingIdParamSchema }) id: string,
    @Body({ schema: rescheduleBookingSchema }) body: RescheduleBookingDto,
  ) {
    const now = new Date();
    return staffBookingView(
      await this.bookings.rescheduleByStaff(id, body, now),
      now,
    );
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @UsePolicy(BookingPolicy, 'access')
  @ApiOperation({ summary: 'Cancel: the time is free again at once' })
  @ApiOkResponse({ schema: { example: staffBookingExample } })
  @ApiConflictResponse({ description: 'BOOKING_NOT_MODIFIABLE' })
  async cancel(
    @Param('id', { schema: bookingIdParamSchema }) id: string,
    @Body({ schema: cancelBookingSchema }) body: CancelBookingDto,
  ) {
    const now = new Date();
    return staffBookingView(
      await this.bookings.cancelByStaff(id, body, now),
      now,
    );
  }

  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  @UsePolicy(BookingPolicy, 'access')
  @ApiOperation({
    summary: 'Mark a started, confirmed booking as done',
    description:
      'Owner and Manager on any calendar; Staff and Receptionists on their own.',
  })
  @ApiOkResponse({ schema: { example: staffBookingExample } })
  @ApiConflictResponse({
    description: 'BOOKING_NOT_MODIFIABLE or BOOKING_NOT_STARTED',
  })
  async complete(@Param('id', { schema: bookingIdParamSchema }) id: string) {
    const now = new Date();
    return staffBookingView(await this.bookings.complete(id, now), now);
  }

  @Post(':id/waive-deposit')
  @HttpCode(HttpStatus.OK)
  @UsePolicy(BookingPolicy, 'waive')
  @ApiOperation({
    summary: 'Confirm a HELD booking without its deposit',
    description: 'Owner, Manager, Receptionist. Audited.',
  })
  @ApiOkResponse({ schema: { example: staffBookingExample } })
  @ApiConflictResponse({
    description: 'HOLD_EXPIRED, BOOKING_NOT_MODIFIABLE or STALE_BOOKING',
  })
  async waiveDeposit(
    @Param('id', { schema: bookingIdParamSchema }) id: string,
  ) {
    const now = new Date();
    return staffBookingView(await this.bookings.waiveDeposit(id, now), now);
  }
}
