import { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { delegatedTask, type QueuedPrompt, t3Relay, typedPrompt } from './import';
import {
  type ArchiveEntry,
  type ArchiveSnapshot,
  archiveEntrySchema,
  archiveSnapshotSchema,
  transcriptDigest,
} from './index';

type Message = { text: string; human: number; relay: number };

function fetchMessages(file: string, sessionId: string, provider: string) {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const db = new Database(file, { readonly: true });
  try {
    db.run('PRAGMA trusted_schema=OFF');
    return db
      .query<Message, [string, string]>(`
      SELECT json_extract(m.payload_json, '$.text') AS text,
             json_extract(m.payload_json, '$.createdBy') = 'user'
             AND json_extract(m.payload_json, '$.creationSource') = 'web' AS human,
             json_extract(m.payload_json, '$.createdBy') = 'agent'
             AND json_extract(m.payload_json, '$.creationSource') = 'server' AS relay
      FROM orchestration_v2_projection_provider_threads p
      CROSS JOIN orchestration_v2_projection_runs r
        ON r.provider_thread_id = p.provider_thread_id AND r.thread_id = p.thread_id
      CROSS JOIN orchestration_v2_projection_messages m
        ON m.run_id = r.run_id AND m.thread_id = r.thread_id
      WHERE p.provider = ? AND m.role = 'user'
        AND json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ?
    `)
      .all(provider, sessionId);
  } finally {
    db.close();
  }
}

const opening = '</t3_code_instructions>\n\n<user_request>\n';
const closing = '\n</user_request>';

function requestOf(entry: ArchiveEntry) {
  const wrapped = entry.text.startsWith('<t3_code_instructions>');
  if (!wrapped && (entry.kind === 'user' || (entry.kind === 'event' && t3Relay(entry.text))))
    return entry.text;
  if (entry.kind !== 'event' || !entry.text.startsWith('<t3_code_instructions>\n')) return;
  const start = entry.text.indexOf(opening);
  const end = entry.text.indexOf(closing);
  if (start < 0 || end <= start + opening.length) return;
  const tail = entry.text.slice(end + closing.length);
  if (
    tail &&
    !/^<runtime_info>[\s\S]*?<\/runtime_info>(?:\s*<workspace_folders>[\s\S]*<\/workspace_folders>)?$/.test(
      tail,
    )
  )
    return;
  const request = entry.text.slice(start + opening.length, end);
  if (/<\/?user_request>/.test(request + tail) || !typedPrompt(request)) return;
  return request;
}

function matchesFor(home: string, sessionId: string, provider: string) {
  try {
    const rows = fetchMessages(join(home, '.t3/userdata/statev2.sqlite'), sessionId, provider);
    return Map.groupBy(rows, (row) => row.text);
  } catch {
    // Missing or busy T3 metadata must leave native capture available.
    return new Map<string, Message[]>();
  }
}

function reviewOf(text: string) {
  const match = delegatedTask.exec(text);
  if (!match || !match[1] || match[2] !== 'completed' || !match[3]?.trim()) return;
  if (!/\b(review\w*|re-?check\w*|adversarial\w*|dedupe|subtractor|cutouts?)\b/i.test(match[1]))
    return;
  return `Internal review — ${match[1]}\n${match[3].trim()}`;
}

function markReview(entry: ArchiveEntry, text: string) {
  entry.kind = 'event';
  entry.sourceRef += ':t3-review';
  entry.text = text;
}

function attributeQueued(
  snapshot: ArchiveSnapshot,
  home: string,
  provider: 'claudeAgent' | 'codex',
  queued: QueuedPrompt[],
) {
  if (!queued.length) return;
  const native = transcriptDigest(snapshot);
  const matches = matchesFor(home, snapshot.sessionId, provider);
  const existing = new Set(
    snapshot.entries.filter((e) => e.kind === 'user' || e.kind === 'event').map((e) => e.text),
  );
  const candidates = Map.groupBy(
    queued.filter((q) => !q.human),
    (q) => q.entry.text,
  );
  let retitle = false;
  for (const candidate of queued) {
    if (!candidate.direct) continue;
    const entry = snapshot.entries[candidate.position];
    if (!entry || entry.id !== candidate.entry.id) continue;
    const rows = matches.get(entry.text);
    const review = reviewOf(entry.text);
    const kind = entry.kind;
    if (rows?.length === 1 && rows[0]?.human === 1) entry.kind = 'user';
    else if (rows?.every((row) => row.relay === 1)) entry.kind = 'event';
    retitle ||= entry.kind !== kind;
    if (!review || entry.kind === 'user') continue;
    entry.text = review;
    if (
      rows?.length === 1 &&
      rows[0]?.relay === 1 &&
      candidates.get(candidate.entry.text)?.length === 1
    )
      markReview(entry, review);
  }
  const recovered = new Map<number, ArchiveEntry[]>();
  for (const { position, entry, direct, human } of queued) {
    if (direct) continue;
    const text = entry.text;
    if (human) {
      if (!typedPrompt(text)) continue;
      entry.kind = 'user';
    } else {
      if (existing.has(text) || candidates.get(text)?.length !== 1) continue;
      const rows = matches.get(text);
      if (rows?.length !== 1) continue;
      const review = reviewOf(text);
      if (rows[0]?.human === 1 && typedPrompt(text)) entry.kind = 'user';
      else if (review && rows[0]?.relay === 1) markReview(entry, review);
      else continue;
    }
    const group = recovered.get(position) ?? [];
    group.push(entry);
    recovered.set(position, group);
  }
  if (recovered.size) {
    const entries: ArchiveEntry[] = [];
    for (const [index, entry] of snapshot.entries.entries()) {
      entries.push(...(recovered.get(index) ?? []), entry);
    }
    entries.push(...(recovered.get(snapshot.entries.length) ?? []));
    if (archiveSnapshotSchema.safeParse({ ...snapshot, entries }).success)
      snapshot.entries = entries;
    else recovered.clear();
  }
  if (retitle || recovered.size) {
    const first =
      snapshot.entries.find((e) => e.kind === 'user') ??
      snapshot.entries.find((e) => e.kind === 'event' && t3Relay(e.text) === 'message');
    if (first) snapshot.title = typedPrompt(first.text)?.slice(0, 160) || snapshot.sessionId;
    else if (retitle) snapshot.title = snapshot.sessionId;
  }
  return native;
}

const QUEUED_HOSTS = {
  'claude-code': ['claudeAgent', '.claude/projects'],
  codex: ['codex', '.codex/sessions'],
} as const;

/** T3 gives agents and people the same envelope. Only the local run can identify its author. */
export function attributeT3Requests(
  snapshot: ArchiveSnapshot,
  directory: string,
  home = homedir(),
  queued: QueuedPrompt[] = [],
) {
  if (snapshot.lineage) return;
  const history = resolve(directory);
  const host = QUEUED_HOSTS[snapshot.source as keyof typeof QUEUED_HOSTS];
  if (host) {
    const [provider, dir] = host;
    const beside = history === join(home, dir);
    return attributeQueued(
      snapshot,
      home,
      provider,
      beside ? queued : queued.filter((q) => q.human),
    );
  }
  if (snapshot.source !== 'antigravity') return;
  if (history !== join(home, '.t3/userdata/providers/antigravity')) return;
  const nativeTranscriptDigest = transcriptDigest(snapshot);
  snapshot.title = snapshot.sessionId;
  const candidates = new Map<string, ArchiveEntry | null>();
  for (const entry of snapshot.entries) {
    const request = requestOf(entry);
    if (entry.kind === 'user') entry.kind = 'event';
    if (!request) continue;
    // A later scan without T3 must never expand a reviewed request back into its runtime context.
    entry.text = request;
    candidates.set(request, candidates.has(request) ? null : entry);
  }
  if (!candidates.size) return nativeTranscriptDigest;
  const matches = matchesFor(home, snapshot.sessionId, 'antigravity');
  for (const [text, entry] of candidates) {
    const rows = matches.get(text);
    if (!entry || rows?.length !== 1) continue;
    const review = reviewOf(text);
    if (rows[0]?.relay === 1 && review) markReview(entry, review);
    if (rows[0]?.human !== 1) continue;
    entry.kind = 'user';
    entry.text = text;
  }
  // An unverified JSON message must never look like a recorded feedback event.
  for (const entry of snapshot.entries) {
    if (entry.kind !== 'event' || !entry.text.trimStart().startsWith('{')) continue;
    const labeled = `T3 input: ${entry.text}`;
    const limit = archiveEntrySchema.shape.text.maxLength;
    entry.text =
      limit && labeled.length > limit
        ? labeled.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
        : labeled;
  }
  const first = snapshot.entries.find((entry) => entry.kind === 'user');
  if (first) snapshot.title = typedPrompt(first.text)?.slice(0, 160) || snapshot.sessionId;
  return nativeTranscriptDigest;
}
