import { Controller, Get, Param } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { slugParamSchema } from './availability.schemas.js';
import { AvailabilityService } from './availability.service.js';

/** The services a public booking page can offer (F06; F05's "public read"). */
@ApiTags('Public')
@Public()
@Controller('public/:slug/services')
export class PublicServicesController {
  constructor(private readonly availability: AvailabilityService) {}

  @Get()
  @ApiOperation({
    summary: 'Bookable services',
    description:
      'Active services that at least one active calendar offers, by name, with the ids of those calendars (match them to `staff` in `GET /public/:slug`). Money is integer paise.',
  })
  @ApiOkResponse({
    schema: {
      example: {
        items: [
          {
            id: '0193…',
            name: 'Haircut',
            durationMin: 45,
            priceMinor: 50000,
            depositMinor: 10000,
            staffIds: ['0193…'],
          },
        ],
      },
    },
  })
  @ApiNotFoundResponse({ description: 'Unknown or suspended business' })
  list(@Param('slug', { schema: slugParamSchema }) slug: string) {
    return this.availability.publicServices(slug);
  }
}
