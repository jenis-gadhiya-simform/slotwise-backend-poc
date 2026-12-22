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
  type CreateServiceDto,
  createServiceSchema,
  idParamSchema,
  type ListServicesQuery,
  listServicesQuerySchema,
  type UpdateServiceDto,
  updateServiceSchema,
} from './catalog.schemas.js';
import { ServicesService } from './services.service.js';

export const serviceExample = {
  id: '0193…',
  name: 'Haircut',
  durationMin: 45,
  bufferAfterMin: 10,
  priceMinor: 50_000,
  depositMinor: 10_000,
  active: true,
};

/**
 * The catalog of the current business (F05). Money is integer paise
 * (`50000` = ₹500.00); floats are refused.
 */
@ApiTags('Services')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description: 'NOT_A_MEMBER, TENANT_SUSPENDED or FORBIDDEN (role)',
})
@TenantScoped()
@Controller('services')
export class ServicesController {
  constructor(private readonly services: ServicesService) {}

  @Get()
  @Roles(...ANY_MEMBER)
  @ApiOperation({
    summary: 'List services (any member)',
    description: '`?active=false` lists deactivated services.',
  })
  @ApiOkResponse({ schema: { example: { items: [serviceExample] } } })
  async list(
    @Query({ schema: listServicesQuerySchema }) query: ListServicesQuery,
  ) {
    return { items: await this.services.list(query) };
  }

  @Get(':id')
  @Roles(...ANY_MEMBER)
  @ApiOperation({ summary: 'Get a service (any member)' })
  @ApiOkResponse({ schema: { example: serviceExample } })
  get(@Param('id', { schema: idParamSchema }) id: string) {
    return this.services.get(id);
  }

  @Post()
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @ApiOperation({
    summary: 'Create a service',
    description:
      'Duration 15–480 min; price and deposit in integer paise, deposit ≤ price.',
  })
  @ApiCreatedResponse({ schema: { example: serviceExample } })
  @ApiUnprocessableEntityResponse({ description: 'DEPOSIT_EXCEEDS_PRICE' })
  create(@Body({ schema: createServiceSchema }) body: CreateServiceDto) {
    return this.services.create(body);
  }

  @Patch(':id')
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @ApiOperation({ summary: 'Change a service' })
  @ApiOkResponse({ schema: { example: serviceExample } })
  @ApiUnprocessableEntityResponse({ description: 'DEPOSIT_EXCEEDS_PRICE' })
  update(
    @Param('id', { schema: idParamSchema }) id: string,
    @Body({ schema: updateServiceSchema }) body: UpdateServiceDto,
  ) {
    return this.services.update(id, body);
  }

  @Delete(':id')
  @Roles(MemberRole.OWNER, MemberRole.MANAGER)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Deactivate a service',
    description:
      'Services are never deleted, so bookings keep theirs. `PATCH { "active": true }` brings it back.',
  })
  @ApiNoContentResponse()
  async remove(@Param('id', { schema: idParamSchema }) id: string) {
    await this.services.deactivate(id);
  }
}
