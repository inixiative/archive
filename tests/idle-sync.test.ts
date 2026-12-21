import { expect, test } from 'bun:test';
import { type SyncBackoff, syncArchives } from '../src/client';
import type { ArchiveDestination } from '../src/config';
import { type ArchiveSnapshot, archiveSnapshotSchema } from '../src/index';
import { createArchiveHandler } from '../src/server';
import { ArchiveStore } from '../src/store';
import { freshStore, testDatabaseUrl } from './db';
import { meteredDatabase } from './metered';
import { routeWhole, routing } from './routing';

const token = 'idle-sync-test-token-at-least-32-characters';
const TRANSCRIPT = 'Port the parser to Postgres. '.repeat(8_000);

const session = (sessionId: string, text: string, lineage?: ArchiveSnapshot['lineage']) =>
  archiveSnapshotSchema.parse({
    schemaVersion: 1,
    sourceId: '1ae3ac76-faa8-4498-8072-425ab35f453c',
    source: 'claude-code',
    sessionId,
    title: sessionId,
    projectId: 'idle',
    tags: [],
    capturedAt: 1,
    coverage: { reasoning: 'unavailable', completeness: 'recorded', omissions: [] },
    entries: [{ id: `${sessionId}-1`, kind: 'user', text, timestamp: 1, sourceRef: 'line:1' }],
    ...(lineage ? { lineage } : {}),
  });

test('an idle sync pass reads nothing back: not a delivered part, nor the transcript it was cut from', async () => {
  const local = await freshStore();
  const remote = await freshStore('remote');
  process.env.ARCHIVE_IDLE_TEST_TOKEN = token;
  const handler = createArchiveHandler(remote, token);
  let down = false;
  const server = Bun.serve({
    port: 0,
    fetch: (request) => (down ? new Response(null, { status: 503 }) : handler(request)),
  });
  const metered = meteredDatabase(testDatabaseUrl('main'));
  // The store `serve` syncs with, reached through the meter.
  const syncing = new ArchiveStore(`${metered.url}?connection_limit=1`);
  try {
    const destination: ArchiveDestination = {
      kind: 'archive',
      organizationId: 'idle',
      url: server.url.href,
      tokenEnv: 'ARCHIVE_IDLE_TEST_TOKEN',
    };
    const reconciled = new Map<string, number>();
    const backoff: SyncBackoff = new Map();
    const pass = () => syncArchives(syncing, routing([destination]), { backoff, reconciled });
    const idleBytes = () =>
      metered.bytesDuring(async () => {
        expect(await pass()).toEqual([]);
      });
    const parent = await local.capture(session('parent', TRANSCRIPT));
    await routeWhole(local, parent.id, ['idle']);
    const spawn = async (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        const child = await local.capture(
          session(`parent/agent-${i}`, 'Port it', {
            kind: 'subagent',
            parentSessionId: 'parent',
            rootSessionId: 'parent',
            parentEntryId: 'parent-1',
          }),
        );
        await routeWhole(local, child.id, ['idle']);
      }
    };

    await spawn(0, 2);
    // Delivering a subagent's part reads its parent's transcript, so the meter does see one.
    const delivering = await metered.bytesDuring(async () => {
      expect((await pass()).map((r) => r.status)).toEqual(['published', 'published', 'published']);
    });
    expect(delivering).toBeGreaterThan(TRANSCRIPT.length);
    const few = await idleBytes();
    expect(few).toBeLessThan(20_000);

    // Four times the delivered history costs an idle pass the same.
    await spawn(2, 8);
    expect(await pass()).toHaveLength(6);
    expect(await idleBytes()).toBeLessThan(few + 1_000);

    // A part held because its parent's plan is not checked reads no transcript while it waits.
    await spawn(8, 9);
    await local.db.routingPlan.update({
      where: { archiveId: parent.id },
      data: { status: 'held' },
    });
    const held = await metered.bytesDuring(async () => {
      expect((await pass()).map((r) => r.status)).toEqual([
        'held: not checked by the sensitivity pass',
      ]);
    });
    expect(held).toBeLessThan(20_000);

    // Nor does one waiting out its destination's outage.
    await local.db.routingPlan.update({
      where: { archiveId: parent.id },
      data: { status: 'valid' },
    });
    down = true;
    expect((await pass())[0]?.status).toStartWith('failed');
    const deferred = await metered.bytesDuring(async () => {
      expect((await pass())[0]?.status).toStartWith('deferred');
    });
    expect(deferred).toBeLessThan(20_000);
  } finally {
    await syncing.close();
    metered.close();
    server.stop(true);
    delete process.env.ARCHIVE_IDLE_TEST_TOKEN;
  }
});
