import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ipTracker, normalizeClientIp } from '../../common/client-ip.js';

/** Chat messages allowed per minute, per IP and per visitorId (separately). */
export const CHAT_THROTTLE = { ttl: 60_000, limit: 10 } as const;

const MESSAGES = {
  es: 'Demasiados mensajes seguidos. Espera un minuto y vuelve a intentarlo.',
  en: 'Too many messages in a row. Wait a minute and try again.',
};

/** 429 in the visitor's language, in the shared error format. */
function throttled(req: Record<string, any>): HttpException {
  const locale = req.body?.locale === 'en' ? 'en' : 'es';
  return new HttpException(
    {
      message: MESSAGES[locale],
      error: 'Too Many Requests',
      details: { reason: 'rate_limit' },
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/**
 * Limits by client IP. `req.ip` is the visitor's IP behind Apache thanks to
 * `trust proxy` (TRUST_PROXY, applied in setup-app.ts); with TRUST_PROXY=false
 * behind a proxy every request would share the proxy's IP.
 */
@Injectable()
export class ChatIpThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return ipTracker(req);
  }

  protected async throwThrottlingException(
    context: ExecutionContext,
  ): Promise<void> {
    throw throttled(context.switchToHttp().getRequest());
  }
}

/** Limits by the visitorId of the body (the IP when it is missing). */
@Injectable()
export class ChatVisitorThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const visitorId: unknown = req.body?.visitorId;
    return typeof visitorId === 'string' && visitorId.length > 0
      ? `visitor:${visitorId.slice(0, 64)}`
      : `no-visitor:${normalizeClientIp(req.ip)}`;
  }

  protected async throwThrottlingException(
    context: ExecutionContext,
  ): Promise<void> {
    throw throttled(context.switchToHttp().getRequest());
  }
}
