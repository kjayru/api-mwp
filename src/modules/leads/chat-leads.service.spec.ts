import type { PrismaService } from '../../prisma/prisma.service.js';
import {
  DailyLimitError,
  type DailyLimitsService,
} from '../limits/daily-limits.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { ChatLeadsService } from './chat-leads.service.js';

describe('ChatLeadsService.upsert (idempotent per conversation)', () => {
  const tx = {
    lead: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    conversation: { update: vi.fn() },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const notifications = { notifyNewLead: vi.fn(async () => undefined) };
  const limits = {
    ipKey: vi.fn(() => 'unknown-key'),
    today: vi.fn(async () => '2026-11-29'),
    reserveLead: vi.fn(async () => true),
  };
  const service = new ChatLeadsService(
    prisma as unknown as PrismaService,
    notifications as unknown as NotificationsService,
    limits as unknown as DailyLimitsService,
  );
  const input = {
    name: 'Ana',
    email: 'Ana@Example.COM',
    interest: 'SaaS',
    summary: 'Quiere una plataforma',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    limits.reserveLead.mockResolvedValue(true);
    tx.lead.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 'lead-1', ...data }));
    tx.lead.update.mockImplementation(async ({ data }: { data: object }) => ({ id: 'lead-1', ...data }));
  });

  it('creates the first lead of a conversation (CHAT_IA, locale, conversationId) and sets hasLead', async () => {
    tx.lead.findFirst.mockResolvedValue(null);

    const { created, lead } = await service.upsert('conv-1', 'EN', input);

    expect(created).toBe(true);
    expect(tx.lead.create).toHaveBeenCalledWith({
      data: {
        name: 'Ana',
        email: 'ana@example.com',
        phone: undefined,
        interest: 'SaaS',
        message: 'Quiere una plataforma',
        source: 'CHAT_IA',
        locale: 'EN',
        conversationId: 'conv-1',
      },
    });
    expect(lead.email).toBe('ana@example.com');
    expect(tx.conversation.update).toHaveBeenCalledWith({
      where: { id: 'conv-1' },
      data: { hasLead: true },
    });
    // A new lead notifies the team.
    expect(notifications.notifyNewLead).toHaveBeenCalledWith(lead);
  });

  it('updates the existing lead instead of creating a second one', async () => {
    tx.lead.findFirst.mockResolvedValue({ id: 'lead-1', phone: '999', interest: 'Web', message: 'Antes' });

    const { created } = await service.upsert('conv-1', 'ES', { ...input, phone: null });

    expect(created).toBe(false);
    expect(tx.lead.create).not.toHaveBeenCalled();
    // Updates never notify.
    expect(notifications.notifyNewLead).not.toHaveBeenCalled();
    expect(tx.lead.update).toHaveBeenCalledWith({
      where: { id: 'lead-1' },
      // A missing phone keeps the stored one.
      data: expect.objectContaining({ phone: undefined, interest: 'SaaS', message: 'Quiere una plataforma' }),
    });
  });

  it('fillOnly keeps what is already stored (agendar_reunion after crear_lead)', async () => {
    tx.lead.findFirst.mockResolvedValue({ id: 'lead-1', phone: null, interest: 'Web', message: 'Resumen rico' });

    await service.upsert('conv-1', 'ES', { ...input, phone: '123' }, { fillOnly: true });

    expect(tx.lead.update.mock.calls[0][0].data).toEqual({
      name: 'Ana',
      email: 'ana@example.com',
      phone: '123',
      interest: undefined,
      message: undefined,
    });
  });

  describe('daily cap on new leads per IP (docs/API.md 13.3)', () => {
    it('reserves one lead for the IP of the request inside the transaction, only for a NEW lead', async () => {
      tx.lead.findFirst.mockResolvedValue(null);
      await service.upsert('conv-1', 'ES', input, {}, 'ip-key-9');
      expect(limits.reserveLead).toHaveBeenCalledWith('ip-key-9', '2026-11-29', tx);
      expect(tx.lead.create).toHaveBeenCalledTimes(1);
    });

    it('refuses a new lead past the cap: DailyLimitError, nothing created, nobody notified', async () => {
      tx.lead.findFirst.mockResolvedValue(null);
      limits.reserveLead.mockResolvedValue(false);
      const error = await service
        .upsert('conv-1', 'ES', input, {}, 'ip-key-9')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DailyLimitError);
      expect((error as DailyLimitError).scope).toBe('leads_ip');
      expect(tx.lead.create).not.toHaveBeenCalled();
      expect(tx.conversation.update).not.toHaveBeenCalled();
      expect(notifications.notifyNewLead).not.toHaveBeenCalled();
    });

    it('an update never counts, even past the cap', async () => {
      tx.lead.findFirst.mockResolvedValue({ id: 'lead-1', phone: null, interest: null, message: null });
      limits.reserveLead.mockResolvedValue(false);
      const { created } = await service.upsert('conv-1', 'ES', input, {}, 'ip-key-9');
      expect(created).toBe(false);
      expect(limits.reserveLead).not.toHaveBeenCalled();
    });

    it('uses the shared unknown key when the caller has no IP key', async () => {
      tx.lead.findFirst.mockResolvedValue(null);
      await service.upsert('conv-1', 'ES', input);
      expect(limits.reserveLead).toHaveBeenCalledWith('unknown-key', '2026-11-29', tx);
    });
  });
});
