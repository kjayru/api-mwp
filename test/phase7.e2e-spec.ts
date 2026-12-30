import Anthropic from '@anthropic-ai/sdk';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  AssistantBudgetService,
  worstCaseMicroUsd,
} from '../src/modules/assistant/assistant-budget.service.js';
import { MODEL_CLIENT } from '../src/modules/assistant/model-client.js';
import {
  CALENDAR_PROVIDER,
  type CalendarProvider,
} from '../src/modules/calendar/calendar-provider.js';
import { MeetingsService } from '../src/modules/calendar/meetings.service.js';
import {
  formatLocalDateTime,
  parseLocalDateTime,
  zonedParts,
  zonedTimeToUtc,
} from '../src/modules/calendar/time-zones.js';
import { ChatLeadsService } from '../src/modules/leads/chat-leads.service.js';
import { DailyCountersService } from '../src/modules/limits/daily-counters.service.js';
import {
  DailyLimitError,
  DailyLimitsService,
} from '../src/modules/limits/daily-limits.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { accessToken, bearer, ensureTestUsers } from './utils/auth.js';
import { FakeModelClient } from './utils/fake-model-client.js';
import {
  createTestApp,
  resetThrottler,
  truncateAll,
} from './utils/test-app.js';

interface SseEvent {
  event: string;
  data: any;
}

function parseSse(body: string): SseEvent[] {
  return body
    .split('\n\n')
    .filter((block) => block.trim() && !block.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      return {
        event: lines.find((l) => l.startsWith('event: '))!.slice(7),
        data: JSON.parse(lines.find((l) => l.startsWith('data: '))!.slice(6)),
      };
    });
}

const week = [{ start: '08:00', end: '19:00' }];
const SETTINGS = {
  contactEmail: 'hola@miwebprofesional.com',
  notificationEmail: null,
  whatsapp: null,
  socialLinks: {},
  businessHours: {
    mon: week,
    tue: week,
    wed: week,
    thu: week,
    fri: week,
    sat: week,
    sun: [],
  },
  timezone: 'America/Lima',
  meetingDurationMinutes: 30,
  legalName: null,
  taxId: null,
};

const FORM = {
  name: 'Ana Torres',
  email: 'ana@example.com',
  message: 'Queremos una plataforma de citas para tres sedes.',
  locale: 'es',
  consent: true,
};

/** Calendar fake: Google only exists in these tests as this object. */
const calendar = {
  configured: false,
  busyIntervals: vi.fn(async () => []),
  createEvent: vi.fn(),
};

/** A Monday-Saturday, at least three days ahead, 10:00 in Lima. */
function meetingLocal(): string {
  let day = new Date(Date.now() + 3 * 86_400_000);
  if (zonedParts(day, 'America/Lima').weekday === 0) {
    day = new Date(day.getTime() + 86_400_000);
  }
  return `${formatLocalDateTime(day, 'America/Lima').slice(0, 10)}T10:00`;
}

const meetingStart = () =>
  zonedTimeToUtc(parseLocalDateTime(meetingLocal())!, 'America/Lima')!;

describe('Phase 7 (e2e): daily limits, assistant budget and permanent erase', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let editor: { Authorization: string };
  let admin: { Authorization: string };
  let counters: DailyCountersService;
  let limits: DailyLimitsService;
  const model = new FakeModelClient();
  const http = () => request(app.getHttpServer());
  let visitorSeq = 0;

  const chat = (ip: string, body: Record<string, unknown> = {}) =>
    http()
      .post('/api/v1/assistant/chat')
      .set('X-Forwarded-For', ip)
      .send({
        visitorId: `visitor-${String(++visitorSeq).padStart(10, '0')}`,
        locale: 'es',
        message: 'Hola',
        ...body,
      })
      .buffer(true)
      .parse((res, done) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => done(null, text));
      });

  const leadScript = (email: string) => [
    {
      toolUses: [
        {
          id: 'tu_lead',
          name: 'crear_lead',
          input: {
            nombre: 'Ana Torres',
            email,
            interes: 'SaaS',
            resumen: 'Quiere una plataforma.',
          },
        },
      ],
    },
    { text: ['Listo.'] },
  ];

  const meetingScript = (email: string) => [
    {
      toolUses: [
        {
          id: 'tu_meet',
          name: 'agendar_reunion',
          input: {
            nombre: 'Ana Torres',
            email,
            fecha_hora_preferida: meetingLocal(),
            zona_horaria: 'America/Lima',
            motivo: 'Plataforma SaaS',
          },
        },
      ],
    },
    { text: ['Hecho.'] },
  ];

  /** Last tool_result sent back to the model, parsed. */
  const lastToolResult = () => {
    const last = model.requests.at(-1)!.messages.at(-1) as any;
    return JSON.parse(last.content[0].content);
  };

  const counter = async (scope: string, key = 'all') => {
    const day = await counters.today();
    return counters.used({ day, scope, key });
  };

  beforeAll(async () => {
    app = await createTestApp([], (builder) =>
      builder
        .overrideProvider(MODEL_CLIENT)
        .useValue(model)
        .overrideProvider(CALENDAR_PROVIDER)
        .useValue(calendar as unknown as CalendarProvider),
    );
    prisma = app.get(PrismaService);
    counters = app.get(DailyCountersService);
    limits = app.get(DailyLimitsService);
    editor = bearer(accessToken(app, 'EDITOR'));
    admin = bearer(accessToken(app, 'ADMIN'));
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    await ensureTestUsers(prisma);
    resetThrottler(app);
    model.reset();
    calendar.configured = false;
    calendar.createEvent.mockReset();
    await prisma.siteSettings.create({ data: { id: 'default', ...SETTINGS } });
  });

  afterAll(async () => {
    await truncateAll(prisma);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Real concurrency against Postgres
  // ---------------------------------------------------------------------------

  describe('atomic reservations under real concurrency', () => {
    it('10 parallel reservations against a cap of 2: exactly 2 succeed', async () => {
      const day = await counters.today();
      const ref = { day, scope: 'leads_ip', key: 'k' };
      const results = await Promise.all(
        Array.from({ length: 10 }, () => counters.reserve(ref, 1, 2)),
      );
      expect(results.filter(Boolean)).toHaveLength(2);
      expect(await counters.used(ref)).toBe(2);
    });

    it('weighted reservations (the budget): 10 x 400 000 against 1 000 000 admit exactly 2', async () => {
      const day = await counters.today();
      const ref = { day, scope: 'assistant_budget', key: 'all' };
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          counters.reserve(ref, 400_000, 1_000_000),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(2);
      expect(await counters.used(ref)).toBe(800_000);
    });

    it('a reservation larger than the cap is refused even on a missing counter', async () => {
      const day = await counters.today();
      expect(await counters.reserve({ day, scope: 's', key: 'k' }, 5, 4)).toBe(
        false,
      );
      expect(await counters.used({ day, scope: 's', key: 'k' })).toBe(0);
    });

    it('release and adjust never go below zero', async () => {
      const day = await counters.today();
      const ref = { day, scope: 's', key: 'k' };
      await counters.reserve(ref, 3, 10);
      await counters.release(ref, 10);
      expect(await counters.used(ref)).toBe(0);
      await counters.adjust(ref, -5);
      expect(await counters.used(ref)).toBe(0);
      await counters.adjust(ref, 7);
      expect(await counters.used(ref)).toBe(7);
    });

    it('10 parallel new chat leads from one IP: exactly 5 are created, 5 refused', async () => {
      const chatLeads = app.get(ChatLeadsService);
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) {
        const conversation = await prisma.conversation.create({
          data: { visitorId: `v-${i}`, locale: 'ES' },
        });
        ids.push(conversation.id);
      }
      const ipKey = limits.ipKey('203.0.113.50');
      const results = await Promise.allSettled(
        ids.map((id, i) =>
          chatLeads.upsert(
            id,
            'ES',
            { name: 'Ana', email: `ana${i}@example.com` },
            {},
            ipKey,
          ),
        ),
      );
      const refused = results.filter(
        (r) => r.status === 'rejected' && r.reason instanceof DailyLimitError,
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
      expect(refused).toHaveLength(5);
      expect(await prisma.lead.count()).toBe(5);
      expect(await counter('leads_ip', ipKey)).toBe(5);
    });

    it('10 parallel new meetings from one IP (cap 2) and 12 from 12 IPs (total cap 10)', async () => {
      const meetings = app.get(MeetingsService);
      const seed = async (n: number) => {
        const rows: { conversationId: string; leadId: string }[] = [];
        for (let i = 0; i < n; i++) {
          const conversation = await prisma.conversation.create({
            data: { visitorId: `v-${i}`, locale: 'ES' },
          });
          const lead = await prisma.lead.create({
            data: {
              source: 'CHAT_IA',
              name: 'Ana',
              email: `ana${i}@example.com`,
              conversationId: conversation.id,
            },
          });
          rows.push({ conversationId: conversation.id, leadId: lead.id });
        }
        return rows;
      };
      const schedule = (
        row: { conversationId: string; leadId: string },
        ip: string,
      ) =>
        meetings.schedule({
          ...row,
          name: 'Ana',
          email: 'ana@example.com',
          start: meetingStart(),
          visitorTimeZone: 'America/Lima',
          reason: 'SaaS',
          ipKey: limits.ipKey(ip),
        });

      const sameIp = await seed(10);
      const first = await Promise.all(
        sameIp.map((row) => schedule(row, '203.0.113.60')),
      );
      expect(first.filter((o) => o.status === 'REQUESTED')).toHaveLength(2);
      expect(first.filter((o) => o.status === 'DAILY_LIMIT')).toHaveLength(8);
      expect(await prisma.meeting.count()).toBe(2);
      expect(await counter('meetings_ip', limits.ipKey('203.0.113.60'))).toBe(
        2,
      );
      expect(await counter('meetings_total')).toBe(2);

      // 12 other IPs: only 8 total slots are left (cap 10); the IP counters of
      // the refused ones are rolled back with their transaction.
      const others = await seed(12);
      const second = await Promise.all(
        others.map((row, i) => schedule(row, `198.51.100.${i + 1}`)),
      );
      expect(second.filter((o) => o.status === 'REQUESTED')).toHaveLength(8);
      expect(
        second.filter(
          (o) => o.status === 'DAILY_LIMIT' && o.scope === 'meetings_total',
        ),
      ).toHaveLength(4);
      expect(await counter('meetings_total')).toBe(10);
      const ipRows = await prisma.dailyCounter.findMany({
        where: { scope: 'meetings_ip' },
      });
      expect(ipRows.reduce((sum, row) => sum + row.count, 0)).toBe(10);
    });
  });

  // ---------------------------------------------------------------------------
  // Day boundaries (SiteSettings.timezone)
  // ---------------------------------------------------------------------------

  describe('calendar day in SiteSettings.timezone', () => {
    it('rolls over at local midnight of America/Lima (05:00 UTC)', async () => {
      const beforeMidnight = new Date('2026-11-30T04:59:59Z');
      const afterMidnight = new Date('2026-11-30T05:00:00Z');
      expect(await counters.today(beforeMidnight)).toBe('2026-11-29');
      expect(await counters.today(afterMidnight)).toBe('2026-11-30');

      const day1 = await counters.today(beforeMidnight);
      const day2 = await counters.today(afterMidnight);
      const ref = (day: string) => ({ day, scope: 'meetings_ip', key: 'k' });
      expect(await counters.reserve(ref(day1), 1, 2)).toBe(true);
      expect(await counters.reserve(ref(day1), 1, 2)).toBe(true);
      expect(await counters.reserve(ref(day1), 1, 2)).toBe(false);
      // The next local day starts from zero.
      expect(await counters.reserve(ref(day2), 1, 2)).toBe(true);
      expect(await counters.used(ref(day2))).toBe(1);
    });

    it('follows a changed timezone and falls back to America/Lima when it is invalid', async () => {
      const instant = new Date('2026-11-30T04:59:59Z');
      await prisma.siteSettings.update({
        where: { id: 'default' },
        data: { timezone: 'Asia/Tokyo' },
      });
      expect(await counters.today(instant)).toBe('2026-11-30');
      await prisma.siteSettings.update({
        where: { id: 'default' },
        data: { timezone: 'Not/AZone' },
      });
      expect(await counters.today(instant)).toBe('2026-11-29');
    });

    it('a booked quota is per local day: yesterday does not block today', async () => {
      const ipKey = limits.ipKey('203.0.113.70');
      const yesterday = await counters.today(new Date(Date.now() - 86_400_000));
      await prisma.dailyCounter.create({
        data: {
          day: new Date(`${yesterday}T00:00:00Z`),
          scope: 'meetings_ip',
          key: ipKey,
          count: 2,
        },
      });
      const result = await limits.reserveMeeting(ipKey);
      expect(result.ok).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Leads per IP per day: form and chat together, IPv6 /64
  // ---------------------------------------------------------------------------

  describe('new leads per IP per day (form and chat together)', () => {
    const form = (ip: string, body: object = {}) =>
      http()
        .post('/api/v1/leads')
        .set('X-Forwarded-For', ip)
        .send({ ...FORM, ...body });

    it('allows 5 new leads per IP between the form and the chat, then 429 daily_limit', async () => {
      const ip = '203.0.113.80';
      for (let i = 0; i < 3; i++) {
        model.script(...leadScript(`chat${i}@example.com`));
        const events = parseSse((await chat(ip).expect(200)).body);
        expect(events.find((e) => e.event === 'lead')?.data).toEqual({
          created: true,
        });
      }
      await form(ip, { email: 'f1@example.com' }).expect(201);
      await form(ip, { email: 'f2@example.com' }).expect(201);

      const refused = await form(ip, { email: 'f3@example.com' }).expect(429);
      expect(refused.body).toMatchObject({
        statusCode: 429,
        error: 'Too Many Requests',
        details: { reason: 'daily_limit' },
        message: expect.stringContaining('límite diario'),
      });
      const english = await form(ip, {
        email: 'f4@example.com',
        locale: 'en',
      }).expect(429);
      expect(english.body.message).toContain('daily message limit');
      expect(await prisma.lead.count()).toBe(5);

      // The chat is refused too, with an error result for the model.
      model.script(...leadScript('chat9@example.com'));
      const events = parseSse((await chat(ip).expect(200)).body);
      expect(events.find((e) => e.event === 'lead')).toBeUndefined();
      const result = lastToolResult();
      expect(result.error).toMatch(/límite diario/);
      expect(result.error).toContain('hola@miwebprofesional.com');
      expect(await prisma.lead.count()).toBe(5);

      // Another IP is not affected.
      await form('203.0.113.81', { email: 'other@example.com' }).expect(201);
    });

    it('updating the lead of a conversation does not consume the cap', async () => {
      const ip = '203.0.113.82';
      const visitorId = 'visitor-update-0001';
      model.script(...leadScript('upd@example.com'));
      const first = parseSse((await chat(ip, { visitorId }).expect(200)).body);
      const conversationId = first[0].data.conversationId;
      for (let i = 0; i < 4; i++) {
        model.script(...leadScript('upd@example.com'));
        const next = parseSse(
          (await chat(ip, { visitorId, conversationId }).expect(200)).body,
        );
        expect(next.find((e) => e.event === 'lead')?.data).toEqual({
          created: false,
        });
      }
      expect(await counter('leads_ip', limits.ipKey(ip))).toBe(1);
    });

    it('honeypot hits and reCAPTCHA-style rejections do not consume the cap, 400s neither', async () => {
      const ip = '203.0.113.83';
      await form(ip, { website: 'http://spam.example' }).expect(201);
      await form(ip, { consent: false }).expect(400);
      expect(await prisma.lead.count()).toBe(0);
      expect(await counter('leads_ip', limits.ipKey(ip))).toBe(0);
      await form(ip).expect(201);
      expect(await counter('leads_ip', limits.ipKey(ip))).toBe(1);
    });

    it('IPv6 addresses of one /64 and IPv4-mapped IPv6 share the quota of their network', async () => {
      // Chat leads from three addresses of the same /64 and one IPv4-mapped.
      const sameNetwork = [
        '2001:db8:aaaa:1::1',
        '2001:db8:aaaa:1:ffff:eeee:dddd:cccc',
        '2001:0db8:aaaa:0001:0:0:0:99',
      ];
      for (const [i, ip] of sameNetwork.entries()) {
        model.script(...leadScript(`v6-${i}@example.com`));
        await chat(ip).expect(200);
      }
      model.script(...leadScript('v4a@example.com'));
      await chat('203.0.113.90').expect(200);
      model.script(...leadScript('v4b@example.com'));
      await chat('::ffff:203.0.113.90').expect(200); // the same key as 203.0.113.90

      expect(
        await counter('leads_ip', limits.ipKey('2001:db8:aaaa:1::1')),
      ).toBe(3);
      expect(await counter('leads_ip', limits.ipKey('203.0.113.90'))).toBe(2);
      expect(
        await prisma.dailyCounter.count({ where: { scope: 'leads_ip' } }),
      ).toBe(2);

      // Two more from the /64 (five in total), then the sixth is refused by the form.
      for (let i = 0; i < 2; i++) {
        model.script(...leadScript(`v6-more-${i}@example.com`));
        await chat(`2001:db8:aaaa:1:${i + 1}::7`).expect(200);
      }
      const refused = await form('2001:db8:aaaa:1:abcd::1', {
        email: 'v6f@example.com',
      }).expect(429);
      expect(refused.body.details.reason).toBe('daily_limit');
      // Another /64 is separate.
      await form('2001:db8:aaaa:2::1', { email: 'v6g@example.com' }).expect(
        201,
      );
    });

    it('the quota is NOT given back when a lead is erased', async () => {
      const ip = '203.0.113.84';
      for (let i = 0; i < 5; i++) {
        await form(ip, { email: `e${i}@example.com` }).expect(201);
      }
      // The hourly limit (5) is also reached: use another throttler key but the
      // same daily key through IPv4-mapped notation.
      resetThrottler(app);
      const lead = await prisma.lead.findFirstOrThrow();
      await http()
        .delete(`/api/v1/admin/leads/${lead.id}/permanent`)
        .set(admin)
        .send({ confirm: lead.email })
        .expect(200);
      expect(await prisma.lead.count()).toBe(4);
      const refused = await form(ip, { email: 'again@example.com' }).expect(
        429,
      );
      expect(refused.body.details.reason).toBe('daily_limit');
    });
  });

  // ---------------------------------------------------------------------------
  // Meetings per day
  // ---------------------------------------------------------------------------

  describe('new meetings per day (agendar_reunion)', () => {
    it('2 per IP: the third is refused with an apology for the model, and the lead is kept', async () => {
      const ip = '203.0.113.100';
      for (let i = 0; i < 2; i++) {
        model.script(...meetingScript(`m${i}@example.com`));
        const events = parseSse((await chat(ip).expect(200)).body);
        expect(events.find((e) => e.event === 'meeting')?.data).toMatchObject({
          status: 'REQUESTED',
        });
      }
      model.script(...meetingScript('m2@example.com'));
      const third = parseSse((await chat(ip).expect(200)).body);

      expect(third.find((e) => e.event === 'meeting')).toBeUndefined();
      expect(third.find((e) => e.event === 'lead')?.data).toEqual({
        created: true,
      });
      const result = lastToolResult();
      expect(result.error).toMatch(/reuniones nuevas/);
      expect(result.error).toContain('hola@miwebprofesional.com');
      expect(result.error).toMatch(/datos de contacto sí quedaron registrados/);
      expect(await prisma.meeting.count()).toBe(2);
      // No lead is lost: three leads exist, within their own cap.
      expect(await prisma.lead.count()).toBe(3);
      expect(await counter('meetings_ip', limits.ipKey(ip))).toBe(2);
      expect(await counter('meetings_total')).toBe(2);

      // Another IP can still book.
      model.script(...meetingScript('m3@example.com'));
      const other = parseSse((await chat('203.0.113.101').expect(200)).body);
      expect(other.find((e) => e.event === 'meeting')).toBeDefined();
    });

    it('the same conversation replacing its REQUESTED meeting does not count again', async () => {
      const ip = '203.0.113.102';
      const visitorId = 'visitor-replace-001';
      model.script(...meetingScript('r@example.com'));
      const first = parseSse((await chat(ip, { visitorId }).expect(200)).body);
      const { conversationId } = first[0].data;
      for (let i = 0; i < 3; i++) {
        model.script(...meetingScript('r@example.com'));
        await chat(ip, { visitorId, conversationId }).expect(200);
      }
      expect(await prisma.meeting.count()).toBe(1);
      expect(await counter('meetings_ip', limits.ipKey(ip))).toBe(1);
      expect(await counter('meetings_total')).toBe(1);
    });

    it('10 in total across IPs: the 11th (another IP) is refused on the total scope', async () => {
      await prisma.dailyCounter.create({
        data: {
          day: new Date(`${await counters.today()}T00:00:00Z`),
          scope: 'meetings_total',
          key: 'all',
          count: 10,
        },
      });
      model.script(...meetingScript('t@example.com'));
      const events = parseSse((await chat('203.0.113.110').expect(200)).body);
      expect(events.find((e) => e.event === 'meeting')).toBeUndefined();
      expect(lastToolResult().error).toMatch(/reuniones nuevas/);
      expect(await prisma.meeting.count()).toBe(0);
      // The refused IP reservation was rolled back.
      expect(await counter('meetings_ip', limits.ipKey('203.0.113.110'))).toBe(
        0,
      );
      expect(await prisma.lead.count()).toBe(1);
    });

    it('with Google: reserves before createEvent, and a Google failure keeps the reservation as REQUESTED', async () => {
      calendar.configured = true;
      calendar.createEvent.mockRejectedValueOnce(new Error('quota'));
      const ip = '203.0.113.120';
      model.script(...meetingScript('g@example.com'));
      const events = parseSse((await chat(ip).expect(200)).body);
      expect(events.find((e) => e.event === 'meeting')?.data).toMatchObject({
        status: 'REQUESTED',
      });
      expect(await counter('meetings_ip', limits.ipKey(ip))).toBe(1);

      calendar.createEvent.mockResolvedValueOnce({
        eventId: 'evt-ok',
        meetLink: 'https://meet.google.com/abc',
        htmlLink: null,
      });
      model.script(...meetingScript('g2@example.com'));
      const booked = parseSse((await chat(ip).expect(200)).body);
      expect(booked.find((e) => e.event === 'meeting')?.data).toMatchObject({
        status: 'BOOKED',
      });
      expect(await counter('meetings_ip', limits.ipKey(ip))).toBe(2);

      // The cap stops the third before Google is asked for anything.
      calendar.createEvent.mockClear();
      model.script(...meetingScript('g3@example.com'));
      await chat(ip).expect(200);
      expect(calendar.createEvent).not.toHaveBeenCalled();
    });

    it('the admin test mode is unaffected by the meeting and lead caps', async () => {
      await prisma.dailyCounter.createMany({
        data: [
          {
            day: new Date(`${await counters.today()}T00:00:00Z`),
            scope: 'meetings_total',
            key: 'all',
            count: 10,
          },
        ],
      });
      model.script({ text: ['Respuesta de prueba'] });
      const res = await http()
        .post('/api/v1/admin/assistant/test')
        .set(editor)
        .send({ locale: 'es', question: 'Hola' })
        .expect(200);
      expect(res.body.answer).toBe('Respuesta de prueba');
    });
  });

  // ---------------------------------------------------------------------------
  // Daily assistant budget
  // ---------------------------------------------------------------------------

  describe('daily assistant budget', () => {
    const setBudgetUsed = async (micro: number) => {
      await prisma.dailyCounter.upsert({
        where: {
          day_scope_key: {
            day: new Date(`${await counters.today()}T00:00:00Z`),
            scope: 'assistant_budget',
            key: 'all',
          },
        },
        create: {
          day: new Date(`${await counters.today()}T00:00:00Z`),
          scope: 'assistant_budget',
          key: 'all',
          count: micro,
        },
        update: { count: micro },
      });
    };

    it('settles the reservation with the real usage (public chat and admin test)', async () => {
      model.script({
        text: ['Hola.'],
        usage: { input_tokens: 1000, output_tokens: 100 },
      });
      await chat('203.0.113.130').expect(200);
      // 1000 x 2 + 100 x 10 micro-USD
      expect(await counter('assistant_budget')).toBe(3000);

      model.script({
        text: ['Prueba'],
        usage: { input_tokens: 500, output_tokens: 50 },
      });
      await http()
        .post('/api/v1/admin/assistant/test')
        .set(editor)
        .send({ locale: 'es', question: 'Hola' })
        .expect(200);
      expect(await counter('assistant_budget')).toBe(3000 + 1500);
    });

    it('reserves the worst case before the request and keeps it when the usage is unknown (API error)', async () => {
      model.script({
        error: new Anthropic.APIError(
          529,
          undefined,
          'Overloaded',
          new Headers(),
        ),
      });
      const events = parseSse((await chat('203.0.113.131').expect(200)).body);
      expect(events.at(-1)?.event).toBe('error');
      const kept = await counter('assistant_budget');
      const worst = worstCaseMicroUsd(model.requests[0] as never)!;
      expect(kept).toBe(worst);
      // Conservative: at least the whole max_tokens at the output price.
      expect(kept).toBeGreaterThanOrEqual(8000 * 10);
      expect(app.get(AssistantBudgetService).capMicro).toBe(3_000_000);
    });

    it('503 daily_budget before the stream opens, storing nothing and never calling the model', async () => {
      await setBudgetUsed(2_990_000);
      model.script({ text: ['no deberia llegar'] });
      const res = await chat('203.0.113.132', { locale: 'en' }).expect(503);
      expect(JSON.parse(res.body)).toMatchObject({
        statusCode: 503,
        details: { reason: 'daily_budget' },
        message: expect.stringContaining('not available'),
      });
      expect(model.requests).toHaveLength(0);
      expect(await prisma.conversation.count()).toBe(0);
      expect(await prisma.message.count()).toBe(0);
    });

    it('admin test answers count against the same budget, and get 503 when it is exhausted', async () => {
      await setBudgetUsed(2_990_000);
      const res = await http()
        .post('/api/v1/admin/assistant/test')
        .set(editor)
        .send({ locale: 'es', question: 'Hola' })
        .expect(503);
      expect(res.body.details.reason).toBe('daily_budget');
      expect(model.requests).toHaveLength(0);
    });

    it('ends mid-turn with the friendly message when a tool round exhausts the budget', async () => {
      // The first answer costs 2.96 USD (1 480 000 input tokens): the next
      // request's worst case no longer fits.
      model.script(
        {
          toolUses: [
            {
              id: 'tu_1',
              name: 'buscar_casos',
              input: { query: 'contadores' },
            },
          ],
          usage: { input_tokens: 1_480_000, output_tokens: 10 },
        },
        { text: ['Esto no se debe pedir'] },
      );
      const events = parseSse((await chat('203.0.113.133').expect(200)).body);

      expect(model.requests).toHaveLength(1);
      const done = events.find((e) => e.event === 'done')!;
      expect(done.data.stopReason).toBe('budget');
      expect(done.data.content).toMatch(/límite diario/);
      expect(await counter('assistant_budget')).toBe(1_480_000 * 2 + 10 * 10);
      // Stored as the answer of the turn.
      const stored = await prisma.message.findFirstOrThrow({
        where: { role: 'ASSISTANT' },
      });
      expect(stored.stopReason).toBe('budget');
    });

    it('every model of the settings is priced: choosing Opus keeps the assistant working', async () => {
      await http()
        .put('/api/v1/admin/assistant/settings')
        .set(editor)
        .send({
          model: 'claude-opus-5-5',
          effort: 'low',
          instructions: 'Eres el asistente del estudio.',
          enabledTools: ['buscar_casos'],
          maxMessagesPerSession: 20,
        })
        .expect(200);
      model.script({ text: ['Hola'] });
      await chat('203.0.113.134').expect(200);
      expect(model.requests).toHaveLength(1);
      const [row] = await prisma.$queryRaw<{ count: number }[]>`
        SELECT count FROM daily_counters WHERE scope = 'assistant_budget'
        ORDER BY day DESC LIMIT 1`;
      expect(row.count).toBeGreaterThan(0);
    });

    it('10 parallel worst-case reservations never exceed the cap', async () => {
      const budget = app.get(AssistantBudgetService);
      const request = {
        model: 'claude-sonnet-5-5',
        max_tokens: 8000,
        system: [{ type: 'text', text: 'x'.repeat(2000) }],
        messages: [{ role: 'user', content: 'hola' }],
      } as never;
      const worst = worstCaseMicroUsd(request)!;
      // Leave room for exactly 3 reservations.
      await setBudgetUsed(budget.capMicro - worst * 3);
      const results = await Promise.all(
        Array.from({ length: 10 }, () => budget.reserve(request)),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(3);
      expect(await counter('assistant_budget')).toBe(budget.capMicro);
    });
  });

  // ---------------------------------------------------------------------------
  // Per-minute throttlers use the normalised IP
  // ---------------------------------------------------------------------------

  describe('throttlers share the IPv6 /64 key', () => {
    it('POST /leads (5 per hour): five addresses of one /64 exhaust it, a neighbour /64 does not', async () => {
      for (let i = 0; i < 5; i++) {
        await http()
          .post('/api/v1/leads')
          .set('X-Forwarded-For', `2001:db8:cccc:1:${i}::1`)
          .send({ ...FORM, email: `t${i}@example.com`, consent: false })
          .expect(400);
      }
      const limited = await http()
        .post('/api/v1/leads')
        .set('X-Forwarded-For', '2001:db8:cccc:1:9999::1')
        .send({ ...FORM, consent: false })
        .expect(429);
      expect(limited.body.details.reason).toBe('rate_limit');
      await http()
        .post('/api/v1/leads')
        .set('X-Forwarded-For', '2001:db8:cccc:2::1')
        .send({ ...FORM, consent: false })
        .expect(400);
    });

    it('POST /auth/login (5 per minute): IPv4-mapped IPv6 and IPv4 are the same client', async () => {
      const attempt = (ip: string) =>
        http()
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', ip)
          .send({ email: 'nobody@example.com', password: 'wrong-password' });
      for (let i = 0; i < 3; i++) await attempt('203.0.113.140').expect(401);
      for (let i = 0; i < 2; i++)
        await attempt('::ffff:203.0.113.140').expect(401);
      await attempt('203.0.113.140').expect(429);
    });

    it('the chat (10 per minute per IP) uses the same normalisation', async () => {
      // Chat: 10 per minute per IP; the 11th message of one /64 is a 429.
      for (let i = 0; i < 10; i++) {
        model.script({ text: ['ok'] });
        await chat(`2001:db8:dddd:1:${i}::1`).expect(200);
      }
      model.script({ text: ['ok'] });
      const limited = await chat('2001:db8:dddd:1:ffff::1').expect(429);
      expect(JSON.parse(limited.body).details.reason).toBe('rate_limit');
    });
  });

  // ---------------------------------------------------------------------------
  // Permanent erase and the list of deleted leads
  // ---------------------------------------------------------------------------

  describe('throttler of POST /track', () => {
    it('counts the views of one /64 together: 60 per minute, the rest answer 204 uncounted', async () => {
      const BROWSER =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36';
      for (let i = 0; i < 63; i++) {
        await http()
          .post('/api/v1/track')
          .set('X-Forwarded-For', `2001:db8:eeee:1:${i + 1}::5`)
          .set('User-Agent', BROWSER)
          .send({ path: '/es', locale: 'es' })
          .expect(204);
      }
      const rows = await prisma.pageView.findMany();
      expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(60);
    });
  });

  describe('DELETE /admin/leads/:id/permanent and deleted=true', () => {
    async function seedShared() {
      const conversation = await prisma.conversation.create({
        data: { visitorId: 'v-shared', locale: 'ES', hasLead: true },
      });
      await prisma.message.createMany({
        data: [
          { conversationId: conversation.id, role: 'USER', content: 'Hola' },
          {
            conversationId: conversation.id,
            role: 'ASSISTANT',
            content: 'Buenas',
          },
          {
            conversationId: conversation.id,
            role: 'USER',
            content: 'Quiero un SaaS',
          },
        ],
      });
      const leadA = await prisma.lead.create({
        data: {
          source: 'CHAT_IA',
          name: 'Ana',
          email: 'Ana@Example.com',
          conversationId: conversation.id,
        },
      });
      const leadB = await prisma.lead.create({
        data: {
          source: 'CHAT_IA',
          name: 'Beto',
          email: 'beto@example.com',
          conversationId: conversation.id,
        },
      });
      const start = new Date(Date.now() + 5 * 86_400_000);
      const end = new Date(start.getTime() + 1_800_000);
      await prisma.meeting.createMany({
        data: [
          {
            leadId: leadA.id,
            conversationId: conversation.id,
            googleEventId: 'evt-a1',
            start,
            end,
            timezone: 'America/Lima',
            status: 'BOOKED',
          },
          {
            leadId: leadA.id,
            conversationId: conversation.id,
            start,
            end,
            timezone: 'America/Lima',
            status: 'REQUESTED',
          },
        ],
      });
      return { conversation, leadA, leadB };
    }

    const erase = (id: string, confirm: unknown, headers = admin) =>
      http()
        .delete(`/api/v1/admin/leads/${id}/permanent`)
        .set(headers)
        .send({ confirm });

    it('requires ADMIN: 401 without token, 403 for EDITOR, and deletes nothing', async () => {
      const { leadA } = await seedShared();
      await http()
        .delete(`/api/v1/admin/leads/${leadA.id}/permanent`)
        .send({ confirm: leadA.email })
        .expect(401);
      const res = await erase(leadA.id, leadA.email, editor).expect(403);
      expect(res.body.statusCode).toBe(403);
      expect(await prisma.lead.count()).toBe(2);
    });

    it('400 confirm_mismatch, 400 validation when confirm is missing, 404 for an unknown lead', async () => {
      const { leadA } = await seedShared();
      const mismatch = await erase(leadA.id, 'other@example.com').expect(400);
      expect(mismatch.body).toMatchObject({
        statusCode: 400,
        details: { reason: 'confirm_mismatch' },
      });
      await erase(leadA.id, '').expect(400);
      await http()
        .delete(`/api/v1/admin/leads/${leadA.id}/permanent`)
        .set(admin)
        .send({})
        .expect(400);
      await http()
        .delete(`/api/v1/admin/leads/${leadA.id}/permanent`)
        .set(admin)
        .send({ confirm: leadA.email, extra: 1 })
        .expect(400);
      await erase('cmunknownlead000000000001', 'a@b.co').expect(404);
      expect(await prisma.lead.count()).toBe(2);
      expect(await prisma.meeting.count()).toBe(2);
    });

    it('keeps a conversation shared with another lead, then erases it with the last one', async () => {
      const { conversation, leadA, leadB } = await seedShared();

      // Case-insensitive match; leadA has 2 meetings (1 Google event).
      const first = await erase(leadA.id, '  ANA@example.COM ').expect(200);
      expect(first.body).toEqual({
        leads: 1,
        meetings: 2,
        conversations: 0,
        messages: 0,
        calendarEventIds: ['evt-a1'],
      });
      expect(
        await prisma.lead.findUnique({ where: { id: leadA.id } }),
      ).toBeNull();
      expect(await prisma.meeting.count()).toBe(0);
      expect(await prisma.conversation.count()).toBe(1);
      expect(await prisma.message.count()).toBe(3);
      // The other lead is still active, so the flag stays.
      expect(
        (
          await prisma.conversation.findUniqueOrThrow({
            where: { id: conversation.id },
          })
        ).hasLead,
      ).toBe(true);

      const second = await erase(leadB.id, 'beto@example.com').expect(200);
      expect(second.body).toEqual({
        leads: 1,
        meetings: 0,
        conversations: 1,
        messages: 3,
        calendarEventIds: [],
      });
      expect(await prisma.conversation.count()).toBe(0);
      expect(await prisma.message.count()).toBe(0);
      await erase(leadB.id, 'beto@example.com').expect(404);
    });

    it('keeps the conversation when a meeting of ANOTHER lead references it, and a soft-deleted lead still protects it', async () => {
      const { conversation, leadA, leadB } = await seedShared();
      // leadB is soft-deleted; leadA (with meetings) is erased: conversation stays for leadB.
      await http()
        .delete(`/api/v1/admin/leads/${leadB.id}`)
        .set(admin)
        .expect(204);
      const kept = await erase(leadA.id, leadA.email).expect(200);
      expect(kept.body).toMatchObject({
        leads: 1,
        conversations: 0,
        messages: 0,
      });
      expect(
        (
          await prisma.conversation.findUniqueOrThrow({
            where: { id: conversation.id },
          })
        ).hasLead,
      ).toBe(false);

      // A third lead (no conversation of its own) has a meeting inside it.
      const other = await prisma.lead.create({
        data: { source: 'FORM', name: 'Cata', email: 'cata@example.com' },
      });
      await prisma.meeting.create({
        data: {
          leadId: other.id,
          conversationId: conversation.id,
          start: new Date(Date.now() + 86_400_000),
          end: new Date(Date.now() + 90_000_000),
          timezone: 'America/Lima',
        },
      });
      const erased = await erase(leadB.id, leadB.email).expect(200);
      // The meeting of another lead still references the conversation: it stays.
      expect(erased.body).toMatchObject({ conversations: 0, messages: 0 });
      expect(await prisma.conversation.count()).toBe(1);
      expect(await prisma.meeting.count()).toBe(1);
    });

    it('works on soft-deleted and on form leads (no conversation), logging only ids and counts', async () => {
      const log = vi.spyOn(Logger.prototype, 'log');
      const lead = await prisma.lead.create({
        data: {
          source: 'FORM',
          name: 'Dora',
          email: 'dora@example.com',
          deletedAt: new Date(),
        },
      });
      const res = await erase(lead.id, 'DORA@example.com').expect(200);
      expect(res.body).toEqual({
        leads: 1,
        meetings: 0,
        conversations: 0,
        messages: 0,
        calendarEventIds: [],
      });
      expect(await prisma.lead.count()).toBe(0);
      const lines = log.mock.calls.map((call) => String(call[0]));
      const erased = lines.filter((line) =>
        line.includes('permanently erased'),
      );
      expect(erased).toHaveLength(1);
      expect(erased[0]).toContain(lead.id);
      expect(erased[0]).toContain('meetings=0');
      expect(lines.join(' ')).not.toMatch(/dora|example.com/i);
      log.mockRestore();
    });

    it('two parallel erases of the same lead: one 200, one 404', async () => {
      const { leadB } = await seedShared();
      const results = await Promise.all([
        erase(leadB.id, leadB.email),
        erase(leadB.id, leadB.email),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    });

    it('the soft delete DELETE /admin/leads/:id keeps working (204) and the lead stays in the table', async () => {
      const { leadA } = await seedShared();
      await http()
        .delete(`/api/v1/admin/leads/${leadA.id}`)
        .set(admin)
        .expect(204);
      const row = await prisma.lead.findUniqueOrThrow({
        where: { id: leadA.id },
      });
      expect(row.deletedAt).not.toBeNull();
      await http()
        .get(`/api/v1/admin/leads/${leadA.id}`)
        .set(admin)
        .expect(404);
    });

    it('GET /admin/leads?deleted=true lists only soft-deleted leads (ADMIN only)', async () => {
      const { leadA, leadB } = await seedShared();
      await http()
        .delete(`/api/v1/admin/leads/${leadA.id}`)
        .set(admin)
        .expect(204);

      const deleted = await http()
        .get('/api/v1/admin/leads?deleted=true')
        .set(admin)
        .expect(200);
      expect(deleted.body.data.map((l: { id: string }) => l.id)).toEqual([
        leadA.id,
      ]);
      expect(deleted.body.data[0].deletedAt).toEqual(expect.any(String));
      expect(deleted.body.meta.total).toBe(1);
      expect(deleted.body.meta.countsByStatus.NEW).toBe(1);

      const active = await http()
        .get('/api/v1/admin/leads')
        .set(admin)
        .expect(200);
      expect(active.body.data.map((l: { id: string }) => l.id)).toEqual([
        leadB.id,
      ]);
      expect(active.body.data[0].deletedAt).toBeNull();
      const explicit = await http()
        .get('/api/v1/admin/leads?deleted=false')
        .set(editor)
        .expect(200);
      expect(explicit.body.meta.total).toBe(1);

      const forbidden = await http()
        .get('/api/v1/admin/leads?deleted=true')
        .set(editor)
        .expect(403);
      expect(forbidden.body.statusCode).toBe(403);
      await http()
        .get('/api/v1/admin/leads?deleted=maybe')
        .set(admin)
        .expect(400);
    });

    it('GET /admin/leads/:id?deleted=true shows a soft-deleted lead to ADMIN only', async () => {
      const { leadA, leadB } = await seedShared();
      await http()
        .delete(`/api/v1/admin/leads/${leadA.id}`)
        .set(admin)
        .expect(204);

      const detail = await http()
        .get(`/api/v1/admin/leads/${leadA.id}?deleted=true`)
        .set(admin)
        .expect(200);
      expect(detail.body).toMatchObject({
        id: leadA.id,
        email: 'Ana@Example.com',
      });
      expect(detail.body.meetings).toHaveLength(2);
      expect(detail.body.conversation.messages).toHaveLength(3);

      await http()
        .get(`/api/v1/admin/leads/${leadA.id}?deleted=true`)
        .set(editor)
        .expect(403);
      await http()
        .get(`/api/v1/admin/leads/${leadA.id}`)
        .set(admin)
        .expect(404);
      // An active lead is not "deleted".
      await http()
        .get(`/api/v1/admin/leads/${leadB.id}?deleted=true`)
        .set(admin)
        .expect(404);
      await http()
        .get(`/api/v1/admin/leads/${leadB.id}`)
        .set(editor)
        .expect(200);
    });
  });
});
