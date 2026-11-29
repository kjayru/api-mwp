import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { AuthenticatedRequest } from '../../../common/auth/authenticated-user.js';
import type { PrismaService } from '../../../prisma/prisma.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';

const SECRET = 'unit-test-secret-unit-test-secret-1234';

function contextFor(request: Partial<AuthenticatedRequest>): ExecutionContext {
  return {
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard', () => {
  const reflector = new Reflector();
  const jwt = new JwtService({
    secret: SECRET,
    signOptions: { algorithm: 'HS256', expiresIn: 900 },
    verifyOptions: { algorithms: ['HS256'] },
  });
  const findUnique = vi.fn();
  const guard = new JwtAuthGuard(reflector, jwt, {
    user: { findUnique },
  } as unknown as PrismaService);

  beforeEach(() => {
    vi.spyOn(reflector, 'getAllAndOverride').mockReturnValue(undefined);
    findUnique.mockReset();
    findUnique.mockResolvedValue({
      id: 'u1',
      email: 'a@b.com',
      role: 'EDITOR',
      isActive: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets @Public() routes through without a token', async () => {
    vi.spyOn(reflector, 'getAllAndOverride').mockReturnValue(true);

    await expect(guard.canActivate(contextFor({ headers: {} }))).resolves.toBe(
      true,
    );
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('rejects a request without a bearer token', async () => {
    await expect(
      guard.canActivate(contextFor({ headers: {} })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      guard.canActivate(
        contextFor({ headers: { authorization: 'Basic abc' } }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token signed with another secret', async () => {
    const forged = await new JwtService({ secret: 'x'.repeat(40) }).signAsync({
      sub: 'u1',
      email: 'a@b.com',
      role: 'ADMIN',
    });

    await expect(
      guard.canActivate(
        contextFor({ headers: { authorization: `Bearer ${forged}` } }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an expired token', async () => {
    const expired = await jwt.signAsync(
      { sub: 'u1', email: 'a@b.com', role: 'ADMIN' },
      { expiresIn: -10 },
    );

    await expect(
      guard.canActivate(
        contextFor({ headers: { authorization: `Bearer ${expired}` } }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('attaches the user from a valid token', async () => {
    const token = await jwt.signAsync({
      sub: 'u1',
      email: 'a@b.com',
      role: 'EDITOR',
    });
    const request: Partial<AuthenticatedRequest> = {
      headers: { authorization: `Bearer ${token}` },
    };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(request.user).toEqual({
      id: 'u1',
      email: 'a@b.com',
      role: 'EDITOR',
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'u1' },
      select: { id: true, email: true, role: true, isActive: true },
    });
  });

  it('takes role and email from the database, not from the token', async () => {
    findUnique.mockResolvedValue({
      id: 'u1',
      email: 'db@b.com',
      role: 'EDITOR',
      isActive: true,
    });
    const token = await jwt.signAsync({
      sub: 'u1',
      email: 'old@b.com',
      role: 'ADMIN',
    });
    const request: Partial<AuthenticatedRequest> = {
      headers: { authorization: `Bearer ${token}` },
    };

    await guard.canActivate(contextFor(request));
    expect(request.user).toMatchObject({ email: 'db@b.com', role: 'EDITOR' });
  });

  it.each([
    ['missing', null],
    ['inactive', { id: 'u1', email: 'a@b.com', role: 'ADMIN', isActive: false }],
  ])('401 "No autenticado" when the user is %s', async (_, row) => {
    findUnique.mockResolvedValue(row);
    const token = await jwt.signAsync({
      sub: 'u1',
      email: 'a@b.com',
      role: 'ADMIN',
    });

    await expect(
      guard.canActivate(
        contextFor({ headers: { authorization: `Bearer ${token}` } }),
      ),
    ).rejects.toThrow('No autenticado');
  });

  it('fails closed when the database errors', async () => {
    findUnique.mockRejectedValue(new Error('db down'));
    const token = await jwt.signAsync({
      sub: 'u1',
      email: 'a@b.com',
      role: 'ADMIN',
    });
    const request: Partial<AuthenticatedRequest> = {
      headers: { authorization: `Bearer ${token}` },
    };

    await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
      'db down',
    );
    expect(request.user).toBeUndefined();
  });
});
