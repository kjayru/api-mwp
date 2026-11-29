import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { UserRole } from '../../src/generated/prisma/enums.js';
import type { AccessTokenPayload } from '../../src/modules/auth/entities/auth-response.entity.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

/**
 * Signs an access token like POST /auth/login would. The login flow itself is
 * covered by auth.e2e-spec.ts; signing directly avoids its 5/min rate limit.
 * The guard reloads the user from the database, so call ensureTestUsers()
 * after every truncateAll() in suites that use these tokens.
 */
export function accessToken(app: INestApplication, role: UserRole): string {
  const payload: AccessTokenPayload = {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@miwebprofesional.com`,
    role,
  };
  return app.get(JwtService).sign(payload);
}

/** `{ Authorization: 'Bearer ...' }` for supertest's `.set()`. */
export function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

/** Creates (or resets to active) the users behind accessToken(app, 'ADMIN' | 'EDITOR'). */
export async function ensureTestUsers(prisma: PrismaService): Promise<void> {
  for (const role of ['ADMIN', 'EDITOR'] as const) {
    const lower = role.toLowerCase();
    const data = {
      email: `${lower}@miwebprofesional.com`,
      name: `Test ${lower}`,
      role,
      isActive: true,
      passwordHash: 'not-a-real-hash',
    };
    await prisma.user.upsert({
      where: { id: `user-${lower}` },
      create: { id: `user-${lower}`, ...data },
      update: data,
    });
  }
}

/**
 * Makes the guard see a user whose role is not in the enum (the column cannot
 * store one), to prove the roles check rejects it. Call mockRestore() after.
 */
export function mockUserWithUnknownRole(prisma: PrismaService, role: string) {
  return vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
    id: 'user-unknown-role',
    email: 'unknown-role@miwebprofesional.com',
    role,
    isActive: true,
  } as never);
}
