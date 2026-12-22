import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { safeFetch } from './safe-fetch.js';

describe('safeFetch', () => {
  let server: Server;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      hits++;
      res.end('secret');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  // Same situation as DNS rebinding: the URL already passed the first check,
  // and the name resolves to a private address when the socket opens.
  it('refuses to connect when the hostname resolves to a private address', async () => {
    const { port } = server.address() as AddressInfo;
    await expect(
      safeFetch(`http://localhost:${port}`, AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({
      cause: { message: 'Target resolves to a private or reserved IP address' },
    });
    expect(hits).toBe(0);
  });
});
