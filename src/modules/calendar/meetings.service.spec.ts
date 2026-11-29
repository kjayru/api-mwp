import type { PrismaService } from '../../prisma/prisma.service.js';
import type { DailyLimitsService } from '../limits/daily-limits.service.js';
import type { CalendarProvider } from './calendar-provider.js';
import { MeetingsService } from './meetings.service.js';
import { formatLocalDateTime, parseLocalDateTime, zonedTimeToUtc } from './time-zones.js';

const LIMA = 'America/Lima';
const lima = (local: string) => zonedTimeToUtc(parseLocalDateTime(local)!, LIMA)!;
const NOW = lima('2026-11-24T21:00'); // Tuesday night

describe('MeetingsService.schedule', () => {
  const prisma = {
    siteSettings: { findUnique: vi.fn() },
    meeting: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  const calendar = {
    configured: true,
    busyIntervals: vi.fn(),
    createEvent: vi.fn(),
  };
  const request = (start: Date) => ({
    conversationId: 'conv-1',
    leadId: 'lead-1',
    name: 'Ana',
    email: 'ana@example.com',
    start,
    visitorTimeZone: 'America/Bogota',
    reason: 'Plataforma SaaS',
    ipKey: 'ip-key-1',
  });
  const limits = {
    reserveMeeting: vi.fn(),
    releaseMeeting: vi.fn(async () => undefined),
  };
  const reservation = { day: '2026-11-24', ipKey: 'ip-key-1' };
  let service: MeetingsService;

  beforeEach(() => {
    vi.clearAllMocks();
    calendar.configured = true;
    prisma.siteSettings.findUnique.mockResolvedValue({
      businessHours: {
        mon: [{ start: '08:00', end: '19:00' }],
        tue: [{ start: '08:00', end: '19:00' }],
        wed: [{ start: '08:00', end: '19:00' }],
        thu: [{ start: '08:00', end: '19:00' }],
        fri: [{ start: '08:00', end: '19:00' }],
        sat: [{ start: '08:00', end: '19:00' }],
        sun: [],
      },
      timezone: LIMA,
      meetingDurationMinutes: 30,
    });
    prisma.meeting.findFirst.mockResolvedValue(null);
    limits.reserveMeeting.mockResolvedValue({ ok: true, reservation });
    prisma.meeting.create.mockImplementation(async ({ data }: { data: object }) => ({
      id: 'meeting-1',
      ...data,
    }));
    calendar.busyIntervals.mockResolvedValue([]);
    calendar.createEvent.mockResolvedValue({
      eventId: 'evt-1',
      meetLink: 'https://meet.google.com/x',
      htmlLink: null,
    });
    service = new MeetingsService(
      prisma as unknown as PrismaService,
      calendar as unknown as CalendarProvider,
      limits as unknown as DailyLimitsService,
    );
  });

  it('books a free slot: event with Meet link, Meeting BOOKED with the eventId', async () => {
    const start = lima('2026-11-25T10:00');

    const outcome = await service.schedule(request(start), NOW);

    expect(outcome).toMatchObject({ status: 'BOOKED', meetLink: 'https://meet.google.com/x' });
    expect(calendar.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        start,
        end: lima('2026-11-25T10:30'),
        timeZone: LIMA,
        attendee: { email: 'ana@example.com', name: 'Ana' },
      }),
    );
    expect(prisma.meeting.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        googleEventId: 'evt-1',
        status: 'BOOKED',
        timezone: 'America/Bogota',
        leadId: 'lead-1',
      }),
    });
  });

  it('proposes up to 3 free alternatives inside business hours when the slot is busy', async () => {
    calendar.busyIntervals.mockResolvedValue([
      { start: lima('2026-11-25T10:00'), end: lima('2026-11-25T11:00') },
    ]);

    const outcome = await service.schedule(request(lima('2026-11-25T10:00')), NOW);

    expect(outcome.status).toBe('UNAVAILABLE');
    if (outcome.status !== 'UNAVAILABLE') return;
    expect(outcome.reason).toBe('busy');
    expect(outcome.alternatives.map((d) => formatLocalDateTime(d, LIMA))).toEqual([
      '2026-11-25T11:00',
      '2026-11-25T11:30',
      '2026-11-25T12:00',
    ]);
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('never books on Sunday or past 19:00; alternatives start on the next working day', async () => {
    const sunday = await service.schedule(request(lima('2026-11-29T10:00')), NOW);
    expect(sunday).toMatchObject({ status: 'UNAVAILABLE', reason: 'outside_hours' });
    if (sunday.status !== 'UNAVAILABLE') return;
    expect(formatLocalDateTime(sunday.alternatives[0], LIMA)).toBe('2026-11-30T08:00');

    const late = await service.schedule(request(lima('2026-11-25T18:45')), NOW);
    expect(late).toMatchObject({ status: 'UNAVAILABLE', reason: 'outside_hours' });
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('rejects slots with less than 2 hours of notice', async () => {
    const outcome = await service.schedule(request(lima('2026-11-24T22:00')), NOW);
    expect(outcome).toMatchObject({ status: 'UNAVAILABLE', reason: 'too_soon' });
  });

  it('without Google Calendar, stores a REQUESTED meeting (one per conversation)', async () => {
    calendar.configured = false;
    const start = lima('2026-11-25T10:00');

    const first = await service.schedule(request(start), NOW);
    expect(first).toMatchObject({ status: 'REQUESTED', calendarFailed: false });
    expect(prisma.meeting.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: 'REQUESTED', conversationId: 'conv-1' }),
    });
    expect(calendar.busyIntervals).not.toHaveBeenCalled();

    expect(limits.reserveMeeting).toHaveBeenCalledTimes(1);

    prisma.meeting.findFirst
      .mockResolvedValueOnce(null) // no BOOKED meeting
      .mockResolvedValueOnce({ id: 'meeting-1' }) // gate: existing REQUESTED, nothing to reserve
      .mockResolvedValueOnce({ id: 'meeting-1' }); // request(): existing REQUESTED
    prisma.meeting.update.mockResolvedValue({ id: 'meeting-1' });
    await service.schedule(request(lima('2026-11-26T11:00')), NOW);
    // Replacing the conversation's own request does not count again.
    expect(limits.reserveMeeting).toHaveBeenCalledTimes(1);
    expect(limits.releaseMeeting).not.toHaveBeenCalled();
    expect(prisma.meeting.update).toHaveBeenCalledWith({
      where: { id: 'meeting-1' },
      data: expect.objectContaining({ start: lima('2026-11-26T11:00') }),
    });
  });

  it('falls back to REQUESTED when Google Calendar fails', async () => {
    calendar.busyIntervals.mockRejectedValue(new Error('invalid_grant'));
    const outcome = await service.schedule(request(lima('2026-11-25T10:00')), NOW);
    expect(outcome).toMatchObject({ status: 'REQUESTED', calendarFailed: true });
  });

  it('does not book twice in the same conversation', async () => {
    prisma.meeting.findFirst.mockResolvedValueOnce({
      id: 'meeting-9',
      start: lima('2026-11-26T09:00'),
      end: lima('2026-11-26T09:30'),
      meetLink: 'https://meet.google.com/y',
    });
    const outcome = await service.schedule(request(lima('2026-11-25T10:00')), NOW);
    expect(outcome).toMatchObject({ status: 'ALREADY_BOOKED', meetingId: 'meeting-9' });
  });

  describe('daily limits on new meetings (docs/API.md 13.2)', () => {
    const start = () => lima('2026-11-25T10:00');

    it('reserves before Google is asked to create the event, and keeps the reservation', async () => {
      const order: string[] = [];
      limits.reserveMeeting.mockImplementation(async () => {
        order.push('reserve');
        return { ok: true, reservation };
      });
      calendar.createEvent.mockImplementation(async () => {
        order.push('createEvent');
        return { eventId: 'evt-1', meetLink: null, htmlLink: null };
      });

      const outcome = await service.schedule(request(start()), NOW);

      expect(outcome.status).toBe('BOOKED');
      expect(order).toEqual(['reserve', 'createEvent']);
      expect(limits.reserveMeeting).toHaveBeenCalledWith('ip-key-1');
      expect(limits.releaseMeeting).not.toHaveBeenCalled();
    });

    it.each(['meetings_ip', 'meetings_total'])(
      'refuses with DAILY_LIMIT (%s) before calling Google or storing anything',
      async (scope) => {
        limits.reserveMeeting.mockResolvedValue({ ok: false, scope });
        const outcome = await service.schedule(request(start()), NOW);
        expect(outcome).toEqual({ status: 'DAILY_LIMIT', scope });
        expect(calendar.createEvent).not.toHaveBeenCalled();
        expect(prisma.meeting.create).not.toHaveBeenCalled();
      },
    );

    it('refuses a REQUESTED meeting too (no Google Calendar configured)', async () => {
      calendar.configured = false;
      limits.reserveMeeting.mockResolvedValue({ ok: false, scope: 'meetings_total' });
      const outcome = await service.schedule(request(start()), NOW);
      expect(outcome.status).toBe('DAILY_LIMIT');
      expect(prisma.meeting.create).not.toHaveBeenCalled();
    });

    it('a Google failure becomes REQUESTED and KEEPS its reservation', async () => {
      calendar.createEvent.mockRejectedValue(new Error('quota'));
      const outcome = await service.schedule(request(start()), NOW);
      expect(outcome).toMatchObject({ status: 'REQUESTED', calendarFailed: true });
      expect(limits.reserveMeeting).toHaveBeenCalledTimes(1);
      expect(limits.releaseMeeting).not.toHaveBeenCalled();
    });

    it('does not reserve for UNAVAILABLE answers nor for ALREADY_BOOKED', async () => {
// Busy slot: UNAVAILABLE.      calendar.busyIntervals.mockResolvedValue([        { start: start(), end: lima('2026-11-25T11:00') },      ]);      const busy = await service.schedule(request(start()), NOW);      expect(busy.status).toBe('UNAVAILABLE');      // Past the notice window: UNAVAILABLE as well.      const soon = await service.schedule(request(lima('2026-11-24T21:30')), NOW);      expect(soon.status).toBe('UNAVAILABLE');      // A meeting already booked in the conversation.      prisma.meeting.findFirst.mockResolvedValueOnce({        id: 'meeting-9',        start: lima('2026-11-26T09:00'),        end: lima('2026-11-26T09:30'),        meetLink: null,      });      const already = await service.schedule(request(start()), NOW);      expect(already.status).toBe('ALREADY_BOOKED');      expect(limits.reserveMeeting).not.toHaveBeenCalled();
    });

    it('a booking that supersedes the request of the same conversation does not reserve again', async () => {
      prisma.meeting.findFirst
        .mockResolvedValueOnce(null) // no BOOKED meeting
        .mockResolvedValueOnce({ id: 'meeting-req' }); // gate: pending REQUESTED
      const outcome = await service.schedule(request(start()), NOW);
      expect(outcome.status).toBe('BOOKED');
      expect(limits.reserveMeeting).not.toHaveBeenCalled();
      expect(prisma.meeting.updateMany).toHaveBeenCalledWith({
        where: { conversationId: 'conv-1', status: 'REQUESTED' },
        data: { status: 'CANCELLED' },
      });
    });

    it('releases the reservation when nothing was created (write failure, or a concurrent request already created the request of the conversation)', async () => {
      calendar.configured = false;
      prisma.meeting.create.mockRejectedValueOnce(new Error('db down'));
      await expect(service.schedule(request(start()), NOW)).rejects.toThrow('db down');
      expect(limits.releaseMeeting).toHaveBeenCalledWith(reservation);

      limits.releaseMeeting.mockClear();
      prisma.meeting.findFirst
        .mockResolvedValueOnce(null) // no BOOKED
        .mockResolvedValueOnce(null) // gate: none pending
        .mockResolvedValueOnce({ id: 'meeting-x' }); // request(): a concurrent one appeared
      prisma.meeting.update.mockResolvedValue({ id: 'meeting-x' });
      await service.schedule(request(start()), NOW);
      expect(limits.releaseMeeting).toHaveBeenCalledWith(reservation);
    });

    it('a failing release is only logged', async () => {
      calendar.configured = false;
      prisma.meeting.create.mockRejectedValueOnce(new Error('db down'));
      limits.releaseMeeting.mockRejectedValueOnce(new Error('also down'));
      await expect(service.schedule(request(start()), NOW)).rejects.toThrow('db down');
    });
  });
});
