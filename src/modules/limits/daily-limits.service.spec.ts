import type { ConfigService } from '@nestjs/config';
import { hashIp } from '../../common/client-ip.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { DailyCountersService } from './daily-counters.service.js';
import { DailyLimitsService } from './daily-limits.service.js';

describe('DailyLimitsService', () => {
  const counters = {
    today: vi.fn(),
    reserve: vi.fn(),
    release: vi.fn(),
  };
  const tx = { tx: true };
  const prisma = {
    siteSettings: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  const values: Record<string, unknown> = {
    JWT_SECRET: 'secret-for-tests-secret-for-tests-01',
    MEETINGS_PER_IP_DAY: 2,
    MEETINGS_PER_DAY: 10,
    LEADS_PER_IP_DAY: 5,
  };
  const config = { get: vi.fn((name: string) => values[name]) };
  let service: DailyLimitsService;

  beforeEach(() => {
    vi.clearAllMocks();
    counters.today.mockResolvedValue('2026-11-29');
    counters.reserve.mockResolvedValue(true);
    counters.release.mockResolvedValue(undefined);
    prisma.$transaction.mockImplementation((fn: (t: unknown) => unknown) =>
      fn(tx),
    );
    service = new DailyLimitsService(
      counters as unknown as DailyCountersService,
      prisma as unknown as PrismaService,
      config as unknown as ConfigService<never, true>,
    );
  });

  it('reads the caps from the env', () => {
    expect(service.caps).toEqual({
      meetingsPerIp: 2,
      meetingsPerDay: 10,
      leadsPerIp: 5,
    });
  });

  it('keys the IP by the HMAC of its normalised form (IPv6 /64, mapped IPv4, unknown)', () => {
    const secret = values.JWT_SECRET as string;
    expect(service.ipKey('203.0.113.7')).toBe(hashIp(secret, '203.0.113.7'));
    expect(service.ipKey('::ffff:203.0.113.7')).toBe(
      service.ipKey('203.0.113.7'),
    );
    expect(service.ipKey('2001:db8:1:2::1')).toBe(
      service.ipKey('2001:db8:1:2:f::9'),
    );
    expect(service.ipKey('2001:db8:1:2::1')).not.toBe(
      service.ipKey('2001:db8:1:3::1'),
    );
    expect(service.ipKey(undefined)).toBe(service.ipKey('garbage'));
    expect(service.ipKey('203.0.113.7')).not.toContain('203');
  });

  it('reserveLead uses the leads_ip scope and cap on the given client', async () => {
    await service.reserveLead('k', '2026-11-29', tx as never);
    expect(counters.reserve).toHaveBeenCalledWith(
      { day: '2026-11-29', scope: 'leads_ip', key: 'k' },
      1,
      5,
      tx,
    );
  });

  it('reserveMeeting reserves the IP scope then the total scope in one transaction', async () => {
    const result = await service.reserveMeeting('k');
    expect(result).toEqual({
      ok: true,
      reservation: { day: '2026-11-29', ipKey: 'k' },
    });
    expect(counters.reserve.mock.calls).toEqual([
      [{ day: '2026-11-29', scope: 'meetings_ip', key: 'k' }, 1, 2, tx],
      [{ day: '2026-11-29', scope: 'meetings_total', key: 'all' }, 1, 10, tx],
    ]);
    expect(counters.release).not.toHaveBeenCalled();
  });

  it('refuses on the IP scope without touching the total', async () => {
    counters.reserve.mockResolvedValueOnce(false);
    expect(await service.reserveMeeting('k')).toEqual({
      ok: false,
      scope: 'meetings_ip',
    });
    expect(counters.reserve).toHaveBeenCalledTimes(1);
  });

  it('gives the IP reservation back when the total scope refuses', async () => {
    counters.reserve.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await service.reserveMeeting('k')).toEqual({
      ok: false,
      scope: 'meetings_total',
    });
    expect(counters.release).toHaveBeenCalledWith(
      { day: '2026-11-29', scope: 'meetings_ip', key: 'k' },
      1,
      tx,
    );
  });

  it('releaseMeeting gives back both scopes of the reservation day', async () => {
    await service.releaseMeeting({ day: '2026-11-28', ipKey: 'k' });
    expect(counters.release.mock.calls).toEqual([
      [{ day: '2026-11-28', scope: 'meetings_ip', key: 'k' }, 1, tx],
      [{ day: '2026-11-28', scope: 'meetings_total', key: 'all' }, 1, tx],
    ]);
  });

  it('reads the contact email of the site settings', async () => {
    prisma.siteSettings.findUnique.mockResolvedValueOnce({
      contactEmail: 'c@x.com',
    });
    expect(await service.contactEmail()).toBe('c@x.com');
    prisma.siteSettings.findUnique.mockResolvedValueOnce(null);
    expect(await service.contactEmail()).toBeNull();
  });
});
