import { Injectable, Logger } from '@nestjs/common';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 10_000;

const RED = 0xef4444;
const GREEN = 0x10b981;
const GRAY = 0x71717a;

interface Embed {
  title: string;
  description: string;
  color: number;
}

interface AlertTarget {
  webhookUrl: string;
  monitorName: string;
  monitorUrl: string;
}

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'menos de 1 minuto';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}min`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * Sends messages to Discord webhooks. The webhook URL is a credential (anyone
 * holding it can post to the channel), so it must never reach the logs.
 */
@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);
  private retryDelayMs = 1_000;

  sendTest(webhookUrl: string, projectName: string) {
    return this.send(webhookUrl, {
      title: '🔔 Alertas ativados',
      description: `Este canal vai receber os avisos do projeto **${projectName}**.`,
      color: GRAY,
    });
  }

  sendDown(target: AlertTarget, cause?: string) {
    return this.send(target.webhookUrl, {
      title: `🔴 ${target.monitorName} está fora do ar`,
      description: `${target.monitorUrl}\n**Motivo:** ${(cause ?? 'desconhecido').slice(0, 500)}`,
      color: RED,
    });
  }

  sendRecovered(target: AlertTarget, downtimeMs: number) {
    return this.send(target.webhookUrl, {
      title: `🟢 ${target.monitorName} voltou ao ar`,
      description: `${target.monitorUrl}\n**Ficou fora por:** ${formatDuration(downtimeMs)}`,
      color: GREEN,
    });
  }

  /** Returns whether Discord accepted the message. Never throws. */
  private async send(webhookUrl: string, embed: Embed): Promise<boolean> {
    let failure = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let delayMs = this.retryDelayMs * attempt;
      try {
        const response = await fetch(webhookUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { 'content-type': 'application/json' },
          // Names come from users: never let them ping @everyone
          body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) return true;

        failure = `HTTP ${response.status}`;
        // Other 4xx mean a deleted or wrong webhook: retrying cannot help
        if (response.status !== 429 && response.status < 500) break;
        const retryAfterMs = Number(response.headers.get('retry-after')) * 1_000;
        if (retryAfterMs > 0) delayMs = Math.min(retryAfterMs, MAX_RETRY_DELAY_MS);
      } catch (err) {
        failure = err instanceof Error ? err.name : 'unknown error';
      }
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    this.logger.warn(`Discord alert not delivered: ${failure}`);
    return false;
  }
}
