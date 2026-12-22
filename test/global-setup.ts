import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { TEST_DATABASE } from './database.js';

/** Starts a throwaway Postgres (no Docker needed) and applies the migrations. */
export default async function setup() {
  const databaseDir = mkdtempSync(path.join(tmpdir(), 'uptime-test-'));
  const postgres = new EmbeddedPostgres({
    databaseDir,
    user: TEST_DATABASE.user,
    password: TEST_DATABASE.password,
    port: TEST_DATABASE.port,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
  });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase(TEST_DATABASE.name);

  const client = postgres.getPgClient(TEST_DATABASE.name);
  await client.connect();
  const root = path.resolve('prisma/migrations');
  const migrations = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of migrations) {
    await client.query(readFileSync(path.join(root, name, 'migration.sql'), 'utf8'));
  }
  await client.end();

  return async () => {
    await postgres.stop();
    rmSync(databaseDir, { recursive: true, force: true });
  };
}
