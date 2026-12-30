import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { RevalidationService } from '../../common/revalidation/revalidation.service.js';
import type { Env } from '../../config/env.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import {
  AdminTeamService,
  TEAM_MEMBER_NOT_FOUND,
} from './admin-team.service.js';
import { TeamService } from './team.service.js';

const NOW = new Date('2026-12-30T12:00:00Z');
const UPLOADS = 'https://api.example.com/uploads';

function member(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    name: 'Ana Torres',
    photoUrl: null,
    linkedinUrl: null,
    sortOrder: 1,
    isPublished: true,
    createdAt: NOW,
    updatedAt: NOW,
    translations: [
      { id: 't-es', locale: 'ES', role: 'Directora', bio: 'Línea\nOtra' },
    ],
    ...overrides,
  };
}

const prisma = {
  teamMember: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    aggregate: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  teamMemberTranslation: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  $transaction: vi.fn(),
};
const revalidation = { revalidate: vi.fn() };
const admin = new AdminTeamService(
  prisma as unknown as PrismaService,
  revalidation as unknown as RevalidationService,
  { get: () => UPLOADS } as unknown as ConfigService<Env, true>,
);
const team = new TeamService(prisma as unknown as PrismaService);

beforeEach(() => {
  vi.resetAllMocks();
  prisma.$transaction.mockImplementation(
    async (fn: (tx: typeof prisma) => unknown) => fn(prisma),
  );
  prisma.teamMember.findUnique.mockResolvedValue(member());
  prisma.teamMember.aggregate.mockResolvedValue({ _max: { sortOrder: 2 } });
  prisma.teamMember.create.mockResolvedValue(member());
  prisma.teamMember.update.mockResolvedValue(member());
});

describe('TeamService.list', () => {
  it('returns published members with a role in the locale', async () => {
    prisma.teamMember.findMany.mockResolvedValue([
      member(),
      member({ id: 'm2', translations: [] }),
    ]);

    expect(await team.list('es')).toEqual([
      {
        id: 'm1',
        name: 'Ana Torres',
        photoUrl: null,
        linkedinUrl: null,
        role: 'Directora',
        bio: 'Línea\nOtra',
      },
    ]);
    expect(prisma.teamMember.findMany.mock.calls[0][0].where).toEqual({
      isPublished: true,
      translations: { some: { locale: 'ES' } },
    });
  });
});

describe('AdminTeamService', () => {
  const tagged = () =>
    expect(revalidation.revalidate).toHaveBeenCalledWith(['team']);

  it('list returns both locales under translations', async () => {
    prisma.teamMember.findMany.mockResolvedValue([member()]);
    const [row] = await admin.list();
    expect(row.translations).toEqual({
      ES: { role: 'Directora', bio: 'Línea\nOtra' },
      EN: null,
    });
  });

  it('create puts the member last, unpublished by default', async () => {
    await admin.create({
      name: 'Ana Torres',
      photoUrl: `${UPLOADS}/2026/12/a.webp`,
      translations: { ES: { role: 'Directora' } },
    });

    expect(prisma.teamMember.create.mock.calls[0][0].data).toMatchObject({
      sortOrder: 3,
      isPublished: false,
      linkedinUrl: null,
      translations: {
        create: [{ locale: 'ES', role: 'Directora', bio: null }],
      },
    });
    tagged();
  });

  it('create needs at least one locale', async () => {
    await expect(
      admin.create({ name: 'Ana', translations: {} }),
    ).rejects.toThrow(BadRequestException);
    expect(revalidation.revalidate).not.toHaveBeenCalled();
  });

  it.each(['https://evil.test/a.png', `${UPLOADS}/../secret.png`])(
    'rejects the photo %s, which does not come from uploads',
    async (photoUrl) => {
      await expect(
        admin.create({
          name: 'Ana',
          photoUrl,
          translations: { ES: { role: 'Dev' } },
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(admin.update('m1', { photoUrl })).rejects.toThrow(
        BadRequestException,
      );
    },
  );

  it('update keeps a stored photo URL from another base', async () => {
    prisma.teamMember.findUnique.mockResolvedValue(
      member({ photoUrl: 'https://old.test/a.png' }),
    );
    await expect(
      admin.update('m1', { photoUrl: 'https://old.test/a.png' }),
    ).resolves.toBeDefined();
  });

  it('update edits an existing locale and creates a missing one', async () => {
    await admin.update('m1', {
      translations: { ES: { bio: null }, EN: { role: 'Director' } },
    });

    expect(prisma.teamMemberTranslation.update).toHaveBeenCalledWith({
      where: { id: 't-es' },
      data: { role: undefined, bio: null },
    });
    expect(prisma.teamMemberTranslation.create).toHaveBeenCalledWith({
      data: {
        teamMemberId: 'm1',
        locale: 'EN',
        role: 'Director',
        bio: null,
      },
    });
    tagged();
  });

  it('a null translation removes the locale, but never the last one', async () => {
    await admin.update('m1', {
      translations: { ES: null, EN: { role: 'Director' } },
    });
    expect(prisma.teamMemberTranslation.delete).toHaveBeenCalledWith({
      where: { id: 't-es' },
    });

    vi.mocked(prisma.teamMemberTranslation.delete).mockClear();
    await admin.update('m1', { translations: { EN: null } });
    expect(prisma.teamMemberTranslation.delete).not.toHaveBeenCalled();

    await expect(
      admin.update('m1', { translations: { ES: null } }),
    ).rejects.toMatchObject({
      response: { details: { fields: ['translations.ES'] } },
    });
    expect(prisma.teamMemberTranslation.delete).not.toHaveBeenCalled();
  });

  it('update requires role to create a locale, and 404s unknown ids', async () => {
    await expect(
      admin.update('m1', { translations: { EN: { bio: 'x' } } }),
    ).rejects.toMatchObject({
      response: { details: { fields: ['translations.EN.role'] } },
    });

    prisma.teamMember.findUnique.mockResolvedValue(null);
    await expect(admin.update('nope', {})).rejects.toThrow(
      TEAM_MEMBER_NOT_FOUND,
    );
  });

  it('remove deletes for good and 404s unknown ids', async () => {
    prisma.teamMember.deleteMany.mockResolvedValueOnce({ count: 1 });
    await admin.remove('m1');
    tagged();

    prisma.teamMember.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(admin.remove('nope')).rejects.toThrow(NotFoundException);
  });

  it('reorder needs every id once', async () => {
    prisma.teamMember.findMany.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }]);

    await expect(admin.reorder(['m1'])).rejects.toThrow(BadRequestException);
    await admin.reorder(['m2', 'm1']);

    expect(
      prisma.teamMember.updateMany.mock.calls.map(([args]) => args.data),
    ).toEqual([{ sortOrder: 1 }, { sortOrder: 2 }]);
    tagged();
  });
});
