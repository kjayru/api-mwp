import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  RetentionService,
  computeCutoff,
  conversationLastActivity,
  formatReport,
  isConversationPurgeable,
  isOlderThan,
  leadLastContact,
  parseArgs,
  parseRetentionMonths,
} from './retention.service.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const CUTOFF = computeCutoff(NOW, 24); // 2024-11-29T12:00:00.000Z
const at = (offsetMs: number) => new Date(CUTOFF.getTime() + offsetMs);
const OLD = at(-86_400_000 * 30);
const RECENT = at(86_400_000 * 30);

describe('parseRetentionMonths', () => {
  it('defaults to 24', () => {
    expect(parseRetentionMonths(undefined)).toBe(24);
    expect(parseRetentionMonths('  ')).toBe(24);
  });
  it('accepts integers >= 12', () => {
    expect(parseRetentionMonths('12')).toBe(12);
    expect(parseRetentionMonths(' 36 ')).toBe(36);
  });
  it.each(['11', '0', '-24', '24.5', 'abc', '1e2', '24 months'])(
    'rejects %s',
    (raw) => {
      expect(() => parseRetentionMonths(raw)).toThrow(/RETENTION_MONTHS/);
    },
  );
});

describe('computeCutoff', () => {
  it('subtracts calendar months in UTC', () => {
    expect(CUTOFF.toISOString()).toBe('2024-11-29T12:00:00.000Z');
  });
  it('clamps the day at the end of shorter months', () => {
    const cutoff = computeCutoff(new Date('2026-03-31T00:00:00.000Z'), 13);
    expect(cutoff.toISOString()).toBe('2025-02-28T00:00:00.000Z');
  });
});

describe('parseArgs', () => {
  it('is a dry run by default', () => {
    expect(parseArgs([])).toEqual({ apply: false });
    expect(parseArgs(['--apply'])).toEqual({ apply: true });
  });
  it('rejects unknown flags', () => {
    expect(() => parseArgs(['--dry-run'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--apply', '--force'])).toThrow(/Unknown argument/);
  });
});

describe('isOlderThan boundaries', () => {
  it('keeps exactly the cutoff and one ms after, purges one ms before', () => {
    expect(isOlderThan(at(0), CUTOFF)).toBe(false);
    expect(isOlderThan(at(1), CUTOFF)).toBe(false);
    expect(isOlderThan(at(-1), CUTOFF)).toBe(true);
  });
});

describe('leadLastContact', () => {
  const base = { createdAt: OLD, updatedAt: OLD, meetings: [] };

  it('is the lead createdAt/updatedAt when alone', () => {
    expect(leadLastContact(base)).toEqual(OLD);
    expect(leadLastContact({ ...base, updatedAt: RECENT })).toEqual(RECENT);
  });

  it.each([
    [
      'conversation lastMessageAt',
      { conversation: { createdAt: OLD, lastMessageAt: RECENT } },
    ],
    [
      'conversation last message row',
      {
        conversation: {
          createdAt: OLD,
          lastMessageAt: OLD,
          lastMessageCreatedAt: RECENT,
        },
      },
    ],
    ['meeting start', { meetings: [{ start: RECENT, createdAt: OLD }] }],
    ['meeting createdAt', { meetings: [{ start: OLD, createdAt: RECENT }] }],
  ])('%s keeps the lead alive', (_name, extra) => {
    const last = leadLastContact({ ...base, ...extra });
    expect(isOlderThan(last, CUTOFF)).toBe(false);
  });

  it('is purged when every source is older', () => {
    const last = leadLastContact({
      ...base,
      conversation: { createdAt: OLD, lastMessageAt: OLD },
      meetings: [{ start: OLD, createdAt: OLD }],
    });
    expect(isOlderThan(last, CUTOFF)).toBe(true);
  });

  it('a source exactly at the cutoff keeps the lead, one ms before does not', () => {
    const lead = (d: Date) => ({
      ...base,
      meetings: [{ start: d, createdAt: OLD }],
    });
    expect(isOlderThan(leadLastContact(lead(at(0))), CUTOFF)).toBe(false);
    expect(isOlderThan(leadLastContact(lead(at(-1))), CUTOFF)).toBe(true);
  });
});

describe('conversationLastActivity / isConversationPurgeable', () => {
  it('uses the newest of createdAt, lastMessageAt and last message', () => {
    expect(
      conversationLastActivity({
        createdAt: OLD,
        lastMessageAt: OLD,
        lastMessageCreatedAt: RECENT,
      }),
    ).toEqual(RECENT);
  });

  const none = { leadIds: [], meetingLeadIds: [] };
  it('purges an old unreferenced conversation, keeps one at the cutoff', () => {
    expect(isConversationPurgeable(at(-1), none, new Set(), CUTOFF)).toBe(true);
    expect(isConversationPurgeable(at(0), none, new Set(), CUTOFF)).toBe(false);
  });

  it('is kept while any referencing lead is kept (shared conversation)', () => {
    const refs = { leadIds: ['a', 'b'], meetingLeadIds: [] };
    expect(isConversationPurgeable(OLD, refs, new Set(['a']), CUTOFF)).toBe(
      false,
    );
    expect(
      isConversationPurgeable(OLD, refs, new Set(['a', 'b']), CUTOFF),
    ).toBe(true);
  });

  it('is kept when a kept lead owns a meeting that references it', () => {
    const refs = { leadIds: [], meetingLeadIds: ['k'] };
    expect(isConversationPurgeable(OLD, refs, new Set(), CUTOFF)).toBe(false);
  });
});

// --- service with an in-memory fake of the Prisma calls it makes ---

interface FakeLead {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  conversationId: string | null;
  deletedAt?: Date | null;
}
interface FakeConv {
  id: string;
  createdAt: Date;
  lastMessageAt: Date;
  messages: Date[];
}
interface FakeMeeting {
  leadId: string;
  conversationId: string | null;
  start: Date;
  createdAt: Date;
}

function fakePrisma(data: {
  leads: FakeLead[];
  conversations: FakeConv[];
  meetings: FakeMeeting[];
}) {
  const convOf = (c: FakeConv) => ({
    id: c.id,
    createdAt: c.createdAt,
    lastMessageAt: c.lastMessageAt,
    messages: [...c.messages]
      .sort((a, b) => +b - +a)
      .slice(0, 1)
      .map((createdAt) => ({ createdAt })),
  });
  const filterIds = <T extends { id: string }>(
    rows: T[],
    where?: { id?: { in?: string[] } },
  ) =>
    where?.id?.in ? rows.filter((r) => where.id!.in!.includes(r.id)) : rows;
  const client = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    $queryRaw: async () => [],
    lead: {
      findMany: async ({ where }: { where?: { id?: { in?: string[] } } }) =>
        filterIds(data.leads, where).map((l) => ({
          id: l.id,
          createdAt: l.createdAt,
          updatedAt: l.updatedAt,
          conversation: data.conversations.find(
            (c) => c.id === l.conversationId,
          )
            ? convOf(data.conversations.find((c) => c.id === l.conversationId)!)
            : null,
          meetings: data.meetings.filter((m) => m.leadId === l.id),
        })),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        data.leads = data.leads.filter((l) => !where.id.in.includes(l.id));
        data.meetings = data.meetings.filter((m) =>
          data.leads.some((l) => l.id === m.leadId),
        );
      },
    },
    conversation: {
      findMany: async ({ where }: { where?: { id?: { in?: string[] } } }) =>
        filterIds(data.conversations, where).map((c) => ({
          ...convOf(c),
          _count: { messages: c.messages.length },
          leads: data.leads
            .filter((l) => l.conversationId === c.id)
            .map((l) => ({ id: l.id })),
          meetings: data.meetings
            .filter((m) => m.conversationId === c.id)
            .map((m) => ({ leadId: m.leadId })),
        })),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        data.conversations = data.conversations.filter(
          (c) => !where.id.in.includes(c.id),
        );
      },
    },
  };
  return { client: client as unknown as PrismaClient, data };
}

const lead = (
  id: string,
  d: Date,
  conversationId: string | null = null,
): FakeLead => ({
  id,
  createdAt: d,
  updatedAt: d,
  conversationId,
});
const conv = (id: string, d: Date, messages: Date[] = [d]): FakeConv => ({
  id,
  createdAt: d,
  lastMessageAt: d,
  messages,
});

describe('RetentionService', () => {
  const run = (
    fake: ReturnType<typeof fakePrisma>,
    apply: boolean,
    batchSize = 2,
  ) =>
    new RetentionService(fake.client, batchSize).run({
      apply,
      months: 24,
      now: NOW,
    });

  it('dry run reports counts and writes nothing', async () => {
    const fake = fakePrisma({
      leads: [lead('l-old', OLD, 'c-old'), lead('l-new', RECENT)],
      conversations: [conv('c-old', OLD), conv('c-orphan', OLD, [OLD, OLD])],
      meetings: [
        { leadId: 'l-old', conversationId: null, start: OLD, createdAt: OLD },
      ],
    });
    const report = await run(fake, false);
    expect(report.leads).toMatchObject({
      count: 1,
      related: 1,
      ids: ['l-old'],
    });
    expect(report.conversations).toMatchObject({ count: 2, related: 3 });
    expect(fake.data.leads).toHaveLength(2);
    expect(fake.data.conversations).toHaveLength(2);
  });

  it('apply deletes old leads (soft-deleted too) and unreferenced old conversations', async () => {
    const fake = fakePrisma({
      leads: [
        { ...lead('l-soft', OLD, 'c-soft'), deletedAt: OLD },
        lead('l-keep', RECENT, 'c-shared'),
        lead('l-shared-old', OLD, 'c-shared'),
        lead('l-3', OLD),
      ],
      conversations: [
        conv('c-soft', OLD),
        conv('c-shared', OLD),
        conv('c-recent', RECENT),
      ],
      meetings: [],
    });
    const report = await run(fake, true);
    expect(report.leads.count).toBe(3);
    expect(report.conversations.ids).toEqual(['c-soft']);
    expect(fake.data.leads.map((l) => l.id)).toEqual(['l-keep']);
    expect(fake.data.conversations.map((c) => c.id).sort()).toEqual([
      'c-recent',
      'c-shared',
    ]);
  });

  it('keeps a lead whose conversation had a recent message', async () => {
    const fake = fakePrisma({
      leads: [lead('l1', OLD, 'c1')],
      conversations: [conv('c1', OLD, [OLD, RECENT])],
      meetings: [],
    });
    const report = await run(fake, true);
    expect(report.leads.count).toBe(0);
    expect(fake.data.leads).toHaveLength(1);
    expect(fake.data.conversations).toHaveLength(1);
  });

  it('re-evaluates inside the transaction (lead updated after the scan)', async () => {
    const fake = fakePrisma({
      leads: [lead('l1', OLD), lead('l2', OLD)],
      conversations: [],
      meetings: [],
    });
    const originalFind = fake.client.lead.findMany.bind(fake.client.lead);
    let calls = 0;
    (fake.client.lead as unknown as { findMany: unknown }).findMany = async (
      args: never,
    ) => {
      calls += 1;
      // Second call is the in-transaction re-read: l1 was touched meanwhile.
      if (calls === 2) fake.data.leads[0]!.updatedAt = RECENT;
      return originalFind(args);
    };
    const report = await run(fake, true);
    expect(report.leads.count).toBe(1);
    expect(report.skipped.leads).toBe(1);
    expect(fake.data.leads.map((l) => l.id)).toEqual(['l1']);
  });

  it('caps reported ids at 20', async () => {
    const leads = Array.from({ length: 25 }, (_, i) => lead(`l${i}`, OLD));
    const report = await run(
      fakePrisma({ leads, conversations: [], meetings: [] }),
      false,
    );
    expect(report.leads.count).toBe(25);
    expect(report.leads.ids).toHaveLength(20);
  });
});

describe('formatReport', () => {
  it('prints counts, dates and ids only', async () => {
    const fake = fakePrisma({
      leads: [lead('l-old', OLD)],
      conversations: [],
      meetings: [],
    });
    const report = await new RetentionService(fake.client).run({
      apply: false,
      months: 24,
      now: NOW,
    });
    const text = formatReport(report);
    expect(text).toContain('DRY RUN');
    expect(text).toContain('Leads: to delete 1');
    expect(text).toContain('l-old');
    expect(text).toContain('--apply');
  });
});
