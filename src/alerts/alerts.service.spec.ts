import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertsService, formatDuration } from './alerts.service.js';

const target = {
  webhookUrl: 'https://discord.com/api/webhooks/1/segredo',
  monitorName: 'Loja @everyone',
  monitorUrl: 'https://loja.com',
};
const reply = (status: number) => new Response(null, { status });

describe('AlertsService', () => {
  const fetchMock = vi.fn();
  let service: AlertsService;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    service = new AlertsService();
    service['retryDelayMs'] = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('says what went down and why, without allowing mentions', async () => {
    fetchMock.mockResolvedValue(reply(204));
    expect(await service.sendDown(target, 'HTTP 500')).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(url).toBe(target.webhookUrl);
    expect(body.embeds[0].title).toContain('Loja');
    expect(body.embeds[0].description).toContain('HTTP 500');
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it('retries when Discord is limiting or unavailable', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(429))
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(reply(204));
    expect(await service.sendRecovered(target, 60_000)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up at once on a deleted webhook and keeps the URL out of the log', async () => {
    const warn = vi.spyOn(service['logger'], 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(reply(404));
    expect(await service.sendDown(target)).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('segredo');
  });

  it.each([
    [20_000, 'menos de 1 minuto'],
    [5 * 60_000, '5 min'],
    [125 * 60_000, '2h 5min'],
    [27 * 3_600_000, '1d 3h'],
  ])('formats %i ms as %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});
