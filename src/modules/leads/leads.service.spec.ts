import {
  BadRequestException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { AppValidationPipe } from '../../common/validation/app-validation.pipe.js';
import type { DailyLimitsService } from '../limits/daily-limits.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { RecaptchaService } from './recaptcha.service.js';
import { ContactFormDto } from './dto/contact-form.dto.js';
import {
  formMessage,
  isHoneypotFilled,
  LeadsService,
} from './leads.service.js';

const pipe = new AppValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const validate = (body: unknown) =>
  pipe.transform(body, {
    type: 'body',
    metatype: ContactFormDto,
  }) as Promise<ContactFormDto>;

const valid = {
  name: '  Ana Torres ',
  email: ' Ana@Example.COM ',
  phone: '+51 987 654 321',
  company: 'Clínica Sur',
  interest: 'SAAS',
  message: 'Queremos una plataforma de citas para tres sedes.',
  locale: 'es',
  consent: true,
  website: '',
};

describe('ContactFormDto (POST /leads validation)', () => {
  it('trims, lowercases the email and drops blank optional fields', async () => {
    const dto = await validate({ ...valid, company: '   ', phone: '' });
    expect(dto.name).toBe('Ana Torres');
    expect(dto.email).toBe('ana@example.com');
    expect(dto.company).toBeUndefined();
    expect(dto.phone).toBeUndefined();
  });

  it('requires consent: true and reports the failed fields in details.fields', async () => {
    const error = await validate({
      ...valid,
      consent: false,
      email: 'nope',
      phone: 'call me',
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    const body = (error as BadRequestException).getResponse() as {
      message: string[];
      details: { fields: string[] };
    };
    expect(body.details.fields.sort()).toEqual(['consent', 'email', 'phone']);
    expect(body.message).toEqual(
      expect.arrayContaining([
        'consent debe ser true (aceptación de la política de privacidad)',
        'email debe ser un email válido',
      ]),
    );
  });

  it('rejects unknown interests, short messages and unknown properties', async () => {
    const error = (await validate({
      ...valid,
      interest: 'CRYPTO',
      message: 'corto',
      extra: 1,
    }).catch((e: unknown) => e)) as BadRequestException;
    const body = error.getResponse() as { details: { fields: string[] } };
    expect(body.details.fields.sort()).toEqual([
      'extra',
      'interest',
      'message',
    ]);
  });

  it('accepts any honeypot value (never a 400)', async () => {
    await expect(
      validate({ ...valid, website: { x: 1 } }),
    ).resolves.toBeDefined();
  });
});

describe('LeadsService', () => {
  const prisma = {
    lead: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
      update: vi.fn(),
    },
    meeting: { findMany: vi.fn() },
    conversation: { update: vi.fn() },
    $transaction: vi.fn(),
  };
  const notifications = { notifyNewLead: vi.fn(async () => undefined) };
  const recaptcha = { verify: vi.fn(async () => undefined) };
  const limits = {
    ipKey: vi.fn(() => 'ip-key'),
    today: vi.fn(async () => '2026-11-29'),
    reserveLead: vi.fn(async () => true),
  };
  const service = new LeadsService(
    prisma as unknown as PrismaService,
    notifications as unknown as NotificationsService,
    recaptcha as unknown as RecaptchaService,
    limits as unknown as DailyLimitsService,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    limits.reserveLead.mockResolvedValue(true);
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    prisma.lead.create.mockImplementation(
      async ({ data }: { data: object }) => ({
        id: 'lead-1',
        createdAt: new Date('2026-11-25T15:00:00Z'),
        ...data,
      }),
    );
  });

  describe('createFromForm', () => {
    it('stores a FORM lead with the interest label and the company in the message, and notifies', async () => {
      const dto = await validate(valid);
      const result = await service.createFromForm(dto);

      expect(result).toEqual({
        id: 'lead-1',
        createdAt: new Date('2026-11-25T15:00:00Z'),
      });
      expect(prisma.lead.create).toHaveBeenCalledWith({
        data: {
          source: 'FORM',
          status: 'NEW',
          name: 'Ana Torres',
          email: 'ana@example.com',
          phone: '+51 987 654 321',
          interest: 'Plataforma SaaS',
          message:
            'Empresa: Clínica Sur\n\nQueremos una plataforma de citas para tres sedes.',
          locale: 'ES',
        },
      });
      expect(notifications.notifyNewLead).toHaveBeenCalledTimes(1);
    });

    it('reserves the daily lead of the request IP inside the creating transaction', async () => {
      const dto = await validate(valid);
      await service.createFromForm(dto, '203.0.113.7');
      expect(limits.ipKey).toHaveBeenCalledWith('203.0.113.7');
      expect(limits.reserveLead).toHaveBeenCalledWith('ip-key', '2026-11-29', prisma);
      expect(prisma.lead.create).toHaveBeenCalledTimes(1);
    });

    it('answers 429 daily_limit in the visitor language past the cap, storing and sending nothing', async () => {
      limits.reserveLead.mockResolvedValue(false);
      for (const [locale, text] of [
        ['es', 'límite diario'],
        ['en', 'daily message limit'],
      ] as const) {
        const dto = await validate({ ...valid, locale });
        const error = (await service
          .createFromForm(dto, '203.0.113.7')
          .catch((e: unknown) => e)) as HttpException;
        expect(error).toBeInstanceOf(HttpException);
        expect(error.getStatus()).toBe(429);
        expect(error.getResponse()).toMatchObject({
          message: expect.stringContaining(text),
          error: 'Too Many Requests',
          details: { reason: 'daily_limit' },
        });
      }
      expect(prisma.lead.create).not.toHaveBeenCalled();
      expect(notifications.notifyNewLead).not.toHaveBeenCalled();
    });

    it('honeypot hits and reCAPTCHA rejections do not consume the daily cap', async () => {
      const bot = await validate({ ...valid, website: 'http://spam.example' });
      await service.createFromForm(bot, '203.0.113.7');
      recaptcha.verify.mockRejectedValueOnce(new BadRequestException('x'));
      const human = await validate({ ...valid, recaptchaToken: 'tok' });
      await expect(service.createFromForm(human, '203.0.113.7')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(limits.reserveLead).not.toHaveBeenCalled();
    });

    it('rethrows other errors of the transaction', async () => {
      prisma.lead.create.mockRejectedValueOnce(new Error('db down'));
      const dto = await validate(valid);
      await expect(service.createFromForm(dto)).rejects.toThrow('db down');
    });

    it('answers like a real submission but stores and sends nothing when the honeypot is filled', async () => {
      const dto = await validate({ ...valid, website: 'http://spam.example' });
      const result = await service.createFromForm(dto);

      expect(result.id).toMatch(/^c[0-9a-z]{24}$/);
      expect(result.createdAt).toBeInstanceOf(Date);
      expect(prisma.lead.create).not.toHaveBeenCalled();
      expect(notifications.notifyNewLead).not.toHaveBeenCalled();
      expect(recaptcha.verify).not.toHaveBeenCalled();
    });

    it('verifies reCAPTCHA with the token and IP before creating, and stores nothing when it rejects', async () => {
      const dto = await validate({ ...valid, recaptchaToken: 'tok' });
      await service.createFromForm(dto, '203.0.113.7');
      expect(recaptcha.verify).toHaveBeenCalledWith('tok', '203.0.113.7');
      expect(prisma.lead.create).toHaveBeenCalledTimes(1);

      prisma.lead.create.mockClear();
      recaptcha.verify.mockRejectedValueOnce(new BadRequestException('x'));
      await expect(service.createFromForm(dto)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.lead.create).not.toHaveBeenCalled();
    });

    it('helpers: formMessage and isHoneypotFilled', () => {
      expect(formMessage('Hola equipo')).toBe('Hola equipo');
      expect(formMessage('Hola equipo', 'ACME')).toBe(
        'Empresa: ACME\n\nHola equipo',
      );
      expect(isHoneypotFilled('')).toBe(false);
      expect(isHoneypotFilled('  ')).toBe(false);
      expect(isHoneypotFilled(undefined)).toBe(false);
      expect(isHoneypotFilled('x')).toBe(true);
      expect(isHoneypotFilled(0)).toBe(true);
    });
  });

  describe('admin', () => {
    it('list counts every status for the same source and q, ignoring status', async () => {
      prisma.lead.findMany.mockResolvedValue([]);
      prisma.lead.count.mockResolvedValue(0);
      prisma.lead.groupBy.mockResolvedValue([
        { status: 'NEW', _count: { _all: 3 } },
        { status: 'WON', _count: { _all: 1 } },
      ]);

      const page = await service.list({
        page: 1,
        limit: 20,
        status: 'CONTACTED',
        source: 'FORM',
        q: 'ana',
        sort: 'name',
        order: 'asc',
      });

      expect(page.meta.countsByStatus).toEqual({
        NEW: 3,
        CONTACTED: 0,
        PROPOSAL: 0,
        WON: 1,
        LOST: 0,
      });
      const groupWhere = prisma.lead.groupBy.mock.calls[0][0].where;
      expect(groupWhere).toMatchObject({ deletedAt: null, source: 'FORM' });
      expect(groupWhere).not.toHaveProperty('status');
      const listArgs = prisma.lead.findMany.mock.calls[0][0];
      expect(listArgs.where).toMatchObject({
        status: 'CONTACTED',
        source: 'FORM',
      });
      expect(listArgs.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
    });

    it('update clears the notes with "" and 404s for deleted leads', async () => {
      prisma.lead.findFirst
        .mockResolvedValueOnce({ id: 'lead-1' })
        .mockResolvedValueOnce(null);
      await expect(
        service.update('lead-1', { notes: '' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.lead.update).toHaveBeenCalledWith({
        where: { id: 'lead-1' },
        data: { notes: null },
      });
    });

    it('remove soft-deletes and clears hasLead when the conversation has no other lead', async () => {
      prisma.lead.findFirst.mockResolvedValue({
        id: 'lead-1',
        conversationId: 'conv-1',
      });
      prisma.lead.count.mockResolvedValue(0);

      await service.remove('lead-1');

      expect(prisma.lead.update).toHaveBeenCalledWith({
        where: { id: 'lead-1' },
        data: { deletedAt: expect.any(Date) },
      });
      expect(prisma.conversation.update).toHaveBeenCalledWith({
        where: { id: 'conv-1' },
        data: { hasLead: false },
      });
    });

    it('remove answers 404 for an unknown or deleted lead', async () => {
      prisma.lead.findFirst.mockResolvedValue(null);
      await expect(service.remove('nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});

describe('LeadsService: soft-deleted listing and permanent erase (docs/API.md 13.5, 13.6)', () => {
  const prisma = {
    lead: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
      delete: vi.fn(),
    },
    meeting: { findMany: vi.fn(), count: vi.fn(), deleteMany: vi.fn() },
    message: { count: vi.fn() },
    conversation: { update: vi.fn(), deleteMany: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  const service = new LeadsService(
    prisma as unknown as PrismaService,
    {} as unknown as NotificationsService,
    {} as unknown as RecaptchaService,
    {} as unknown as DailyLimitsService,
  );
  const query = (over: object = {}) =>
    ({ page: 1, limit: 20, sort: 'createdAt', order: 'desc', ...over }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    prisma.lead.findMany.mockResolvedValue([]);
    prisma.lead.count.mockResolvedValue(0);
    prisma.lead.groupBy.mockResolvedValue([]);
    prisma.meeting.deleteMany.mockResolvedValue({ count: 0 });
    prisma.message.count.mockResolvedValue(0);
  });

  it('list: deleted=true selects only soft-deleted leads (also for the status counts); default only active ones', async () => {
    await service.list(query({ deleted: true }));
    expect(prisma.lead.findMany.mock.calls[0][0].where).toMatchObject({
      deletedAt: { not: null },
    });
    expect(prisma.lead.groupBy.mock.calls[0][0].where).toMatchObject({
      deletedAt: { not: null },
    });

    await service.list(query());
    expect(prisma.lead.findMany.mock.calls[1][0].where).toMatchObject({
      deletedAt: null,
    });
  });

  it('detail: deleted=true looks for a soft-deleted lead and 404s otherwise', async () => {
    prisma.lead.findFirst.mockResolvedValue(null);
    await expect(service.detail('l1', new Date(), true)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.lead.findFirst.mock.calls[0][0].where).toEqual({
      id: 'l1',
      deletedAt: { not: null },
    });
  });

  describe('erasePermanently', () => {
    const lead = { id: 'l1', email: 'Ana@Example.com', conversationId: 'c1' };

    it('404 for an unknown lead', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]);
      await expect(
        service.erasePermanently('nope', 'x@y.co'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.lead.delete).not.toHaveBeenCalled();
    });

    it('400 confirm_mismatch when the email differs, deleting nothing', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([lead]);
      const error = (await service
        .erasePermanently('l1', 'other@example.com')
        .catch((e: unknown) => e)) as BadRequestException;
      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.getResponse()).toMatchObject({
        details: { reason: 'confirm_mismatch' },
      });
      expect(prisma.lead.delete).not.toHaveBeenCalled();
      expect(prisma.meeting.deleteMany).not.toHaveBeenCalled();
    });

    it('deletes the lead, its meetings and its unshared conversation; returns counts and event ids', async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([lead]) // lead FOR UPDATE
        .mockResolvedValueOnce([
          { id: 'm1', googleEventId: 'evt-1', conversationId: 'c1' },
          { id: 'm2', googleEventId: null, conversationId: 'c1' },
          { id: 'm3', googleEventId: 'evt-1', conversationId: 'c1' },
        ])
        .mockResolvedValueOnce([{ id: 'c1' }]); // conversation FOR UPDATE
      prisma.lead.count.mockResolvedValue(0);
      prisma.meeting.count.mockResolvedValue(0);
      prisma.meeting.deleteMany.mockResolvedValue({ count: 3 });
      prisma.message.count.mockResolvedValue(14);

      const result = await service.erasePermanently(' l1'.trim(), ' ANA@example.com ');

      expect(result).toEqual({
        leads: 1,
        meetings: 3,
        conversations: 1,
        messages: 14,
        calendarEventIds: ['evt-1'],
      });
      expect(prisma.conversation.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['c1'] } },
      });
      expect(prisma.lead.delete).toHaveBeenCalledWith({ where: { id: 'l1' } });
    });

    it('keeps a conversation that another lead or another lead meeting still references', async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([lead])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'c1' }]);
      prisma.lead.count
        .mockResolvedValueOnce(1) // other leads (soft-deleted ones included)
        .mockResolvedValueOnce(0); // ... of which active
      prisma.meeting.count.mockResolvedValue(0);

      const result = await service.erasePermanently('l1', 'ana@example.com');

      expect(result).toMatchObject({ conversations: 0, messages: 0 });
      expect(prisma.conversation.deleteMany).not.toHaveBeenCalled();
      expect(prisma.conversation.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { hasLead: false },
      });
    });

    it('keeps a conversation referenced only by a meeting of another lead', async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([lead])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'c1' }]);
      prisma.lead.count.mockResolvedValue(0);
      prisma.meeting.count.mockResolvedValue(1);

      const result = await service.erasePermanently('l1', 'ana@example.com');

      expect(result.conversations).toBe(0);
      expect(prisma.conversation.deleteMany).not.toHaveBeenCalled();
    });
  });
});
