import { Injectable } from '@nestjs/common';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { zonedParts } from '../calendar/time-zones.js';
import { siteTimeZone } from '../stats/day-range.js';

/** What the counters need from Prisma: the service itself or a transaction. */
export type SqlClient = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

export interface CounterRef {
  /** Calendar day, "YYYY-MM-DD" (see DailyCountersService.today). */
  day: string;
  scope: string;
  key: string;
}

/**
 * Counters per day (table daily_counters). Reserving is ONE conditional
 * upsert, so concurrent requests can never push a counter over its cap, and
 * the counts live apart from the leads and meetings (erasing those never
 * gives quota back).
 */
@Injectable()
export class DailyCountersService {
  constructor(private readonly prisma: PrismaService) {}

  /** Calendar day ("YYYY-MM-DD") of `now` in SiteSettings.timezone. */
  async today(now: Date = new Date()): Promise<string> {
    const parts = zonedParts(now, await siteTimeZone(this.prisma));
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
  }

  /**
   * Adds `amount` when `count + amount <= cap`; false (nothing written) when
   * it would exceed the cap.
   */
  async reserve(
    ref: CounterRef,
    amount: number,
    cap: number,
    client: SqlClient = this.prisma,
  ): Promise<boolean> {
    const rows = await client.$queryRaw<{ count: number }[]>`
      INSERT INTO daily_counters (day, scope, key, count, created_at, updated_at)
      SELECT ${ref.day}::date, ${ref.scope}, ${ref.key}, ${amount}::integer,
             now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
      WHERE ${amount}::integer <= ${cap}::integer
      ON CONFLICT (day, scope, key) DO UPDATE
        SET count = daily_counters.count + ${amount}::integer,
            updated_at = now() AT TIME ZONE 'UTC'
        WHERE daily_counters.count + ${amount}::integer <= ${cap}::integer
      RETURNING count`;
    return rows.length === 1;
  }

  /** Gives back a reservation that produced nothing (never below 0). */
  async release(
    ref: CounterRef,
    amount: number,
    client: SqlClient = this.prisma,
  ): Promise<void> {
    await this.adjust(ref, -amount, client);
  }

  /** Adds `delta` (may be negative) without a cap; the count never goes below 0. */
  async adjust(
    ref: CounterRef,
    delta: number,
    client: SqlClient = this.prisma,
  ): Promise<void> {
    await client.$executeRaw`
      INSERT INTO daily_counters (day, scope, key, count, created_at, updated_at)
      VALUES (${ref.day}::date, ${ref.scope}, ${ref.key}, GREATEST(${delta}::integer, 0),
              now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')
      ON CONFLICT (day, scope, key) DO UPDATE
        SET count = GREATEST(daily_counters.count + ${delta}::integer, 0),
            updated_at = now() AT TIME ZONE 'UTC'`;
  }

  /** Current count (0 when the counter does not exist yet). */
  async used(
    ref: CounterRef,
    client: SqlClient = this.prisma,
  ): Promise<number> {
    const rows = await client.$queryRaw<{ count: number }[]>`
      SELECT count FROM daily_counters
      WHERE day = ${ref.day}::date AND scope = ${ref.scope} AND key = ${ref.key}`;
    return rows[0]?.count ?? 0;
  }
}
