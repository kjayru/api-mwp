import { spawnSync } from 'node:child_process';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_DATABASE_URL } from './e2e-env.js';

// Runs the real CLI (npm run retention) against mwp_test only.
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const OLD = ago(30 * 30); // about 30 months
const RECENT = ago(30);

function cli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      './prisma/ts-resolve-hook.mjs',
      'prisma/retention.ts',
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL,
        RETENTION_MONTHS: '24',
        ...env,
      },
    },
  );
  return {
    code: result.status,
    out: `${result.stdout}${result.stderr}`,
  };
}

describe('npm run retention (e2e, real database)', () => {
  let prisma: PrismaClient;

  const lead = (id: string, when: Date, extra: Record<string, unknown> = {}) =>
    prisma.lead.create({
      data: {
        id,
        source: 'FORM',
        name: 'Persona Privada',
        email: `${id}@privado.example`,
        message: 'texto privado del visitante',
        createdAt: when,
        updatedAt: when,
        ...extra,
      },
    });
  const conversation = (id: string, when: Date, messageAt: Date = when) =>
    prisma.conversation.create({
      data: {
        id,
        visitorId: `v-${id}`,
        locale: 'ES',
        createdAt: when,
        lastMessageAt: messageAt,
        messages: {
          create: [
            { role: 'USER', content: 'pregunta privada', createdAt: messageAt },
            {
              role: 'ASSISTANT',
              content: 'respuesta privada',
              createdAt: messageAt,
            },
          ],
        },
      },
    });

  async function counts() {
    return {
      leads: (await prisma.lead.findMany({ select: { id: true } }))
        .map((r) => r.id)
        .sort(),
      meetings: await prisma.meeting.count(),
      conversations: (
        await prisma.conversation.findMany({ select: { id: true } })
      )
        .map((r) => r.id)
        .sort(),
      messages: await prisma.message.count(),
    };
  }

  beforeAll(() => {
    expect(new URL(TEST_DATABASE_URL).pathname).toBe('/mwp_test');
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL }),
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.meeting.deleteMany();
    await prisma.lead.deleteMany();
    await prisma.message.deleteMany();
    await prisma.conversation.deleteMany();

    // Purged: old lead + meeting + its old conversation; soft-deleted old lead;
    // orphan old conversation.
    await conversation('c-old', OLD);
    await lead('l-old', OLD, { conversationId: 'c-old' });
    await prisma.meeting.create({
      data: {
        leadId: 'l-old',
        start: OLD,
        end: OLD,
        timezone: 'America/Lima',
        createdAt: OLD,
        updatedAt: OLD,
      },
    });
    await lead('l-soft', OLD, { deletedAt: OLD });
    await conversation('c-orphan', OLD);

    // Kept: recent lead; old lead alive through a recent meeting; old lead alive
    // through a recent chat message; shared conversation with one kept lead.
    await lead('l-recent', RECENT);
    await lead('l-meeting', OLD);
    await prisma.meeting.create({
      data: {
        leadId: 'l-meeting',
        start: ago(-10), // future meeting
        end: ago(-10),
        timezone: 'America/Lima',
        createdAt: OLD,
        updatedAt: OLD,
      },
    });
    await conversation('c-live', OLD, RECENT);
    await lead('l-chat', OLD, { conversationId: 'c-live' });
    await conversation('c-shared', OLD);
    await lead('l-shared-old', OLD, { conversationId: 'c-shared' });
    await lead('l-shared-kept', RECENT, { conversationId: 'c-shared' });
    await conversation('c-recent', RECENT);
  });

  it('dry run is the default and writes nothing', async () => {
    const before = await counts();
    const run = cli([]);
    expect(run.code).toBe(0);
    expect(run.out).toContain('DRY RUN');
    expect(run.out).toContain('Leads: to delete 3');
    expect(run.out).toContain('Conversations: to delete 2');
    expect(run.out).not.toMatch(/privad/i);
    expect(await counts()).toEqual(before);
  });

  it('--apply deletes only the expected rows', async () => {
    const run = cli(['--apply']);
    expect(run.code).toBe(0);
    expect(run.out).toContain('APPLY');
    expect(run.out).not.toMatch(/privad/i);

    const after = await counts();
    expect(after.leads).toEqual(
      ['l-chat', 'l-meeting', 'l-recent', 'l-shared-kept'].sort(),
    );
    // c-shared stays because l-shared-kept (recent) still references it.
    expect(after.conversations).toEqual(
      ['c-live', 'c-recent', 'c-shared'].sort(),
    );
    expect(after.meetings).toBe(1); // l-old's meeting cascaded away
    expect(after.messages).toBe(6); // 3 kept conversations x 2

    // Second run finds nothing.
    const again = cli([]);
    expect(again.out).toContain('Leads: to delete 0');
    expect(again.out).toContain('Conversations: to delete 0');
  });

  it('aborts on unknown flags and invalid RETENTION_MONTHS', async () => {
    const before = await counts();
    expect(cli(['--force']).code).not.toBe(0);
    expect(cli(['--apply', '--dry-run']).code).not.toBe(0);
    expect(cli(['--apply'], { RETENTION_MONTHS: '6' }).code).not.toBe(0);
    expect(cli(['--apply'], { RETENTION_MONTHS: 'abc' }).code).not.toBe(0);
    expect(await counts()).toEqual(before);
  });
});
