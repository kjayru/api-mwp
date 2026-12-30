// Trust content (docs/API.md 14): case proof, legal identity and team.
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import {
  REVALIDATION_OPTIONS,
  type RevalidationOptions,
} from '../src/common/revalidation/revalidation.service.js';
import { planCases } from '../src/modules/knowledge/knowledge-sources.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { accessToken, bearer, ensureTestUsers } from './utils/auth.js';
import { TEST_PUBLIC_UPLOADS_URL } from './e2e-env.js';
import { createTestApp, truncateAll } from './utils/test-app.js';

describe('Trust content (e2e, real database)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let server: Server;
  let tags: string[];
  let admin: { Authorization: string };
  let editor: { Authorization: string };
  const http = () => request(app.getHttpServer());

  /** The webhook is fire-and-forget: wait until the tag arrives. */
  const tagged = (tag: string) =>
    vi.waitFor(() => expect(tags).toContain(tag), { timeout: 3000 });

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        tags.push(...(JSON.parse(raw) as { tags: string[] }).tags);
        res.writeHead(200).end('{}');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const options: RevalidationOptions = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      secret: 'e2e-revalidate-secret-0123456789abcdef',
      timeoutMs: 3000,
    };
    app = await createTestApp([], (builder) =>
      builder.overrideProvider(REVALIDATION_OPTIONS).useValue(options),
    );
    prisma = app.get(PrismaService);
    admin = bearer(accessToken(app, 'ADMIN'));
    editor = bearer(accessToken(app, 'EDITOR'));
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    await ensureTestUsers(prisma);
    tags = [];
  });

  afterAll(async () => {
    await truncateAll(prisma);
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  });

  describe('case proof', () => {
    const PROOF = {
      resultValue: '3x',
      resultLabel: 'pedidos online',
      testimonialQuote: 'Ahora vendemos todo el día',
      testimonialAuthor: 'Ana Torres',
      testimonialRole: 'Gerente',
    };
    const post = (body: object) =>
      http().post('/api/v1/admin/cases').set(editor).send(body);
    const patch = (id: string, body: object) =>
      http().patch(`/api/v1/admin/cases/${id}`).set(editor).send(body);

    async function publishedCase(): Promise<string> {
      const { body } = await post({
        type: 'ECOMMERCE',
        demoUrl: 'https://demo.example.com',
        translations: {
          ES: { title: 'Tienda', slug: 'tienda', ...PROOF },
        },
      }).expect(201);
      await patch(body.id, {
        translations: {
          ES: {
            summary: 'Resumen',
            blocks: [{ type: 'text', title: 'Reto', body: 'Texto' }],
          },
        },
      }).expect(200);
      await http()
        .post(`/api/v1/admin/cases/${body.id}/publish`)
        .set(editor)
        .send({ locale: 'ES' })
        .expect(200);
      return body.id as string;
    }

    it('stores the fields and shows them in admin, public list and detail', async () => {
      const id = await publishedCase();
      await tagged('case:tienda');

      const stored = await http()
        .get(`/api/v1/admin/cases/${id}`)
        .set(editor)
        .expect(200);
      expect(stored.body.demoUrl).toBe('https://demo.example.com');
      expect(stored.body.translations.ES).toMatchObject(PROOF);

      const list = await http().get('/api/v1/cases?locale=es').expect(200);
      expect(list.body.data[0].result).toEqual({
        value: '3x',
        label: 'pedidos online',
      });
      expect(list.body.data[0]).not.toHaveProperty('testimonial');
      expect(list.body.data[0]).not.toHaveProperty('demoUrl');

      const detail = await http()
        .get('/api/v1/cases/tienda?locale=es')
        .expect(200);
      expect(detail.body).toMatchObject({
        demoUrl: 'https://demo.example.com',
        result: { value: '3x', label: 'pedidos online' },
        testimonial: {
          quote: PROOF.testimonialQuote,
          author: 'Ana Torres',
          role: 'Gerente',
        },
      });

      const [planned] = await planCases(prisma, id);
      const knowledge = planned.chunks.map((c) => c.content).join('\n');
      expect(knowledge).toContain(PROOF.testimonialQuote);
      expect(knowledge).toContain('3x pedidos online');
    });

    it('clears the fields with null or "", and the public shapes become null', async () => {
      const id = await publishedCase();

      const cleared = await patch(id, {
        demoUrl: '',
        translations: {
          ES: {
            resultValue: '',
            resultLabel: null,
            testimonialQuote: null,
            testimonialAuthor: '',
            testimonialRole: null,
          },
        },
      }).expect(200);
      expect(cleared.body.demoUrl).toBeNull();
      expect(cleared.body.translations.ES.resultValue).toBeNull();

      const detail = await http()
        .get('/api/v1/cases/tienda?locale=es')
        .expect(200);
      expect(detail.body).toMatchObject({
        demoUrl: null,
        result: null,
        testimonial: null,
      });
    });

    it.each([
      [{ resultValue: '3x' }, 'resultLabel'],
      [{ resultLabel: 'pedidos' }, 'resultValue'],
      [{ testimonialQuote: 'Bien' }, 'testimonialAuthor'],
      [{ testimonialAuthor: 'Ana' }, 'testimonialQuote'],
    ])('400 for %o on create and update', async (fields, missing) => {
      const created = await post({
        type: 'TOOL',
        translations: { ES: { title: 'A', ...fields } },
      }).expect(400);
      expect(created.body.details.fields).toEqual([
        `translations.ES.${missing}`,
      ]);
      expect(await prisma.case.count()).toBe(0);

      const { body } = await post({
        type: 'TOOL',
        translations: { ES: { title: 'A' } },
      }).expect(201);
      const updated = await patch(body.id, {
        translations: { ES: { title: 'Otro', ...fields } },
      }).expect(400);
      expect(updated.body.details.fields).toEqual([
        `translations.ES.${missing}`,
      ]);
      const row = await prisma.caseTranslation.findFirstOrThrow();
      expect(row.title).toBe('A');
    });

    it('400 with details.fields for a demoUrl that is not https', async () => {
      const res = await post({
        type: 'TOOL',
        demoUrl: 'http://demo.example.com',
        translations: { ES: { title: 'A' } },
      }).expect(400);
      expect(res.body.details.fields).toEqual(['demoUrl']);
    });

    it('the draft preview has the public detail shape with the proof', async () => {
      const { body } = await post({
        type: 'TOOL',
        demoUrl: 'https://demo.example.com',
        translations: { ES: { title: 'Borrador', slug: 'borrador', ...PROOF } },
      }).expect(201);
      const link = await http()
        .post('/api/v1/admin/preview')
        .set(editor)
        .send({ type: 'case', id: body.id, locale: 'es' })
        .expect(200);
      const secret = { 'x-preview-secret': process.env.PREVIEW_SECRET! };
      const resolved = await http()
        .post('/api/v1/preview/resolve')
        .set(secret)
        .send({ token: new URL(link.body.url).searchParams.get('token') })
        .expect(200);

      const preview = await http()
        .get('/api/v1/preview/cases/borrador?locale=es')
        .set(secret)
        .set('x-preview-view', resolved.body.viewToken)
        .expect(200);

      expect(preview.body).toMatchObject({
        demoUrl: 'https://demo.example.com',
        result: { value: '3x', label: 'pedidos online' },
        testimonial: { author: 'Ana Torres' },
      });
    });
  });

  describe('legal identity', () => {
    const body = {
      contactEmail: 'hola@miwebprofesional.com',
      notificationEmail: null,
      whatsapp: null,
      socialLinks: { linkedin: null, github: null, instagram: null },
      businessHours: {
        mon: [],
        tue: [],
        wed: [],
        thu: [],
        fri: [],
        sat: [],
        sun: [],
      },
      timezone: 'America/Lima',
      meetingDurationMinutes: 30,
      legalName: 'Mi Web Profesional S.A.C.',
      taxId: '20-12345678 9',
    };
    const put = (payload: object) =>
      http().put('/api/v1/admin/settings').set(admin).send(payload);

    it('saves legalName and the RUC digits, and shows both publicly', async () => {
      const saved = await put(body).expect(200);
      expect(saved.body.taxId).toBe('20123456789');
      await tagged('settings');

      const res = await http().get('/api/v1/settings').expect(200);
      expect(res.body).toMatchObject({
        legalName: body.legalName,
        taxId: '20123456789',
      });

      const cleared = await put({ ...body, legalName: '', taxId: '' }).expect(
        200,
      );
      expect(cleared.body).toMatchObject({ legalName: null, taxId: null });
    });

    it('400 with details.fields for a short name, a wrong RUC or a missing key', async () => {
      const res = await put({
        ...body,
        legalName: 'x',
        taxId: '2012345678',
      }).expect(400);
      expect(res.body.details.fields.sort()).toEqual(['legalName', 'taxId']);

      const { legalName: _l, taxId: _t, ...without } = body;
      const missing = await put(without).expect(400);
      expect(missing.body.details.fields.sort()).toEqual([
        'legalName',
        'taxId',
      ]);
    });
  });

  describe('team', () => {
    const photoUrl = `${TEST_PUBLIC_UPLOADS_URL}/2026/12/a.webp`;
    const create = async (body: object = {}) => {
      const res = await http()
        .post('/api/v1/admin/team')
        .set(admin)
        .send({
          name: 'Ana Torres',
          isPublished: true,
          translations: { ES: { role: 'Directora' } },
          ...body,
        })
        .expect(201);
      return res.body.id as string;
    };
    const publicIds = async (locale: string) => {
      const res = await http().get(`/api/v1/team?locale=${locale}`).expect(200);
      return res.body.data.map((m: { id: string }) => m.id) as string[];
    };

    it('GET /team is public, cacheable and follows locale and isPublished', async () => {
      const both = await create({
        photoUrl,
        linkedinUrl: 'https://www.linkedin.com/in/ana',
        translations: {
          ES: { role: 'Directora', bio: 'Línea uno\nLínea dos' },
          EN: { role: 'Director' },
        },
      });
      const onlyEs = await create();
      await create({ isPublished: false });
      await tagged('team');

      expect(await publicIds('es')).toEqual([both, onlyEs]);
      expect(await publicIds('en')).toEqual([both]);
      const res = await http().get('/api/v1/team?locale=es').expect(200);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
      expect(res.body.data[0]).toEqual({
        id: both,
        name: 'Ana Torres',
        photoUrl,
        linkedinUrl: 'https://www.linkedin.com/in/ana',
        role: 'Directora',
        bio: 'Línea uno\nLínea dos',
      });
      await http().get('/api/v1/team').expect(400);
    });

    it('admin list, update, order and delete', async () => {
      const first = await create();
      const second = await create();

      const updated = await http()
        .patch(`/api/v1/admin/team/${first}`)
        .set(admin)
        .send({ translations: { EN: { role: 'Director' } } })
        .expect(200);
      expect(updated.body.translations.EN).toEqual({
        role: 'Director',
        bio: null,
      });

      tags = [];
      await http()
        .put('/api/v1/admin/team/order')
        .set(admin)
        .send({ ids: [second, first] })
        .expect(204);
      await tagged('team');
      expect(await publicIds('es')).toEqual([second, first]);
      await http()
        .put('/api/v1/admin/team/order')
        .set(admin)
        .send({ ids: [second] })
        .expect(400);

      const list = await http()
        .get('/api/v1/admin/team')
        .set(editor)
        .expect(200);
      expect(list.body.data.map((m: { id: string }) => m.id)).toEqual([
        second,
        first,
      ]);

      tags = [];
      await http().delete(`/api/v1/admin/team/${first}`).set(admin).expect(204);
      await tagged('team');
      await http().delete(`/api/v1/admin/team/${first}`).set(admin).expect(404);
      expect(await prisma.teamMemberTranslation.count()).toBe(1);
    });

    it('400 with details.fields for invalid values', async () => {
      const res = await http()
        .post('/api/v1/admin/team')
        .set(admin)
        .send({
          name: 'A',
          linkedinUrl: 'http://linkedin.com/in/ana',
          translations: { ES: { role: '', bio: 'x'.repeat(1201) } },
        })
        .expect(400);
      expect(res.body.details.fields.sort()).toEqual([
        'linkedinUrl',
        'name',
        'translations.ES.bio',
        'translations.ES.role',
      ]);
      for (const field of res.body.details.fields as string[]) {
        expect(
          (res.body.message as string[]).some((m) => m.startsWith(`${field} `)),
        ).toBe(true);
      }
      expect((res.body.message as string[]).join()).not.toMatch(/must|should/);
      const empty = await http()
        .post('/api/v1/admin/team')
        .set(admin)
        .send({ name: 'Ana', translations: {} })
        .expect(400);
      expect(empty.body.details.fields).toEqual(['translations']);
      const foreign = await http()
        .post('/api/v1/admin/team')
        .set(admin)
        .send({
          name: 'Ana',
          photoUrl: 'https://elsewhere.test/a.png',
          translations: { ES: { role: 'Dev' } },
        })
        .expect(400);
      expect(foreign.body.details.fields).toEqual(['photoUrl']);
    });

    it('PATCH removes a locale with null, but not the last one', async () => {
      const id = await create({
        translations: { ES: { role: 'Directora' }, EN: { role: 'Director' } },
      });
      const patch = (translations: object) =>
        http()
          .patch(`/api/v1/admin/team/${id}`)
          .set(admin)
          .send({ translations });

      const removed = await patch({ EN: null }).expect(200);
      expect(removed.body.translations).toEqual({
        ES: { role: 'Directora', bio: null },
        EN: null,
      });
      expect(await publicIds('en')).toEqual([]);

      const last = await patch({ ES: null }).expect(400);
      expect(last.body.details.fields).toEqual(['translations.ES']);
      expect(last.body.message[0]).toMatch(/^translations\.ES /);
      expect(await publicIds('es')).toEqual([id]);

      const noRole = await patch({ EN: { bio: 'x' } }).expect(400);
      expect(noRole.body.details.fields).toEqual(['translations.EN.role']);
    });

    it('401 without a token and 403 for EDITOR on every mutation', async () => {
      const id = await create();
      await http().get('/api/v1/admin/team').expect(401);
      // One at a time: building them all first would share a closing server.
      await http().post('/api/v1/admin/team').set(editor).send({}).expect(403);
      await http()
        .patch(`/api/v1/admin/team/${id}`)
        .set(editor)
        .send({})
        .expect(403);
      await http().delete(`/api/v1/admin/team/${id}`).set(editor).expect(403);
      await http()
        .put('/api/v1/admin/team/order')
        .set(editor)
        .send({ ids: [id] })
        .expect(403);
      expect(await prisma.teamMember.count()).toBe(1);
    });
  });
});
