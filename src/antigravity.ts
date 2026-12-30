import { constants, Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import {
  EmptyTranscript,
  type ImportOptions,
  t3Relay,
  transcriptSize,
  typedPrompt,
} from './import';
import { type ArchiveEntry, archiveSnapshotSchema } from './index';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });

function field(data: Uint8Array, number: number, type: WireType) {
  const reader = new BinaryReader(data);
  while (reader.pos < reader.len) {
    const [tag, wire] = reader.tag();
    if (tag !== number) {
      reader.skip(wire, tag);
      continue;
    }
    if (wire !== type) throw Error('Unexpected Antigravity wire type');
    return reader;
  }
}
const bytes = (data: Uint8Array, tag: number) =>
  field(data, tag, WireType.LengthDelimited)?.bytes() ?? new Uint8Array();
const integer = (data: Uint8Array, tag: number) => field(data, tag, WireType.Varint)?.uint32();

function workspace(data: Uint8Array) {
  const uri = decoder.decode(bytes(data, 7));
  if (!uri || !uri.startsWith('file:///')) return;
  const path = fileURLToPath(uri);
  if (path.includes('\0')) throw Error('Invalid Antigravity workspace');
  return path;
}

function modelNames(db: Database) {
  const names = new Map<number, string>();
  for (const { data } of db
    .query<{ data: Uint8Array }, []>('SELECT data FROM gen_metadata')
    .iterate()) {
    const generation = bytes(data, 1);
    const code = integer(generation, 3);
    const name = decoder.decode(bytes(generation, 19));
    if (code && /^[a-zA-Z0-9._-]{1,200}$/.test(name)) names.set(code, name);
  }
  return names;
}

// Compacted user steps keep the typed text in repeated parts. Only part field 1 is
// text. Field 2 can carry an attachment. Assistant field 3 is never user-visible.
function compactedPrompt(body: Uint8Array) {
  const reader = new BinaryReader(body);
  const parts: string[] = [];
  while (reader.pos < reader.len) {
    const [tag, wire] = reader.tag();
    if (tag === 3 && wire === WireType.LengthDelimited)
      parts.push(decoder.decode(bytes(reader.bytes(), 1)));
    else reader.skip(wire, tag);
  }
  return parts.join('');
}

type Step = {
  status: number;
  idx: number;
  step_type: number;
  step_format: number;
  step_payload: Uint8Array;
};
// The launch result names the child exactly once. Do not match later references
// in tool output or prose. A missing result leaves routing unable to prove reach.
const spawnId = (child: string) => `spawn-${child}`;
function launch(payload: Uint8Array) {
  let data = payload;
  for (const tag of [140, 2, 3, 9, 5, 1]) {
    data = bytes(data, tag);
    if (!data.length) return;
  }
  const child = decoder.decode(data);
  if (!uuid.test(child)) throw Error('Invalid Antigravity child identity');
  return spawnId(child);
}

// The argument of each tool that says where it worked. Nothing else of a call is read: its
// content, its results and every other tool stay in the history.
const TOOL_PLACES: Record<string, { argument: string; as: 'path' | 'command' }> = {
  read_file: { argument: 'Path', as: 'path' },
  write_file: { argument: 'Path', as: 'path' },
  edit_file: { argument: 'Path', as: 'path' },
  run_command: { argument: 'CommandLine', as: 'command' },
};
function toolPlace(meta: Uint8Array) {
  const call = bytes(meta, 4);
  const name = decoder.decode(bytes(call, 2));
  const place = Object.hasOwn(TOOL_PLACES, name) ? TOOL_PLACES[name] : undefined;
  const input = place && decoder.decode(bytes(call, 3));
  // A compacted step keeps the tool's name without its arguments.
  if (!place || !input) return;
  const value: unknown = JSON.parse(input)[place.argument];
  if (typeof value !== 'string' || !value) return;
  return JSON.stringify({ name, input: { [place.as]: value } });
}

function messages(db: Database) {
  const models = modelNames(db);
  const entries: ArchiveEntry[] = [];
  let size = 0;
  const steps = db.query<Step, []>(`
    SELECT status, idx, step_type, step_format, step_payload FROM steps
    WHERE step_type IN (14,15,132) AND status IN (3,5) ORDER BY idx
  `);
  for (const row of steps.iterate()) {
    const payload = row.step_payload;
    if (row.step_format !== 0 || integer(payload, 1) !== row.step_type)
      throw Error('Unsupported Antigravity step format');
    const meta = bytes(payload, 5);
    const time = bytes(meta, 1);
    const seconds = integer(time, 1);
    const timestamp =
      seconds === undefined
        ? null
        : seconds * 1000 + Math.floor((integer(time, 2) ?? 0) / 1_000_000);
    const sourceRef = `steps:${row.idx}`;
    if (row.step_type === 132) {
      const id = launch(payload);
      if (id) {
        const text = 'Subagent started';
        size = transcriptSize(size, entries.length, text);
        entries.push({ id, kind: 'event', text, timestamp, sourceRef });
      }
      const place = toolPlace(meta);
      if (place) {
        size = transcriptSize(size, entries.length, place);
        entries.push({
          id: `step-${row.idx}`,
          kind: 'tool-call',
          text: place,
          timestamp,
          sourceRef,
        });
      }
      continue;
    }
    const user = row.step_type === 14;
    const body = field(payload, user ? 19 : 20, WireType.LengthDelimited)?.bytes();
    if (!body) throw Error('Missing Antigravity message');
    const content = bytes(body, user ? 2 : 1);
    const text =
      user && row.status === 5 && !content.length ? compactedPrompt(body) : decoder.decode(content);
    if (!text) continue;
    size = transcriptSize(size, entries.length, text);
    const model = user ? undefined : models.get(integer(meta, 11) ?? 0);
    entries.push({
      id: `step-${row.idx}`,
      kind: user ? (typedPrompt(text) && !t3Relay(text) ? 'user' : 'event') : 'assistant',
      timestamp,
      sourceRef,
      text,
      ...(model ? { model } : {}),
    });
  }
  if (entries.every((entry) => entry.kind === 'tool-call'))
    throw new EmptyTranscript('No visible Antigravity messages');
  return entries;
}

export function readAntigravity(file: string, options?: ImportOptions) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 1_000_000_000)
    throw Error('Expected an Antigravity session database up to 1 GB');
  const uri = pathToFileURL(file);
  const wal = lstatSync(file + '-wal', { throwIfNoEntry: false });
  if (wal && !wal.isFile()) throw Error('Expected a regular Antigravity write-ahead log');
  if (!wal) uri.searchParams.set('immutable', '1');
  const db = new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  try {
    db.run('PRAGMA trusted_schema=OFF');
    db.run('BEGIN');
    const rows = db
      .query<{ cascade_id: string }, []>('SELECT cascade_id FROM trajectory_meta LIMIT 2')
      .all();
    const sessionId = rows[0]?.cascade_id;
    if (
      rows.length !== 1 ||
      !sessionId ||
      !uuid.test(sessionId) ||
      sessionId !== basename(file, '.db')
    )
      throw Error('Antigravity conversation identity mismatch');
    const meta = db
      .query<{ data: Uint8Array }, []>("SELECT data FROM trajectory_metadata_blob WHERE id='main'")
      .get();
    const cwd = meta && workspace(meta.data);
    const metadata = cwd ? { sessionId, cwd } : undefined;
    if (!options) return { metadata };
    const entries = messages(db);
    const title = typedPrompt(entries.find((entry) => entry.kind === 'user')?.text ?? '')?.slice(
      0,
      160,
    );
    const parent = meta && decoder.decode(bytes(meta.data, 5));
    const root = meta && decoder.decode(bytes(meta.data, 6));
    if (
      parent &&
      (!uuid.test(parent) ||
        parent === sessionId ||
        (root && (!uuid.test(root) || root === sessionId)))
    )
      throw Error('Invalid Antigravity parent');
    const lineage = parent
      ? {
          kind: 'subagent',
          parentSessionId: parent,
          parentEntryId: spawnId(sessionId),
          ...(root ? { rootSessionId: root } : {}),
        }
      : undefined;
    const snapshot = archiveSnapshotSchema.parse({
      schemaVersion: 1,
      sourceId: options.sourceId,
      source: 'antigravity',
      sessionId,
      title: options.title ?? (title || sessionId),
      projectId: options.projectId,
      runtime: { provider: 'antigravity', accessPath: 'unknown' },
      ...(lineage ? { lineage } : {}),
      tags: [],
      capturedAt: Date.now(),
      entries,
      coverage: {
        reasoning: 'unavailable',
        completeness: 'partial',
        omissions: [
          'Visible messages, launch markers, and the paths and commands of tool calls. Excludes reasoning, editor context, tool content and attachments.',
        ],
      },
    });
    return { metadata, snapshot };
  } finally {
    db.close();
  }
}
