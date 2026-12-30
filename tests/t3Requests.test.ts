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

const relays = [
  '[T3 Code: the agent in T3 thread "mcp:launch:abc" sent this message, not the user.]\n\nFix the label.',
  '[T3 Code: the agent in T3 thread "abc" on linked environment "def" sent this message, not the user.]\n\nFix it.',
  '[T3 Code: scheduled task "scheduled-task:abc" sent this prompt, not the user typing in this chat.]\n\nCheck.',
  "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nCheck.",
  ...['completed', 'failed', 'cancelled'].map(
    (status) =>
      `Delegated task node:a (Build the (new) label) in child thread thread:a [${status}]:\nDone`,
  ),
  'Delegated task node:a in child thread thread:a [completed]:\nDone',
  'Delegated task node:a (Label) in child thread thread:a [completed]. Use task_status to read it.',
  'Update on pull request #84 (https://github.com/o/r/pull/84), which T3 Code is watching for you:\n- Passed.',
  'Update on pull request #84 (https://github.com/o/r/pull/84) which T3 Code is watching for you:\n- Passed.',
  'Pull request #461 (https://github.com/o/r/pull/461) was merged into main by someone so T3 Code stopped watching it.',
  'The thread you launched, [Label](t3-thread://v2/a/b), ended: completed.',
  'Delegated task finished. Read the result with task_status {"taskId":"node:a"}',
  'Delegated tasks finished. Call task_status once per taskId in ["node:a","node:b"]',
  'Continue where you left off. Your last turn was cut short, so please finish.',
  'Note: the T3 server restarted, and this background work was cancelled before completion.',
];
const typedRequests = [
  'Why does "[T3 Code: the agent in T3 thread "a" sent this message, not the user.]" count as mine?',
  `Look at this:\n${relays[0]}`,
  `<pasted_content id="1">\n${relays[0]}\n</pasted_content>\nWhy did it say this?`,
  '[T3 Code: the sidebar] is broken',
  'Delegated task results should be events',
  'Delegated task finished. Read the result with me',
  'Delegated task node:a is stuck in child thread thread:a',
  'Update on pull request #84: I merged it',
  'Continue where you left off',
];
function codexFixture() {
  const { home, snapshot, seed } = fixture();
  const { sourceId, sessionId } = snapshot();
  function read(
    texts: string[],
    { originator = 'T3 Code', source = 'vscode' as unknown, directory = '.codex/sessions' } = {},
  ) {
    const raw = [
      { type: 'session_meta', payload: { id: sessionId, originator, source } },
      ...texts.map((text) => ({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      })),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n');
    const queued: QueuedPrompt[] = [];
    const original = importTranscript(raw, { source: 'codex', sourceId });
    const s = importTranscript(raw, { source: 'codex', sourceId, queued });
    const digest = attributeT3Requests(s, join(home, directory), home, queued);
    return { original, s, digest, kinds: s.entries.map((e) => e.kind) as string[] };
  }
  return {
    read,
    seed: (rows: Parameters<typeof seed>[0]) =>
      seed(rows.map((r) => ({ provider: 'codex', ...r }))),
  };
}

test('T3 relays are events in every harness without T3 metadata, and lookalikes a person typed are not', () => {
  const { read, human } = claudeFixture();
  const claude = read([...relays, ...typedRequests].map(human));
  const kinds = [...relays.map(() => 'event'), ...typedRequests.map(() => 'user')];
  expect(claude.original.entries.map((e) => e.kind) as string[]).toEqual(kinds);
  expect(claude.s.entries.map((e) => e.kind) as string[]).toEqual(kinds);
  expect(claude.s.title).toStartWith('Why does');
  for (const originator of ['T3 Code', 't3code_desktop']) {
    const codex = codexFixture().read([...relays, ...typedRequests], { originator });
    expect(codex.original.entries.map((e) => e.kind) as string[]).toEqual(kinds);
    expect(codex.kinds).toEqual(kinds);
    expect(codex.s.title).toStartWith('Why does');
  }
  const wrapped = `<system-reminder>context</system-reminder>\n${relays[0]}`;
  expect(read([human(wrapped)]).s.entries[0]?.kind).toBe('event');
  const { home, history, snapshot } = fixture();
  const s = snapshot(...relays);
  attributeT3Requests(s, history, home);
  expect(s.entries.every((e) => e.kind === 'event')).toBe(true);
});

test('a relay pasted into the Claude Code terminal stays the person’s', () => {
  const { read, human } = claudeFixture();
  for (const text of relays)
    expect(read([{ ...human(text), entrypoint: 'cli' }]).s.entries[0]?.kind).toBe('user');
});

test('T3 records settle who sent a Claude turn: its notices are events, a person’s copy of a relay is not', () => {
  const { read, human, seed } = claudeFixture();
  const notice = 'Scheduled check finished with no issues.';
  const [relay = ''] = relays;
  seed([
    { text: notice, author: 'agent', origin: 'server' },
    { text: relay },
    { text: 'both' },
    { text: 'both', author: 'agent', origin: 'server' },
  ]);
  const { original, s, digest } = read([notice, relay, 'both', 'unrecorded'].map(human));
  expect(s.entries.map((e) => e.kind)).toEqual(['event', 'user', 'user', 'user']);
  expect(s.title).toBe(relay.slice(0, 160));
  expect(digest).toBe(transcriptDigest(original));
  const only = read([human(notice)]).s;
  expect(only.entries[0]).toMatchObject({ kind: 'event', text: notice, sourceRef: 'line:1' });
  expect(only.title).toBe(only.sessionId);
  // Agent-opened session followed by a T3-record-only notice keeps the relayed task as title.
  const openedRelay = relays[1] ?? '';
  const opened = read([human(openedRelay), human(notice)]).s;
  expect(opened.entries.map((e) => e.kind)).toEqual(['event', 'event']);
  expect(opened.title).toBe(openedRelay.slice(0, 160));
});

test('a session another agent opened keeps its task as the title when a review comes back', () => {
  const { read, human, seed } = claudeFixture();
  seed([{ text: report, author: 'agent', origin: 'server' }]);
  const [relay = ''] = relays;
  const { s } = read([human(relay), human(report)]);
  expect(s.entries.map((e) => [e.kind, e.sourceRef])).toEqual([
    ['event', 'line:1'],
    ['event', 'line:2:t3-review'],
  ]);
  expect(s.title).toBe(relay.slice(0, 160));
});

test('an unwrapped Antigravity relay keeps its review label, and a person’s copy stays theirs', () => {
  const { home, history, snapshot, seed } = fixture();
  const [relay = ''] = relays;
  seed([{ text: report, author: 'agent', origin: 'server' }, { text: relay }]);
  const s = snapshot(report, relay);
  for (const [i, text] of [report, relay].entries()) Object.assign(s.entries[i] ?? {}, { text });
  attributeT3Requests(s, history, home);
  expect(s.entries.map((e) => [e.kind, e.sourceRef])).toEqual([
    ['event', 'steps:0:t3-review'],
    ['user', 'steps:1'],
  ]);
});

test('a relay pasted into Codex outside T3 Code stays the person’s', () => {
  const { read, seed } = codexFixture();
  seed([{ text: report, author: 'agent', origin: 'server' }]);
  for (const originator of ['Codex Desktop', 'codex_cli_rs'])
    expect(new Set(read([...relays, report], { originator }).kinds)).toEqual(new Set(['user']));
});

test('a scripted, subagent or unknown Codex session has no human turns, T3 Code’s own included', () => {
  const { read, seed } = codexFixture();
  seed([{ text: 'build it' }]);
  const texts = ['build it', relays[0] ?? ''];
  for (const host of [
    { originator: 'codex_exec' },
    { originator: 'codex_sdk_ts' },
    { originator: 'codex_mcp_server' },
    { originator: 'inixiative-bench' },
    { originator: 'T3 Codex' },
    { originator: 'T3 Code', source: 'exec' },
    { originator: 'T3 Code', source: { subagent: { other: 'guardian' } } },
    { originator: 'Codex Desktop', source: { subagent: { thread_spawn: {} } } },
  ])
    expect(read(texts, host).kinds).toEqual(['event', 'event']);
});

test('T3 records settle who sent a Codex turn, in the default history and for its provider only', () => {
  const { read, seed } = codexFixture();
  const notice = 'Scheduled check finished with no issues.';
  const [relay = ''] = relays;
  seed([
    { text: notice, author: 'agent', origin: 'server' },
    { text: relay },
    { text: report, author: 'agent', origin: 'server' },
    { text: 'answered', origin: 'server' },
    { text: 'elsewhere', author: 'agent', origin: 'server', provider: 'claudeAgent' },
  ]);
  const texts = [notice, relay, report, 'answered', 'elsewhere', 'unrecorded'];
  const { original, s, digest, kinds } = read(texts);
  expect(kinds).toEqual(['event', 'user', 'event', 'user', 'user', 'user']);
  expect(s.entries[2]).toMatchObject({
    text: 'Internal review — Review list query\nAPPROVE on abc1234',
    sourceRef: 'line:4:t3-review',
  });
  expect(s.title).toBe(relay.slice(0, 160));
  expect(digest).toBe(transcriptDigest(original));
  const other = read(texts, { directory: '.config/codex/sessions' });
  expect(other.s.entries).toEqual(original.entries);
  expect(other.digest).toBeUndefined();
});

test('a Codex session another agent opened has no human turn and keeps its task as the title', () => {
  const { read, seed } = codexFixture();
  const [relay = ''] = relays;
  seed([{ text: 'Fix the label.', author: 'agent', origin: 'mcp' }]);
  const { s, kinds } = read(['<environment_context>cwd</environment_context>', relay]);
  expect(kinds).toEqual(['event', 'event']);
  expect(s.title).toBe(relay.slice(0, 160));
});
