import { Injectable } from '@nestjs/common';
import type { Lead } from '../../generated/prisma/client.js';
import type { Locale } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  DailyLimitError,
  DailyLimitsService,
  SCOPE_LEADS_IP,
} from '../limits/daily-limits.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';

export interface ChatLeadInput {
  name: string;
  email: string;
  phone?: string | null;
  interest?: string | null;
  /** Summary of the conversation written by the assistant (Lead.message). */
  summary?: string | null;
}

export interface UpsertOptions {
  /**
   * Keep the phone, interest and summary already stored and only fill the
   * empty ones (agendar_reunion must not overwrite what crear_lead wrote).
   */
  fillOnly?: boolean;
}

/**
 * Leads that come from the AI chat (source CHAT_IA). One lead per
 * conversation: calling it again updates that lead instead of duplicating it.
 * The lead may be created by crear_lead or by agendar_reunion (whichever
 * runs first); either way the team is notified once.
 */
@Injectable()
export class ChatLeadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly limits: DailyLimitsService,
  ) {}

  /**
   * Emails the team (fire-and-forget) only when the lead is new, not on updates.
   * A new lead reserves one of the IP's daily leads (`ipKey`, see
   * DailyLimitsService.ipKey) in the same transaction and throws DailyLimitError
   * when the cap is reached; updates never count.
   */
  async upsert(
    conversationId: string,
    locale: Locale,
    input: ChatLeadInput,
    options: UpsertOptions = {},
    ipKey: string = this.limits.ipKey(undefined),
  ): Promise<{ lead: Lead; created: boolean }> {
    const result = await this.write(
      conversationId,
      locale,
      input,
      options,
      ipKey,
      await this.limits.today(),
    );
    if (result.created) void this.notifications.notifyNewLead(result.lead);
    return result;
  }

  private write(
    conversationId: string,
    locale: Locale,
    input: ChatLeadInput,
    options: UpsertOptions,
    ipKey: string,
    day: string,
  ): Promise<{ lead: Lead; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.lead.findFirst({
        where: { conversationId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      const keep = (stored: string | null | undefined) =>
        Boolean(options.fillOnly && stored);
      // undefined = leave the stored value as it is.
      const data = {
        name: input.name,
        email: input.email.toLowerCase(),
        phone: keep(existing?.phone) ? undefined : input.phone || undefined,
        interest: keep(existing?.interest)
          ? undefined
          : input.interest || undefined,
        message: keep(existing?.message)
          ? undefined
          : input.summary || undefined,
      };
      if (!existing && !(await this.limits.reserveLead(ipKey, day, tx))) {
        throw new DailyLimitError(SCOPE_LEADS_IP);
      }
      const lead = existing
        ? await tx.lead.update({ where: { id: existing.id }, data })
        : await tx.lead.create({
            data: { ...data, source: 'CHAT_IA', locale, conversationId },
          });
      await tx.conversation.update({
        where: { id: conversationId },
        data: { hasLead: true },
      });
      return { lead, created: !existing };
    });
  }
}
