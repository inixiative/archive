import { afterAll } from 'bun:test';
import { startThrowawayPostgres } from './postgres';

// Set before ./db reads it. CI brings its own server.
if (!process.env.ARCHIVE_TEST_DATABASE_URL) {
  const postgres = await startThrowawayPostgres();
  process.env.ARCHIVE_TEST_DATABASE_URL = postgres.url;
  afterAll(postgres.remove, 60_000);
}
const { prepareTestDatabases } = await import('./db');
await prepareTestDatabases();
