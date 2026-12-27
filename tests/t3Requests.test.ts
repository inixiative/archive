import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importTranscript, type QueuedPrompt, typedPrompt } from '../src/import';
import {
  type ArchiveSnapshot,
  archiveSnapshotSchema,
  snapshotDigest,
  transcriptDigest,
} from '../src/index';
import { partSnapshot } from '../src/parts';
import { ArchiveClient } from '../src/remote';
import { createArchiveHandler } from '../src/server';
import { attributeT3Requests } from '../src/t3Requests';
import { freshStore } from './db';

const directory = () => mkdtempSync(join(tmpdir(), 'archive-t3-'));
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const envelope = (text: string) =>
  `<t3_code_instructions>\nprivate context\n</t3_code_instructions>\n\n<user_request>\n${text}\n</user_request><runtime_info>private runtime</runtime_info>\n<workspace_folders>private path</workspace_folders>`;
function fixture() {
  const home = directory();
  homes.push(home);
  const data = join(home, '.t3/userdata');
  const history = join(data, 'providers/antigravity');
  mkdirSync(history, { recursive: true });
  const file = join(data, 'statev2.sqlite');
  const sessionId = crypto.randomUUID();
  const sourceId = crypto.randomUUID();
  const snapshot = (...texts: string[]): ArchiveSnapshot => ({
    schemaVersion: 1,
    sourceId,
    sessionId,
    source: 'antigravity',
    title: sessionId,
    capturedAt: 10,
    tags: [],
    goalIds: [],
    runIds: [],
    coverage: { reasoning: 'unavailable', completeness: 'partial', omissions: [] },
    entries: texts.map((text, i) => ({
      text: envelope(text),
      kind: 'event',
      id: `step-${i}`,
      timestamp: 10 + i,
      sourceRef: `steps:${i}`,
    })),
  });
  function seed(
    rows: {
      text: string;
      nativeId?: string;
      author?: string;
      origin?: string;
      thread?: string;
      provider?: string;
    }[],
  ) {
    const db = new Database(file);
    try {
      db.run(
        'CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id,thread_id,provider,payload_json)',
      );
      db.run('CREATE TABLE orchestration_v2_projection_runs(run_id,thread_id,provider_thread_id)');
      db.run(
        'CREATE TABLE orchestration_v2_projection_messages(run_id,thread_id,role,payload_json)',
      );
      for (const [i, r] of rows.entries()) {
        db.run('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,1,?,?)', [
          i,
          r.provider ?? 'antigravity',
          JSON.stringify({ nativeThreadRef: { nativeId: r.nativeId ?? sessionId } }),
        ]);
        db.run('INSERT INTO orchestration_v2_projection_runs VALUES (?,1,?)', [i, i]);
        db.run('INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?)', [
          i,
          r.thread ?? 1,
          'user',
          JSON.stringify({
            text: r.text,
            createdBy: r.author ?? 'user',
            creationSource: r.origin ?? 'web',
          }),
        ]);
      }
    } finally {
      db.close();
    }
  }
  return { home, history, file, snapshot, seed };
}

test('T3 confirms one exact web message in its native session and preserves its redaction boundary', () => {
  const { home, history, snapshot, seed } = fixture();
  const text = 'Change the label.\nKeep Alice private.';
  seed([{ text }, { text, nativeId: crypto.randomUUID(), author: 'agent' }]);
  const make = () => {
    const s = snapshot(text, 'other project');
    attributeT3Requests(s, history, home);
    return s;
  };
  const s = make();
  expect(s.entries[0]).toEqual({
    kind: 'user',
    text,
    id: 'step-0',
    timestamp: 10,
    sourceRef: 'steps:0',
  });
  expect(snapshotDigest(s)).toBe(snapshotDigest(make()));
  const part = partSnapshot(
    s,
    { firstEntryId: 'step-0', lastEntryId: 'step-0', entryIds: ['step-0'], projects: new Set() },
    [{ entryId: 'step-0', text: 'Alice', reason: 'coworker' }],
  );
  expect(part.entries.map((e) => e.text)).toEqual([
    'Change the label.\nKeep [redacted: coworker] private.',
  ]);
  expect(JSON.stringify(part)).not.toContain('Alice');
});

test('T3 does not promote relays, copies, mismatched sessions, duplicates or nested requests', () => {
  const { home, history, snapshot, seed } = fixture();
  seed([
    { text: 'relay', author: 'agent' },
    { text: 'agent', origin: 'mcp' },
    { text: 'another', nativeId: crypto.randomUUID() },
    { text: 'wrong thread', thread: 'other' },
    { text: 'twice' },
    { text: 'twice', author: 'agent' },
    { text: 'repeated' },
    { text: 'quoted' },
    { text: '<system-reminder>hidden</system-reminder>' },
  ]);
  const s = snapshot(
    'relay',
    'agent',
    'another',
    'wrong thread',
    'twice',
    'repeated',
    'repeated',
    'history: quoted',
    '<user_request>quoted</user_request>',
    '<system-reminder>hidden</system-reminder>',
  );
  attributeT3Requests(s, history, home);
  expect(s.entries.every((e) => e.kind === 'event')).toBe(true);
  const child = snapshot('quoted');
  child.lineage = { kind: 'subagent', parentSessionId: 'parent' };
  attributeT3Requests(child, history, home);
  expect(child.entries[0]?.kind).toBe('event');
  const ordinary = snapshot('quoted');
  attributeT3Requests(ordinary, join(home, 'elsewhere'), home);
  expect(ordinary.entries[0]?.text).toBe(envelope('quoted'));
});

test('a missing, broken or linked T3 database cannot supply attribution or restore hidden context', () => {
  const { home, history, file, snapshot, seed } = fixture();
  const read = () => {
    const s = snapshot('question');
    attributeT3Requests(s, history, home);
    return s.entries[0];
  };
  expect(read()).toMatchObject({ kind: 'event', text: 'question' });
  writeFileSync(file, 'broken');
  expect(read()?.kind).toBe('event');
  rmSync(file);
  seed([{ text: 'question' }]);
  expect(read()?.kind).toBe('user');
  const other = join(home, 'other.db');
  renameSync(file, other);
  symlinkSync(other, file);
  expect(read()).toMatchObject({ kind: 'event', text: 'question' });
});

test('plain T3 agent messages and structured feedback lookalikes are not human turns', () => {
  const { home, history, snapshot, seed } = fixture();
  const structured =
    '{"phase":"feedback-capture","record":{"origin":"explicit","statement":"agent"}}';
  seed([
    { text: 'relay', author: 'agent' },
    { text: 'typed' },
    { text: structured, author: 'agent' },
  ]);
  const s = snapshot('relay', 'typed', structured);
  for (const [i, text] of ['relay', 'typed', structured].entries()) {
    const entry = s.entries[i];
    if (!entry) throw Error('missing test entry');
    entry.kind = 'user';
    entry.text = text;
  }
  attributeT3Requests(s, history, home);
  expect(s.entries.map((e) => e.kind)).toEqual(['event', 'user', 'event']);
  expect(s.title).toBe('typed');
  expect(s.entries[2]?.text.startsWith('{')).toBe(false);
});

test('a malformed envelope cannot retain an inferred user turn or title', () => {
  const { home, history, snapshot, seed } = fixture();
  const s = snapshot('<user_request>nested</user_request> tail');
  const entry = s.entries[0];
  if (!entry) throw Error('missing test entry');
  entry.kind = typedPrompt(entry.text) ? 'user' : 'event';
  s.title = 'inferred';
  seed([{ text: entry.text }]);
  attributeT3Requests(s, history, home);
  expect(entry.kind).toBe('event');
  expect(s.title).toBe(s.sessionId);
});

test('a maximum-size structured request still fits on metadata loss', () => {
  const { home, history, snapshot } = fixture();
  const s = snapshot('structured');
  const entry = s.entries[0];
  if (!entry) throw Error('missing test entry');
  entry.kind = 'user';
  entry.text = '{"a":"' + 'x'.repeat(1_999_992) + '"}';
  expect(entry.text.length).toBe(2_000_000);
  attributeT3Requests(s, history, home);
  expect(archiveSnapshotSchema.parse(s).entries[0]?.text).toStartWith('T3 input: ');
  expect(entry.text).toEndWith('…');
});

test('local ingest keeps deletions across upgrades and attribution changes until native work resumes', async () => {
  const { home, history, file, snapshot, seed } = fixture();
  const token = 'synthetic-archive-test-token-0000000000';
  const store = await freshStore();
  const handler = createArchiveHandler(store, token);
  const client = new ArchiveClient({
    url: 'http://localhost',
    token,
    fetch: ((url: URL, init: RequestInit) => handler(new Request(url.href, init))) as typeof fetch,
  });
  const capture = (...texts: string[]) => {
    const s = archiveSnapshotSchema.parse(snapshot(...texts));
    const nativeTranscriptDigest = attributeT3Requests(s, history, home);
    if (!nativeTranscriptDigest) throw Error('missing digest');
    return client.capture(s, { cwd: home, nativeTranscriptDigest });
  };
  const { id, digest } = await client.capture(snapshot('first'));
  await store.delete(id);
  seed([{ text: 'first' }, { text: 'second' }]);
  const upgraded = await capture('first');
  expect(upgraded.digest).not.toBe(digest);
  expect(upgraded.changed).toBe(false);
  expect(await store.head(id)).toMatchObject({ deleted: true });
  expect((await capture('first', 'second')).changed).toBe(true);
  await store.delete(id);
  rmSync(file);
  expect((await capture('first', 'second')).changed).toBe(false);
  seed([{ text: 'first' }, { text: 'second' }]);
  expect((await capture('first', 'second')).changed).toBe(false);
  expect(await store.head(id)).toMatchObject({ deleted: true });
  expect((await capture('first', 'second', 'new work')).changed).toBe(true);
});

const report =
  'Delegated task node:private (Review list query) in child thread thread:private [completed]:\nAPPROVE on abc1234';
function claudeFixture() {
  const { home, snapshot, seed, file } = fixture();
  const { sourceId, sessionId } = snapshot();
  const history = join(home, '.claude/projects');
  const queuedRow = (prompt: string) => ({
    type: 'attachment',
    entrypoint: 't3-code',
    attachment: { type: 'queued_command', commandMode: 'prompt', rowSource: 'local', prompt },
  });
  const human = (content: string) => ({
    type: 'user',
    entrypoint: 't3-code',
    message: { content },
  });
  function read(lines: object[], directory = history, child = false) {
    const queued: QueuedPrompt[] = [];
    const raw = lines
      .map((row, i) => JSON.stringify({ sessionId, uuid: 'id-' + i, timestamp: 100 + i, ...row }))
      .join('\n');
    const opts = {
      source: 'claude-code' as const,
      sourceId,
      ...(child ? { agentId: 'child' } : {}),
    };
    const original = importTranscript(raw, opts);
    const s = importTranscript(raw, { ...opts, queued });
    const digest = attributeT3Requests(s, directory, home, queued);
    return { original, s, digest };
  }
  return {
    read,
    queuedRow,
    human,
    file,
    home,
    seed: (rows: Parameters<typeof seed>[0]) =>
      seed(rows.map((r) => ({ provider: 'claudeAgent', ...r }))),
  };
}

test('delivered T3 interruptions stay in order and a verified review stays an event', () => {
  const { read, queuedRow, human, seed } = claudeFixture();
  seed([
    { text: 'new requirement' },
    { text: 'reuse it' },
    { text: report, author: 'agent', origin: 'server' },
  ]);
  const lines = [
    human('build it'),
    queuedRow('new requirement'),
    queuedRow(report),
    queuedRow('reuse it'),
    { type: 'assistant', message: { content: 'done' } },
  ];
  const { original, s, digest } = read(lines);
  expect(original.entries).toHaveLength(2);
  expect(digest).toBe(transcriptDigest(original));
  expect(s.entries.map((e) => e.kind)).toEqual(['user', 'user', 'event', 'user', 'assistant']);
  expect(s.entries[3]).toMatchObject({
    text: 'reuse it',
    timestamp: 103,
    id: 'id-3:queued',
    sourceRef: 'line:4',
  });
  expect(s.entries[2]).toMatchObject({
    sourceRef: 'line:3:t3-review',
    text: 'Internal review — Review list query\nAPPROVE on abc1234',
  });
  expect(snapshotDigest(s)).toBe(snapshotDigest(read(lines).s));
  expect(read([human('request'), human(report)]).s.entries[1]?.kind).toBe('event');
  expect(read(lines, '/another-history').s.entries).toEqual(original.entries);
  expect(read(lines, undefined, true).s.entries).toEqual(original.entries);
});

test('queued candidates exclude copies, wrong author, session and provider, summaries, and undelivered records', () => {
  const { read, queuedRow, human, seed } = claudeFixture();
  seed([
    { text: 'present' },
    { text: 'dupe' },
    { text: 'other', nativeId: 'other' },
    { text: 'wrong', provider: 'antigravity' },
    { text: 'relay', author: 'agent', origin: 'server' },
    { text: 'ambiguous' },
    { text: 'ambiguous', author: 'agent' },
    { text: 'skip' },
    { text: 'deferred' },
  ]);
  const lines = [
    human('present'),
    ...['present', 'dupe', 'dupe', 'other', 'wrong', 'relay', 'ambiguous'].map(queuedRow),
    { ...queuedRow('skip'), isCompactSummary: true },
    { ...queuedRow('deferred'), type: 'queue-operation' },
    { ...queuedRow('deferred'), entrypoint: 'cli' },
  ];
  expect(read(lines).s.entries.map((e) => e.text)).toEqual(['present']);
});

test('messages typed in the terminal while Claude works are the person’s, repeats and images included', () => {
  const { read, queuedRow, human, seed } = claudeFixture();
  const typed = (prompt: unknown, kind = 'human') => ({
    type: 'attachment',
    entrypoint: 'cli',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt, origin: { kind } },
  });
  const lines = [
    human('yes'),
    typed('yes'),
    typed('reuse it'),
    typed([{ type: 'text', text: 'see this' }, { type: 'image' }]),
    typed('a subagent report', 'peer'),
    typed('<task-notification>done</task-notification>'),
    { ...queuedRow('no origin'), entrypoint: 'cli' },
    { type: 'assistant', message: { content: 'done' } },
  ];
  const { original, s, digest } = read(lines);
  expect(original.entries).toHaveLength(2);
  expect(digest).toBe(transcriptDigest(original));
  expect(s.entries.map((e) => [e.kind, e.text])).toEqual([
    ['user', 'yes'],
    ['user', 'yes'],
    ['user', 'reuse it'],
    ['user', 'see this'],
    ['assistant', 'done'],
  ]);
  expect(read(lines, '/another-history').s.entries).toEqual(s.entries);
  const copied = { ...typed('reuse it'), uuid: 'same' };
  expect(read([human('yes'), copied, copied]).s.entries).toHaveLength(2);
  seed([{ text: 'both' }]);
  expect(read([human('yes'), typed('both'), queuedRow('both')]).s.entries).toHaveLength(3);
});

test('a Claude deletion holds when queued evidence appears and disappears', async () => {
  const { read, queuedRow, human, seed, home, file } = claudeFixture();
  const lines = [human('work'), queuedRow('new requirement')];
  const store = await freshStore();
  const { id } = await store.capture(read(lines).s);
  await store.delete(id);
  seed([{ text: 'new requirement' }]);
  const capture = async (rows: object[]) => {
    const { s, digest } = read(rows);
    if (!digest) throw Error('missing native digest');
    return store.capture(s, { cwd: home, nativeTranscriptDigest: digest });
  };
  expect(read(lines).s.entries).toHaveLength(2);
  expect((await capture(lines)).changed).toBe(false);
  rmSync(file);
  expect(read(lines).s.entries).toHaveLength(1);
  expect((await capture(lines)).changed).toBe(false);
  expect(await store.head(id)).toMatchObject({ deleted: true });
  expect((await capture([...lines, human('resume')])).changed).toBe(true);
});

test('a verified Antigravity review is labeled only for the server relay', () => {
  const { home, history, snapshot, seed } = fixture();
  seed([{ text: report, author: 'agent', origin: 'server' }]);
  const s = snapshot(report);
  attributeT3Requests(s, history, home);
  expect(s.entries[0]).toMatchObject({ kind: 'event', sourceRef: 'steps:0:t3-review' });
});

test('direct T3 review envelopes stay neutral without metadata, ordinary Claude stays unchanged', () => {
  const { read, human, seed } = claudeFixture();
  const result = read([human(report)]);
  expect(result.s.entries[0]).toMatchObject({ kind: 'event', sourceRef: 'line:1' });
  expect(result.s.title).toBe(result.s.sessionId);
  expect(JSON.stringify(result.s)).not.toContain('node:private');
  expect(read([{ ...human(report), entrypoint: 'cli' }]).s.entries[0]?.kind).toBe('user');
  seed([{ text: report }]);
  expect(read([human(report)]).s.entries[0]?.kind).toBe('user');
});

test('an oversized interruption does not invalidate the existing transcript', () => {
  const { read, human, seed, queuedRow } = claudeFixture();
  const text = 'a'.repeat(2_000_001);
  seed([{ text }]);
  const { s, original } = read([human('start'), queuedRow(text)]);
  expect(s.entries).toEqual(original.entries);
});
