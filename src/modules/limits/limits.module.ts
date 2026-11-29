import { Module } from '@nestjs/common';
import { DailyCountersService } from './daily-counters.service.js';
import { DailyLimitsService } from './daily-limits.service.js';

/** Daily counters and caps (meetings, leads; the assistant budget builds on the counters). */
@Module({
  providers: [DailyCountersService, DailyLimitsService],
  exports: [DailyCountersService, DailyLimitsService],
})
export class LimitsModule {}
