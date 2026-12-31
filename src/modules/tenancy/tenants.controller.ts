import { Body, Controller, Get, Patch } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { TenantScoped } from './tenant-resolver.js';
import {
  ANY_MEMBER,
  Roles,
} from '../authorization/authorization.decorators.js';
import { TenantsService } from './tenants.service.js';
import { type UpdateTenantDto, updateTenantSchema } from './tenancy.schemas.js';
import { MemberRole } from '../../generated/prisma/client.js';

/** The business the signed-in staff user is acting in. */
@ApiTags('Tenants')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description: 'NOT_A_MEMBER, TENANT_SUSPENDED or FORBIDDEN (role)',
})
@Controller('tenants/current')
export class TenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  @TenantScoped()
  @Roles(...ANY_MEMBER)
  @ApiOperation({ summary: 'Business profile (any member)' })
  current() {
    return this.tenants.current();
  }

  @Patch()
  @TenantScoped()
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @ApiOperation({
    summary:
      'Update name, phone, city, address and booking settings (Owner, Manager)',
    description:
      'Booking settings (F06): `slotStepMin` (5–120, default 15), `minNoticeMin` (0–10080, default 120), `maxHorizonDays` (1–365, default 90); bookings (F07): `cancellationWindowHours` (0–168, default 24), `staffEditPastHours` (0–720, default 24). No timezone, currency or locale: SlotWise is India-only and INR-only; times are UTC.',
  })
  update(@Body({ schema: updateTenantSchema }) body: UpdateTenantDto) {
    return this.tenants.updateCurrent(body);
  }
}
