import { fileURLToPath } from 'node:url';
import {
  type ArchiveEntry,
  type ArchiveLineage,
  type ArchiveSnapshot,
  archiveSnapshotSchema,
} from './index';
import { addInstructions, type InstructionFile } from './instructions';
import { personToolResults, SPAWN_CALL_NAMES } from './tool-activity';

/** A transcript that names its session but holds no turns: nothing to capture, not a failure. */
export class EmptyTranscript extends Error {}

/** The harnesses whose session histories Archive imports and collects. */
export const TRANSCRIPT_SOURCES = ['codex', 'claude-code', 'muse', 'antigravity'] as const;
export type TranscriptSource = (typeof TRANSCRIPT_SOURCES)[number];
export const isTranscriptSource = (value: unknown): value is TranscriptSource =>
  (TRANSCRIPT_SOURCES as readonly unknown[]).includes(value);

export type QueuedPrompt = {
  position: number;
  entry: ArchiveEntry;
  /** Already in the snapshot at `position`: a T3 Code turn whose author the T3 record can settle. */
  direct?: boolean;
  /** Claude Code's own record says a person typed it. */
  human?: boolean;
};

export interface ImportOptions {
  /** Collector-only candidates. Without `human`, a queued attachment does not establish who wrote it. */
  queued?: QueuedPrompt[];
  /** Filled with the instruction files the session was given, which never enter the snapshot. */
  instructions?: InstructionFile[];
  source: TranscriptSource;
  sourceId: string;
  sessionId?: string;
  title?: string;
  projectId?: string;
  /** The agent id a Claude subagent transcript's file name carries, for records that lack one. */
  agentId?: string;
}

/**
 * The session a Claude Code record belongs to. A subagent's records carry their parent's
 * `sessionId`; its session is `<parent>/agent-<id>`, never the parent's, so the two never share an
 * archive. The id comes from the record, else from the transcript's file name.
 */
export function claudeSessionId(
  row: { sessionId?: unknown; isSidechain?: unknown; agentId?: unknown },
  fileAgentId?: string,
) {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const sessionId = text(row.sessionId);
  if (!sessionId) return undefined;
  const agentId = text(row.agentId) ?? fileAgentId;
  return agentId && (row.isSidechain || fileAgentId) ? `${sessionId}/agent-${agentId}` : sessionId;
}
const CHORUS_HOOK_HEADER = /^\s*\[Chorus (?:Wardens|Guard)\]\s*(?:\n|$)/;

function chorusHookBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (item): item is string => typeof item === 'string' && CHORUS_HOOK_HEADER.test(item),
  );
}

/** A queued prompt's words. One sent with an image is stored as blocks. */
function queuedPromptText(prompt: unknown) {
  if (!Array.isArray(prompt)) return typeof prompt === 'string' ? prompt : undefined;
  return prompt
    .flatMap((block) => (block?.type === 'text' ? [block.text] : []))
    .filter((words) => typeof words === 'string')
    .join('\n');
}
/** The suffix of the entry a Muse parent records when it starts a subagent (`<record id>:spawn`). */
export const MUSE_SPAWN_SUFFIX = 'spawn';
/** Content the harness wraps in or adds to a user message; the person never typed it. */
const injectedTags = [
  'system-reminder',
  'local-command-caveat',
  'local-command-stdout',
  'local-command-stderr',
  'command-name',
  'command-message',
  'command-args',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'task-notification',
  'user-prompt-submit-hook',
  'fork-boilerplate',
  'recommended_plugins',
  'environment_context',
  'user_instructions',
  'permissions',
  'INSTRUCTIONS',
  'codex_internal_context',
  'heartbeat',
  'in-app-browser-context',
  'external_codex_apps_open_page',
  'send_user_message_question_reply',
  'turn_aborted',
].join('|');
/**
 * Harness blocks that carry another session's words into this one: a cross-session or teammate
 * message (its sender is not resolvable), a subagent's message, a task notification with a
 * subagent's result. Beside `injectedTags`: these are injected too, and also say whose they are.
 */
const quotedTags = [
  'cross-session-message',
  'teammate-message',
  'agent-message',
  'task-notification',
];
const quotedOpening = new RegExp(`<(${quotedTags.join('|')})(?:\\s[^>]*)?>`, 'g');
const quotedBlock = new RegExp(`<(${quotedTags.join('|')})(\\s[^>]*)?>([\\s\\S]*?)</\\1>`, 'g');

/**
 * The sessions an entry quotes, by session id, `unknown` where the sender can't be resolved; a
 * subagent of the tree is `<root>/agent-<id>`. Undefined when the entry quotes no one.
 */
export function quotedOrigins(text: string, rootSessionId: string): string[] | undefined {
  const found = new Set<string>();
  // An opening tag with no close (cut by the harness, or running to the end) quotes to the end of
  // the entry from someone this can't name.
  for (const [opening, tag] of text.matchAll(quotedOpening))
    if (!text.includes(`</${tag}>`, text.indexOf(opening))) found.add('unknown');
  for (const [, tag, attributes = '', body = ''] of text.matchAll(quotedBlock)) {
    if (tag === 'cross-session-message' || tag === 'teammate-message') found.add('unknown');
    else if (tag === 'agent-message') {
      const from = attributes.match(/from=\\?"([\w-]+)\\?"/)?.[1];
      found.add(from ? `${rootSessionId}/agent-${from}` : 'unknown');
    } else {
      const ids = [...body.matchAll(/<task-id>([\w-]+)<\/task-id>/g)].map((m) => m[1]!);
      for (const id of ids.length ? ids : ['unknown'])
        found.add(id === 'unknown' ? id : `${rootSessionId}/agent-${id}`);
    }
  }
  return found.size ? [...found] : undefined;
}

/** Prompts Codex writes in the user's role. */
const injectedPreamble = /^(?:# In app browser:|The following is the Codex agent history)/;
/**
 * Nothing but blocks of harness-style tags such as `<codex_internal_context>`: `snake_case` or
 * `kebab-case` names, unlike markup a person pastes. A linear scan, since a backtracking pattern is
 * exponential on many sibling blocks.
 */
function onlyTagBlocks(text: string) {
  const open = /\s*<([a-z][a-z0-9]*(?:[_-][a-z0-9]+)+)(?:\s[^>]*)?>/y;
  let at = 0;
  let blocks = 0;
  while (at < text.length) {
    open.lastIndex = at;
    const match = open.exec(text);
    if (!match) return blocks > 0 && !text.slice(at).trim();
    const close = text.indexOf(`</${match[1]}>`, open.lastIndex);
    if (close < 0) return false;
    at = close + match[1]!.length + 3;
    blocks++;
  }
  return blocks > 0;
}
const injectedBlock = new RegExp(`<(${injectedTags})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`, 'g');
const injectedOpening = new RegExp(`^<(?:${injectedTags})(?:>|\\s)`);
/** Foundry's native-session envelope; the person's text is the first User Message section. */
const foundryUserMessage =
  /^# User Message[ \t]*\n([\s\S]*?)(?=\n# (?:User Message|Assistant Message|Foundry Injection)[ \t]*\n|(?![\s\S]))/m;

const harnessInstructionTags = [
  'INSTRUCTIONS',
  'user_instructions',
  'environment_context',
  'permissions',
  'system-reminder',
  'codex_internal_context',
].join('|');
const harnessInstructionBlock = new RegExp(
  `<(${harnessInstructionTags})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`,
  'g',
);
const agentsMdHeader = /^\s*# AGENTS\.md instructions for [^\n]*/;

/**
 * True when an `event` entry holds nothing but harness-injected workspace instructions (such as
 * Codex's `# AGENTS.md instructions for …` + `<INSTRUCTIONS>` wrapper or `<environment_context>`).
 * Omitted from published org parts and never treated as user speech by the router or sensitivity
 * pass, so workspace routing rules cannot trigger false career/investor holds or leak boilerplate.
 */
export function isHarnessInstructionEntry(entry: {
  kind?: ArchiveEntry['kind'];
  text: string;
}): boolean {
  if (entry.kind !== 'event') return false;
  const trimmed = entry.text.trim();
  if (!trimmed) return false;
  const hasHeader = agentsMdHeader.test(trimmed);
  const stripped = trimmed.replace(harnessInstructionBlock, '').replace(agentsMdHeader, '').trim();
  return stripped.length === 0 && (hasHeader || trimmed !== stripped);
}

/** What the person typed in a user message, without injected content; undefined when nothing is left. */
export function typedPrompt(text: string) {
  let prompt = text
    .replace(injectedBlock, '')
    .replace(/<\/?pasted_content(?:\s[^>]*)?>/g, '')
    .replace(/^\s*# AGENTS\.md instructions for [^\n]*/, '')
    .trim();
  if (/^# (?:System Context|User Message)[ \t]*\n/.test(prompt))
    prompt = prompt.match(foundryUserMessage)?.[1].trim() ?? '';
  if (
    !prompt ||
    injectedOpening.test(prompt) ||
    injectedPreamble.test(prompt) ||
    onlyTagBlocks(prompt) ||
    /^\[Request interrupted by user/.test(prompt)
  )
    return undefined;
  return prompt;
}

/**
 * T3 Code sends these in the user's role: a message under its own header saying the user did not send
 * it (another agent, a scheduled task), and its status notices.
 */
const t3Message = /^\[T3 Code: [^\]\n]*, not (?:from )?the user\b[^\]\n]*\]/;
export const delegatedTask =
  /^Delegated task \S+ (?:\(([^\n]+)\) )?in child thread \S+ \[([^\]\n]+)\](?::\s*([\s\S]*)|\.[\s\S]*)$/;
const t3Notice =
  /^(?:Update on pull request #\d+ \(\S+\),? which T3 Code is watching for you:|Pull request #\d+ \(\S+\) was [^\n]+ so T3 Code stopped watching it\.|The thread you launched, \[[^\]]+\]\(t3-thread:\/\/[^\s)]+\), ended:|Delegated tasks? finished\. (?:Read the result with task_status \{|Call task_status once per taskId in \[)|Continue where you left off\. Your last turn was cut short,|Note: the T3 server restarted, and this background work was cancelled)/;

/** Which T3 Code relay a user message is. One a person pasted keeps its paste tag, so it is none. */
export function t3Relay(text: string): 'message' | 'notice' | undefined {
  const sent = text.replace(injectedBlock, '').trimStart();
  if (t3Message.test(sent)) return 'message';
  if (delegatedTask.test(sent) || t3Notice.test(sent)) return 'notice';
  return undefined;
}

/** The originators T3 Code gives its Codex sessions, its older name included. */
const t3Originators = ['T3 Code', 't3code_desktop'];

/** Codex writes a command's working directory as a `file://` URL. */
const codexDirectory = (cwd: unknown) => {
  if (typeof cwd !== 'string') return undefined;
  if (!cwd.startsWith('file:')) return cwd;
  try {
    return fileURLToPath(cwd);
  } catch {
    return undefined;
  }
};

/** The files a Codex file change touched, as the headers of the patch that made it. */
const codexPatch = (changes: unknown) => {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return '';
  return [
    '*** Begin Patch',
    ...Object.entries(changes as Record<string, unknown>).flatMap(([path, value]) => {
      if (!path || path.includes('\n') || !value || typeof value !== 'object') return [];
      const { type, move_path: moved } = value as { type?: unknown; move_path?: unknown };
      const label = type === 'add' ? 'Add' : type === 'delete' ? 'Delete' : 'Update';
      return [
        `*** ${label} File: ${path}`,
        ...(typeof moved === 'string' && moved && !moved.includes('\n')
          ? [`*** Move to: ${moved}`]
          : []),
      ];
    }),
    '*** End Patch',
  ].join('\n');
};

export function transcriptSize(previous: number, entries: number, content: string) {
  const size = previous + Buffer.byteLength(content);
  if (size > 64_000_000 || entries >= 50_000 || content.length > 2_000_000)
    throw new Error(
      'Supported transcript content exceeds the archive size limit; no archive imported',
    );
  return size;
}

export function importTranscript(text: string, options: ImportOptions): ArchiveSnapshot {
  return importTranscriptLines(text.split('\n'), options);
}
export function importTranscriptLines(
  lines: Iterable<string>,
  options: ImportOptions,
): ArchiveSnapshot {
  if (options.source === 'antigravity') throw Error('Antigravity requires a database file');
  const entries: ArchiveEntry[] = [];
  const omissions = new Set<string>();
  let sessionId = options.sessionId;
  let reasoning = false;
  const seen = new Map<string, string>();
  let prompt: string | undefined;
  let metaPrompt: string | undefined;
  let index = -1;
  let contentBytes = 0;
  // Codex states the model per turn, Muse per run (and when a run completes); Claude Code per
  // assistant record.
  let turn: { model?: string; effort?: string } = {};
  // A Muse run's `started` record repeats the prompt its accepted user intent already holds.
  const museIntents = new Set<string>();
  // A Codex session started by a script (codex exec, a custom originator) has no typed prompts.
  let scripted = false;
  let t3Codex = false;
  let metaSeen = false;
  let lineage: ArchiveLineage | undefined;
  let copiedHistory = false;
  let codexAgentPath: string | undefined;
  let codexMatchedSpawn: { callId: string; entryId?: string } | undefined;
  let codexLastCopiedEntryId: string | undefined;
  const attachCodexSpawnLineage = () => {
    if (!lineage) return;
    if (lineage.kind === 'subagent') {
      if (codexMatchedSpawn) {
        lineage.toolUseId ??= codexMatchedSpawn.callId;
        if (codexMatchedSpawn.entryId) lineage.parentEntryId ??= codexMatchedSpawn.entryId;
      }
    } else if (lineage.kind === 'fork' && codexLastCopiedEntryId) {
      lineage.parentEntryId ??= codexLastCopiedEntryId;
    }
  };
  let provider: string | undefined =
    options.source === 'claude-code' ? 'anthropic' : options.source === 'muse' ? 'meta' : undefined;
  // Only a subscription's rate-limit windows prove the access path; an API key leaves no mark.
  let subscription = false;
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const optional = <K extends string>(key: K, value: string | undefined) =>
    (value ? { [key]: value } : {}) as Partial<Record<K, string>>;
  for (const rawLine of lines) {
    index++;
    const line = rawLine.trim();
    if (!line) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`Invalid transcript JSON at line ${index + 1}; no archive imported`);
    }
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new Error(`Invalid transcript record at line ${index + 1}`);
    if (options.source === 'muse') {
      // Muse writes each record in an envelope on its session's stream; a few lines have another
      // shape (a retained permission transaction's frame) and hold no turns.
      if (!row.stream || typeof row.stream !== 'object') continue;
      const id = row.stream.kind === 'session' ? text(row.stream.id) : undefined;
      if (id) {
        if (sessionId && sessionId !== id) throw new Error('Mixed transcript sessions');
        sessionId = id;
      }
      const p = row.payload ?? {};
      const model =
        row.payload_type === 'runtime.model_reconfigure.completed'
          ? p.record?.effective?.model_id
          : ['run.model.configured', 'runtime.session.metadata'].includes(row.payload_type)
            ? p.record?.model_id
            : p.kind === 'run' && p.event?.kind === 'model_completed'
              ? p.event.model
              : undefined;
      if (text(model)) turn = { model };
      const named = text(p.record?.provider_id)?.toLowerCase();
      if (named && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(named)) provider = named;
    }
    if (options.source === 'codex' && row.type === 'session_meta') {
      const meta = row.payload ?? {};
      const id = meta.id;
      // A subagent or forked rollout starts with its own meta, then replays its parent's history,
      // parent meta included. The first meta is the session; a later one is lineage, not identity.
      if (metaSeen && lineage) continue;
      if (sessionId && id && id !== sessionId)
        throw new Error('Transcript session identity mismatch');
      sessionId ??= id;
      metaSeen = true;
      // Subagent and guardian threads, and `codex exec`, are driven by an agent or a script.
      const { originator, source } = meta;
      t3Codex = t3Originators.includes(originator);
      if (typeof originator === 'string')
        scripted =
          !t3Codex && (!/^codex/i.test(originator) || /^codex_(?:exec|sdk|mcp)/.test(originator));
      const spawn =
        source && typeof source === 'object' && 'subagent' in source
          ? source.subagent?.thread_spawn
          : undefined;
      if (source === 'exec' || (source && typeof source === 'object' && 'subagent' in source))
        scripted = true;
      const parent = text(spawn?.parent_thread_id) ?? text(meta.parent_thread_id);
      const forked = text(meta.forked_from_id);
      codexAgentPath = text(spawn?.agent_path ?? meta.agent_path);
      if (parent || forked)
        lineage = {
          kind: source && typeof source === 'object' && 'subagent' in source ? 'subagent' : 'fork',
          parentSessionId: (parent ?? forked)!,
          ...optional('agentType', text(spawn?.agent_role ?? meta.agent_role)),
          ...optional('agentName', text(spawn?.agent_nickname ?? meta.agent_nickname)),
          ...(Number.isInteger(spawn?.depth) ? { depth: spawn.depth } : {}),
        };
      const named = text(meta.model_provider)?.toLowerCase();
      provider = named && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(named) ? named : 'openai';
      copiedHistory = Boolean(lineage);
      continue;
    }
    // A forked or subagent rollout opens with a copy of its ancestors' history, which their own
    // archives already hold. Ids are UUIDv7, so the copy ends at the first turn that started
    // after this session did. Before skipping the copied rows, capture the parent spawn call or
    // fork point so the router can locate where this child branched in its parent.
    if (options.source === 'codex' && copiedHistory) {
      const turnId = row.type === 'turn_context' ? text(row.payload?.turn_id) : undefined;
      if (!turnId || !sessionId || turnId <= sessionId) {
        if (row.type === 'response_item') {
          const p = row.payload ?? {};
          const itemId = text(p.id);
          if (p.type === 'message' && ['user', 'assistant'].includes(p.role) && itemId) {
            const blocks: any[] = Array.isArray(p.content) ? p.content : [];
            for (const [i, block] of blocks.entries())
              if (['input_text', 'output_text', 'text'].includes(block?.type) && text(block?.text))
                codexLastCopiedEntryId = `${itemId}:text-${i}`;
          } else if (['function_call', 'custom_tool_call'].includes(p.type)) {
            const entryId = itemId ? `${itemId}:call` : undefined;
            if (entryId && typeof p.name === 'string' && SPAWN_CALL_NAMES.includes(p.name))
              codexLastCopiedEntryId = entryId;
            if (
              lineage?.kind === 'subagent' &&
              p.name === 'spawn_agent' &&
              text(p.call_id) &&
              codexAgentPath
            ) {
              let taskName: string | undefined;
              try {
                const parsed =
                  typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments;
                taskName = text(parsed?.task_name);
              } catch {
                // Ignore malformed arguments; parent spawn event carries authoritative sessionId.
              }
              const target = codexAgentPath.split('/').at(-1);
              if (taskName && (taskName === codexAgentPath || taskName === target))
                codexMatchedSpawn = {
                  callId: p.call_id as string,
                  ...(entryId ? { entryId } : {}),
                };
            }
          }
        }
        omissions.add('History copied from the parent session is left to the parent archive');
        continue;
      }
      attachCodexSpawnLineage();
      copiedHistory = false;
    }
    if (
      options.source === 'codex' &&
      row.type === 'event_msg' &&
      row.payload?.type === 'token_count' &&
      text(row.payload.rate_limits?.plan_type)
    )
      subscription = true;
    if (
      options.source === 'claude-code' &&
      row.quotaLimits &&
      typeof row.quotaLimits === 'object' &&
      text(row.quotaLimits.rateLimitType)
    )
      subscription = true;
    const id = options.source === 'claude-code' ? claudeSessionId(row, options.agentId) : undefined;
    if (id) {
      if (sessionId && sessionId !== id) throw new Error('Mixed transcript sessions');
      sessionId = id;
      // The parent is the tree's root; meta.json names a nested subagent's direct parent.
      if (id !== row.sessionId)
        lineage ??= {
          kind: 'subagent',
          parentSessionId: row.sessionId,
          rootSessionId: row.sessionId,
        };
    }
    if (options.instructions && id) addInstructions(options.instructions, row);
    if (options.source === 'codex' && row.type === 'turn_context')
      turn = { model: text(row.payload?.model), effort: text(row.payload?.effort) };
    const producer =
      options.source === 'codex' || options.source === 'muse'
        ? turn
        : row.type === 'assistant'
          ? { model: text(row.message?.model), effort: text(row.effort) }
          : {};
    // A user record the person did not type: an expansion, a compaction summary, a subagent's prompt,
    // a message from the harness, another agent or an SDK caller, or a scripted Codex session's prompt.
    // It is kept as an event, not a user turn.
    const written =
      options.source === 'claude-code'
        ? row.type === 'user' &&
          Boolean(
            row.isMeta ||
              row.isCompactSummary ||
              row.isSidechain ||
              (row.origin && typeof row.origin === 'object'
                ? row.origin.kind !== 'human'
                : typeof row.entrypoint === 'string' && row.entrypoint.startsWith('sdk')),
          )
        : options.source === 'muse'
          ? // A user intent other than chat, or a run's own prompt (a subagent's task, written by
            // the runtime that spawned it).
            row.payload_type === 'runtime.user_intent.accepted'
            ? row.payload?.semantic_kind?.kind !== 'chat'
            : row.payload?.kind === 'run' && row.payload.event?.kind === 'started'
          : scripted && row.type === 'response_item' && row.payload?.role === 'user';
    // Claude Code and Codex name their host, so a relay pasted outside T3 Code is still the person's.
    const fromT3 = options.source === 'claude-code' ? row.entrypoint === 't3-code' : t3Codex;
    const namedHost = options.source === 'claude-code' || options.source === 'codex';
    const relay = (content: string) => (!namedHost || fromT3 ? t3Relay(content) : undefined);
    // User text is a user entry only when the person typed it; markers and injected blocks are events.
    const textKind = (role: 'user' | 'assistant', content: unknown) =>
      role === 'user' &&
      (written || typeof content !== 'string' || !typedPrompt(content) || relay(content))
        ? 'event'
        : role;
    // Muse records microseconds.
    const timestamp =
      options.source === 'muse'
        ? Math.floor(row.recorded_at / 1000)
        : typeof row.timestamp === 'number'
          ? row.timestamp
          : Date.parse(row.timestamp);
    const recordId = options.source === 'muse' ? text(row.id) : (row.uuid ?? row.payload?.id);
    if (
      options.queued &&
      id &&
      !lineage &&
      row.type === 'attachment' &&
      !row.isMeta &&
      !row.isSidechain &&
      !row.isCompactSummary &&
      row.attachment?.type === 'queued_command' &&
      row.attachment.commandMode === 'prompt' &&
      text(row.uuid) &&
      Number.isFinite(timestamp) &&
      timestamp >= 0
    ) {
      const human = row.attachment.origin?.kind === 'human';
      const queuedText = queuedPromptText(row.attachment.prompt);
      const local = row.entrypoint === 't3-code' && row.attachment.rowSource === 'local';
      if (queuedText && (human || local)) {
        const queuedId = `${row.uuid}:queued`;
        if (seen.has(queuedId)) continue;
        seen.set(queuedId, queuedText);
        options.queued.push({
          position: entries.length,
          entry: {
            id: queuedId,
            kind: 'event',
            text: queuedText,
            timestamp,
            sourceRef: `line:${index + 1}`,
          },
          ...(human ? { human } : {}),
        });
        continue;
      }
    }
    const add = (kind: ArchiveEntry['kind'], content: unknown, suffix: string, callId?: string) => {
      if (typeof content !== 'string' || !content.length) return;
      const id = `${recordId ?? `line-${index + 1}`}:${suffix}`;
      const identity = JSON.stringify([kind, content, callId]);
      if (seen.has(id)) {
        if (seen.get(id) !== identity)
          throw new Error(`Conflicting transcript record at line ${index + 1}`);
        return;
      }
      contentBytes = transcriptSize(contentBytes, entries.length, content);
      seen.set(id, identity);
      // A prompt someone else wrote (an expansion, a subagent's task) titles the session only when nothing was typed.
      if (!prompt && !row.isCompactSummary) {
        if (kind === 'user') prompt = typedPrompt(content);
        else if (kind === 'event' && (written || relay(content) === 'message'))
          metaPrompt ??= typedPrompt(content);
      }
      entries.push({
        id,
        kind,
        text: content,
        timestamp: Number.isFinite(timestamp) ? timestamp : null,
        sourceRef: `line:${index + 1}`,
        ...(callId ? { callId } : {}),
        ...(['assistant', 'tool-call', 'reasoning-summary'].includes(kind)
          ? {
              ...(producer.model ? { model: producer.model } : {}),
              ...(producer.effort ? { effort: producer.effort } : {}),
            }
          : {}),
      });
      const entry = entries.at(-1);
      if (
        options.queued &&
        fromT3 &&
        !written &&
        (entry?.kind === 'user' || (entry?.kind === 'event' && relay(content)))
      )
        options.queued.push({ position: entries.length - 1, entry, direct: true });
    };
    if (options.source === 'codex') {
      // Codex records the person stopping a turn as its own event; Claude Code writes this marker.
      if (row.type === 'event_msg' && row.payload?.type === 'turn_aborted') {
        if (row.payload.reason === 'interrupted')
          add('event', '[Request interrupted by user]', 'aborted');
      } else if (row.type === 'event_msg' && row.payload?.type === 'item_completed') {
        // What an `exec` cell ran, which its code often does not spell out. Output and diffs stay out.
        const item = row.payload.item ?? {};
        const call =
          item.type === 'CommandExecution'
            ? {
                name: 'exec_command',
                arguments: { command: item.command, workdir: codexDirectory(item.cwd) },
              }
            : item.type === 'FileChange'
              ? { name: 'apply_patch', arguments: codexPatch(item.changes ?? {}) }
              : undefined;
        if (call) add('tool-call', JSON.stringify(call), 'codex-item', text(item.id));
      } else if (row.type === 'response_item') {
        const p = row.payload ?? {};
        if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
          for (const [i, block] of (p.content ?? []).entries()) {
            if (['input_text', 'output_text', 'text'].includes(block.type))
              add(textKind(p.role, block.text), block.text, `text-${i}`);
            else omissions.add('Non-text message content is not included');
          }
        } else if (['function_call', 'custom_tool_call'].includes(p.type)) {
          add(
            'tool-call',
            JSON.stringify({ name: p.name, arguments: p.arguments ?? p.input }),
            'call',
            p.call_id,
          );
        } else if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
          const output =
            typeof p.output === 'string'
              ? p.output
              : Array.isArray(p.output)
                ? p.output
                    .filter((block: any) =>
                      ['text', 'input_text', 'output_text'].includes(block.type),
                    )
                    .map((block: any) => block.text)
                    .join('\n')
                : '';
          if (typeof p.output !== 'string')
            omissions.add('Only text tool output blocks are included');
          add('tool-result', output, 'result', p.call_id);
        } else if (p.type === 'reasoning') {
          for (const [i, block] of (p.summary ?? []).entries()) {
            if (typeof block.text === 'string') {
              add('reasoning-summary', block.text, `summary-${i}`);
              reasoning = true;
            }
          }
          omissions.add('Private reasoning and encrypted payloads are not included');
        }
      }
    } else if (options.source === 'muse') {
      const p = row.payload ?? {};
      const event = p.kind === 'run' && p.event && typeof p.event === 'object' ? p.event : {};
      if (row.payload_type === 'runtime.user_intent.accepted') {
        // What the person sent; `model_messages` is what the model was given of it.
        const blocks: any[] =
          Array.isArray(p.refill_blocks) && p.refill_blocks.length
            ? p.refill_blocks
            : (Array.isArray(p.model_messages) ? p.model_messages : []).flatMap((message: any) =>
                Array.isArray(message?.content) ? message.content : [],
              );
        if (text(p.intent_id)) museIntents.add(p.intent_id);
        const said = blocks.filter((block) => block?.kind === 'text').map((block) => block.text);
        if (said.length) museIntents.add(said.join('\n'));
        for (const [i, block] of blocks.entries()) {
          if (block?.kind === 'text') add(textKind('user', block.text), block.text, `text-${i}`);
          else omissions.add('Non-text message content is not included');
        }
      } else if (row.payload_type === 'runtime.session' && p.kind === 'run') {
        if (event.kind === 'started') {
          // A top-level run repeats its user intent; a subagent's run is started by its prompt.
          if (!museIntents.has(p.run_id) && !museIntents.has(event.prompt))
            add(textKind('user', event.prompt), event.prompt, 'prompt');
        } else if (event.kind === 'assistant_message_committed')
          add('assistant', event.text, 'text');
        else if (event.kind === 'reasoning_summary_committed') {
          if (text(event.text)) reasoning = true;
          add('reasoning-summary', event.text, 'summary');
        } else if (event.kind === 'reasoning_committed')
          omissions.add('Private reasoning and encrypted payloads are not included');
        else if (event.kind === 'assistant_tool_calls_committed') {
          for (const [i, call] of (Array.isArray(event.tool_calls)
            ? event.tool_calls
            : []
          ).entries())
            add(
              'tool-call',
              JSON.stringify({ name: call?.name, arguments: call?.args }),
              `call-${i}`,
              text(call?.call_id),
            );
        } else if (event.kind === 'tool_result_batch_committed') {
          for (const [i, result] of (Array.isArray(event.results) ? event.results : []).entries())
            add('tool-result', result?.text, `result-${i}`, text(result?.tool_call_id));
        } else if (text(event.child_session_id))
          // A subagent this run started (a reminder observer): the entry its lineage points at.
          add(
            'event',
            JSON.stringify({
              spawned: text(event.reminder_agent_id) ?? 'subagent',
              sessionId: event.child_session_id,
            }),
            MUSE_SPAWN_SUFFIX,
          );
      }
    } else if (
      row.type === 'attachment' &&
      row.attachment?.type === 'hook_additional_context' &&
      !row.isSidechain &&
      !row.isCompactSummary
    ) {
      const content = chorusHookBlocks(row.attachment.content);
      if (content.length > 0) {
        const hookEvent = text(row.attachment.hookEvent);
        const hookName = text(row.attachment.hookName);
        const toolUseID = text(row.attachment.toolUseID);
        add(
          'event',
          JSON.stringify({
            ...(hookEvent ? { hookEvent } : {}),
            ...(hookName ? { hookName } : {}),
            ...(toolUseID ? { toolUseID } : {}),
            content,
          }),
          'hook',
        );
      }
    } else if (['user', 'assistant'].includes(row.type) && row.message) {
      const blocks = row.message.content;
      if (typeof blocks === 'string') add(textKind(row.type, blocks), blocks, 'text');
      else if (Array.isArray(blocks))
        for (const [i, block] of blocks.entries()) {
          if (block.type === 'text') add(textKind(row.type, block.text), block.text, `text-${i}`);
          else if (block.type === 'tool_use')
            add(
              'tool-call',
              JSON.stringify({ name: block.name, input: block.input }),
              `call-${i}`,
              block.id,
            );
          else if (block.type === 'tool_result') {
            const output =
              typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content)
                  ? block.content
                      .filter((b: any) => b.type === 'text')
                      .map((b: any) => b.text)
                      .join('\n')
                  : '';
            add('tool-result', output, `result-${i}`, block.tool_use_id);
            if (Array.isArray(block.content) && block.content.some((b: any) => b.type !== 'text'))
              omissions.add('Non-text tool content is not included');
          } else if (['thinking', 'redacted_thinking'].includes(block.type))
            omissions.add('Private reasoning is not included');
          else omissions.add('Non-text message content is not included');
        }
    }
  }
  if (options.source === 'codex' && copiedHistory) attachCodexSpawnLineage();
  if (!sessionId)
    throw new Error('Transcript must identify a session and contain supported records');
  // A session with no turns (a Muse login, a Codex session closed before its first prompt).
  if (!entries.length) throw new EmptyTranscript('Transcript holds no turns');
  const title = options.title ?? (prompt ?? metaPrompt)?.slice(0, 160) ?? sessionId;
  return archiveSnapshotSchema.parse({
    schemaVersion: 1,
    sourceId: options.sourceId,
    source: options.source,
    sessionId,
    title,
    projectId: options.projectId,
    // Muse runs on the person's Meta subscription login; its transcript never states the access path.
    runtime:
      options.source === 'muse'
        ? { provider: provider ?? 'meta', accessPath: 'subscription', evidence: 'harness' }
        : {
            provider: provider ?? 'openai',
            accessPath: subscription ? 'subscription' : 'unknown',
            ...(subscription ? { evidence: 'transcript' } : {}),
          },
    ...(lineage ? { lineage } : {}),
    tags: [],
    capturedAt: Date.now(),
    coverage: {
      reasoning: reasoning ? 'summaries-only' : 'unavailable',
      completeness: 'partial',
      omissions: [
        'Import contains public transcript records only; source history may be incomplete',
        ...omissions,
      ],
    },
    // What the person typed into a tool (an answer, a rejection's feedback) is theirs, not tool activity.
    entries: personToolResults(entries),
  });
}
