import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service.js';
import { checkUrlIsSafe } from '../common/utils/url-safety.js';
import { safeFetch } from '../common/utils/safe-fetch.js';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 2;
// The cron fires once a minute but never at the exact same millisecond. Without
// this slack a 60s monitor is "59.9s old" on the next tick and skips it.
const SCHEDULE_TOLERANCE_MS = 30_000;

interface CheckResult {
  isUp: boolean;
  statusCode?: number;
  responseTimeMs?: number;
  error?: string;
}

/** fetch reports every network failure as "fetch failed"; the reason is in cause. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'Unknown error';
  if (err.name === 'AbortError') return 'Request timed out';
  return err.cause instanceof Error && err.cause.message
    ? err.cause.message
    : err.message;
}

@Injectable()
export class ChecksService {
  private readonly logger = new Logger(ChecksService.name);

  /** Monitors being checked right now, so a slow run never overlaps itself. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async runDueChecks() {
    const monitors = await this.prisma.monitor.findMany({
      where: { isActive: true },
    });

    const startedAt = new Date();
    const due = monitors.filter((m) => {
      if (this.inFlight.has(m.id)) return false;
      if (!m.lastCheckedAt) return true;
      const elapsedMs = startedAt.getTime() - m.lastCheckedAt.getTime();
      return elapsedMs >= m.intervalSeconds * 1000 - SCHEDULE_TOLERANCE_MS;
    });

    const results = await Promise.allSettled(
      due.map(async (monitor) => {
        this.inFlight.add(monitor.id);
        try {
          await this.checkMonitor(monitor, startedAt);
        } finally {
          this.inFlight.delete(monitor.id);
        }
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error('Failed to record a check', result.reason);
      }
    }
  }

  // startedAt is when the run began, not when the request finished: otherwise
  // the response time would push every following check later.
  private async checkMonitor(
    monitor: { id: string; url: string },
    startedAt: Date,
  ) {
    const result = await this.performCheck(monitor.url);

    await this.prisma.$transaction([
      this.prisma.monitor.update({
        where: { id: monitor.id },
        data: { lastCheckedAt: startedAt },
      }),
      this.prisma.check.create({
        data: {
          monitorId: monitor.id,
          isUp: result.isUp,
          statusCode: result.statusCode,
          responseTimeMs: result.responseTimeMs,
          error: result.error,
        },
      }),
    ]);

    await this.reconcileIncident(monitor.id, result.isUp, result.error);
  }

  private async performCheck(
    url: string,
    hop = 0,
  ): Promise<CheckResult> {
    const safety = await checkUrlIsSafe(url);
    if (!safety.safe) {
      return { isUp: false, error: `Blocked: ${safety.reason}` };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const start = Date.now();

    try {
      const response = await safeFetch(url, controller.signal);
      const responseTimeMs = Date.now() - start;

      if (response.status >= 300 && response.status < 400) {
        const { location } = response;
        if (location && hop < MAX_REDIRECTS) {
          const nextUrl = new URL(location, url).toString();
          return this.performCheck(nextUrl, hop + 1);
        }
      }

      const isUp = response.status >= 200 && response.status < 400;
      return {
        isUp,
        statusCode: response.status,
        responseTimeMs,
        error: isUp ? undefined : `HTTP ${response.status}`,
      };
    } catch (err) {
      return {
        isUp: false,
        responseTimeMs: Date.now() - start,
        error: describeError(err),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async reconcileIncident(
    monitorId: string,
    isUp: boolean,
    cause?: string,
  ) {
    const openIncident = await this.prisma.incident.findFirst({
      where: { monitorId, resolvedAt: null },
    });

    if (!isUp && !openIncident) {
      await this.prisma.incident.create({
        data: { monitorId, cause },
      });
      this.logger.warn(`Monitor ${monitorId} is DOWN: ${cause}`);
    }

    if (isUp && openIncident) {
      await this.prisma.incident.update({
        where: { id: openIncident.id },
        data: { resolvedAt: new Date() },
      });
      this.logger.log(`Monitor ${monitorId} recovered`);
    }
  }
}
