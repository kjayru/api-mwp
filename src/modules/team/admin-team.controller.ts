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
} from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator.js';
import type { ListResponse } from '../../common/pagination/pagination.js';
import { ReorderDto } from '../../common/reorder.js';
import { AdminTeamService } from './admin-team.service.js';
import { CreateTeamMemberDto, UpdateTeamMemberDto } from './dto/team.dto.js';
import type { AdminTeamMember } from './entities/team.entity.js';

/** Both roles read the team; only ADMIN changes it. */
@Roles('ADMIN', 'EDITOR')
@Controller('admin/team')
export class AdminTeamController {
  constructor(private readonly team: AdminTeamService) {}

  @Get()
  async list(): Promise<ListResponse<AdminTeamMember>> {
    return { data: await this.team.list() };
  }

  @Roles('ADMIN')
  @Put('order')
  @HttpCode(HttpStatus.NO_CONTENT)
  reorder(@Body() dto: ReorderDto): Promise<void> {
    return this.team.reorder(dto.ids);
  }

  @Roles('ADMIN')
  @Post()
  create(@Body() dto: CreateTeamMemberDto): Promise<AdminTeamMember> {
    return this.team.create(dto);
  }

  @Roles('ADMIN')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateTeamMemberDto,
  ): Promise<AdminTeamMember> {
    return this.team.update(id, dto);
  }

  @Roles('ADMIN')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string): Promise<void> {
    return this.team.remove(id);
  }
}
