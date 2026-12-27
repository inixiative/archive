import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncArchives } from '../src/client';
import {
  type CollectionSource,
  type CollectorCache,
  collectSessions,
  collectSessionsForPeers,
} from '../src/collector';
import { type Routing, routingSchema } from '../src/config';
import { RUN_TAGS } from '../src/exemption';
import { importTranscript } from '../src/import';
import type { InstructionFile } from '../src/instructions';
import { ArchiveClient } from '../src/remote';
import { runRouting, sensitivityKey } from '../src/route';
import { createArchiveHandler } from '../src/server';
import type { ArchiveStore } from '../src/store';
import { runSuggestions, type SuggestModel } from '../src/suggest';
import { freshStore } from './db';
import { signetKingdom } from './kingdom';

const token = 'instructions-test-token-of-at-least-32-characters';
const START = Date.UTC(2026, 10, 20);
const at = (minute: number) => new Date(START + minute * 60_000).toISOString();

type Given = { type: string; path: string; content: string };
const rules = (content: string, path = '/w/CLAUDE.md', type = 'Project'): Given => ({
  type,
  path,
  content,
});
/** A Claude Code session's log: its instruction records by minute, then one exchange. */
const transcript = (
  sessionId: string,
  given: Given[][],
  { cwd = '/w', said = 'Fix the parser', ...extra }: Record<string, unknown> = {},
) =>
  [
    ...given.map((files, minute) => ({
      type: 'attachment',
      uuid: `${sessionId}-i${minute}`,
      timestamp: at(minute),
      attachment: { type: 'instructions', files, ...(minute ? { changed: true } : {}) },
    })),
    {
      type: 'user',
      uuid: `${sessionId}-u`,
      timestamp: at(60),
      message: { role: 'user', content: said },
    },
    {
      type: 'assistant',
      uuid: `${sessionId}-a`,
      timestamp: at(61),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed the parser.' }] },
    },
  ]
    .map((row) => JSON.stringify({ sessionId, cwd, ...extra, ...row }))
    .join('\n');

/** A deeper folder's file, as Claude Code records it when a session first reads there. */
const nested = (sessionId: string, file: Given, minute: number) =>
  JSON.stringify({
    sessionId,
    cwd: '/w',
    type: 'attachment',
    uuid: `${sessionId}-n${minute}`,
    timestamp: at(minute),
    attachment: { type: 'nested_memory', path: file.path, content: file, displayPath: file.path },
  });

const givenBy = (log: string) => {
  const instructions: InstructionFile[] = [];
  const snapshot = importTranscript(log, {
    instructions,
    source: 'claude-code',
    sourceId: Bun.randomUUIDv7(),
    projectId: 'inixiative',
  });
  return { instructions, snapshot };
};

/** An Archive server over a fresh store, and a collector's history directory. */
async function setup(options: { keep?: boolean; routing?: Routing } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'archive-instructions-'));
  const history = join(directory, 'history');
  mkdirSync(history);
  const destinationsFile = join(directory, 'destinations.json');
  if (options.routing) writeFileSync(destinationsFile, JSON.stringify(options.routing));
  const store = await freshStore();
  const config = { destinationsFile, kingdomDirectory: directory, keepInstructions: options.keep };
  let handler = createArchiveHandler(store, token, config);
  const actions: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      actions.push(new URL(request.url).pathname.replace('/api/v1/archive/', ''));
      return handler(request);
    },
  });
  const project: CollectionSource = {
    directory: history,
    source: 'claude-code',
    projectRoots: ['/w'],
    projectId: 'inixiative',
  };
  const cache: CollectorCache = new Map();
  const client = new ArchiveClient({ url: server.url.href, token });
  const collectOptions = { cache, harness: () => 'subscription' as const };
  return {
    directory,
    store,
    actions,
    client,
    project,
    collectOptions,
    keep: () => {
      handler = createArchiveHandler(store, token, { ...config, keepInstructions: true });
    },
    write: (name: string, text: string) => {
      mkdirSync(join(history, name, '..'), { recursive: true });
      writeFileSync(join(history, `${name}.jsonl`), text);
    },
    collect: (source = project) => collectSessions(client, source, collectOptions),
    async close() {
      await server.stop(true);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const idOf = async (store: ArchiveStore, sessionId: string) =>
  (await store.list({ exempt: 'include' })).find((row) => row.sessionId === sessionId)!.id;
const listOf = async (store: ArchiveStore, sessionId: string) =>
  (await store.instructions(await idOf(store, sessionId)))!.map(
    ({ path, text, givenAt }) => [path, text, new Date(givenAt).toISOString()] as const,
  );
const versions = async (store: ArchiveStore) =>
  (await store.db.instructionVersion.findMany()).map(({ text }) => text).sort();

test('only a person’s and a folder’s instruction files are read, by an explicit list', () => {
  const { instructions, snapshot } = givenBy(
    transcript('typed', [
      [
        rules('Use tabs.', '/home/a/.claude/CLAUDE.md', 'User'),
        rules('Use Bun.'),
        rules('A remembered fact.', '/home/a/.claude/memory/MEMORY.md', 'AutoMem'),
        rules('A local note.', '/w/CLAUDE.local.md', 'Local'),
        rules('A later kind.', '/w/later.md', 'Managed'),
        rules('No type.', '/w/none.md', ''),
      ],
    ]),
  );
  expect(instructions.map(({ type, text }) => [type, text])).toEqual([
    ['User', 'Use tabs.'],
    ['Project', 'Use Bun.'],
  ]);
  expect(JSON.stringify(snapshot)).not.toContain('Use Bun.');
});

test('a deeper folder’s file is there from when the session first read in that folder', () => {
  const deeper = (minute: number, type = 'Project') =>
    nested('deep', rules('Deeper.', '/w/apps/CLAUDE.md', type), minute);
  const { instructions } = givenBy(
    [transcript('deep', [[rules('One.')]]), deeper(70, 'Local'), deeper(71), deeper(72)].join('\n'),
  );
  expect(instructions).toMatchObject([
    { path: '/w/CLAUDE.md', text: 'One.' },
    { path: '/w/apps/CLAUDE.md', text: 'Deeper.', givenAt: START + 71 * 60_000 },
  ]);
});

test('a file that changes during a session is there once per version, at the log’s own time', () => {
  const nested = rules('Nested.', '/w/apps/CLAUDE.md');
  const { instructions } = givenBy(
    transcript('changed', [
      [rules('One.'), nested],
      [rules('One.'), nested],
      [rules('Two.')],
      [rules('One.')],
    ]),
  );
  expect(
    instructions.map(({ path, text, givenAt }) => [path, text, new Date(givenAt).toISOString()]),
  ).toEqual([
    ['/w/CLAUDE.md', 'One.', at(0)],
    ['/w/apps/CLAUDE.md', 'Nested.', at(0)],
    ['/w/CLAUDE.md', 'Two.', at(2)],
    ['/w/CLAUDE.md', 'One.', at(3)],
  ]);
});

test('sessions archived before get their lists: unchanged, cached and held ones alike', async () => {
  const archive = await setup();
  try {
    archive.write('one', transcript('one', [[rules('Shared.')]]));
    archive.write('two', transcript('two', [[rules('Shared.')], [rules('Changed.')]]));
    archive.write(
      'one/subagents/agent-x1',
      transcript('one', [[rules('Agent.')]], {
        isSidechain: true,
        agentId: 'x1',
      }),
    );
    expect(await archive.collect()).toMatchObject({ imported: 3, failed: 0 });
    expect(await versions(archive.store)).toEqual([]);
    expect(archive.actions.filter((action) => action.startsWith('instructions'))).toEqual([]);

    archive.keep();
    expect(await archive.collect()).toMatchObject({ imported: 0, unchanged: 3, failed: 0 });
    expect(await listOf(archive.store, 'one')).toEqual([['/w/CLAUDE.md', 'Shared.', at(0)]]);
    expect(await listOf(archive.store, 'two')).toEqual([
      ['/w/CLAUDE.md', 'Shared.', at(0)],
      ['/w/CLAUDE.md', 'Changed.', at(1)],
    ]);
    expect(await listOf(archive.store, 'one/agent-x1')).toEqual([
      ['/w/CLAUDE.md', 'Agent.', at(0)],
    ]);
    // Each version once, whoever was given it.
    expect(await versions(archive.store)).toEqual(['Agent.', 'Changed.', 'Shared.']);
    expect((await archive.store.head(await idOf(archive.store, 'one')))?.revision).toBe(1);

    // Sent once: a collector that reads every log again finds the lists there.
    const kept = () => archive.actions.filter((action) => action === 'instructions/keep').length;
    expect(kept()).toBe(3);
    archive.collectOptions.cache.clear();
    expect(await archive.collect()).toMatchObject({ unchanged: 3 });
    expect(kept()).toBe(3);

    // A session another project holds keeps its project and gets its list too.
    await archive.store.db.archive.updateMany({ data: { instructionsKey: null } });
    await archive.store.db.sessionInstruction.deleteMany();
    archive.collectOptions.cache.clear();
    const other = { ...archive.project, projectId: 'other' };
    expect(await archive.collect(other)).toMatchObject({ held: 3, failed: 0 });
    expect(await listOf(archive.store, 'one')).toHaveLength(1);
    expect(new Set((await archive.store.list()).map((row) => row.projectId))).toEqual(
      new Set(['inixiative']),
    );
  } finally {
    await archive.close();
  }
});

test('secrets are scrubbed before anything is stored', async () => {
  const archive = await setup({ keep: true });
  try {
    const secrets = [`kingdom_${'k'.repeat(43)}`, `ghp_${'g'.repeat(36)}`];
    archive.write('secret', transcript('secret', [[rules(`Use ${secrets.join(' and ')} here.`)]]));
    expect(await archive.collect()).toMatchObject({ imported: 1 });
    const [version] = await versions(archive.store);
    expect(version).toStartWith('Use ');
    expect(version).toEndWith(' here.');
    for (const secret of secrets) expect(await tablesHolding(archive.store, secret)).toEqual([]);
  } finally {
    await archive.close();
  }
});

test('a version goes when no session’s list names it, however its sessions went', async () => {
  const archive = await setup({ keep: true });
  try {
    archive.write('a', transcript('a', [[rules('Shared.')], [rules('Only a.')]]));
    archive.write('b', transcript('b', [[rules('Shared.')], [rules('Only b.')]]));
    archive.write('run', transcript('run', [[rules('Only the run.')]], { cwd: '/run' }));
    await archive.collect();
    const run = { ...archive.project, projectRoots: ['/run'], projectId: 'run' };
    await archive.collect({ ...run, tags: [RUN_TAGS.test] });
    expect(await versions(archive.store)).toEqual([
      'Only a.',
      'Only b.',
      'Only the run.',
      'Shared.',
    ]);

    await archive.store.delete(await idOf(archive.store, 'a'));
    expect(await versions(archive.store)).toEqual(['Only b.', 'Only the run.', 'Shared.']);

    // Deleted here: the same log does not bring its list back.
    archive.collectOptions.cache.clear();
    expect(await archive.collect()).toMatchObject({ imported: 0, failed: 0 });
    expect(await versions(archive.store)).not.toContain('Only a.');

    // The sweep that removes run sessions.
    await archive.store.updateSettings({ captureRunSessions: false });
    await archive.store.maintain();
    expect(await versions(archive.store)).toEqual(['Only b.', 'Shared.']);

    // Its log changed: the list is what the log gives now.
    archive.write('b', transcript('b', [[rules('Shared.')]], { said: 'Fix it again' }));
    expect(await archive.collect()).toMatchObject({ imported: 1 });
    expect(await versions(archive.store)).toEqual(['Shared.']);

    // Another transcript in its place, given no files.
    archive.write('b', transcript('b', [], { said: 'Something else' }));
    expect(await archive.collect()).toMatchObject({ imported: 1 });
    expect(await listOf(archive.store, 'b')).toEqual([]);
    expect(await versions(archive.store)).toEqual([]);
    archive.write('b', transcript('b', [[rules('Shared.')]]));
    await archive.collect();
    expect(await versions(archive.store)).toEqual(['Shared.']);

    // Retention.
    await archive.store.updateSettings({ retentionDays: 1 });
    expect(await archive.store.prune(Date.now() + 400 * 86_400_000)).toHaveLength(1);
    expect(await versions(archive.store)).toEqual([]);
    expect(await archive.store.db.sessionInstruction.count()).toBe(0);
  } finally {
    await archive.close();
  }
});

test('nothing is sent to another host, nor kept by a server not told to keep it', async () => {
  const file: InstructionFile = { type: 'Project', path: '/w/CLAUDE.md', text: 'x', givenAt: 1 };
  const requests: string[] = [];
  const hosted = new ArchiveClient({
    url: 'https://archive.example.com',
    token,
    fetch: (async (url: URL) => {
      requests.push(url.href);
      return Response.json({ data: { keepsInstructions: true, kept: true } });
    }) as unknown as typeof fetch,
  });
  expect(await hosted.keepsInstructions()).toBe(false);
  await expect(hosted.keepInstructions('a', [file])).rejects.toThrow('own Archive');
  expect(requests).toEqual([]);

  const archive = await setup();
  try {
    expect(await archive.client.keepsInstructions()).toBe(false);
    await expect(archive.client.keepInstructions('a', [file])).rejects.toThrow('own Archive');
    for (const action of ['instructions/keep', 'instructions/read'])
      await expect(
        archive.client.request(action, { archiveId: 'a', files: [file] }),
      ).rejects.toMatchObject({ status: 404 });
  } finally {
    await archive.close();
  }
});

/** The tables whose rows hold the text, anywhere in them. */
async function tablesHolding(store: ArchiveStore, text: string) {
  const tables = await store.db.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`;
  expect(tables.map(({ name }) => name)).toContain('instruction_versions');
  const holding: string[] = [];
  for (const { name } of tables) {
    const [row] = await store.db.$queryRawUnsafe<{ count: number }[]>(
      `SELECT count(*)::int AS count FROM "${name}" AS t WHERE position($1 in t::text) > 0`,
      text,
    );
    if (row!.count) holding.push(name);
  }
  return holding;
}

const MARK = 'instructionmarkquokka';

test('a marked line in an instruction file reaches no output, model, request or other Archive', async () => {
  const hostedStore = await freshStore('remote');
  const libraryStore = await freshStore('acme');
  const received: string[] = [];
  const hostedHandler = createArchiveHandler(hostedStore, token);
  const hosted = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const body = new Uint8Array(await request.clone().arrayBuffer());
      const zipped = request.headers.get('content-encoding') === 'gzip';
      received.push(new TextDecoder().decode(zipped ? Bun.gunzipSync(body) : body));
      return hostedHandler(request);
    },
  });
  const library = { resourceId: Bun.randomUUIDv7(), integrationId: Bun.randomUUIDv7() };
  const kingdom = signetKingdom({
    libraries: [{ ...library, name: 'Archive' }],
    execute: ({ operation, input }) => {
      if (operation !== 'sessions.write') return {};
      return libraryStore.capture(input.snapshot, { previousDigest: input.previousDigest ?? null });
    },
  });
  const credentials = mkdtempSync(join(tmpdir(), 'archive-instructions-signet-'));
  process.env.ARCHIVE_INSTRUCTIONS_TEST_TOKEN = token;
  const routing = routingSchema.parse({
    organizations: [
      { id: 'inixiative', projects: ['inixiative'] },
      { id: 'westwind', projects: ['warehouse'] },
    ],
    destinations: [
      {
        kind: 'archive',
        organizationId: 'inixiative',
        url: hosted.url.href,
        tokenEnv: 'ARCHIVE_INSTRUCTIONS_TEST_TOKEN',
      },
      {
        kind: 'kingdom',
        organizationId: 'westwind',
        ...library,
        url: kingdom.origin,
        credentialFile: await kingdom.hold(credentials),
      },
    ],
    publish: 'on',
    cleanup: 'off',
    cleanupFor: {},
    personalSpans: 'hold',
  });
  const archive = await setup({ keep: true, routing });
  const sent: { url: string; body: string }[] = [];
  const realFetch = globalThis.fetch;
  const spy = spyOn(globalThis, 'fetch').mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const request = new Request(input as string, init);
    const body = new Uint8Array(await request.clone().arrayBuffer());
    const zipped = request.headers.get('content-encoding') === 'gzip';
    sent.push({
      url: request.url,
      body:
        JSON.stringify([...request.headers]) +
        new TextDecoder().decode(zipped ? Bun.gunzipSync(body) : body),
    });
    return realFetch(input, init);
  }) as typeof fetch);
  try {
    const { store, client } = archive;
    await store.setProjectMap({
      projects: [
        { projectId: 'inixiative', roots: ['/w'], repositories: [] },
        { projectId: 'warehouse', roots: ['/z'], repositories: [] },
      ],
    });
    const mine = rules(`Always say ${MARK}.`);
    const theirs = rules(`Never say ${MARK}.`, `/z/${MARK}/CLAUDE.md`);
    const deeper = rules(`Deeper ${MARK}.`, '/w/apps/CLAUDE.md');
    archive.write(
      'mine',
      [transcript('mine', [[mine], [rules(`Changed ${MARK}.`)]]), nested('mine', deeper, 62)].join(
        '\n',
      ),
    );
    archive.write('theirs', transcript('theirs', [[theirs]], { cwd: '/z' }));
    const peers = [
      archive.project,
      { ...archive.project, projectRoots: ['/z'], projectId: 'warehouse' },
    ];
    const collected = await collectSessionsForPeers(client, peers, archive.collectOptions);
    expect(collected.map(({ imported, failed }) => [imported, failed])).toEqual([
      [1, 0],
      [1, 0],
    ]);

    // The planner and the tagger, as `archive route` and `archive suggest` run them.
    const shown: string[] = [];
    const model = (answer: (key: string, input: string) => unknown): SuggestModel => ({
      model: 'test-model',
      async decide(request) {
        shown.push(JSON.stringify(request));
        return { content: JSON.stringify(answer(request.key, request.input)) };
      },
    });
    await client.request('tags/define', { tag: 'debugging' });
    const suggested = await runSuggestions(client, {
      model: model(() => ({ S1: { junk: false, tags: ['debugging'], project: null } })),
      batch: 1,
    });
    expect(suggested.recorded).toBe(2);
    let planned = 0;
    const organizations = ['inixiative', 'westwind'];
    const routed = await runRouting(
      client,
      model((key, input) =>
        key === 'archive-sensitivity'
          ? { hold: false, redactions: [] }
          : {
              parts: [
                {
                  from: 0,
                  to: 1,
                  organizations: [
                    input.includes('warehouse') ? organizations[1] : organizations[0],
                  ],
                },
              ],
              prune: [],
              redactions: [],
              rationale: `plan ${planned++}`,
            },
      ),
      { concurrency: 1 },
    );
    expect(routed).toMatchObject({ valid: 2 });
    expect(shown.length).toBeGreaterThanOrEqual(4);
    expect(shown.join('\n')).toContain('Fix the parser');
    expect(shown.join('\n')).not.toContain(MARK);

    // Published to a hosted Archive and to a Kingdom's.
    const synced = await syncArchives(store, routing);
    expect(synced.map(({ status }) => status)).toEqual(['published', 'published']);
    for (const other of [hostedStore, libraryStore]) {
      expect(await other.list({ exempt: 'include' })).toHaveLength(1);
      expect(await tablesHolding(other, MARK)).toEqual([]);
      expect(await other.db.instructionVersion.count()).toBe(0);
      expect(await other.db.sessionInstruction.count()).toBe(0);
    }
    expect(received.join('\n')).toContain('Fix the parser');
    expect(received.join('\n')).not.toContain(MARK);
    expect(JSON.stringify(kingdom.executed)).toContain('Fix the parser');
    expect(JSON.stringify(kingdom.executed)).not.toContain(MARK);

    // Nor a hash made from one.
    const own = new URL(sent.find(({ url }) => url.endsWith('/info'))!.url).origin;
    const hashes = [
      ...(await store.db.instructionVersion.findMany()).map(({ hash }) => hash),
      ...(await store.db.archive.findMany()).flatMap((row) => row.instructionsKey ?? []),
    ];
    expect(hashes).toHaveLength(6);
    const outside = [
      ...shown,
      ...received,
      JSON.stringify(kingdom.executed),
      ...sent.filter(({ url }) => !url.startsWith(own)).map(({ url, body }) => url + body),
    ].join('\n');
    for (const hash of hashes) expect(outside).not.toContain(hash);

    // Every request made, to anywhere: only the machine's own Archive is given it, to keep.
    const carrying = sent.filter(({ url, body }) => (url + body).includes(MARK));
    expect(new Set(carrying.map(({ url }) => url))).toEqual(
      new Set([`${own}/api/v1/archive/instructions/keep`]),
    );
    expect(sent.some(({ url }) => url.startsWith(hosted.url.origin))).toBe(true);
    expect(sent.some(({ url }) => url.startsWith(kingdom.origin))).toBe(true);

    // Everything else this Archive answers with, for the sessions and their published parts.
    const rows = await store.list({ exempt: 'include', parts: 'include' });
    expect(rows).toHaveLength(4);
    const answers: unknown[] = [
      rows,
      await client.list({ exempt: 'include' }),
      await client.search({ query: 'parser' }),
      await client.search({ query: MARK }),
      await client.request('suggestions/queue', { key: 'other', limit: 50, refresh: true }),
      await client.routingPlans({ all: true }),
      await client.routingDue({ limit: 50, planKey: 'other', checked: sensitivityKey('other') }),
      await client.request('settings/read'),
      await client.request('projects/read'),
      await client.request('maintenance/status'),
    ];
    for (const { id, partOf } of rows) {
      answers.push(
        await client.head(id),
        await client.read(id),
        await client.readEntries(id, { from: 0, count: 100 }),
        ...(partOf ? [] : [await client.routingInput({ archiveId: id })]),
      );
    }
    expect(JSON.stringify(answers)).toContain('Fix the parser');
    // The query itself comes back in no answer either.
    expect(JSON.stringify(answers)).not.toContain(MARK);
    expect(await tablesHolding(store, MARK)).toEqual([
      'instruction_versions',
      'session_instructions',
    ]);

    // And it is there for the one local lookup.
    const kept = await client.instructions(await idOf(store, 'mine'));
    expect(kept.files.map(({ text }) => text)).toEqual([
      mine.content,
      `Changed ${MARK}.`,
      deeper.content,
    ]);
  } finally {
    spy.mockRestore();
    kingdom.stop();
    await hosted.stop(true);
    await archive.close();
    rmSync(credentials, { recursive: true, force: true });
    delete process.env.ARCHIVE_INSTRUCTIONS_TEST_TOKEN;
  }
}, 30_000);
