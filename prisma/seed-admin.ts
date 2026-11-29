// Admin user of the seed. Runs under Node's native type stripping (see
// ts-resolve-hook.mjs): no enums, no parameter properties.
//
// Safe to run on every deploy: the users table is written ONLY when it is
// empty (first install). Otherwise nothing in `users` is touched (no role,
// isActive, password or name changes), and SEED_ADMIN_* are not needed.
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { hashPassword } from '../src/modules/auth/scrypt.js';

export const MIN_SEED_PASSWORD_LENGTH = 12;
const DEFAULT_ADMIN_EMAIL = 'admin@miwebprofesional.com';
const DEFAULT_ADMIN_NAME = 'Wile';

type SeedEnv = Record<string, string | undefined>;

function adminEmail(env: SeedEnv): string {
  return (env.SEED_ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
}

/** Only for a first install: the password is mandatory and has no default. */
function readAdminCreation(env: SeedEnv) {
  const password = env.SEED_ADMIN_PASSWORD ?? '';
  if (password.length < MIN_SEED_PASSWORD_LENGTH) {
    throw new Error(
      `The users table is empty, so the seed must create the admin: SEED_ADMIN_PASSWORD is required (at least ${MIN_SEED_PASSWORD_LENGTH} characters). ` +
        'Set it in the environment before running the seed.',
    );
  }
  return {
    email: adminEmail(env),
    name: (env.SEED_ADMIN_NAME || DEFAULT_ADMIN_NAME).trim(),
    password,
  };
}

/**
 * Creates the admin when there are no users and returns the id that authors
 * the new seeded blog posts: the SEED_ADMIN_EMAIL user if it exists, else the
 * oldest active ADMIN, else the oldest user. Never updates an existing user.
 */
export async function seedAdmin(
  prisma: PrismaClient,
  env: SeedEnv = process.env,
): Promise<string> {
  if ((await prisma.user.count()) === 0) {
    const { email, name, password } = readAdminCreation(env);
    const { id } = await prisma.user.create({
      data: {
        email,
        name,
        role: 'ADMIN',
        passwordHash: await hashPassword(password),
      },
      select: { id: true },
    });
    console.log(`  admin user ${email}: created (users table was empty)`);
    return id;
  }

  const byEmail = await prisma.user.findUnique({
    where: { email: adminEmail(env) },
    select: { id: true },
  });
  const author =
    byEmail ??
    (await prisma.user.findFirst({
      where: { role: 'ADMIN', isActive: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    })) ??
    (await prisma.user.findFirst({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    }));
  if (!author) {
    throw new Error('No user available to author the seeded blog posts.');
  }
  console.log('  users: already exist, left untouched');
  return author.id;
}
