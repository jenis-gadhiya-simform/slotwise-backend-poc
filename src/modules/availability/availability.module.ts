import { Module } from '@nestjs/common';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { AvailabilityController } from './availability.controller.js';
import { AvailabilityService } from './availability.service.js';
import { PublicServicesController } from './public-services.controller.js';
import { AvailabilityRepository } from './repositories/availability.repository.js';

/**
 * Availability (F06): `GET /public/:slug/availability` (free time computed
 * in PostgreSQL from working hours, holidays, time off and bookings) and
 * `GET /public/:slug/services` (what the booking page offers).
 * Exports the repository for booking pre-checks (F07) and caching (F16).
 */
@Module({
  imports: [TenancyModule],
  controllers: [AvailabilityController, PublicServicesController],
  providers: [AvailabilityRepository, AvailabilityService],
  exports: [AvailabilityRepository],
})
export class AvailabilityModule {}
