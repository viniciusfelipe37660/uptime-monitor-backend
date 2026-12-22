import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AlertsService } from '../alerts/alerts.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { checkUrlIsSafe } from '../common/utils/url-safety.js';
import { safeFetch } from '../common/utils/safe-fetch.js';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 2;
// The cron fires once a minute but never at the exact same millisecond. Without
// this slack a 60s monitor is "59.9s old" on the next tick and skips it.
const SCHEDULE_TOLERANCE_MS = 30_000;

interface DueMonitor {
  id: string;
  name: string;
  url: string;
  project: { discordWebhookUrl: string | null };
}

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

  /** Wait before confirming a failure, so a brief glitch is not an outage. */
  private recheckDelayMs = 5_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async runDueChecks() {
    const monitors = await this.prisma.monitor.findMany({
      where: { isActive: true },
      include: { project: { select: { discordWebhookUrl: true } } },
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
  private async checkMonitor(monitor: DueMonitor, startedAt: Date) {
    const openIncident = await this.prisma.incident.findFirst({
      where: { monitorId: monitor.id, resolvedAt: null },
    });

    let result = await this.performCheck(monitor.url);
    if (!result.isUp && !openIncident) {
      await new Promise((resolve) => setTimeout(resolve, this.recheckDelayMs));
      result = await this.performCheck(monitor.url);
    }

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

    await this.reconcileIncident(
      monitor,
      openIncident,
      result.isUp,
      result.error,
    );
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
    monitor: DueMonitor,
    openIncident: { id: string; startedAt: Date } | null,
    isUp: boolean,
    cause?: string,
  ) {
    const webhookUrl = monitor.project.discordWebhookUrl;
    const target = webhookUrl && {
      webhookUrl,
      monitorName: monitor.name,
      monitorUrl: monitor.url,
    };

    if (!isUp && !openIncident) {
      await this.prisma.incident.create({
        data: { monitorId: monitor.id, cause },
      });
      this.logger.warn(`Monitor ${monitor.id} is DOWN: ${cause}`);
      if (target) await this.alerts.sendDown(target, cause);
    }

    if (isUp && openIncident) {
      const resolvedAt = new Date();
      await this.prisma.incident.update({
        where: { id: openIncident.id },
        data: { resolvedAt },
      });
      this.logger.log(`Monitor ${monitor.id} recovered`);
      if (target) {
        await this.alerts.sendRecovered(
          target,
          resolvedAt.getTime() - openIncident.startedAt.getTime(),
        );
      }
    }
  }
}
