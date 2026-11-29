import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.js';
import { DailyCountersService } from '../limits/daily-counters.service.js';
import type { ModelRequest } from './model-client.js';
import {
  estimateCostUsd,
  FALLBACK_MODELS,
  MODEL_PRICES,
  type ModelPrice,
  type TokenCounts,
} from './pricing.js';

export const SCOPE_ASSISTANT_BUDGET = 'assistant_budget';
const KEY_ALL = 'all';
/** Extra margin over the UTF-8 size of the request (framing, thinking replays). */
const INPUT_MARGIN = 1.05;
const INPUT_OVERHEAD_TOKENS = 1024;

export type BudgetErrorReason = 'daily_budget' | 'model_unpriced';

/** The assistant must not call the model (budget exhausted, or the model has no price). */
export class AssistantBudgetError extends Error {
  constructor(readonly reason: BudgetErrorReason) {
    super(
      reason === 'daily_budget'
        ? 'The assistant daily budget is exhausted'
        : 'The assistant model has no price in pricing.ts',
    );
    this.name = 'AssistantBudgetError';
  }
}

export interface BudgetReservation {
  /** Day of the reservation (it is settled on this day even past midnight). */
  day: string;
  micro: number;
}

export type BudgetReserveResult =
  | { ok: true; reservation: BudgetReservation }
  | { ok: false; reason: 'exhausted' };

/** USD to integer micro-USD. */
export function usdToMicro(usd: number): number {
  return Math.round(usd * 1_000_000);
}

/**
 * Worst-case cost, in micro-USD, of one model request, or null when the
 * request's model has no price (fail closed). Input: UTF-8 bytes of the
 * system prompt, tools and messages as an upper bound of the tokens (a token
 * is at least one byte), plus a margin, at the dearest input bucket (cache
 * write) of any priced model; output: the whole `max_tokens` at the dearest
 * output price. Using the dearest price of the table also covers a server-side
 * fallback model.
 */
export function worstCaseMicroUsd(
  request: Pick<
    ModelRequest,
    'model' | 'max_tokens' | 'system' | 'tools' | 'messages'
  >,
  prices: Readonly<Record<string, ModelPrice>> = MODEL_PRICES,
): number | null {
  if (!prices[request.model]) return null;
  let inputPrice = 0;
  let outputPrice = 0;
  // The requested model or the one its refusal fallback may run, whichever
  // costs more (not the whole table: it would inflate every reservation).
  for (const model of [
    request.model,
    ...(FALLBACK_MODELS[request.model] ?? []),
  ]) {
    const price = prices[model];
    if (!price) return null;
    inputPrice = Math.max(inputPrice, price.input, price.cacheWrite);
    outputPrice = Math.max(outputPrice, price.output);
  }
  const bytes = Buffer.byteLength(
    JSON.stringify({
      system: request.system,
      tools: request.tools,
      messages: request.messages,
    }),
    'utf8',
  );
  const inputTokens = Math.ceil(bytes * INPUT_MARGIN) + INPUT_OVERHEAD_TOKENS;
  // tokens x (USD per million tokens) = micro-USD.
  return Math.ceil(inputTokens * inputPrice + request.max_tokens * outputPrice);
}

/** Actual cost in micro-USD (rounded up), or null for an unpriced model. */
export function actualMicroUsd(
  model: string,
  tokens: TokenCounts,
): number | null {
  const usd = estimateCostUsd(model, tokens);
  return usd === null ? null : Math.ceil(Number((usd * 1_000_000).toFixed(3)));
}

/**
 * Hard daily cap over EVERY model call (docs/API.md 13.4): a worst-case cost
 * is reserved before each request, atomically, and settled with the real usage
 * afterwards; unknown usage keeps the reservation.
 */
@Injectable()
export class AssistantBudgetService {
  private readonly logger = new Logger(AssistantBudgetService.name);
  readonly capMicro: number;
  private warnedDay: string | null = null;

  constructor(
    private readonly counters: DailyCountersService,
    config: ConfigService<Env, true>,
  ) {
    this.capMicro = usdToMicro(
      config.get('ASSISTANT_DAILY_BUDGET_USD', { infer: true }),
    );
  }

  private ref(day: string) {
    return { day, scope: SCOPE_ASSISTANT_BUDGET, key: KEY_ALL };
  }

  /**
   * Read-only check before the SSE stream opens: throws AssistantBudgetError
   * when the model is unpriced or `request` would not fit today.
   */
  async assertAvailable(request: ModelRequest, now?: Date): Promise<void> {
    const worst = worstCaseMicroUsd(request);
    if (worst === null) throw new AssistantBudgetError('model_unpriced');
    const day = await this.counters.today(now);
    const used = await this.counters.used(this.ref(day));
    if (used + worst > this.capMicro) {
      this.warnExhausted(day);
      throw new AssistantBudgetError('daily_budget');
    }
  }

  /** Reserves the worst case of `request`. Throws AssistantBudgetError('model_unpriced'). */
  async reserve(
    request: ModelRequest,
    now?: Date,
  ): Promise<BudgetReserveResult> {
    const micro = worstCaseMicroUsd(request);
    if (micro === null) throw new AssistantBudgetError('model_unpriced');
    const day = await this.counters.today(now);
    const ok = await this.counters.reserve(this.ref(day), micro, this.capMicro);
    if (!ok) {
      this.warnExhausted(day);
      return { ok: false, reason: 'exhausted' };
    }
    return { ok: true, reservation: { day, micro } };
  }

  /**
   * Replaces the reservation by the real cost. Keeps the reservation when the
   * cost cannot be computed (unpriced answering model). Never throws: a
   * failure only leaves the (larger) reservation in place.
   */
  async settle(
    reservation: BudgetReservation,
    model: string,
    tokens: TokenCounts,
  ): Promise<void> {
    const actual = actualMicroUsd(model, tokens);
    if (actual === null) return;
    const delta = actual - reservation.micro;
    if (delta === 0) return;
    try {
      await this.counters.adjust(this.ref(reservation.day), delta);
    } catch (error) {
      this.logger.warn(
        `Could not settle the assistant budget: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private warnExhausted(day: string): void {
    if (this.warnedDay === day) return;
    this.warnedDay = day;
    this.logger.warn(
      `Assistant daily budget exhausted for ${day} (cap ${(this.capMicro / 1_000_000).toFixed(2)} USD): the assistant answers with its limit message until local midnight`,
    );
  }
}
