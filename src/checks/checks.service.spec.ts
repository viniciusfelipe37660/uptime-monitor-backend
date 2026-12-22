import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';

const safeFetch = vi.fn();
vi.mock('../common/utils/safe-fetch.js', () => ({ safeFetch }));
vi.mock('../common/utils/url-safety.js', () => ({
  checkUrlIsSafe: async (url: string) =>
    url.includes('interno')
      ? { safe: false, reason: 'private address' }
      : { safe: true },
}));

const { ChecksService } = await import('./checks.service.js');

const MINUTE = 60_000;
const START = Date.parse('2026-01-01T00:00:00Z');
const ok = { status: 200, location: null };

/** Minimal in-memory stand-in for the tables the worker touches. */
function createDatabase(intervalSeconds = 60) {
  const monitor = {
    id: 'm1',
    url: 'https://example.com',
    intervalSeconds,
    isActive: true,
    lastCheckedAt: null as Date | null,
  };
  const checks: Array<{ isUp: boolean; error?: string }> = [];
  const incidents: Array<{ id: number; resolvedAt: Date | null; cause?: string }> = [];
  const prisma = {
    monitor: {
      findMany: async () => [{ ...monitor }],
      update: async ({ data }: any) => Object.assign(monitor, data),
    },
    check: { create: async ({ data }: any) => checks.push(data) },
    incident: {
      findFirst: async () => incidents.find((i) => !i.resolvedAt) ?? null,
      create: async ({ data }: any) =>
        incidents.push({ id: incidents.length, resolvedAt: null, ...data }),
      update: async ({ where, data }: any) => Object.assign(incidents[where.id], data),
    },
    $transaction: (operations: Promise<unknown>[]) => Promise.all(operations),
  };
  const service = new ChecksService(prisma as unknown as PrismaService);
  return { service, monitor, checks, incidents };
}

describe('ChecksService', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    safeFetch.mockReset().mockResolvedValue(ok);
    return () => vi.useRealTimers();
  });

  it.each([
    [60, 60],
    [300, 12],
    [900, 4],
  ])('checks a %is monitor %i times in an hour', async (interval, expected) => {
    const { service, checks } = createDatabase(interval);
    // Slow answers and a cron that is a few milliseconds early or late
    safeFetch.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 2_000);
      return ok;
    });
    for (let minute = 0; minute < 60; minute++) {
      vi.setSystemTime(START + minute * MINUTE + (minute % 2 ? 1 : 15));
      await service.runDueChecks();
    }
    expect(checks).toHaveLength(expected);
  });

  it('does not start a second check while the first is still running', async () => {
    const { service, checks } = createDatabase();
    let finish!: (value: typeof ok) => void;
    safeFetch.mockReturnValue(new Promise((resolve) => (finish = resolve)));

    const first = service.runDueChecks();
    await vi.waitFor(() => expect(safeFetch).toHaveBeenCalledOnce());
    vi.setSystemTime(START + MINUTE);
    await service.runDueChecks();
    finish(ok);
    await first;

    expect(safeFetch).toHaveBeenCalledOnce();
    expect(checks).toHaveLength(1);
  });

  it('opens one incident per outage and resolves it on recovery', async () => {
    const { service, incidents } = createDatabase();
    const run = async (minute: number, status: number) => {
      vi.setSystemTime(START + minute * MINUTE);
      safeFetch.mockResolvedValue({ status, location: null });
      await service.runDueChecks();
    };

    await run(0, 500);
    await run(1, 500);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ resolvedAt: null, cause: 'HTTP 500' });

    await run(2, 200);
    expect(incidents).toHaveLength(1);
    expect(incidents[0].resolvedAt).not.toBeNull();
  });

  it('records the real reason of a network failure', async () => {
    const { service, checks } = createDatabase();
    safeFetch.mockRejectedValue(
      new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }),
    );
    await service.runDueChecks();
    expect(checks[0]).toMatchObject({ isUp: false, error: 'connect ECONNREFUSED' });
  });

  it('never follows a redirect to a blocked address', async () => {
    const { service, checks } = createDatabase();
    safeFetch.mockResolvedValue({ status: 302, location: 'http://interno/' });
    await service.runDueChecks();
    expect(safeFetch).toHaveBeenCalledOnce();
    expect(checks[0]).toMatchObject({ isUp: false, error: 'Blocked: private address' });
  });
});
