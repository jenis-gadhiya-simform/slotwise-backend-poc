import { Module } from '@nestjs/common';
import { SchedulePolicy } from '../authorization/policies/schedule.policy.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { HolidaysController } from './holidays.controller.js';
import { HolidaysService } from './holidays.service.js';
import { HolidaysRepository } from './repositories/holidays.repository.js';
import { ServicesRepository } from './repositories/services.repository.js';
import { TimeOffRepository } from './repositories/time-off.repository.js';
import { WorkingHoursRepository } from './repositories/working-hours.repository.js';
import { SchedulesService } from './schedules.service.js';
import { ServicesController } from './services.controller.js';
import { ServicesService } from './services.service.js';
import { StaffScheduleController } from './staff-schedule.controller.js';

/**
 * Catalog & schedules (F05): services and which calendars offer them,
 * weekly working hours, time off and holidays, all in UTC; money in paise.
 * Exports the repositories availability search (F06) reads.
 */
@Module({
  imports: [TenancyModule],
  controllers: [
    ServicesController,
    HolidaysController,
    StaffScheduleController,
  ],
  providers: [
    ServicesRepository,
    WorkingHoursRepository,
    TimeOffRepository,
    HolidaysRepository,
    ServicesService,
    SchedulesService,
    HolidaysService,
    SchedulePolicy,
  ],
  exports: [
    ServicesRepository,
    WorkingHoursRepository,
    TimeOffRepository,
    HolidaysRepository,
  ],
})
export class CatalogModule {}
