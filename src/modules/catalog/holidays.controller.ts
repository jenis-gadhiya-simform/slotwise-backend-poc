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
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { MemberRole } from '../../generated/prisma/client.js';
import {
  ANY_MEMBER,
  Roles,
} from '../authorization/authorization.decorators.js';
import { TenantScoped } from '../tenancy/tenant-resolver.js';
import {
  type CreateHolidayDto,
  createHolidaySchema,
  idParamSchema,
  type RangeQuery,
  rangeQuerySchema,
  type UpdateHolidayDto,
  updateHolidaySchema,
} from './catalog.schemas.js';
import { HolidaysService } from './holidays.service.js';

const holidayExample = {
  id: '0193…',
  name: 'Republic Day',
  startsAt: '2026-01-25T18:30:00.000Z',
  endsAt: '2026-01-26T18:30:00.000Z',
};

/**
 * Business-wide closures (F05). A UTC range `[startsAt, endsAt)`: for "26
 * Jan" in India the frontend sends `2026-01-25T18:30:00Z` →
 * `2026-01-26T18:30:00Z`. Instants without `Z` are a 400.
 */
@ApiTags('Holidays')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description: 'NOT_A_MEMBER, TENANT_SUSPENDED or FORBIDDEN (role)',
})
@TenantScoped()
@Controller('holidays')
export class HolidaysController {
  constructor(private readonly holidays: HolidaysService) {}

  @Get()
  @Roles(...ANY_MEMBER)
  @ApiOperation({
    summary: 'List holidays (any member)',
    description: '`?from=…Z&to=…Z` keeps holidays overlapping that range.',
  })
  @ApiOkResponse({ schema: { example: { items: [holidayExample] } } })
  async list(@Query({ schema: rangeQuerySchema }) query: RangeQuery) {
    return { items: await this.holidays.list(query) };
  }

  @Post()
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @ApiOperation({ summary: 'Add a holiday' })
  @ApiCreatedResponse({ schema: { example: holidayExample } })
  @ApiUnprocessableEntityResponse({
    description: 'INVALID_TIME_RANGE: endsAt ≤ startsAt, or over 366 days',
  })
  create(@Body({ schema: createHolidaySchema }) body: CreateHolidayDto) {
    return this.holidays.create(body);
  }

  @Patch(':id')
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @ApiOperation({ summary: 'Change a holiday' })
  @ApiOkResponse({ schema: { example: holidayExample } })
  @ApiUnprocessableEntityResponse({ description: 'INVALID_TIME_RANGE' })
  update(
    @Param('id', { schema: idParamSchema }) id: string,
    @Body({ schema: updateHolidaySchema }) body: UpdateHolidayDto,
  ) {
    return this.holidays.update(id, body);
  }

  @Delete(':id')
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a holiday' })
  @ApiNoContentResponse()
  async remove(@Param('id', { schema: idParamSchema }) id: string) {
    await this.holidays.delete(id);
  }
}
