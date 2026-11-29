import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DailyCountersService } from '../limits/daily-counters.service.js';
import {
  actualMicroUsd,
  AssistantBudgetError,
  AssistantBudgetService,
  usdToMicro,
  worstCaseMicroUsd,
} from './assistant-budget.service.js';
import type { ModelRequest } from './model-client.js';
import { ASSISTANT_MODELS } from '../assistant-settings/assistant-settings.constants.js';
import { FALLBACK_MODELS, MODEL_PRICES } from './pricing.js';

const request = (over: Partial<ModelRequest> = {}): ModelRequest =>
  ({
    model: 'claude-sonnet-5-5',
    max_tokens: 8000,
    system: [{ type: 'text', text: 'x'.repeat(10_000) }],
    messages: [{ role: 'user', content: 'hola' }],
    ...over,
  }) as ModelRequest;

describe('worstCaseMicroUsd', () => {
  it('prices max_tokens at the output price and the input bytes at the cache write price', () => {
    const r = request({
      system: [],
      messages: [{ role: 'user', content: 'a' }],
    });
    const bytes = Buffer.byteLength(
      JSON.stringify({
        system: r.system,
        tools: r.tools,
        messages: r.messages,
      }),
    );
    const inputTokens = Math.ceil(bytes * 1.05) + 1024;
    // 2.5 = cache write USD/M tokens, 10 = output USD/M tokens
    expect(worstCaseMicroUsd(r)).toBe(Math.ceil(inputTokens * 2.5 + 8000 * 10));
  });

  it('grows with the input and with max_tokens, and is an integer', () => {
    const small = worstCaseMicroUsd(request())!;
    const big = worstCaseMicroUsd(
      request({ system: [{ type: 'text', text: 'x'.repeat(100_000) }] }),
    )!;
    const noOutput = worstCaseMicroUsd(request({ max_tokens: 1 }))!;
    expect(big).toBeGreaterThan(small);
    expect(small).toBeGreaterThan(noOutput);
    expect(Number.isInteger(small)).toBe(true);
  });

  it('is null for a model without a price (fail closed)', () => {
    expect(
      worstCaseMicroUsd(request({ model: 'claude-future-1' as never })),
    ).toBeNull();
  });

  it('covers the fallback model, and ignores unrelated dearer ones', () => {
    const r = request({
      system: [],
      messages: [{ role: 'user', content: 'a' }],
    });
    const dear = { input: 50, output: 400, cacheWrite: 60, cacheRead: 5 };
    expect(worstCaseMicroUsd(r, { ...MODEL_PRICES, unrelated: dear })).toBe(
      worstCaseMicroUsd(r),
    );
    expect(
      worstCaseMicroUsd(r, { ...MODEL_PRICES, 'claude-sonnet-5': dear })!,
    ).toBeGreaterThan(8000 * 400);
  });

  it('prices every model the admin can choose, and its fallbacks', () => {
    for (const model of ASSISTANT_MODELS) {
      expect(worstCaseMicroUsd(request({ model }))).toBeGreaterThan(0);
      for (const fallback of FALLBACK_MODELS[model] ?? [])
        expect(MODEL_PRICES[fallback]).toBeDefined();
    }
  });
});

describe('actualMicroUsd and usdToMicro', () => {
  it('rounds the real cost up to whole micro-USD, null when unpriced', () => {
    const tokens = {
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadInputTokens: 5000,
      cacheCreationInputTokens: 200,
    };
    // 1000*2 + 200*2.5 + 5000*0.1 + 100*10 = 2000 + 500 + 500 + 1000
    expect(actualMicroUsd('claude-sonnet-5-5', tokens)).toBe(4000);
    expect(actualMicroUsd('mystery', tokens)).toBeNull();
    expect(usdToMicro(3)).toBe(3_000_000);
    expect(usdToMicro(0.1 + 0.2)).toBe(300_000);
  });
});

describe('AssistantBudgetService', () => {
  const counters = {
    today: vi.fn(),
    reserve: vi.fn(),
    adjust: vi.fn(),
    used: vi.fn(),
  };
  const config = { get: vi.fn(() => 3) };
  let service: AssistantBudgetService;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    counters.today.mockResolvedValue('2026-11-29');
    counters.reserve.mockResolvedValue(true);
    counters.adjust.mockResolvedValue(undefined);
    counters.used.mockResolvedValue(0);
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    service = new AssistantBudgetService(
      counters as unknown as DailyCountersService,
      config as unknown as ConfigService<never, true>,
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('reads USD 3 as 3 000 000 micro-USD', () => {
    expect(service.capMicro).toBe(3_000_000);
  });

  it('reserves the worst case atomically against the cap, on the day of the site timezone', async () => {
    const r = request();
    const result = await service.reserve(r);
    const micro = worstCaseMicroUsd(r)!;
    expect(result).toEqual({
      ok: true,
      reservation: { day: '2026-11-29', micro },
    });
    expect(counters.reserve).toHaveBeenCalledWith(
      { day: '2026-11-29', scope: 'assistant_budget', key: 'all' },
      micro,
      3_000_000,
    );
  });

  it('refuses when the cap would be exceeded and warns once per day', async () => {
    counters.reserve.mockResolvedValue(false);
    expect(await service.reserve(request())).toEqual({
      ok: false,
      reason: 'exhausted',
    });
    await service.reserve(request());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('exhausted');

    counters.today.mockResolvedValue('2026-11-30');
    await service.reserve(request());
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('throws model_unpriced without touching the counters', async () => {
    const error = await service
      .reserve(request({ model: 'claude-future-1' as never }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssistantBudgetError);
    expect((error as AssistantBudgetError).reason).toBe('model_unpriced');
    expect(counters.reserve).not.toHaveBeenCalled();
  });

  it('settles with the real cost (negative delta) on the day of the reservation', async () => {
    await service.settle(
      { day: '2026-11-28', micro: 100_000 },
      'claude-sonnet-5-5',
      {
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadInputTokens: 5000,
        cacheCreationInputTokens: 200,
      },
    );
    expect(counters.adjust).toHaveBeenCalledWith(
      { day: '2026-11-28', scope: 'assistant_budget', key: 'all' },
      4000 - 100_000,
    );
  });

  it('keeps the reservation when the answering model is unpriced, and when settling fails', async () => {
    const tokens = {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
    await service.settle({ day: '2026-11-29', micro: 10 }, 'mystery', tokens);
    expect(counters.adjust).not.toHaveBeenCalled();

    counters.adjust.mockRejectedValue(new Error('db down'));
    await expect(
      service.settle(
        { day: '2026-11-29', micro: 10 },
        'claude-sonnet-5-5',
        tokens,
      ),
    ).resolves.toBeUndefined();
  });

  describe('assertAvailable (before the stream opens)', () => {
    it('passes when the request fits in what is left', async () => {
      counters.used.mockResolvedValue(2_000_000);
      await expect(service.assertAvailable(request())).resolves.toBeUndefined();
    });

    it('throws daily_budget when it does not fit, and model_unpriced for an unpriced model', async () => {
      counters.used.mockResolvedValue(2_950_000);
      const exhausted = await service
        .assertAvailable(request())
        .catch((e: unknown) => e);
      expect((exhausted as AssistantBudgetError).reason).toBe('daily_budget');

      const unpriced = await service
        .assertAvailable(request({ model: 'claude-future-1' as never }))
        .catch((e: unknown) => e);
      expect((unpriced as AssistantBudgetError).reason).toBe('model_unpriced');
    });
  });
});
