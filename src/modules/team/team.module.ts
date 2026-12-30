import { Module } from '@nestjs/common';
import { AdminTeamController } from './admin-team.controller.js';
import { AdminTeamService } from './admin-team.service.js';
import { TeamController } from './team.controller.js';
import { TeamService } from './team.service.js';

/** People of the studio shown on the public site (docs/API.md 14.3). */
@Module({
  controllers: [TeamController, AdminTeamController],
  providers: [TeamService, AdminTeamService],
})
export class TeamModule {}
