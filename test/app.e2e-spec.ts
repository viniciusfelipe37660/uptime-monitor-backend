import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ThrottlerGuard } from '@nestjs/throttler';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { PrismaService } from './../src/prisma/prisma.service.js';

describe('API (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    // The login limit (5/min) would block the accounts created below
    vi.spyOn(ThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    // Checks are covered by checks.service.spec.ts; keep the real cron quiet
    for (const job of app.get(SchedulerRegistry).getCronJobs().values()) await job.stop();
  });
  afterAll(() => app.close());

  /** Agent with a CSRF token and, given an email, a logged-in account. */
  async function client(email?: string) {
    const agent = request.agent(app.getHttpServer());
    const first = await agent.get('/health');
    const cookies = first.headers['set-cookie'] as unknown as string[];
    const csrf = cookies.join(';').match(/csrf_token=([^;]+)/)![1];
    const post = (path: string, body: object) =>
      agent.post(path).set('X-CSRF-Token', csrf).send(body);
    const remove = (path: string) => agent.delete(path).set('X-CSRF-Token', csrf);
    if (email) {
      await post('/auth/register', { email, password: 'senha-de-teste-123' }).expect(201);
    }
    const put = (path: string, body: object) =>
      agent.put(path).set('X-CSRF-Token', csrf).send(body);
    return { agent, post, put, remove };
  }

  it('keeps the session cookie for as long as the token lasts', async () => {
    const { post } = await client();
    const res = await post('/auth/register', {
      email: 'sessao@teste.com',
      password: 'senha-de-teste-123',
    });
    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('access_token='),
    )!;
    expect(cookie).toContain('HttpOnly');
    const days = (Date.parse(cookie.match(/Expires=([^;]+)/)![1]) - Date.now()) / 86_400_000;
    expect(days).toBeCloseTo(7, 1);
  });

  it('rejects requests without login or without a CSRF token', async () => {
    const { agent } = await client();
    await agent.get('/projects').expect(401);
    await agent.post('/auth/login').send({ email: 'a@a.com', password: 'x' }).expect(403);
  });

  it("hides one user's projects and monitors from another", async () => {
    const owner = await client('dono@teste.com');
    const stranger = await client('estranho@teste.com');
    const project = (await owner.post('/projects', { name: 'Loja', slug: 'loja' }).expect(201)).body;
    const monitor = await prisma.monitor.create({
      data: { projectId: project.id, name: 'Site', url: 'https://example.com' },
    });

    await stranger.agent.get(`/projects/${project.id}`).expect(404);
    await stranger.agent.get(`/projects/${project.id}/monitors`).expect(404);
    await stranger.agent.get(`/monitors/${monitor.id}/checks`).expect(404);
    await stranger.agent.get(`/monitors/${monitor.id}/incidents`).expect(404);
    await stranger.remove(`/monitors/${monitor.id}`).expect(404);
    await stranger.remove(`/projects/${project.id}`).expect(404);
    expect((await stranger.agent.get('/projects').expect(200)).body).toEqual([]);
    await owner.agent.get(`/monitors/${monitor.id}`).expect(200);
  });

  it('deletes a monitor together with its history', async () => {
    const owner = await client('apagar@teste.com');
    const { id: projectId } = (await owner.post('/projects', { name: 'Apagar', slug: 'apagar' })).body;
    const { id } = await prisma.monitor.create({
      data: {
        projectId,
        name: 'Site',
        url: 'https://example.com',
        checks: { create: { isUp: false } },
        incidents: { create: { cause: 'HTTP 404' } },
      },
    });
    await owner.remove(`/monitors/${id}`).expect(200);
    await owner.agent.get(`/monitors/${id}`).expect(404);
    expect(await prisma.check.count({ where: { monitorId: id } })).toBe(0);
    expect(await prisma.incident.count({ where: { monitorId: id } })).toBe(0);
  });

  it('reports the latest check of each monitor', async () => {
    const owner = await client('checks@teste.com');
    const project = (await owner.post('/projects', { name: 'API', slug: 'api' })).body;
    const create = (name: string) =>
      prisma.monitor.create({ data: { projectId: project.id, name, url: 'https://example.com' } });
    const checked = await create('com checagem');
    await create('sem checagem');
    await prisma.check.createMany({
      data: [
        { monitorId: checked.id, isUp: true, checkedAt: new Date('2026-01-01') },
        { monitorId: checked.id, isUp: false, checkedAt: new Date('2026-01-02') },
      ],
    });

    const { body } = await owner.agent.get(`/projects/${project.id}/monitors`).expect(200);
    expect(body.map((m: any) => m.lastCheck?.isUp ?? null)).toEqual([false, null]);
  });

  it('shows a public status page without private data', async () => {
    const { body } = await request(app.getHttpServer()).get('/status/loja').expect(200);
    expect(body.monitors[0]).toMatchObject({ name: 'Site', intervalSeconds: 300, checks: [] });
    expect(JSON.stringify(body)).not.toMatch(/userId|email|example\.com/);
  });

  it('turns Discord alerts on and off without exposing the webhook', async () => {
    const discord = vi.spyOn(globalThis, 'fetch');
    const owner = await client('alertas@teste.com');
    const stranger = await client('curioso@teste.com');
    const { id } = (await owner.post('/projects', { name: 'Alertas', slug: 'alertas' })).body;
    const path = `/projects/${id}/alerts`;
    const discordWebhookUrl = 'https://discord.com/api/webhooks/123/token-secreto';
    const saved = async () =>
      (await prisma.project.findUniqueOrThrow({ where: { id } })).discordWebhookUrl;

    // Not Discord, not the owner: nothing is sent
    for (const url of ['https://evil.com/api/webhooks/1/a', 'https://discord.com.evil.com/api/webhooks/1/a', 'http://discord.com/api/webhooks/1/a']) {
      await owner.put(path, { discordWebhookUrl: url }).expect(400);
    }
    await stranger.put(path, { discordWebhookUrl }).expect(404);
    await stranger.remove(path).expect(404);
    expect(discord).not.toHaveBeenCalled();

    // Discord refuses the test message: not saved
    discord.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await owner.put(path, { discordWebhookUrl }).expect(400);
    expect(await saved()).toBeNull();

    discord.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const enabled = await owner.put(path, { discordWebhookUrl }).expect(200);
    expect(enabled.body.discordAlerts).toBe(true);
    expect(await saved()).toBe(discordWebhookUrl);

    const monitor = await prisma.monitor.create({
      data: { projectId: id, name: 'Site', url: 'https://example.com' },
    });
    const responses = [
      enabled,
      await owner.agent.get(`/monitors/${monitor.id}`).expect(200),
      await owner.agent.get(`/projects/${id}/monitors`).expect(200),
      await owner.agent.get('/projects'),
      await owner.agent.get(`/projects/${id}`),
      await owner.agent.get('/status/alertas'),
    ];
    for (const { text } of responses) expect(text).not.toMatch(/token-secreto|discordWebhookUrl/);

    expect((await owner.remove(path).expect(200)).body.discordAlerts).toBe(false);
    expect(await saved()).toBeNull();
    discord.mockRestore();
  });

  it('refuses to monitor an internal address', async () => {
    const owner = await client('ssrf@teste.com');
    const project = (await owner.post('/projects', { name: 'X', slug: 'ssrf' })).body;
    await owner
      .post(`/projects/${project.id}/monitors`, {
        name: 'metadata',
        url: 'http://169.254.169.254/latest',
        intervalSeconds: 60,
      })
      .expect(400);
  });
});
