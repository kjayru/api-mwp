// Data retention purge (docs/API.md 10.5). Deliberately free of Nest decorators and
// parameter properties: prisma/retention.ts runs it with Node's native type stripping.
import { Prisma } from '../../generated/prisma/client.js';
import type { PrismaClient } from '../../generated/prisma/client.js';

export const DEFAULT_RETENTION_MONTHS = 24;
export const MIN_RETENTION_MONTHS = 12;
export const DEFAULT_BATCH_SIZE = 100;
const SCAN_PAGE_SIZE = 500;
export const MAX_REPORTED_IDS = 20;

/** Parses RETENTION_MONTHS: unset/empty = 24; otherwise an integer >= 12 or it throws. */
export function parseRetentionMonths(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_RETENTION_MONTHS;
  const text = raw.trim();
  const months = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(months) || months < MIN_RETENTION_MONTHS) {
    throw new Error(
      `RETENTION_MONTHS must be an integer >= ${MIN_RETENTION_MONTHS} (got "${text.slice(0, 20)}")`,
    );
  }
  return months;
}

/** `now` minus `months` calendar months (UTC), clamping the day (Mar 31 - 1 = Feb 28). */
export function computeCutoff(now: Date, months: number): Date {
  const cutoff = new Date(now.getTime());
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  const lastDay = new Date(
    Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0),
  ).getUTCDate();
  cutoff.setUTCDate(Math.min(day, lastDay));
  return cutoff;
}

export function latestDate(dates: readonly (Date | null | undefined)[]): Date {
  let latest: Date | undefined;
  for (const date of dates) {
    if (date && (!latest || date.getTime() > latest.getTime())) latest = date;
  }
  if (!latest) throw new Error('latestDate needs at least one date');
  return latest;
}

export interface ConversationActivityInput {
  createdAt: Date;
  lastMessageAt: Date;
  /** createdAt of the newest message, if any. */
  lastMessageCreatedAt?: Date | null;
}

export function conversationLastActivity(c: ConversationActivityInput): Date {
  return latestDate([c.createdAt, c.lastMessageAt, c.lastMessageCreatedAt]);
}

export interface LeadContactInput {
  createdAt: Date;
  updatedAt: Date;
  conversation?: ConversationActivityInput | null;
  meetings: { start: Date; createdAt: Date }[];
}

/** Latest of the lead's own dates, its conversation activity and its meetings. */
export function leadLastContact(lead: LeadContactInput): Date {
  return latestDate([
    lead.createdAt,
    lead.updatedAt,
    lead.conversation ? conversationLastActivity(lead.conversation) : null,
    ...lead.meetings.flatMap((m) => [m.start, m.createdAt]),
  ]);
}

/** Purged only when strictly older than the cutoff (exactly at the cutoff is kept). */
export function isOlderThan(date: Date, cutoff: Date): boolean {
  return date.getTime() < cutoff.getTime();
}

export interface ConversationRefs {
  /** Leads whose conversationId is this conversation. */
  leadIds: string[];
  /** Leads that own a meeting whose conversationId is this conversation. */
  meetingLeadIds: string[];
}

/** A conversation is purgeable when it is old and every referencing lead is being purged. */
export function isConversationPurgeable(
  activity: Date,
  refs: ConversationRefs,
  purgedLeadIds: ReadonlySet<string>,
  cutoff: Date,
): boolean {
  if (!isOlderThan(activity, cutoff)) return false;
  return [...refs.leadIds, ...refs.meetingLeadIds].every((id) =>
    purgedLeadIds.has(id),
  );
}

export interface CategoryReport {
  count: number;
  /** Related rows removed with them (meetings for leads, messages for conversations). */
  related: number;
  oldest: Date | null;
  newest: Date | null;
  /** At most MAX_REPORTED_IDS ids. */
  ids: string[];
}

export interface RetentionReport {
  apply: boolean;
  months: number;
  cutoff: Date;
  leads: CategoryReport;
  conversations: CategoryReport;
  /** Candidates found by the scan that no longer qualified inside the transaction. */
  skipped: { leads: number; conversations: number };
}

interface Candidate {
  id: string;
  lastContact: Date;
  related: number;
}

function summarize(items: Candidate[]): CategoryReport {
  let oldest: Date | null = null;
  let newest: Date | null = null;
  for (const item of items) {
    if (!oldest || item.lastContact < oldest) oldest = item.lastContact;
    if (!newest || item.lastContact > newest) newest = item.lastContact;
  }
  return {
    count: items.length,
    related: items.reduce((sum, item) => sum + item.related, 0),
    oldest,
    newest,
    ids: items.slice(0, MAX_REPORTED_IDS).map((item) => item.id),
  };
}

const conversationActivitySelect = {
  createdAt: true,
  lastMessageAt: true,
  messages: {
    select: { createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: 1,
  },
} satisfies Prisma.ConversationSelect;

const leadSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  conversation: { select: conversationActivitySelect },
  meetings: { select: { start: true, createdAt: true } },
} satisfies Prisma.LeadSelect;

const conversationSelect = {
  id: true,
  ...conversationActivitySelect,
  _count: { select: { messages: true } },
  leads: { select: { id: true } },
  meetings: { select: { leadId: true } },
} satisfies Prisma.ConversationSelect;

type LeadRow = Prisma.LeadGetPayload<{ select: typeof leadSelect }>;
type ConversationRow = Prisma.ConversationGetPayload<{
  select: typeof conversationSelect;
}>;

function leadCandidate(row: LeadRow): Candidate {
  return {
    id: row.id,
    lastContact: leadLastContact({
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      conversation: row.conversation
        ? {
            createdAt: row.conversation.createdAt,
            lastMessageAt: row.conversation.lastMessageAt,
            lastMessageCreatedAt: row.conversation.messages[0]?.createdAt,
          }
        : null,
      meetings: row.meetings,
    }),
    related: row.meetings.length,
  };
}

function conversationCandidate(
  row: ConversationRow,
  purged: ReadonlySet<string>,
  cutoff: Date,
): Candidate | null {
  const activity = conversationLastActivity({
    createdAt: row.createdAt,
    lastMessageAt: row.lastMessageAt,
    lastMessageCreatedAt: row.messages[0]?.createdAt,
  });
  const refs: ConversationRefs = {
    leadIds: row.leads.map((l) => l.id),
    meetingLeadIds: row.meetings.map((m) => m.leadId),
  };
  if (!isConversationPurgeable(activity, refs, purged, cutoff)) return null;
  return { id: row.id, lastContact: activity, related: row._count.messages };
}

type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

export class RetentionService {
  private readonly prisma: PrismaClient;
  private readonly batchSize: number;

  constructor(prisma: PrismaClient, batchSize = DEFAULT_BATCH_SIZE) {
    this.prisma = prisma;
    this.batchSize = batchSize;
  }

  /** `now` is read once by the caller so the whole run uses a single cutoff. */
  async run(options: {
    apply: boolean;
    months: number;
    now: Date;
  }): Promise<RetentionReport> {
    const cutoff = computeCutoff(options.now, options.months);
    const base = { apply: options.apply, months: options.months, cutoff };

    const leadCandidates = await this.scanLeads(cutoff);
    if (!options.apply) {
      const purged = new Set(leadCandidates.map((c) => c.id));
      const conversations = await this.scanConversations(cutoff, purged);
      return {
        ...base,
        leads: summarize(leadCandidates),
        conversations: summarize(conversations),
        skipped: { leads: 0, conversations: 0 },
      };
    }

    const deletedLeads = await this.deleteLeads(leadCandidates, cutoff);
    // Leads are gone now: a conversation is purgeable when nothing live references it.
    const conversationCandidates = await this.scanConversations(
      cutoff,
      new Set(),
    );
    const deletedConversations = await this.deleteConversations(
      conversationCandidates,
      cutoff,
    );
    return {
      ...base,
      leads: summarize(deletedLeads),
      conversations: summarize(deletedConversations),
      skipped: {
        leads: leadCandidates.length - deletedLeads.length,
        conversations:
          conversationCandidates.length - deletedConversations.length,
      },
    };
  }

  private async scanLeads(cutoff: Date): Promise<Candidate[]> {
    const found: Candidate[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.prisma.lead.findMany({
        // Cheap prefilter; the full last-contact check follows in memory.
        where: { createdAt: { lt: cutoff }, updatedAt: { lt: cutoff } },
        select: leadSelect,
        orderBy: { id: 'asc' },
        take: SCAN_PAGE_SIZE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      });
      for (const row of page) {
        const candidate = leadCandidate(row);
        if (isOlderThan(candidate.lastContact, cutoff)) found.push(candidate);
      }
      if (page.length < SCAN_PAGE_SIZE) return found;
      after = page[page.length - 1]!.id;
    }
  }

  private async scanConversations(
    cutoff: Date,
    purgedLeadIds: ReadonlySet<string>,
  ): Promise<Candidate[]> {
    const found: Candidate[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.prisma.conversation.findMany({
        where: { createdAt: { lt: cutoff }, lastMessageAt: { lt: cutoff } },
        select: conversationSelect,
        orderBy: { id: 'asc' },
        take: SCAN_PAGE_SIZE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      });
      for (const row of page) {
        const candidate = conversationCandidate(row, purgedLeadIds, cutoff);
        if (candidate) found.push(candidate);
      }
      if (page.length < SCAN_PAGE_SIZE) return found;
      after = page[page.length - 1]!.id;
    }
  }

  private async deleteLeads(
    candidates: Candidate[],
    cutoff: Date,
  ): Promise<Candidate[]> {
    const deleted: Candidate[] = [];
    for (const batch of chunk(candidates, this.batchSize)) {
      const ids = batch.map((c) => c.id);
      const done = await this.prisma.$transaction(
        async (tx: Tx): Promise<Candidate[]> => {
          // Row locks: a concurrent update/insert waits for this transaction.
          await tx.$queryRaw`SELECT id FROM leads WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
          const rows = await tx.lead.findMany({
            where: { id: { in: ids } },
            select: leadSelect,
          });
          const still = rows
            .map(leadCandidate)
            .filter((c) => isOlderThan(c.lastContact, cutoff));
          if (still.length > 0) {
            // Meetings go with the lead (ON DELETE CASCADE).
            await tx.lead.deleteMany({
              where: { id: { in: still.map((c) => c.id) } },
            });
          }
          return still;
        },
      );
      deleted.push(...done);
    }
    return deleted;
  }

  private async deleteConversations(
    candidates: Candidate[],
    cutoff: Date,
  ): Promise<Candidate[]> {
    const deleted: Candidate[] = [];
    for (const batch of chunk(candidates, this.batchSize)) {
      const ids = batch.map((c) => c.id);
      const done = await this.prisma.$transaction(
        async (tx: Tx): Promise<Candidate[]> => {
          await tx.$queryRaw`SELECT id FROM conversations WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
          const rows = await tx.conversation.findMany({
            where: { id: { in: ids } },
            select: conversationSelect,
          });
          const still = rows
            .map((row) => conversationCandidate(row, new Set(), cutoff))
            .filter((c): c is Candidate => c !== null);
          if (still.length > 0) {
            // Messages go with the conversation (ON DELETE CASCADE).
            await tx.conversation.deleteMany({
              where: { id: { in: still.map((c) => c.id) } },
            });
          }
          return still;
        },
      );
      deleted.push(...done);
    }
    return deleted;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : '-');

/** Report text: counts, date range and ids only, never personal data. */
export function formatReport(report: RetentionReport): string {
  const lines = [
    `Retention ${report.apply ? 'APPLY' : 'DRY RUN (nothing written)'}: ` +
      `period ${report.months} months, cutoff ${report.cutoff.toISOString()}`,
  ];
  const section = (
    label: string,
    related: string,
    c: CategoryReport,
    skipped: number,
  ) => {
    lines.push(
      `${label}: ${report.apply ? 'deleted' : 'to delete'} ${c.count}, ${related} ${c.related}, ` +
        `last contact oldest ${day(c.oldest)} newest ${day(c.newest)}` +
        (report.apply ? `, skipped (changed meanwhile) ${skipped}` : ''),
    );
    if (c.ids.length > 0) {
      lines.push(
        `  ids${c.count > c.ids.length ? ` (first ${c.ids.length})` : ''}: ${c.ids.join(', ')}`,
      );
    }
  };
  section('Leads', 'meetings', report.leads, report.skipped.leads);
  section(
    'Conversations',
    'messages',
    report.conversations,
    report.skipped.conversations,
  );
  if (!report.apply) lines.push('Re-run with --apply to delete.');
  return lines.join('\n');
}

/** Only `--apply` is accepted; anything else throws. */
export function parseArgs(argv: readonly string[]): { apply: boolean } {
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else {
      throw new Error(
        `Unknown argument "${arg.slice(0, 40)}". Only --apply is accepted.`,
      );
    }
  }
  return { apply };
}
