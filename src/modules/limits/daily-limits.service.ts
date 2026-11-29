import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { hashIp, normalizeClientIp } from '../../common/client-ip.js';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  DailyCountersService,
  type SqlClient,
} from './daily-counters.service.js';

export const SCOPE_MEETINGS_IP = 'meetings_ip';
export const SCOPE_MEETINGS_TOTAL = 'meetings_total';
export const SCOPE_LEADS_IP = 'leads_ip';
/** Key of the counters that are not per IP. */
export const KEY_ALL = 'all';

export type DailyLimitScope =
  | typeof SCOPE_MEETINGS_IP
  | typeof SCOPE_MEETINGS_TOTAL
  | typeof SCOPE_LEADS_IP;

/** A daily cap was reached: nothing was created. */
export class DailyLimitError extends Error {
  constructor(readonly scope: DailyLimitScope) {
    super(`Daily limit reached: ${scope}`);
    this.name = 'DailyLimitError';
  }
}

export interface MeetingReservation {
  day: string;
  ipKey: string;
}

export type MeetingReserveResult =
  | { ok: true; reservation: MeetingReservation }
  | { ok: false; scope: DailyLimitScope };

/** Daily caps on new meetings and leads (docs/API.md 13.2 and 13.3). */
@Injectable()
export class DailyLimitsService {
  private readonly secret: string;
  readonly caps: {
    meetingsPerIp: number;
    meetingsPerDay: number;
    leadsPerIp: number;
  };

  constructor(
    private readonly counters: DailyCountersService,
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.secret = config.get('JWT_SECRET', { infer: true });
    this.caps = {
      meetingsPerIp: config.get('MEETINGS_PER_IP_DAY', { infer: true }),
      meetingsPerDay: config.get('MEETINGS_PER_DAY', { infer: true }),
      leadsPerIp: config.get('LEADS_PER_IP_DAY', { infer: true }),
    };
  }

  /** Counter key of a client IP: HMAC of the normalised IP (IPv6 as /64, mapped IPv4 as IPv4). */
  ipKey(ip: string | null | undefined): string {
    return hashIp(this.secret, normalizeClientIp(ip));
  }

  /** SiteSettings.contactEmail, for the "write to us" answers when a cap is reached. */
  async contactEmail(): Promise<string | null> {
    const row = await this.prisma.siteSettings.findUnique({
      where: { id: 'default' },
      select: { contactEmail: true },
    });
    return row?.contactEmail ?? null;
  }

  today(now?: Date): Promise<string> {
    return this.counters.today(now);
  }

  /**
   * Reserves one new lead for the IP on `day`. Call it inside the transaction
   * that creates the lead, so a failed creation rolls the reservation back.
   */
  reserveLead(
    ipKey: string,
    day: string,
    client?: SqlClient,
  ): Promise<boolean> {
    return this.counters.reserve(
      { day, scope: SCOPE_LEADS_IP, key: ipKey },
      1,
      this.caps.leadsPerIp,
      client,
    );
  }

  /** Reserves one new meeting on the IP scope and on the total scope, atomically. */
  async reserveMeeting(
    ipKey: string,
    now?: Date,
  ): Promise<MeetingReserveResult> {
    const day = await this.counters.today(now);
    const outcome: { refused: DailyLimitScope | null } = { refused: null };
    // One transaction: when the total scope refuses, the IP reservation is rolled back.
    await this.prisma.$transaction(async (tx) => {
      const ip = await this.counters.reserve(
        { day, scope: SCOPE_MEETINGS_IP, key: ipKey },
        1,
        this.caps.meetingsPerIp,
        tx,
      );
      if (!ip) {
        outcome.refused = SCOPE_MEETINGS_IP;
        return;
      }
      const total = await this.counters.reserve(
        { day, scope: SCOPE_MEETINGS_TOTAL, key: KEY_ALL },
        1,
        this.caps.meetingsPerDay,
        tx,
      );
      if (!total) {
        outcome.refused = SCOPE_MEETINGS_TOTAL;
        await this.counters.release(
          { day, scope: SCOPE_MEETINGS_IP, key: ipKey },
          1,
          tx,
        );
      }
    });
    return outcome.refused
      ? { ok: false, scope: outcome.refused }
      : { ok: true, reservation: { day, ipKey } };
  }

  /** Gives back a meeting reservation that produced no meeting. */
  async releaseMeeting(reservation: MeetingReservation): Promise<void> {
    const { day, ipKey } = reservation;
    await this.prisma.$transaction(async (tx) => {
      await this.counters.release(
        { day, scope: SCOPE_MEETINGS_IP, key: ipKey },
        1,
        tx,
      );
      await this.counters.release(
        { day, scope: SCOPE_MEETINGS_TOTAL, key: KEY_ALL },
        1,
        tx,
      );
    });
  }
}
