// Retention purge: conversations and contact data older than RETENTION_MONTHS
// (default 24) after the last contact. Dry run unless --apply is given.
//
//   npm run retention              (dry run, writes nothing)
//   npm run retention -- --apply   (deletes)
//
// Runs with Node's native type stripping, like the seed.
import '../src/config/load-env.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  formatReport,
  parseArgs,
  parseRetentionMonths,
  RetentionService,
} from '../src/modules/retention/retention.service.js';

let prisma: PrismaClient | undefined;
try {
  const { apply } = parseArgs(process.argv.slice(2));
  const months = parseRetentionMonths(process.env.RETENTION_MONTHS);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  const report = await new RetentionService(prisma).run({
    apply,
    months,
    now: new Date(),
  });
  console.log(formatReport(report));
} catch (error) {
  // Never print the error object: driver errors can embed query parameters.
  console.error(
    `Retention failed: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`,
  );
  process.exitCode = 1;
} finally {
  await prisma?.$disconnect();
}
