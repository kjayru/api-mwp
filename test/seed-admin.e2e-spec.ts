import type { NestExpressApplication } from '@nestjs/platform-express';
import { seedAdmin } from '../prisma/seed-admin.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { verifyPassword } from '../src/modules/auth/scrypt.js';
import { createTestApp, truncateAll } from './utils/test-app.js';

const PASSWORD = 'a-seed-password-123';

describe('Seed admin (e2e, real database)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  beforeEach(async () => {
    await truncateAll(prisma);
  });

  afterAll(async () => {
    await truncateAll(prisma);
    await app.close();
  });

  const user = (data: {
    id: string;
    email: string;
    role?: 'ADMIN' | 'EDITOR';
    isActive?: boolean;
    createdAt?: Date;
  }) =>
    prisma.user.create({
      data: { name: data.id, passwordHash: 'original-hash', ...data },
    });

  it('creates the admin when the users table is empty', async () => {
    const id = await seedAdmin(prisma, {
      SEED_ADMIN_EMAIL: ' Boss@Example.com ',
      SEED_ADMIN_NAME: 'Jefe',
      SEED_ADMIN_PASSWORD: PASSWORD,
    });

    const row = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      email: 'boss@example.com',
      name: 'Jefe',
      role: 'ADMIN',
      isActive: true,
    });
    expect(await verifyPassword(PASSWORD, row.passwordHash)).toBe(true);
    expect(await prisma.user.count()).toBe(1);
  });

  it('requires a password of at least 12 characters, with no default, to create it', async () => {
    for (const env of [
      {},
      { SEED_ADMIN_PASSWORD: '' },
      { SEED_ADMIN_PASSWORD: 'short-12345' },
    ]) {
      await expect(seedAdmin(prisma, env)).rejects.toThrow(
        /SEED_ADMIN_PASSWORD is required \(at least 12/,
      );
    }
    expect(await prisma.user.count()).toBe(0);
  });

  it('never writes to users once there are some: an inactive admin stays inactive', async () => {
    await user({ id: 'seed-admin', email: 'admin@miwebprofesional.com', isActive: false, role: 'ADMIN' });
    const before = await prisma.user.findMany({ orderBy: { id: 'asc' } });

    await seedAdmin(prisma, { SEED_ADMIN_PASSWORD: PASSWORD, SEED_ADMIN_NAME: 'Other' });

    expect(await prisma.user.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('a demoted admin stays an editor and keeps its password', async () => {
    await user({ id: 'demoted', email: 'boss@example.com', role: 'EDITOR' });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: 'demoted' } });

    const author = await seedAdmin(prisma, {
      SEED_ADMIN_EMAIL: 'boss@example.com',
      SEED_ADMIN_PASSWORD: PASSWORD,
    });

    expect(author).toBe('demoted');
    expect(await prisma.user.findUniqueOrThrow({ where: { id: 'demoted' } })).toEqual(before);
    expect(await prisma.user.count()).toBe(1);
  });

  it('works without SEED_ADMIN_* when users exist (production deploys)', async () => {
    await user({ id: 'only', email: 'someone@example.com', role: 'EDITOR' });
    await expect(seedAdmin(prisma, {})).resolves.toBe('only');
    expect(await prisma.user.count()).toBe(1);
  });

  it('author: SEED_ADMIN_EMAIL user, else oldest active ADMIN, else oldest user', async () => {
    const t = (n: number) => new Date(`2026-01-0${n}T00:00:00Z`);
    await user({ id: 'u-oldest-editor', email: 'e@example.com', role: 'EDITOR', createdAt: t(1) });
    await user({ id: 'u-inactive-admin', email: 'ia@example.com', role: 'ADMIN', isActive: false, createdAt: t(2) });
    await user({ id: 'u-admin-new', email: 'an@example.com', role: 'ADMIN', createdAt: t(4) });
    await user({ id: 'u-admin-old', email: 'ao@example.com', role: 'ADMIN', createdAt: t(3) });

    expect(await seedAdmin(prisma, { SEED_ADMIN_EMAIL: 'AN@example.com' })).toBe('u-admin-new');
    // Unknown email: the oldest active admin (skips the inactive one).
    expect(await seedAdmin(prisma, { SEED_ADMIN_EMAIL: 'nobody@example.com' })).toBe('u-admin-old');
    expect(await seedAdmin(prisma, {})).toBe('u-admin-old');

    await prisma.user.updateMany({ where: { role: 'ADMIN' }, data: { isActive: false } });
    expect(await seedAdmin(prisma, {})).toBe('u-oldest-editor');
  });
});
