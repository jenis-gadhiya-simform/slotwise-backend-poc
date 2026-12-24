import { Controller, Get, Param, Query } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import {
  type AvailabilityQueryDto,
  availabilityQuerySchema,
  slugParamSchema,
} from './availability.schemas.js';
import { AvailabilityService } from './availability.service.js';

/** Public free-slot search (F06): no sign-in, the business comes from the URL. */
@ApiTags('Public')
@Public()
@Controller('public/:slug/availability')
export class AvailabilityController {
  constructor(private readonly availability: AvailabilityService) {}

  @Get()
  @ApiOperation({
    summary: 'Bookable start times for a service',
    description:
      "`from` / `to` are UTC instants (ending in `Z`), at most 31 days apart; the frontend derives them from the local days on screen and groups the slots by local day. Without `staffId`, every active calendar that offers the service. Slots step by the business's `slotStepMin` from the start of each working-hours window and respect its minimum notice and horizon.",
  })
  @ApiOkResponse({
    schema: {
      example: {
        items: [
          { startsAt: '2026-12-07T03:30:00.000Z', staffId: '0193…' },
          { startsAt: '2026-12-07T03:45:00.000Z', staffId: '0193…' },
        ],
      },
    },
  })
  @ApiNotFoundResponse({
    description:
      'Unknown or suspended business, unknown or inactive service, or a staff member who does not offer it',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'INVALID_TIME_RANGE: `to` not after `from`, or more than 31 days',
  })
  search(
    @Param('slug', { schema: slugParamSchema }) slug: string,
    @Query({ schema: availabilityQuerySchema }) query: AvailabilityQueryDto,
  ) {
    return this.availability.search(slug, query);
  }
}
