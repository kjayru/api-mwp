import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ipTracker } from '../../common/client-ip.js';

/** ThrottlerGuard of the auth routes, limiting by the normalised client IP (IPv6 as /64). */
@Injectable()
export class AuthThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return ipTracker(req);
  }
}
