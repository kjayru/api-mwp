import { Controller, Get, Query } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator.js';
import { PublicLocaleQueryDto } from '../../common/i18n/locale.js';
import { PublicCache } from '../../common/interceptors/public-cache.interceptor.js';
import type { ListResponse } from '../../common/pagination/pagination.js';
import type { PublicTeamMember } from './entities/team.entity.js';
import { TeamService } from './team.service.js';

/** `GET /team` (front fetch tag `team`). */
@Public()
@PublicCache()
@Controller('team')
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get()
  async list(
    @Query() query: PublicLocaleQueryDto,
  ): Promise<ListResponse<PublicTeamMember>> {
    return { data: await this.team.list(query.locale) };
  }
}
