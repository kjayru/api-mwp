import { Module } from '@nestjs/common';
import { LimitsModule } from '../limits/limits.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { AdminLeadsController } from './admin-leads.controller.js';
import { ChatLeadsService } from './chat-leads.service.js';
import { LeadsController } from './leads.controller.js';
import { LeadsService } from './leads.service.js';
import { RecaptchaService } from './recaptcha.service.js';

/** Leads: public contact form, chat leads (assistant) and the admin. */
@Module({
  imports: [NotificationsModule, LimitsModule],
  controllers: [LeadsController, AdminLeadsController],
  providers: [LeadsService, ChatLeadsService, RecaptchaService],
  exports: [ChatLeadsService, LeadsService],
})
export class LeadsModule {}
