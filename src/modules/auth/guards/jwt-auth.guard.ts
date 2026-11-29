import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { AuthenticatedRequest } from '../../../common/auth/authenticated-user.js';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import type { AccessTokenPayload } from '../entities/auth-response.entity.js';

/**
 * Global guard: every route requires `Authorization: Bearer <accessToken>`
 * unless it is marked with @Public(). The user is re-read from the database on
 * each protected request (email and role come from there, never from the token).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(
      IS_PUBLIC_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearerToken(request.headers.authorization);
    if (!token) {
      throw new UnauthorizedException('No autenticado');
    }

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch {
      throw new UnauthorizedException('Token inválido o expirado');
    }
    if (typeof payload.sub !== 'string' || typeof payload.role !== 'string') {
      throw new UnauthorizedException('Token inválido o expirado');
    }

    // The token only proves who the caller is. Whether the account is still
    // active and which role it has now come from the database on every request,
    // so a deactivation or demotion applies at once. A database error is not
    // caught here: it surfaces as a 5xx and never as access (fail closed).
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, isActive: true },
    });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('No autenticado');
    }

    request.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      ...(typeof payload.sid === 'string' ? { sessionId: payload.sid } : {}),
    };
    return true;
  }
}

function extractBearerToken(header: string | undefined): string | undefined {
  const [scheme, token] = header?.split(' ') ?? [];
  return scheme?.toLowerCase() === 'bearer' && token ? token : undefined;
}
