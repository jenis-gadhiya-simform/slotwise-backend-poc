import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { MemberRole } from '../../generated/prisma/client.js';
import {
  ANY_MEMBER,
  Roles,
  UsePolicy,
} from '../authorization/authorization.decorators.js';
import { SchedulePolicy } from '../authorization/policies/schedule.policy.js';
import { TenantScoped } from '../tenancy/tenant-resolver.js';
import {
  type CreateTimeOffDto,
  createTimeOffSchema,
  idParamSchema,
  type RangeQuery,
  rangeQuerySchema,
  type ReplaceStaffServicesDto,
  replaceStaffServicesSchema,
  type ReplaceWorkingHoursDto,
  replaceWorkingHoursSchema,
  type UpdateTimeOffDto,
  updateTimeOffSchema,
} from './catalog.schemas.js';
import { SchedulesService } from './schedules.service.js';
import { serviceExample } from './services.controller.js';
import { ServicesService } from './services.service.js';

const workingHoursExample = {
  id: '0193…',
  weekday: 1,
  startTime: '03:30',
  durationMin: 480,
  validFrom: null,
  validTo: null,
};

const timeOffExample = {
  id: '0193…',
  staffId: '0193…',
  startsAt: '2026-12-10T08:30:00.000Z',
  endsAt: '2026-12-10T11:30:00.000Z',
  reason: 'Doctor',
};

const SCHEDULE_ACCESS =
  'Owner, Manager: any calendar. Receptionist: reads any, changes their own. Staff: their own only (another calendar is a 404).';

/**
 * One calendar's services, working hours and time off (F05). All UTC: the
 * frontend converts the owner's "Mon 09:00–17:00" to `{ weekday: 1,
 * startTime: "03:30", durationMin: 480 }` and back.
 */
@ApiTags('Staff schedules')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description: 'NOT_A_MEMBER, TENANT_SUSPENDED or FORBIDDEN',
})
@ApiNotFoundResponse({ description: 'Staff (or time off) not found' })
@TenantScoped()
@Controller('staff/:staffId')
export class StaffScheduleController {
  constructor(
    private readonly services: ServicesService,
    private readonly schedules: SchedulesService,
  ) {}

  // --- services ---------------------------------------------------------------

  @Get('services')
  @Roles(...ANY_MEMBER)
  @ApiOperation({ summary: 'Services this calendar offers (any member)' })
  @ApiOkResponse({ schema: { example: { items: [serviceExample] } } })
  async listServices(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
  ) {
    return { items: await this.services.listForStaff(staffId) };
  }

  @Put('services')
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @ApiOperation({
    summary: 'Replace the services this calendar offers',
    description: 'Every id must be an active service of this business.',
  })
  @ApiOkResponse({ schema: { example: { items: [serviceExample] } } })
  async replaceServices(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
    @Body({ schema: replaceStaffServicesSchema }) body: ReplaceStaffServicesDto,
  ) {
    return { items: await this.services.replaceForStaff(staffId, body) };
  }

  // --- working hours ----------------------------------------------------------

  @Get('working-hours')
  @UsePolicy(SchedulePolicy, 'manage')
  @ApiOperation({
    summary: 'Weekly working hours (UTC)',
    description: SCHEDULE_ACCESS,
  })
  @ApiOkResponse({ schema: { example: { items: [workingHoursExample] } } })
  async getWorkingHours(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
  ) {
    return { items: await this.schedules.getWorkingHours(staffId) };
  }

  @Put('working-hours')
  @UsePolicy(SchedulePolicy, 'manage')
  @ApiOperation({
    summary: 'Replace the whole week (UTC)',
    description: `Atomic: every existing row is replaced. Rows must not overlap once expanded to minutes of the week (wrapping Sunday → Monday). ${SCHEDULE_ACCESS}`,
  })
  @ApiOkResponse({ schema: { example: { items: [workingHoursExample] } } })
  @ApiUnprocessableEntityResponse({ description: 'WORKING_HOURS_OVERLAP' })
  async replaceWorkingHours(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
    @Body({ schema: replaceWorkingHoursSchema }) body: ReplaceWorkingHoursDto,
  ) {
    return { items: await this.schedules.replaceWorkingHours(staffId, body) };
  }

  // --- time off ---------------------------------------------------------------

  @Get('time-off')
  @UsePolicy(SchedulePolicy, 'manage')
  @ApiOperation({
    summary: 'List time off',
    description: `\`?from=…Z&to=…Z\` keeps entries overlapping that range. ${SCHEDULE_ACCESS}`,
  })
  @ApiOkResponse({ schema: { example: { items: [timeOffExample] } } })
  async listTimeOff(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
    @Query({ schema: rangeQuerySchema }) query: RangeQuery,
  ) {
    return { items: await this.schedules.listTimeOff(staffId, query) };
  }

  @Post('time-off')
  @UsePolicy(SchedulePolicy, 'manage')
  @ApiOperation({
    summary: 'Add time off',
    description: `Exact UTC instants, at most 90 days. ${SCHEDULE_ACCESS}`,
  })
  @ApiCreatedResponse({ schema: { example: timeOffExample } })
  @ApiUnprocessableEntityResponse({ description: 'INVALID_TIME_RANGE' })
  createTimeOff(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
    @Body({ schema: createTimeOffSchema }) body: CreateTimeOffDto,
  ) {
    return this.schedules.createTimeOff(staffId, body);
  }

  @Patch('time-off/:id')
  @UsePolicy(SchedulePolicy, 'manage')
  @ApiOperation({ summary: 'Change time off', description: SCHEDULE_ACCESS })
  @ApiOkResponse({ schema: { example: timeOffExample } })
  @ApiUnprocessableEntityResponse({ description: 'INVALID_TIME_RANGE' })
  updateTimeOff(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
    @Param('id', { schema: idParamSchema }) id: string,
    @Body({ schema: updateTimeOffSchema }) body: UpdateTimeOffDto,
  ) {
    return this.schedules.updateTimeOff(staffId, id, body);
  }

  @Delete('time-off/:id')
  @UsePolicy(SchedulePolicy, 'manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete time off', description: SCHEDULE_ACCESS })
  @ApiNoContentResponse()
  async deleteTimeOff(
    @Param('staffId', { schema: idParamSchema }) staffId: string,
    @Param('id', { schema: idParamSchema }) id: string,
  ) {
    await this.schedules.deleteTimeOff(staffId, id);
  }
}
