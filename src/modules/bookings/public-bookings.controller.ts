import { Body, Controller, Param, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Idempotent } from '@nestjs/idempotency';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { BookingStatus } from '../../generated/prisma/client.js';
import { CustomerOnly } from '../auth/account-kind.guard.js';
import type { CustomerPrincipal } from '../auth/auth.types.js';
import { slugParamSchema } from '../availability/availability.schemas.js';
import {
  type PublicCreateBookingDto,
  publicCreateBookingSchema,
} from './bookings.schemas.js';
import { BookingsService } from './bookings.service.js';
import { MyBookingsService } from './my-bookings.service.js';

export const customerBookingExample = {
  id: '0193…',
  status: 'HELD',
  startAt: '2026-12-10T04:30:00.000Z',
  endAt: '2026-12-10T05:30:00.000Z',
  holdExpiresAt: '2026-12-06T08:10:00.000Z',
  priceMinor: 50000,
  depositMinor: 10000,
  notes: null,
  version: 0,
  cancelledAt: null,
  createdAt: '2026-12-06T08:00:00.000Z',
  business: { slug: 'glow-salon', name: 'Glow Salon' },
  staff: { id: '0193…', displayName: 'Maya' },
  service: { id: '0193…', name: 'Haircut', durationMin: 45 },
};

/** Booking from the public page (F07): a signed-in customer takes a free time. */
@ApiTags('Public')
@ApiBearerAuth()
@Controller('public/:slug/bookings')
export class PublicBookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly myBookings: MyBookingsService,
  ) {}

  @Post()
  @CustomerOnly()
  @Can.Anyone()
  @Idempotent({ required: true })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      'A fresh random key per booking attempt (e.g. a UUID), reused on retries: a retry gets the first response (`Idempotent-Replayed: true`) instead of booking twice.',
  })
  @ApiOperation({
    summary: 'Book a free time (signed-in customer)',
    description:
      '`startAt` must be one of the times `GET /public/:slug/availability` offers; without `staffId`, the first free calendar that offers the service. If the service takes a deposit the booking is HELD for 10 minutes (`paymentRequired: true`, paid in F10); otherwise it is CONFIRMED. `customer` is how the business knows you: your record there is created or updated from it.',
  })
  @ApiCreatedResponse({
    schema: { example: { ...customerBookingExample, paymentRequired: true } },
  })
  @ApiConflictResponse({
    description:
      'SLOT_TAKEN (someone booked it first), SLOT_UNAVAILABLE (not an offered time), IDEMPOTENCY_KEY_IN_USE',
  })
  @ApiNotFoundResponse({
    description: 'Business, service or staff not found',
  })
  async create(
    @Param('slug', { schema: slugParamSchema }) slug: string,
    @CurrentUser() account: CustomerPrincipal,
    @Body({ schema: publicCreateBookingSchema }) body: PublicCreateBookingDto,
  ) {
    const now = new Date();
    const row = await this.bookings.createOnline(slug, account, body, now);
    const view = await this.myBookings.fromStaffRow(row, now);
    return { ...view, paymentRequired: view.status === BookingStatus.HELD };
  }
}
