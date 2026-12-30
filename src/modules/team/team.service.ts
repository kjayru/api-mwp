import { Injectable } from '@nestjs/common';
import { type PublicLocale, toDbLocale } from '../../common/i18n/locale.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { PublicTeamMember } from './entities/team.entity.js';

/** Public team: published members that have a role in the locale. */
@Injectable()
export class TeamService {
  constructor(private readonly prisma: PrismaService) {}

  async list(publicLocale: PublicLocale): Promise<PublicTeamMember[]> {
    const locale = toDbLocale(publicLocale);
    const rows = await this.prisma.teamMember.findMany({
      where: { isPublished: true, translations: { some: { locale } } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      include: { translations: { where: { locale } } },
    });
    return rows.flatMap((row) => {
      const translation = row.translations[0];
      if (!translation?.role) return [];
      return [
        {
          id: row.id,
          name: row.name,
          photoUrl: row.photoUrl,
          linkedinUrl: row.linkedinUrl,
          role: translation.role,
          bio: translation.bio,
        },
      ];
    });
  }
}
