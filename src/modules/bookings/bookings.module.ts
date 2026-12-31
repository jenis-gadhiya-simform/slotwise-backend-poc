import { Module } from '@nestjs/common';
import { BookingPolicy } from '../authorization/policies/booking.policy.js';
import { AvailabilityModule } from '../availability/availability.module.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { BookingsController } from './bookings.controller.js';
import { BookingsService } from './bookings.service.js';
import { ExpiredHoldsService } from './expired-holds.service.js';
import { MyBookingsController } from './my-bookings.controller.js';
import { MyBookingsService } from './my-bookings.service.js';
import { PublicBookingsController } from './public-bookings.controller.js';
import { BookingsRepository } from './repositories/bookings.repository.js';
import { CustomersRepository } from './repositories/customers.repository.js';

/**
 * Bookings & concurrency (F07): booking from the public page, the staff
 * calendar and changes, `/me/bookings`. No double bookings, by the
 * `booking_no_overlap` exclusion constraint. Exports the hold sweep the
 * maintenance queue runs.
 */
@Module({
  imports: [TenancyModule, AvailabilityModule],
  controllers: [
    PublicBookingsController,
    MyBookingsController,
    BookingsController,
  ],
  providers: [
    BookingsRepository,
    CustomersRepository,
    BookingsService,
    MyBookingsService,
    ExpiredHoldsService,
    BookingPolicy,
  ],
  exports: [ExpiredHoldsService],
})
export class BookingsModule {}
