import { Controller, Get, Param, Query } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  type ListPublicTenantsQuery,
  listPublicTenantsQuerySchema,
} from './tenancy.schemas.js';
import { TenantsService } from './tenants.service.js';

const slugParamSchema = z.string().regex(/^[a-z0-9-]{3,40}$/);

/** Public booking pages: no sign-in, the business comes from the URL. */
@ApiTags('Public')
@Public()
@Controller('public')
export class PublicTenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  @ApiOperation({
    summary: 'Business directory',
    description:
      'Active businesses by name, for customers to find a booking page. `q` matches name or city. Keyset-paginated: pass `nextCursor` back as `cursor`.',
  })
  @ApiOkResponse({
    schema: {
      example: {
        items: [{ slug: 'glow-salon', name: 'Glow Salon', city: 'Ahmedabad' }],
        nextCursor: null,
      },
    },
  })
  directory(
    @Query({ schema: listPublicTenantsQuerySchema })
    query: ListPublicTenantsQuery,
  ) {
    return this.tenants.directory(query);
  }

  @Get(':slug')
  @ApiOperation({ summary: 'Public business profile' })
  @ApiOkResponse({
    schema: {
      example: {
        slug: 'glow-salon',
        name: 'Glow Salon',
        phone: '+919876543210',
        city: 'Ahmedabad',
        address: null,
        staff: [{ id: '0193…', displayName: 'Maya Rao' }],
      },
    },
  })
  @ApiNotFoundResponse({ description: 'Unknown or suspended business' })
  profile(@Param('slug', { schema: slugParamSchema }) slug: string) {
    return this.tenants.publicProfile(slug);
  }
}
