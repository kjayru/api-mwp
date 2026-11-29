import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Query,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../common/auth/authenticated-user.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import {
  AdminLeadsQueryDto,
  LeadDetailQueryDto,
  PermanentEraseDto,
  UpdateLeadDto,
} from './dto/admin-leads.dto.js';
import {
  type AdminLeadDetail,
  type AdminLeadsPage,
  LeadsService,
  type PermanentEraseResult,
} from './leads.service.js';

/** Soft-deleted leads are visible to ADMIN only. */
function assertCanSeeDeleted(user: AuthenticatedUser): void {
  if (user.role !== 'ADMIN') {
    throw new ForbiddenException('No tienes permiso para esta acción');
  }
}

@Roles('ADMIN', 'EDITOR')
@Controller('admin/leads')
export class AdminLeadsController {
  constructor(private readonly leads: LeadsService) {}

  @Get()
  list(
    @Query() query: AdminLeadsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AdminLeadsPage> {
    if (query.deleted) assertCanSeeDeleted(user);
    return this.leads.list(query);
  }

  @Get(':id')
  detail(
    @Param('id') id: string,
    @Query() query: LeadDetailQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AdminLeadDetail> {
    if (query.deleted) assertCanSeeDeleted(user);
    return this.leads.detail(id, new Date(), query.deleted === true);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateLeadDto,
  ): Promise<AdminLeadDetail> {
    return this.leads.update(id, dto);
  }

  /** Soft delete, ADMIN only. */
  @Roles('ADMIN')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string): Promise<void> {
    await this.leads.remove(id);
  }

  /**
   * Hard delete, ADMIN only: the lead, its meetings and (unless shared) its
   * conversation. Body `{ confirm: <lead email> }` (docs/API.md 13.5).
   */
  @Roles('ADMIN')
  @Delete(':id/permanent')
  @HttpCode(HttpStatus.OK)
  erasePermanently(
    @Param('id') id: string,
    @Body() dto: PermanentEraseDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PermanentEraseResult> {
    return this.leads.erasePermanently(id, dto.confirm, user.id);
  }
}
