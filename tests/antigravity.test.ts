import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import {
  type CollectorCache,
  collectSessions,
  historyFiles,
  sessionMetadata,
} from '../src/collector';
import { EmptyTranscript } from '../src/import';
import { importTranscriptFile } from '../src/import-file';
import { snapshotDigest } from '../src/index';
import { previewImports } from '../src/preview';
import { freshStore } from './db';

function proto(...fields: [number, number | string | Uint8Array][]) {
  const writer = new BinaryWriter();
  for (const [tag, value] of fields) {
    if (typeof value === 'number') writer.tag(tag, WireType.Varint).uint32(value);
    else if (typeof value === 'string') writer.tag(tag, WireType.LengthDelimited).string(value);
    else writer.tag(tag, WireType.LengthDelimited).bytes(value);
  }
  return writer.finish();
}
const root = '/work/project';
const source = 'antigravity' as const;
const options = { source, sourceId: crypto.randomUUID() };
function fixture(...folders: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'archive-agy-'));
  const sessionId = crypto.randomUUID();
  const history = join(directory, ...folders);
  mkdirSync(history, { recursive: true });
  const file = join(history, sessionId + '.db');
  const db = new Database(file);
  db.run('PRAGMA journal_mode=WAL');
  db.run('CREATE TABLE trajectory_meta(cascade_id TEXT)');
  db.run('INSERT INTO trajectory_meta VALUES (?)', [sessionId]);
  db.run('CREATE TABLE trajectory_metadata_blob(id TEXT,data BLOB)');
  db.run("INSERT INTO trajectory_metadata_blob VALUES ('main',?)", [proto([7, 'file://' + root])]);
  db.run('CREATE TABLE gen_metadata(data BLOB)');
  db.run('INSERT INTO gen_metadata VALUES (?)', [
    proto([1, proto([3, 1532], [19, 'gemini-4-neon'])]),
  ]);
  db.run(
    'CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)',
  );
  const step = (
    idx: number,
    type: number,
    body: Uint8Array,
    status = 3,
    call?: { name: string; input?: object },
  ) => {
    const meta = proto(
      [1, proto([1, 1700000000], [2, 3000000])],
      ...(call
        ? [
            [
              4,
              proto(
                [1, crypto.randomUUID()],
                [2, call.name],
                ...(call.input ? [[3, JSON.stringify(call.input)] as [number, string]] : []),
              ),
            ] as [number, Uint8Array],
          ]
        : []),
      [11, 1532],
    );
    db.run('INSERT INTO steps VALUES (?,?,?,0,?)', [
      idx,
      type,
      status,
      proto([1, type], [4, status], [5, meta], [type === 132 ? 140 : type + 5, body]),
    ]);
  };
  return {
    directory,
    file,
    sessionId,
    db,
    step,
    dispose() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('Antigravity preserves visible messages, model and stable identities without private payloads', () => {
  const f = fixture();
  try {
    f.step(1, 14, proto([2, 'a question'], [3, 'private context']));
    f.step(2, 15, proto([3, 'private reasoning'], [7, 'tool call']));
    f.step(3, 132, proto([1, 'tool result']));
    f.step(4, 15, proto([1, 'answer'], [3, 'reasoning'], [8, 'duplicate']));
    f.step(5, 15, proto(), 5);
    f.step(6, 15, proto([1, 'unfinished']), 8);
    const imported = importTranscriptFile(f.file, options);
    expect(imported.entries).toEqual([
      {
        kind: 'user',
        id: 'step-1',
        timestamp: 1700000000003,
        sourceRef: 'steps:1',
        text: 'a question',
      },
      {
        kind: 'assistant',
        id: 'step-4',
        timestamp: 1700000000003,
        sourceRef: 'steps:4',
        text: 'answer',
        model: 'gemini-4-neon',
      },
    ]);
    expect(imported.sessionId).toBe(f.sessionId);
    expect(sessionMetadata(f.file, source)?.cwd).toBe(root);
    expect(snapshotDigest(importTranscriptFile(f.file, options))).toBe(snapshotDigest(imported));
    symlinkSync(f.file, join(f.directory, crypto.randomUUID() + '.db'));
    expect(historyFiles({ source, directory: f.directory })).toEqual([f.file]);
    expect(previewImports(f.directory, source).ready).toBe(1);
  } finally {
    f.dispose();
  }
});

test('Antigravity rejects unknown formats, empty transcripts and a mismatched conversation', () => {
  const f = fixture();
  try {
    expect(() => importTranscriptFile(f.file, options)).toThrow(EmptyTranscript);
    f.step(1, 14, proto([2, 'prompt']));
    f.db.run('UPDATE steps SET step_format=1');
    expect(() => importTranscriptFile(f.file, options)).toThrow('step format');
    f.db.run('UPDATE trajectory_meta SET cascade_id=?', [crypto.randomUUID()]);
    expect(() => importTranscriptFile(f.file, options)).toThrow('identity');
  } finally {
    f.dispose();
  }
});

test('T3 nested Antigravity histories route committed WAL changes once to the matching project', async () => {
  const f = fixture(crypto.randomUUID(), 'antigravity-acp', 'conversations');
  const store = await freshStore();
  const cache: CollectorCache = new Map();
  const config = { source, projectId: 'project', projectRoots: [root], directory: f.directory };
  try {
    f.step(1, 14, proto([2, 'question']));
    expect((await collectSessions(store, config, { cache })).imported).toBe(1);
    f.db.run('BEGIN');
    f.step(2, 15, proto([1, 'reply']));
    expect((await collectSessions(store, config, { cache })).unchanged).toBe(1);
    f.db.run('COMMIT');
    expect((await collectSessions(store, config, { cache })).imported).toBe(1);
    expect((await collectSessions(store, config, { cache })).unchanged).toBe(1);
    const rows = await store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectId).toBe('project');
    expect((await store.read(rows[0]!.id))?.snapshot.entries).toHaveLength(2);
  } finally {
    f.dispose();
    await store.close();
  }
});

test('cold nested Antigravity runs keep compacted prompts, skip attachments and title from typed text', () => {
  const f = fixture();
  try {
    const parentSessionId = crypto.randomUUID();
    const rootSessionId = crypto.randomUUID();
    f.db.run('UPDATE trajectory_metadata_blob SET data=?', [
      proto([5, parentSessionId], [6, rootSessionId], [7, 'file://' + root]),
    ]);
    f.step(1, 14, proto([2, '<environment_context>injected</environment_context>']));
    f.step(
      2,
      14,
      proto(
        [3, proto([2, 'attachment'])],
        [3, proto([1, '# User Message\nactual prompt\n# Foundry Injection\nextra'])],
      ),
      5,
    );
    f.db.close();
    const snapshot = importTranscriptFile(f.file, options);
    expect(snapshot.lineage).toEqual({
      kind: 'subagent',
      parentSessionId,
      rootSessionId,
      parentEntryId: `spawn-${f.sessionId}`,
    });
    expect(snapshot.entries.map((e) => e.kind)).toEqual(['event', 'user']);
    expect(snapshot.title).toBe('actual prompt');
    expect(snapshot.entries[1]?.text).not.toContain('attachment');
  } finally {
    f.dispose();
  }
});

test('only the provider launch result links a child to the exact parent entry', () => {
  const parent = fixture();
  const child = fixture();
  try {
    child.db.run('UPDATE trajectory_metadata_blob SET data=?', [
      proto([5, parent.sessionId], [7, 'file://' + root]),
    ]);
    child.step(1, 15, proto([1, 'response']));
    parent.step(1, 14, proto([2, child.sessionId]));
    parent.step(2, 132, proto([1, child.sessionId]));
    const childId = importTranscriptFile(child.file, options).lineage?.parentEntryId;
    expect(importTranscriptFile(parent.file, options).entries.some((e) => e.id === childId)).toBe(
      false,
    );
    parent.step(
      3,
      132,
      proto(
        [2, proto([3, proto([9, proto([5, proto([1, child.sessionId])])])])],
        [4, 'private payload'],
      ),
      5,
    );
    const events = importTranscriptFile(parent.file, options).entries.filter(
      (e) => e.id === childId,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'event',
      text: 'Subagent started',
      sourceRef: 'steps:3',
    });
  } finally {
    parent.dispose();
    child.dispose();
  }
});

test('an Antigravity session started in the workspace folder is tagged with the projects its tools touched', async () => {
  const f = fixture();
  const store = await freshStore();
  const none = proto([1, 'tool result']);
  const base = { source, directory: f.directory };
  const config = { ...base, projectId: 'workspace', projectRoots: [root] };
  const projects = [
    config,
    ...['kingdom', 'oracle', 'archive', 'template'].map((projectId) => ({
      ...base,
      projectId,
      projectRoots: [`${root}/${projectId}`],
    })),
  ];
  try {
    await store.setProjectMap({
      projects: projects.map(({ projectId, projectRoots }) => ({
        projectId,
        roots: projectRoots,
        repositories: [],
      })),
    });
    await store.updateSettings({ captureToolCallsAndResults: false });
    f.step(1, 14, proto([2, 'fix it, see /work/project/template/readme.md']));
    f.step(2, 132, none, 3, {
      name: 'edit_file',
      input: { Path: `${root}/kingdom/a.ts`, Target: 'private old', Replacement: 'private new' },
    });
    f.step(3, 132, none, 5, { name: 'read_file', input: { Path: `${root}/oracle/b.ts` } });
    f.step(4, 132, none, 3, {
      name: 'run_command',
      input: { CommandLine: 'cd archive && bun test', toolSummary: 'private summary' },
    });
    f.step(5, 132, none, 3, { name: 'search_web', input: { query: `${root}/template` } });
    f.step(6, 132, none, 5, { name: 'write_file' });
    f.step(7, 15, proto([1, 'done']));
    const raw = importTranscriptFile(f.file, options);
    expect(raw.entries.filter((e) => e.kind === 'tool-call').map((e) => e.text)).toEqual([
      JSON.stringify({ name: 'edit_file', input: { path: `${root}/kingdom/a.ts` } }),
      JSON.stringify({ name: 'read_file', input: { path: `${root}/oracle/b.ts` } }),
      JSON.stringify({ name: 'run_command', input: { command: 'cd archive && bun test' } }),
    ]);
    await collectSessions(store, config, { projects });
    const [row] = await store.list();
    expect(row!.tags.sort()).toEqual(['project:archive', 'project:kingdom', 'project:oracle']);
    const { snapshot } = (await store.read(row!.id))!;
    expect(snapshot.entries.map((e) => e.kind)).toEqual(['user', 'assistant']);
    const { evidence } = await store.db.archive.findUniqueOrThrow({ where: { id: row!.id } });
    expect(evidence).toMatchObject({
      anchors: [{ entryId: 'step-1', writes: { kingdom: 1 }, reads: { oracle: 1 } }],
    });
  } finally {
    f.dispose();
    await store.close();
  }
});

test('an Antigravity session with tool calls but no visible message is still empty', () => {
  const f = fixture();
  try {
    f.step(1, 132, proto([1, 'tool result']), 3, {
      name: 'read_file',
      input: { Path: `${root}/a.ts` },
    });
    expect(() => importTranscriptFile(f.file, options)).toThrow(EmptyTranscript);
  } finally {
    f.dispose();
  }
});

test('an Antigravity import keeps T3 relays as events and typed text as user turns', () => {
  const f = fixture();
  try {
    f.step(
      1,
      14,
      proto([
        2,
        '[T3 Code: the agent in T3 thread "a" sent this message, not the user.]\n\nFix the label.',
      ]),
    );
    f.step(2, 14, proto([2, 'Delegated task a (Label) in child thread b [completed]:\nDone']));
    f.step(3, 14, proto([2, 'Update on pull request #84: I merged it']));
    const imported = importTranscriptFile(f.file, options);
    expect(imported.entries.map((e) => e.kind)).toEqual(['event', 'event', 'user']);
    expect(imported.title).toBe('Update on pull request #84: I merged it');
  } finally {
    f.dispose();
  }
});
