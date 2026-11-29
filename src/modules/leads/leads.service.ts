import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { toDbLocale } from '../../common/i18n/locale.js';
import type {
  Paginated,
  PaginationMeta,
} from '../../common/pagination/pagination.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type {
  LeadSource,
  LeadStatus,
  Locale,
  MeetingStatus,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  type AdminMessage,
  toAdminMessage,
} from '../conversations/conversations.service.js';
import {
  DailyLimitError,
  DailyLimitsService,
  SCOPE_LEADS_IP,
} from '../limits/daily-limits.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  type AdminLeadsQueryDto,
  LEAD_STATUSES,
  type UpdateLeadDto,
} from './dto/admin-leads.dto.js';
import { type ContactFormDto, FORM_INTERESTS } from './dto/contact-form.dto.js';
import { RecaptchaService } from './recaptcha.service.js';

export const LEAD_NOT_FOUND = 'Lead no encontrado';

export interface ContactFormResult {
  id: string;
  createdAt: Date;
}

export interface AdminLeadListItem {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  source: LeadSource;
  status: LeadStatus;
  interest: string | null;
  locale: Locale;
  conversationId: string | null;
  /** Set only on soft-deleted leads (GET /admin/leads?deleted=true). */
  deletedAt: Date | null;
  /** At least one meeting that is not CANCELLED. */
  hasMeeting: boolean;
  /** Start of the next future BOOKED or REQUESTED meeting. */
  nextMeetingAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminLeadDetail extends AdminLeadListItem {
  message: string | null;
  notes: string | null;
  meetings: {
    id: string;
    status: MeetingStatus;
    start: Date;
    end: Date;
    meetLink: string | null;
    createdAt: Date;
  }[];
  conversation: {
    id: string;
    locale: Locale;
    caseSlug: string | null;
    createdAt: Date;
    messages: AdminMessage[];
  } | null;
}

/** What DELETE /admin/leads/:id/permanent removed. */
export interface PermanentEraseResult {
  leads: number;
  meetings: number;
  conversations: number;
  messages: number;
  /** Google Calendar events of the erased meetings: they stay in Google. */
  calendarEventIds: string[];
}

export type CountsByStatus = Record<LeadStatus, number>;

/** `GET /admin/leads`: the page plus the counts of the status tabs. */
export interface AdminLeadsPage extends Paginated<AdminLeadListItem> {
  meta: PaginationMeta & { countsByStatus: CountsByStatus };
}

const ACTIVE_MEETING: MeetingStatus[] = ['BOOKED', 'REQUESTED'];

/** Lead.message of a form lead: the company first, then what the visitor wrote. */
export function formMessage(message: string, company?: string): string {
  return company ? `Empresa: ${company}\n\n${message}` : message;
}

/** The honeypot counts as filled with any non-blank value. */
export function isHoneypotFilled(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

const DAILY_LIMIT_MESSAGES = {
  es: 'Has alcanzado el límite diario de mensajes desde tu conexión. Inténtalo mañana o escríbenos por WhatsApp.',
  en: 'You have reached the daily message limit from your connection. Try again tomorrow or write to us on WhatsApp.',
};

/** 429 `daily_limit` in the visitor's language, in the shared error format. */
function dailyLimitException(locale: 'es' | 'en'): HttpException {
  return new HttpException(
    {
      message: DAILY_LIMIT_MESSAGES[locale],
      error: 'Too Many Requests',
      details: { reason: 'daily_limit' },
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** cuid-looking id for the fake answer to bots (never stored). */
function fakeId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = randomBytes(24);
  return `c${[...bytes].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

/** Case-insensitive search of 11.4 (also used by the global search). */
export function leadSearchWhere(q: string): Prisma.LeadWhereInput {
  const contains = { contains: q, mode: 'insensitive' as const };
  return {
    OR: [
      { name: contains },
      { email: contains },
      { phone: contains },
      { interest: contains },
      { message: contains },
    ],
  };
}

const listInclude = (now: Date) =>
  ({
    meetings: {
      where: { status: { in: ACTIVE_MEETING }, start: { gt: now } },
      orderBy: [{ start: 'asc' }, { id: 'asc' }],
      take: 1,
      select: { start: true },
    },
    _count: {
      select: { meetings: { where: { status: { not: 'CANCELLED' } } } },
    },
  }) satisfies Prisma.LeadInclude;

type LeadWithMeetings = Prisma.LeadGetPayload<{
  include: ReturnType<typeof listInclude>;
}>;

function toListItem(row: LeadWithMeetings): AdminLeadListItem {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    source: row.source,
    status: row.status,
    interest: row.interest,
    locale: row.locale,
    conversationId: row.conversationId,
    deletedAt: row.deletedAt,
    hasMeeting: row._count.meetings > 0,
    nextMeetingAt: row.meetings[0]?.start ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Contact form leads and the admin of every lead (docs/API.md 11.1 and 11.4). */
@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly recaptcha: RecaptchaService,
    private readonly limits: DailyLimitsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Public contact form
  // ---------------------------------------------------------------------------

  async createFromForm(
    dto: ContactFormDto,
    ip?: string,
  ): Promise<ContactFormResult> {
    if (isHoneypotFilled(dto.website)) {
      // Same answer as a real submission, so bots learn nothing.
      return { id: fakeId(), createdAt: new Date() };
    }
    await this.recaptcha.verify(dto.recaptchaToken, ip);
    // Daily cap per IP (docs/API.md 13.3): reserved after the honeypot and
    // reCAPTCHA, in the transaction that creates the lead.
    const ipKey = this.limits.ipKey(ip);
    const day = await this.limits.today();
    let lead;
    try {
      lead = await this.prisma.$transaction(async (tx) => {
        if (!(await this.limits.reserveLead(ipKey, day, tx))) {
          throw new DailyLimitError(SCOPE_LEADS_IP);
        }
        return tx.lead.create({
          data: {
            source: 'FORM',
            status: 'NEW',
            name: dto.name,
            email: dto.email,
            phone: dto.phone ?? null,
            interest: dto.interest ? FORM_INTERESTS[dto.interest] : null,
            message: formMessage(dto.message, dto.company),
            locale: toDbLocale(dto.locale),
          },
        });
      });
    } catch (error) {
      if (error instanceof DailyLimitError)
        throw dailyLimitException(dto.locale);
      throw error;
    }
    void this.notifications.notifyNewLead(lead);
    return { id: lead.id, createdAt: lead.createdAt };
  }

  // ---------------------------------------------------------------------------
  // Admin
  // ---------------------------------------------------------------------------

  async list(
    query: AdminLeadsQueryDto,
    now: Date = new Date(),
  ): Promise<AdminLeadsPage> {
    const { page, limit, status, source, q, sort, order, deleted } = query;
    const base: Prisma.LeadWhereInput = {
      // Soft-deleted leads only with deleted=true (the controller checks the role).
      deletedAt: deleted ? { not: null } : null,
      ...(source ? { source } : {}),
      ...(q ? leadSearchWhere(q) : {}),
    };
    const where: Prisma.LeadWhereInput = status ? { ...base, status } : base;
    const [rows, total, groups] = await Promise.all([
      this.prisma.lead.findMany({
        where,
        orderBy: [{ [sort]: order }, { id: order }],
        skip: (page - 1) * limit,
        take: limit,
        include: listInclude(now),
      }),
      this.prisma.lead.count({ where }),
      this.prisma.lead.groupBy({
        by: ['status'],
        where: base,
        _count: { _all: true },
      }),
    ]);
    const countsByStatus = Object.fromEntries(
      LEAD_STATUSES.map((s) => [s, 0]),
    ) as CountsByStatus;
    for (const group of groups) {
      countsByStatus[group.status] = group._count._all;
    }
    return {
      data: rows.map(toListItem),
      meta: { page, limit, total, countsByStatus },
    };
  }

  async detail(
    id: string,
    now: Date = new Date(),
    deleted = false,
  ): Promise<AdminLeadDetail> {
    const row = await this.prisma.lead.findFirst({
      where: { id, deletedAt: deleted ? { not: null } : null },
      include: {
        ...listInclude(now),
        conversation: {
          include: {
            messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
          },
        },
      },
    });
    if (!row) throw new NotFoundException(LEAD_NOT_FOUND);
    const meetings = await this.prisma.meeting.findMany({
      where: { leadId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const { conversation } = row;
    return {
      ...toListItem(row),
      message: row.message,
      notes: row.notes,
      meetings: meetings.map((m) => ({
        id: m.id,
        status: m.status,
        start: m.start,
        end: m.end,
        meetLink: m.meetLink,
        createdAt: m.createdAt,
      })),
      conversation: conversation
        ? {
            id: conversation.id,
            locale: conversation.locale,
            caseSlug: conversation.caseSlug,
            createdAt: conversation.createdAt,
            messages: conversation.messages.map(toAdminMessage),
          }
        : null,
    };
  }

  async update(id: string, dto: UpdateLeadDto): Promise<AdminLeadDetail> {
    await this.assertExists(id);
    const data: Prisma.LeadUpdateInput = {};
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.notes !== undefined) {
      data.notes =
        dto.notes === null || dto.notes.trim() === '' ? null : dto.notes;
    }
    if (Object.keys(data).length > 0) {
      await this.prisma.lead.update({ where: { id }, data });
    }
    return this.detail(id);
  }

  /** Soft delete. The conversation loses its "lead" flag when it has no other lead. */
  async remove(id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const lead = await tx.lead.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, conversationId: true },
      });
      if (!lead) throw new NotFoundException(LEAD_NOT_FOUND);
      await tx.lead.update({ where: { id }, data: { deletedAt: new Date() } });
      if (lead.conversationId) {
        const others = await tx.lead.count({
          where: { conversationId: lead.conversationId, deletedAt: null },
        });
        if (others === 0) {
          await tx.conversation.update({
            where: { id: lead.conversationId },
            data: { hasLead: false },
          });
        }
      }
    });
  }

  /**
   * Hard delete of one lead (docs/API.md 13.5): the lead, its meetings and its
   * conversation with the messages, unless another lead or a meeting of
   * another lead still references that conversation. One transaction with row
   * locks (lead, meetings, conversations, always in that order). Never touches
   * Google Calendar: the event ids are returned. Logs ids and counts only.
   */
  async erasePermanently(
    id: string,
    confirm: string,
    actorId?: string,
  ): Promise<PermanentEraseResult> {
    const result = await this.prisma.$transaction(async (tx) => {
      const [lead] = await tx.$queryRaw<
        { id: string; email: string; conversationId: string | null }[]
      >`SELECT id, email, conversation_id AS "conversationId" FROM leads WHERE id = ${id} FOR UPDATE`;
      if (!lead) throw new NotFoundException(LEAD_NOT_FOUND);
      if (lead.email.trim().toLowerCase() !== confirm.trim().toLowerCase()) {
        throw new BadRequestException({
          message: 'El email de confirmación no coincide con el del lead',
          error: 'Bad Request',
          details: { reason: 'confirm_mismatch' },
        });
      }
      const meetings = await tx.$queryRaw<
        {
          id: string;
          googleEventId: string | null;
          conversationId: string | null;
        }[]
      >`SELECT id, google_event_id AS "googleEventId", conversation_id AS "conversationId" FROM meetings WHERE lead_id = ${id} ORDER BY id FOR UPDATE`;
      const candidates = [
        ...new Set(
          [
            lead.conversationId,
            ...meetings.map((m) => m.conversationId),
          ].filter((cid): cid is string => cid !== null),
        ),
      ].sort();

      const doomed: string[] = [];
      for (const cid of candidates) {
        const locked = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM conversations WHERE id = ${cid} FOR UPDATE`;
        if (locked.length === 0) continue;
        const otherLeads = await tx.lead.count({
          where: { conversationId: cid, id: { not: id } },
        });
        const otherMeetings = await tx.meeting.count({
          where: { conversationId: cid, leadId: { not: id } },
        });
        if (otherLeads === 0 && otherMeetings === 0) {
          doomed.push(cid);
        } else {
          const active = await tx.lead.count({
            where: { conversationId: cid, id: { not: id }, deletedAt: null },
          });
          await tx.conversation.update({
            where: { id: cid },
            data: { hasLead: active > 0 },
          });
        }
      }

      const removedMeetings = await tx.meeting.deleteMany({
        where: { leadId: id },
      });
      await tx.lead.delete({ where: { id } });
      let messages = 0;
      if (doomed.length > 0) {
        messages = await tx.message.count({
          where: { conversationId: { in: doomed } },
        });
        // The messages go with it (onDelete: Cascade).
        await tx.conversation.deleteMany({ where: { id: { in: doomed } } });
      }
      return {
        leads: 1,
        meetings: removedMeetings.count,
        conversations: doomed.length,
        messages,
        calendarEventIds: [
          ...new Set(
            meetings
              .map((m) => m.googleEventId)
              .filter((e): e is string => e !== null),
          ),
        ],
      };
    });
    this.logger.log(
      `Lead ${id} permanently erased${actorId ? ` by user ${actorId}` : ''}: meetings=${result.meetings} conversations=${result.conversations} messages=${result.messages} calendarEventIds=${result.calendarEventIds.length}`,
    );
    return result;
  }

  private async assertExists(id: string): Promise<void> {
    const found = await this.prisma.lead.findFirst({
      where: { id, deletedAt: null },
      select: { id: true },
    });
    if (!found) throw new NotFoundException(LEAD_NOT_FOUND);
  }
}
