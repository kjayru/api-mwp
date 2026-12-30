import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LOCALES } from '../../common/i18n/locale.js';
import { assertIsPermutation } from '../../common/reorder.js';
import {
  RevalidationService,
  RevalidationTag,
} from '../../common/revalidation/revalidation.service.js';
import type { Env } from '../../config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Locale } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type {
  CreateTeamMemberDto,
  UpdateTeamMemberDto,
} from './dto/team.dto.js';
import type {
  AdminTeamMember,
  AdminTeamTranslation,
} from './entities/team.entity.js';

export const TEAM_MEMBER_NOT_FOUND = 'Miembro del equipo no encontrado';
export const FOREIGN_PHOTO_URL =
  'photoUrl debe ser null o una URL devuelta por /admin/uploads';

const INCLUDE = { translations: true } satisfies Prisma.TeamMemberInclude;

type Row = Prisma.TeamMemberGetPayload<{ include: typeof INCLUDE }>;

function toAdminMember(row: Row): AdminTeamMember {
  const translation = (locale: Locale): AdminTeamTranslation | null => {
    const t = row.translations.find((item) => item.locale === locale);
    return t ? { role: t.role, bio: t.bio } : null;
  };
  return {
    id: row.id,
    name: row.name,
    photoUrl: row.photoUrl,
    linkedinUrl: row.linkedinUrl,
    sortOrder: row.sortOrder,
    isPublished: row.isPublished,
    translations: { ES: translation('ES'), EN: translation('EN') },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Same body as the DTO validation errors: message and `details.fields`. */
function invalidField(field: string, message: string): BadRequestException {
  return new BadRequestException({
    message: [message],
    error: 'Bad Request',
    details: { fields: [field] },
  });
}

/** 400 when the `null` translations of a patch would leave no locale. */
function assertKeepsOneLocale(current: Row, dto: UpdateTeamMemberDto): void {
  const removed = LOCALES.filter((l) => dto.translations?.[l] === null);
  if (removed.length === 0) return;
  const remains = LOCALES.some((locale) => {
    const patch = dto.translations?.[locale];
    if (patch === null) return false;
    return (
      patch !== undefined ||
      current.translations.some((t) => t.locale === locale)
    );
  });
  if (!remains) {
    const field = `translations.${removed[0]}`;
    throw invalidField(
      field,
      `${field} no se puede quitar: es la única versión del miembro`,
    );
  }
}

/** Admin CRUD and order of the team. */
@Injectable()
export class AdminTeamService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly revalidation: RevalidationService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async list(): Promise<AdminTeamMember[]> {
    const rows = await this.prisma.teamMember.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      include: INCLUDE,
    });
    return rows.map(toAdminMember);
  }

  async create(dto: CreateTeamMemberDto): Promise<AdminTeamMember> {
    const translations = LOCALES.flatMap((locale) => {
      const t = dto.translations[locale];
      return t ? [{ locale, role: t.role, bio: t.bio ?? null }] : [];
    });
    if (translations.length === 0) {
      throw invalidField(
        'translations',
        'translations debe incluir al menos una versión (ES o EN) con su cargo',
      );
    }
    this.assertUploadedPhoto(dto.photoUrl);

    const row = await this.prisma.$transaction(async (tx) => {
      const { _max } = await tx.teamMember.aggregate({
        _max: { sortOrder: true },
      });
      return tx.teamMember.create({
        data: {
          name: dto.name,
          photoUrl: dto.photoUrl ?? null,
          linkedinUrl: dto.linkedinUrl ?? null,
          isPublished: dto.isPublished ?? false,
          sortOrder: (_max.sortOrder ?? 0) + 1,
          translations: { create: translations },
        },
        include: INCLUDE,
      });
    });
    this.notify();
    return toAdminMember(row);
  }

  async update(id: string, dto: UpdateTeamMemberDto): Promise<AdminTeamMember> {
    const row = await this.prisma.$transaction(async (tx) => {
      const current = await this.load(tx, id);
      // The stored URL stays valid even if the uploads base URL has changed.
      if (dto.photoUrl !== current.photoUrl) {
        this.assertUploadedPhoto(dto.photoUrl);
      }
      assertKeepsOneLocale(current, dto);
      for (const locale of LOCALES) {
        const patch = dto.translations?.[locale];
        if (patch === undefined) continue;
        const existing = current.translations.find((t) => t.locale === locale);
        if (patch === null) {
          if (existing) {
            await tx.teamMemberTranslation.delete({
              where: { id: existing.id },
            });
          }
          continue;
        }
        if (existing) {
          await tx.teamMemberTranslation.update({
            where: { id: existing.id },
            data: { role: patch.role, bio: patch.bio },
          });
          continue;
        }
        if (!patch.role) {
          throw invalidField(
            `translations.${locale}.role`,
            `translations.${locale}.role es obligatorio para crear la versión ${locale}`,
          );
        }
        await tx.teamMemberTranslation.create({
          data: {
            teamMemberId: id,
            locale,
            role: patch.role,
            bio: patch.bio ?? null,
          },
        });
      }
      return tx.teamMember.update({
        where: { id },
        data: {
          name: dto.name,
          photoUrl: dto.photoUrl,
          linkedinUrl: dto.linkedinUrl,
          isPublished: dto.isPublished,
          sortOrder: dto.sortOrder,
          // Translation edits also count as a change.
          updatedAt: new Date(),
        },
        include: INCLUDE,
      });
    });
    this.notify();
    return toAdminMember(row);
  }

  /** Hard delete (translations cascade); the photo file is kept. */
  async remove(id: string): Promise<void> {
    const { count } = await this.prisma.teamMember.deleteMany({
      where: { id },
    });
    if (count === 0) {
      throw new NotFoundException(TEAM_MEMBER_NOT_FOUND);
    }
    this.notify();
  }

  async reorder(ids: string[]): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.teamMember.findMany({ select: { id: true } });
      assertIsPermutation(
        ids,
        existing.map((row) => row.id),
      );
      for (const [index, id] of ids.entries()) {
        await tx.teamMember.updateMany({
          where: { id, NOT: { sortOrder: index + 1 } },
          data: { sortOrder: index + 1 },
        });
      }
    });
    this.notify();
  }

  private assertUploadedPhoto(url: string | null | undefined): void {
    if (!url) return;
    const base = this.config.get('PUBLIC_UPLOADS_URL', { infer: true });
    // Compared after normalisation, so "<base>/../x" does not pass.
    if (!new URL(url).href.startsWith(`${new URL(base).href}/`)) {
      throw invalidField('photoUrl', FOREIGN_PHOTO_URL);
    }
  }

  private notify(): void {
    void this.revalidation.revalidate([RevalidationTag.team]);
  }

  private async load(db: Prisma.TransactionClient, id: string): Promise<Row> {
    const row = await db.teamMember.findUnique({
      where: { id },
      include: INCLUDE,
    });
    if (!row) {
      throw new NotFoundException(TEAM_MEMBER_NOT_FOUND);
    }
    return row;
  }
}
