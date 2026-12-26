import { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { typedPrompt } from './import';
import {
  type ArchiveEntry,
  type ArchiveSnapshot,
  archiveEntrySchema,
  transcriptDigest,
} from './index';

type Message = { text: string; human: number };

function fetchMessages(file: string, sessionId: string) {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const db = new Database(file, { readonly: true });
  try {
    db.run('PRAGMA trusted_schema=OFF');
    return db
      .query<Message, [string]>(`
      SELECT json_extract(m.payload_json, '$.text') AS text,
             json_extract(m.payload_json, '$.createdBy') = 'user'
             AND json_extract(m.payload_json, '$.creationSource') = 'web' AS human
      FROM orchestration_v2_projection_provider_threads p
      CROSS JOIN orchestration_v2_projection_runs r
        ON r.provider_thread_id = p.provider_thread_id AND r.thread_id = p.thread_id
      CROSS JOIN orchestration_v2_projection_messages m
        ON m.run_id = r.run_id AND m.thread_id = r.thread_id
      WHERE p.provider = 'antigravity' AND m.role = 'user'
        AND json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ?
    `)
      .all(sessionId);
  } finally {
    db.close();
  }
}

const opening = '</t3_code_instructions>\n\n<user_request>\n';
const closing = '\n</user_request>';

function requestOf(entry: ArchiveEntry) {
  if (entry.kind === 'user' && !entry.text.startsWith('<t3_code_instructions>')) return entry.text;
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

/** T3 gives agents and people the same envelope. Only the local run can identify its author. */
export function attributeT3Requests(
  snapshot: ArchiveSnapshot,
  directory: string,
  home = homedir(),
) {
  if (snapshot.source !== 'antigravity' || snapshot.lineage) return;
  const history = resolve(directory);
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
  let messages: Message[] = [];
  try {
    messages = fetchMessages(join(dirname(dirname(history)), 'statev2.sqlite'), snapshot.sessionId);
  } catch {
    // T3 can be absent, busy, or on a different schema. Native capture still works.
  }
  const matches = Map.groupBy(messages, (message) => message.text);
  for (const [text, entry] of candidates) {
    const rows = matches.get(text);
    if (!entry || rows?.length !== 1 || rows[0]?.human !== 1) continue;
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
