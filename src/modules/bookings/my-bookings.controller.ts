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
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  type CustomerSubject,
  SubjectKind,
} from '../../shared/context/subject.js';
import { CustomerOnly } from '../auth/account-kind.guard.js';
import type { CustomerPrincipal } from '../auth/auth.types.js';
import {
  bookingIdParamSchema,
  type CancelBookingDto,
  cancelBookingSchema,
  type MyBookingsQuery,
  myBookingsQuerySchema,
  type RescheduleBookingDto,
  rescheduleBookingSchema,
} from './bookings.schemas.js';
import { MyBookingsService } from './my-bookings.service.js';
import { customerBookingExample } from './public-bookings.controller.js';

const subjectOf = (account: CustomerPrincipal): CustomerSubject => ({
  kind: SubjectKind.CUSTOMER,
  accountId: account.id,
});

/**
 * A customer's own bookings at every business (F07). Someone else's booking
 * is a 404 (rule A2). Changes are allowed until the business's cancellation
 * window (default 24 h before the start), then 403
 * `CANCELLATION_WINDOW_PASSED`.
 */
@ApiTags('Me')
@ApiBearerAuth()
@CustomerOnly()
@Can.Anyone()
@Controller('me/bookings')
export class MyBookingsController {
  constructor(private readonly myBookings: MyBookingsService) {}

  @Get()
  @ApiOperation({
    summary: 'My bookings: upcoming (soonest first) or past (latest first)',
    description: 'Pass `nextCursor` back as `cursor` for the next page.',
  })
  @ApiOkResponse({
    schema: { example: { items: [customerBookingExample], nextCursor: null } },
  })
  list(
    @CurrentUser() account: CustomerPrincipal,
    @Query({ schema: myBookingsQuerySchema }) query: MyBookingsQuery,
  ) {
    return this.myBookings.list(subjectOf(account), query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of my bookings' })
  @ApiOkResponse({ schema: { example: customerBookingExample } })
  @ApiNotFoundResponse({ description: 'Booking not found' })
  get(
    @CurrentUser() account: CustomerPrincipal,
    @Param('id', { schema: bookingIdParamSchema }) id: string,
  ) {
    return this.myBookings.get(subjectOf(account), id);
  }

  @Post(':id/reschedule')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Move a confirmed booking to another offered time',
    description:
      'Same rules as booking: the new time must be offered on the public page. Send the `version` you last read.',
  })
  @ApiOkResponse({ schema: { example: customerBookingExample } })
  @ApiForbiddenResponse({ description: 'CANCELLATION_WINDOW_PASSED' })
  @ApiConflictResponse({
    description:
      'BOOKING_NOT_MODIFIABLE, STALE_BOOKING, SLOT_TAKEN or SLOT_UNAVAILABLE',
  })
  reschedule(
    @CurrentUser() account: CustomerPrincipal,
    @Param('id', { schema: bookingIdParamSchema }) id: string,
    @Body({ schema: rescheduleBookingSchema }) body: RescheduleBookingDto,
  ) {
    return this.myBookings.reschedule(subjectOf(account), id, body);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel one of my bookings' })
  @ApiOkResponse({ schema: { example: customerBookingExample } })
  @ApiForbiddenResponse({ description: 'CANCELLATION_WINDOW_PASSED' })
  @ApiConflictResponse({ description: 'BOOKING_NOT_MODIFIABLE' })
  cancel(
    @CurrentUser() account: CustomerPrincipal,
    @Param('id', { schema: bookingIdParamSchema }) id: string,
    @Body({ schema: cancelBookingSchema }) body: CancelBookingDto,
  ) {
    return this.myBookings.cancel(subjectOf(account), id, body);
  }
}
