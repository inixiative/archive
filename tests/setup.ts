import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startThrowawayPostgres } from './postgres';

// Isolate every Archive test from the developer's live `~/.inixiative/daemon` config and state.
if (!process.env.INIXIATIVE_DAEMON_HOME) {
  const daemonHome = mkdtempSync(join(tmpdir(), 'archive-test-daemon-'));
  process.env.INIXIATIVE_DAEMON_HOME = daemonHome;
  afterAll(() => {
    rmSync(daemonHome, { recursive: true, force: true });
  });
}

// Set before ./db reads it. CI brings its own server.
if (!process.env.ARCHIVE_TEST_DATABASE_URL) {
  const postgres = await startThrowawayPostgres();
  process.env.ARCHIVE_TEST_DATABASE_URL = postgres.url;
  afterAll(postgres.remove, 60_000);
}
const { prepareTestDatabases } = await import('./db');
await prepareTestDatabases();
