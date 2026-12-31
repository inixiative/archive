import { scrubSecrets } from '@inixiative/secret-scratch';
import { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  type ArchiveDestination,
  alwaysPersonal,
  cleanupFor,
  destinationIdentity,
  destinationsFor,
  personalPublishing,
  type Routing,
  sessionOrganizations,
} from './config';
import {
  evidenceByOrganization,
  evidencedOrganizations,
  type ProjectMap,
  projectMapKey,
  projectMapSchema,
  type SessionEvidence,
  sessionEvidence,
  sessionStartProjectId,
} from './evidence';
import { droppableRun, exemptRun, identityRunTags, RUN_TAGS } from './exemption';
import { isHarnessInstructionEntry, quotedOrigins } from './import';
import {
  type ArchiveChunk,
  type ArchiveSnapshot,
  archiveKey,
  archiveSnapshotSchema,
  chunkArchive,
  digest,
  selectChunks,
  snapshotDigest,
  transcriptDigest,
  UNROUTED,
} from './index';
import { type InstructionFile, instructionFileSchema, instructionsKey } from './instructions';
import { PERSONAL_ONLY_REASONS, partSnapshot } from './parts';
import { RevisionCompacted } from './revision-compacted';
import {
  FAILED_CALL,
  FAILED_CALL_TRIES,
  holdPersonalTalk,
  PERSONAL,
  personalScope,
  personalTag,
  planReach,
  publishedParts,
  type RecordPlanBody,
  type RecordPlanResult,
  ROUTE_TAG_PREFIX,
  type RoutingEntry,
  type RoutingInput,
  type StoredPlan,
  sensitiveEntries,
  sensitivityKey,
  storedPlanSchema,
  uncheckedWork,
  validatePlan,
} from './route';
import {
  type ArchiveFilter,
  type ArchiveSettings,
  archiveSettingsSchema,
  CLAIM_SOURCES,
  type ClaimSource,
  type ClaimState,
  defaultSettings,
  type EntryRange,
  type TagDefinition,
  tagDefinitionSchema,
  tagSchema,
} from './schemas';
import {
  JUNK_TAG,
  PROJECT_TAG_PREFIX,
  type SessionDigest,
  type SuggestionDue,
  type SuggestionResult,
  sessionDigest,
} from './suggest';
import { archiveReferences } from './tags';
import { TOOL_ACTIVITY_KINDS, withoutToolActivity } from './tool-activity';

export {
  type ArchiveFilter,
  type ArchiveSettings,
  archiveSettingsSchema,
  type TagDefinition,
  tagDefinitionSchema,
} from './schemas';

const summarize = (snapshot: ArchiveSnapshot, settings: ArchiveSettings) => {
  const { entries, tags, ...metadata } = snapshot;
  const models = new Map<string, { model: string; effort?: string; entries: number }>();
  for (const entry of entries) {
    if (!entry.model) continue;
    const key = JSON.stringify([entry.model, entry.effort]);
    const current = models.get(key) ?? {
      model: entry.model,
      ...(entry.effort ? { effort: entry.effort } : {}),
      entries: 0,
    };
    current.entries++;
    models.set(key, current);
  }
  return {
    ...metadata,
    capturedTags: tags,
    // A tool result can still contain a person's reply. Use the planner's own strip.
    onlyToolActivity:
      entries.length > 0 &&
      entries.every((entry) => TOOL_ACTIVITY_KINDS.some((kind) => entry.kind === kind)) &&
      !withoutToolActivity(snapshot, settings.integrations).snapshot.entries.length,
    entries: entries.length,
    models: [...models.values()],
    references: archiveReferences(snapshot, settings.integrations),
    /** What the tagger reads; absent from listings. */
    session: sessionDigest(snapshot) as SessionDigest | undefined,
  };
};
type Summary = ReturnType<typeof summarize>;

/** What a held plan keeps of a planner call that failed: under which `routeKey`, how many in a row. */
type FailedCall = { failure?: string; tries?: number; key?: string };
/** A failure recorded before tries were counted is one. */
const triesOf = (attempt?: FailedCall | null) =>
  attempt?.failure?.startsWith(FAILED_CALL) ? (attempt.tries ?? 1) : 0;

/** A person's `route:` decisions, in the order a plan records them (`RoutingPlan.overrides`). */
const routeDecisions = (edits: { tag: string; added: boolean }[]) =>
  edits
    .filter((e) => e.added && e.tag.startsWith(ROUTE_TAG_PREFIX))
    .map((e) => e.tag)
    .sort();

const spawnEventSessionId = (entry: ArchiveSnapshot['entries'][number]) => {
  if (entry.kind !== 'event' || !entry.text.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(entry.text) as { spawned?: unknown; sessionId?: unknown };
    return parsed?.spawned && typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
  } catch {
    return undefined;
  }
};

const bySpawn = (
  list: ArchiveSnapshot['entries'],
  lineage?: ArchiveSnapshot['lineage'],
  childSessionId?: string,
) =>
  lineage &&
  list.find(
    (e) =>
      (lineage.toolUseId && e.callId === lineage.toolUseId) ||
      e.id === lineage.parentEntryId ||
      (childSessionId && spawnEventSessionId(e) === childSessionId),
  )?.id;

/** A compacted revision is refused by name; one that never was is absent. */
const noRevision = (kept: number, revision?: number): undefined => {
  if (revision !== undefined && revision < kept)
    throw new RevisionCompacted(
      `Revision ${revision} was compacted; this Archive keeps revision ${kept}`,
    );
  return undefined;
};

const toChunk = (row: {
  id: string;
  entryId: string;
  sourceRef: string;
  kind: string;
  start: number;
  end: number;
  text: string;
  tokenCount: number;
}): ArchiveChunk => ({
  id: row.id,
  entryId: row.entryId,
  sourceRef: row.sourceRef,
  kind: row.kind as ArchiveChunk['kind'],
  start: row.start,
  end: row.end,
  text: row.text,
  tokenCount: row.tokenCount,
  encoding: 'cl100k_base',
});

const BATCH = 500;
/** The settings row that marks past tool activity still to remove, and how far the sweep got. */
const TOOL_ACTIVITY_SWEEP = 'toolActivitySweep';
const toolActivitySweepSchema = z.strictObject({
  afterSeq: z.string().regex(/^\d+$/),
  finished: z.boolean().default(false),
  failed: z.array(z.string()).max(10_000).default([]),
});
/** The settings row that marks run sessions still to delete, and how far the sweep got. */
const RUN_SESSION_SWEEP = 'runSessionSweep';
const runSessionSweepSchema = z.strictObject({ afterSeq: z.string().regex(/^\d+$/) });
const RUN_SESSION_BATCH = 100;
const COMPACTION_BATCH = 100;
/** The trigram index on chunk text (prisma/schema.prisma) that search uses. */
const SEARCH_INDEX = 'chunks_text_idx';
const TOOL_ACTIVITY_BATCH = 50;
/** The settings row holding the host's project map (`projects/set`), for evidence at ingest. */
const PROJECT_MAP = 'projectMap';
/** The evidence key's prefix for evidence computed from a stored snapshot, not a transcript. */
const STORED_EVIDENCE = 'stored:';
/** What the routing planner reads per entry, and per request, in characters. */
/**
 * The planner sees whole entries, as many as fit a window; one longer than a whole window is shown
 * cut, and a part holding it holds (`ValidationContext.clipped`).
 */
export const ROUTE_WINDOW_CHARS = 300_000;
/** Advisory lock key: captures hold it shared, a settings change exclusively. */
const SETTINGS_LOCK = 0x41524348;
/** Advisory lock key: taken to name an instruction version, or to drop those no list names. */
const INSTRUCTIONS_LOCK = 0x494e5354;

/** A session's tags before edits: as captured, plus the run tags its identity implies. */
const baseTags = (summary: Summary) => [
  ...new Set([
    ...summary.capturedTags,
    ...identityRunTags({
      source: summary.source,
      sessionId: summary.sessionId,
      projectId: summary.projectId,
      lineage: summary.lineage,
    }),
  ]),
];

const RUN_TAG_VALUES: string[] = Object.values(RUN_TAGS);
/** Run tags a person removed from a session: they lift its exemption and are never stored. */
const liftedRunTags = async (db: Prisma.TransactionClient | PrismaClient, id: string) =>
  (
    await db.tagEdit.findMany({
      where: { archiveId: id, added: false, tag: { in: RUN_TAG_VALUES } },
      select: { tag: true },
    })
  ).map((edit) => edit.tag);
/** The snapshot without the run tags a person lifted, so a copy synced onward is not a run. */
const withoutLifted = (snapshot: ArchiveSnapshot, lifted: string[]) =>
  lifted.some((tag) => snapshot.tags.includes(tag))
    ? { ...snapshot, tags: snapshot.tags.filter((tag) => !lifted.includes(tag)) }
    : snapshot;

type ArchiveRow = {
  id: string;
  revision: number;
  digest: string;
  summary: Prisma.JsonValue;
  tagEdits: { tag: string; added: boolean }[];
  suggestion: { digest: string; by: string; tags: string[] } | null;
  partOf?: string | null;
  routedTo?: string[];
};
/**
 * Tags are the base tags with this archive's edits applied. Suggestions are the tagger's, minus
 * what a person applied or removed: their edits always win.
 */
const listing = (row: ArchiveRow, filter: ArchiveFilter) => {
  const {
    capturedTags: _,
    session: __,
    onlyToolActivity: ___,
    ...summary
  } = row.summary as Summary;
  // Suggestions describe one digest; once the session moves on they no longer apply.
  const suggestion = row.suggestion?.digest === row.digest ? row.suggestion : null;
  const removed = new Set(row.tagEdits.filter((e) => !e.added).map((e) => e.tag));
  const tags = [
    ...new Set([
      ...baseTags(row.summary as Summary),
      ...row.tagEdits.filter((e) => e.added).map((e) => e.tag),
    ]),
  ].filter((tag) => !removed.has(tag));
  const suggestedTags = [...new Set(suggestion?.tags)]
    .filter((tag) => !tags.includes(tag) && !removed.has(tag))
    .map((tag) => ({ tag, origin: 'model' as const }));
  const { reference, model, effort } = filter;
  if (
    (filter.tag && !tags.includes(filter.tag)) ||
    (filter.exempt !== 'include' && Boolean(exemptRun(tags)) !== (filter.exempt === 'only')) ||
    (filter.suggestedTag && !suggestedTags.some((s) => s.tag === filter.suggestedTag)) ||
    (model && !summary.models.some((m) => m.model === model)) ||
    (effort && !summary.models.some((m) => m.effort === effort && (!model || m.model === model))) ||
    (reference &&
      !summary.references.some(
        (r) => r.integration === reference.integration && r.ref === reference.ref,
      ))
  )
    return [];
  return [
    {
      id: row.id,
      revision: row.revision,
      digest: row.digest,
      ...summary,
      tags,
      suggestedTags,
      /** The session a part was cut from, and the organizations it publishes to. */
      partOf: row.partOf ?? null,
      routedTo: row.routedTo ?? [],
    },
  ];
};
export type ArchiveListing = ReturnType<typeof listing>[number];

/** One archive on Postgres. One deployment is one ownership boundary. */
export class ArchiveStore {
  readonly db: PrismaClient;
  private cachedSourceId?: string;
  constructor(databaseUrl: string) {
    this.db = new PrismaClient({ datasourceUrl: databaseUrl });
  }
  /** This archive's identity, stamped into the snapshots its collectors capture. */
  async sourceId() {
    if (this.cachedSourceId) return this.cachedSourceId;
    const row = await this.db.setting.upsert({
      where: { key: 'sourceId' },
      create: { key: 'sourceId', value: Bun.randomUUIDv7() },
      update: {},
    });
    this.cachedSourceId = z.uuid().parse(row.value);
    return this.cachedSourceId;
  }
  /**
   * Stores a snapshot as the next revision and compacts the one it replaces. `digest` is the
   * snapshot as its writer sent it, so a writer's unchanged session stays unchanged; the stored
   * snapshot (and `storedDigest`) leave out tool activity when the setting says so.
   */
  async capture(input: unknown, options: CaptureOptions = {}) {
    const incoming = archiveSnapshotSchema.parse(input);
    const id = archiveKey(incoming);
    const digest = snapshotDigest(incoming);
    const expected =
      options.previousDigest === undefined ? undefined : { previousDigest: options.previousDigest };
    return this.db.$transaction(
      async (tx) => {
        // Serializes concurrent captures of one session.
        await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${id}))`;
        // A settings change waits for captures in flight, so the sweep it queues sees them all.
        await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(${SETTINGS_LOCK})`;
        const settings = await this.settings(tx);
        const lifted = await liftedRunTags(tx, id);
        const unlifted = withoutLifted(incoming, lifted);
        const old = await tx.archive.findUnique({ where: { id } });
        const map = await this.projectMap(tx);
        // Evidence comes from the snapshot as its writer sent it, before the strip drops tool calls.
        const evidenceOf = (kept: ArchiveSnapshot) =>
          map
            ? sessionEvidence(unlifted, new Set(kept.entries.map((e) => e.id)), map, options.cwd)
            : null;
        const evidenceFields = (evidence: SessionEvidence | null) => ({
          evidence: (evidence ?? undefined) as Prisma.InputJsonValue | undefined,
          evidenceKey: evidence?.key ?? null,
        });
        const stale = (row: { evidenceKey: string | null }) =>
          map !== undefined && row.evidenceKey !== projectMapKey(map);
        const stripOf = () =>
          settings.captureToolCallsAndResults
            ? { snapshot: unlifted, changed: 0 }
            : withoutToolActivity(unlifted, settings.integrations);
        // The row's evidence from this transcript. Replacing evidence its stored copy gave (no tool
        // activity) can widen what it reaches, so its plans are due again.
        const recompute = async (row: { evidenceKey: string | null }) => {
          await tx.archive.update({
            where: { id },
            data: evidenceFields(evidenceOf(stripOf().snapshot)),
          });
          if (!row.evidenceKey?.startsWith(STORED_EVIDENCE)) return;
          await tx.routingPlan.updateMany({
            where: { archiveId: id, due: null },
            data: { due: 'evidence' },
          });
          await this.markRelatedDue(tx, id);
        };
        // Only the stored row's evidence, from its own transcript; its writer's tags (a run stamp
        // included) never touch the row.
        if (options.evidenceOnly) {
          if (old && map && old.transcriptDigest === transcriptDigest(incoming))
            await recompute(old);
          return {
            id,
            digest: old?.digest ?? digest,
            revision: old?.revision ?? 0,
            changed: false,
          };
        }
        // Only explicit stamps drop; a run tag a person removed keeps the session.
        const run = settings.captureRunSessions ? undefined : droppableRun(unlifted);
        if (run && !lifted.includes(RUN_TAGS[run])) {
          // A copy held here goes as any delete does: tombstoned, its destinations' deletes queued.
          if (old) await this.deleteIn(tx, id);
          // The digest is the writer's, so a syncing Archive records the delivery and moves on.
          return { id, digest, revision: 0, changed: false, dropped: RUN_TAGS[run] };
        }
        if (old?.digest === digest) {
          // The same session under a new project map: only its evidence is recomputed.
          if (stale(old)) await recompute(old);
          return { id, digest, revision: old.revision, changed: false };
        }
        // A session deleted here stays deleted while its transcript is unchanged, however a
        // collector tags it; the tombstone takes the writer's digest so `head` matches it.
        const transcript =
          (incoming.source === 'antigravity' || incoming.source === 'claude-code') &&
          !incoming.lineage &&
          options.cwd &&
          options.nativeTranscriptDigest
            ? options.nativeTranscriptDigest
            : transcriptDigest(incoming);
        const tombstone = old ? null : await tx.archiveTombstone.findUnique({ where: { id } });
        if (
          tombstone &&
          // Only a part is restored on purpose (a re-plan routed it there again).
          !(options.restore && incoming.lineage?.kind === 'part') &&
          (tombstone.digest === digest || tombstone.transcriptDigest === transcript)
        ) {
          if (tombstone.digest !== digest)
            await tx.archiveTombstone.update({ where: { id }, data: { digest } });
          return { id, digest, revision: 0, changed: false };
        }
        // Only a tombstone is held: there is no revision to conflict with, whatever the writer
        // last saw (a destination whose receipts were reset sends none).
        if (expected && !tombstone && (old?.digest ?? null) !== expected.previousDigest)
          throw new ArchiveConflict('Revision conflict');
        if (old && old.capturedAt > incoming.capturedAt) throw new ArchiveConflict('Stale capture');
        if (tombstone) await tx.archiveTombstone.delete({ where: { id } });
        // A session that comes back still owes its old copies' deletes: they return as receipts.
        const owed = tombstone?.pending ?? [];
        const stripped = stripOf();
        const { snapshot } = stripped;
        const changed = stripped.changed || unlifted !== incoming;
        const storedDigest = changed ? snapshotDigest(snapshot) : digest;
        // The writer changed only what this Archive drops: what it holds stays as it is.
        if (old?.storedDigest === storedDigest) {
          await tx.archive.update({
            where: { id },
            data: {
              digest,
              transcriptDigest: transcript,
              capturedAt: snapshot.capturedAt,
              ...evidenceFields(evidenceOf(snapshot)),
            },
          });
          return { id, digest, revision: old.revision, changed: false };
        }
        const revision = (old?.revision ?? 0) + 1;
        // A raw capture landing after its driver fulfilled the claim is superseded at once.
        const claim = (CLAIM_SOURCES as readonly string[]).includes(snapshot.source)
          ? await this.claimFor(tx, snapshot.source, snapshot.sessionId)
          : null;
        const supersededBy =
          claim?.fulfilledBy && claim.fulfilledBy !== id
            ? claim.fulfilledBy
            : (old?.supersededBy ?? null);
        const fields = {
          supersededBy,
          digest,
          transcriptDigest: transcript,
          storedDigest,
          revision,
          source: snapshot.source,
          projectId: snapshot.projectId ?? null,
          actorId: snapshot.actor?.id ?? null,
          provider: snapshot.runtime?.provider ?? null,
          accessPath: snapshot.runtime?.accessPath ?? null,
          capturedAt: snapshot.capturedAt,
          summary: summarize(snapshot, settings) as Prisma.InputJsonValue,
          ...evidenceFields(evidenceOf(snapshot)),
        };
        // A previously approved range cannot authorize text inserted between its endpoints.
        if (
          old &&
          (await tx.routingPlan.findUnique({
            where: { archiveId: id },
            select: { archiveId: true },
          }))
        ) {
          const previous = await tx.revision.findUniqueOrThrow({
            where: { archiveId_revision: { archiveId: id, revision: old.revision } },
            select: { snapshot: true },
          });
          const before = (previous.snapshot as unknown as ArchiveSnapshot).entries;
          const edited = before.some((entry, index) => {
            const next = snapshot.entries[index];
            return next?.id !== entry.id || next.kind !== entry.kind || next.text !== entry.text;
          });
          if (edited)
            await tx.routingPlan.update({
              where: { archiveId: id },
              data: { rebuild: { edited: true }, due: 'new entries' },
            });
        }
        await writeRevision(tx, id, snapshot, fields, old?.revision);
        if (owed.length)
          await tx.receipt.createMany({
            data: [...new Set(owed)].map((destination) => ({
              archiveId: id,
              destination,
              digest: '',
            })),
            skipDuplicates: true,
          });
        // New content makes its plan due (the scheduler decides when).
        await tx.routingPlan.updateMany({
          where: { archiveId: id, due: null },
          data: { due: 'new entries' },
        });
        // A superseded session's parts are superseded with it, so they never publish.
        if (supersededBy && supersededBy !== old?.supersededBy)
          await tx.archive.updateMany({ where: { partOf: id }, data: { supersededBy } });
        return { id, digest, revision, changed: true };
        // A 64 MB session writes tens of thousands of chunks.
      },
      { timeout: 120_000, maxWait: 30_000 },
    );
  }
  /**
   * Current digest and revision without the content. A session deleted here answers with its
   * tombstone (`deleted`, revision 0), so a collector sees its unchanged source as unchanged.
   */
  async head(id: string) {
    const row = await this.db.archive.findUnique({
      where: { id },
      select: {
        id: true,
        digest: true,
        storedDigest: true,
        revision: true,
        projectId: true,
        supersededBy: true,
        evidenceKey: true,
        instructionsKey: true,
      },
    });
    if (row) return row;
    const tombstone = await this.db.archiveTombstone.findUnique({ where: { id } });
    return tombstone
      ? {
          id,
          digest: tombstone.digest,
          storedDigest: tombstone.digest,
          revision: 0,
          projectId: tombstone.projectId,
          supersededBy: null,
          evidenceKey: null,
          instructionsKey: null,
          deleted: true as const,
        }
      : undefined;
  }
  /**
   * The current revision, or an earlier one still waiting to be delivered. Other earlier revisions
   * are compacted away: asking for one throws `RevisionCompacted`.
   */
  async read(id: string, revision?: number) {
    const archive = await this.db.archive.findUnique({ where: { id } });
    if (!archive) return undefined;
    const row = await this.db.revision.findUnique({
      where: { archiveId_revision: { archiveId: id, revision: revision ?? archive.revision } },
      include: { chunks: { orderBy: { position: 'asc' } } },
    });
    if (!row) return noRevision(archive.revision, revision);
    return {
      id,
      revision: row.revision,
      digest: row.digest,
      snapshot: archiveSnapshotSchema.parse(row.snapshot),
      chunks: row.chunks.map(toChunk),
    };
  }
  /**
   * A range of a session's entries beside its other fields, at the revisions `read` offers. The
   * database cuts the range, so only the page is sent and parsed.
   */
  async readEntries(id: string, { from, count }: EntryRange, revision?: number) {
    const archive = await this.db.archive.findUnique({ where: { id }, select: { revision: true } });
    if (!archive) return undefined;
    const [row] = await this.db.$queryRaw<
      {
        revision: number;
        digest: string;
        session: Record<string, unknown>;
        entries: unknown[];
        totalEntries: number;
      }[]
    >`
      SELECT "revision", "digest", "snapshot" - 'entries' AS "session",
        jsonb_path_query_array("snapshot", '$.entries[$from to $to]',
          jsonb_build_object('from', ${from}::int, 'to', ${from + count - 1}::int)) AS "entries",
        jsonb_array_length("snapshot" -> 'entries') AS "totalEntries"
      FROM "revisions" WHERE "archiveId" = ${id} AND "revision" = ${revision ?? archive.revision}`;
    if (!row) return noRevision(archive.revision, revision);
    const { entries, ...session } = archiveSnapshotSchema.parse({
      ...row.session,
      entries: row.entries,
    });
    return {
      id,
      revision: row.revision,
      digest: row.digest,
      session,
      entries,
      totalEntries: row.totalEntries,
    };
  }
  /**
   * Makes a session's instruction list what its log gives now. Secrets are scrubbed here, before
   * anything is stored, and a version is kept under the hash of what is left. False when this
   * Archive holds no such session.
   */
  async keepInstructions(id: string, input: InstructionFile[]) {
    const files = z.array(instructionFileSchema).parse(input);
    const versions = files.map(({ text: given, ...file }) => {
      const { text } = scrubSecrets(given);
      return { ...file, text, hash: digest(text) };
    });
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${id}))`;
      const archive = await tx.archive.findUnique({ where: { id }, select: { partOf: true } });
      if (!archive || archive.partOf) return false;
      await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(${INSTRUCTIONS_LOCK})`;
      await tx.instructionVersion.createMany({
        data: versions.map(({ hash, text }) => ({ hash, text })),
        skipDuplicates: true,
      });
      await tx.sessionInstruction.deleteMany({ where: { archiveId: id } });
      await tx.sessionInstruction.createMany({
        data: versions.map(({ text: _, givenAt, ...file }, position) => ({
          archiveId: id,
          position,
          ...file,
          givenAt: new Date(givenAt),
        })),
      });
      await dropUnnamedVersions(tx);
      await tx.archive.update({ where: { id }, data: { instructionsKey: instructionsKey(files) } });
      return true;
    });
  }
  /** The instruction files a session was given, in order, scrubbed. Undefined without the session. */
  async instructions(id: string) {
    const archive = await this.db.archive.findUnique({
      where: { id },
      select: {
        instructions: { orderBy: { position: 'asc' }, include: { version: true } },
      },
    });
    return archive?.instructions.map(({ type, path, hash, givenAt, version }) => ({
      type,
      path,
      hash,
      givenAt: givenAt.getTime(),
      text: version.text,
    }));
  }
  /**
   * One page of archive metadata, newest first, read from the database in batches. Tags are the
   * captured tags with this archive's edits applied. `keep` narrows each batch further (search).
   */
  /** One archive's listing (tags with this archive's edits applied), exempt or not. */
  async listing(id: string) {
    const row = await this.db.archive.findUnique({
      where: { id },
      include: { tagEdits: true, suggestion: { select: { digest: true, by: true, tags: true } } },
    });
    return row ? listing(row, { exempt: 'include' })[0] : undefined;
  }
  async page(
    filter: ArchiveFilter,
    limit: number,
    beforeId?: string,
    keep?: (listings: ArchiveListing[]) => Promise<Set<string>>,
  ) {
    let cursor: bigint | undefined;
    if (beforeId) {
      const before = await this.db.archive.findUnique({
        where: { id: beforeId },
        select: { seq: true },
      });
      if (!before) return undefined;
      cursor = before.seq;
    }
    const items: ArchiveListing[] = [];
    while (items.length <= limit) {
      const rows = await this.db.archive.findMany({
        where: {
          ...(filter.projectId ? { projectId: filter.projectId } : {}),
          ...(filter.source ? { source: filter.source } : {}),
          ...(filter.actorId ? { actorId: filter.actorId } : {}),
          ...(filter.provider ? { provider: filter.provider } : {}),
          ...(filter.accessPath ? { accessPath: filter.accessPath } : {}),
          ...(filter.parts === 'include'
            ? {}
            : filter.parts === 'only'
              ? { partOf: { not: null } }
              : { partOf: null }),
          ...(cursor === undefined ? {} : { seq: { lt: cursor } }),
        },
        include: { tagEdits: true, suggestion: { select: { digest: true, by: true, tags: true } } },
        orderBy: { seq: 'desc' },
        take: BATCH,
      });
      if (!rows.length) break;
      cursor = rows.at(-1)!.seq;
      let listings = rows.flatMap((row) => listing(row, filter));
      if (keep && listings.length) {
        const kept = await keep(listings);
        listings = listings.filter((item) => kept.has(item.id));
      }
      items.push(...listings);
      if (rows.length < BATCH) break;
    }
    const slice = items.slice(0, limit);
    return { items: slice, nextCursor: items.length > limit ? slice.at(-1)!.id : null };
  }
  /** Every archive matching the filter, newest first. */
  async list(filter: ArchiveFilter = {}) {
    const all: ArchiveListing[] = [];
    let beforeId: string | undefined;
    do {
      const result = (await this.page(filter, BATCH, beforeId))!;
      all.push(...result.items);
      beforeId = result.nextCursor ?? undefined;
    } while (beforeId);
    return all;
  }
  /** Ids among `ids` whose current revision has a chunk containing any term. */
  async matching(ids: string[], query: string) {
    const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [])].slice(0, 64);
    if (!terms.length || !ids.length) return new Set(ids);
    const current = await this.db.archive.findMany({
      where: { id: { in: ids } },
      select: { id: true, revision: true },
    });
    const rows = await this.db.chunk.findMany({
      where: {
        OR: current.map((a) => ({ archiveId: a.id, revision: a.revision })),
        AND: {
          OR: terms.map((term) => ({ text: { contains: term, mode: 'insensitive' as const } })),
        },
      },
      distinct: ['archiveId'],
      select: { archiveId: true },
    });
    return new Set(rows.map((row) => row.archiveId));
  }
  async search(ids: string[], query: string, budget = 2048) {
    return Promise.all(
      ids.map(async (id) => {
        const archive = await this.read(id);
        if (!archive) throw new Error('Archive unavailable');
        return {
          id,
          revision: archive.revision,
          digest: archive.digest,
          ...selectChunks(archive.chunks, query, budget),
        };
      }),
    );
  }
  /** Tag or untag without a new revision. Edits belong to this archive and do not sync. */
  async tag(id: string, change: { add?: string[]; remove?: string[] }) {
    const add = z
      .array(tagSchema)
      .max(100)
      .parse(change.add ?? []);
    const remove = z
      .array(tagSchema)
      .max(100)
      .parse(change.remove ?? []);
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${id}))`;
      const archive = await tx.archive.findUnique({ where: { id } });
      if (!archive) throw new Error('Archive unavailable');
      const captured = new Set(baseTags(archive.summary as Summary));
      const set = (tag: string, added: boolean) =>
        tx.tagEdit.upsert({
          where: { archiveId_tag: { archiveId: id, tag } },
          create: { archiveId: id, tag, added },
          update: { added },
        });
      const clear = (tag: string) => tx.tagEdit.deleteMany({ where: { archiveId: id, tag } });
      for (const tag of add) await (captured.has(tag) ? clear(tag) : set(tag, true));
      // A removal is kept even for a tag the session lacks, so a later capture or suggestion of it stays removed.
      for (const tag of remove) await set(tag, false);
      // A lifted run tag leaves the stored copy too, so what syncs onward is not a run.
      if (remove.some((tag) => RUN_TAG_VALUES.includes(tag))) await this.storeLifted(tx, id);
      // A person's routing decision makes the plan due at once.
      if ([...add, ...remove].some((tag) => tag.startsWith(ROUTE_TAG_PREFIX)))
        await tx.routingPlan.updateMany({ where: { archiveId: id }, data: { due: 'decision' } });
      const edits = await tx.tagEdit.findMany({ where: { archiveId: id } });
      const removed = new Set(edits.filter((e) => !e.added).map((e) => e.tag));
      const tags = [
        ...new Set([...captured, ...edits.filter((e) => e.added).map((e) => e.tag)]),
      ].filter((tag) => !removed.has(tag));
      z.array(tagSchema).max(100, 'An archive holds at most 100 tags').parse(tags);
      return { id, tags };
    });
  }
  /**
   * Stores the current revision again without the run tags a person lifted: one new revision with
   * its chunks copied, the old one compacted, and the listing recomputed. Nothing when none is held.
   */
  private async storeLifted(tx: Prisma.TransactionClient, id: string) {
    const archive = await tx.archive.findUnique({ where: { id } });
    if (!archive) return;
    const current = await tx.revision.findUnique({
      where: { archiveId_revision: { archiveId: id, revision: archive.revision } },
      select: { snapshot: true },
    });
    if (!current) return;
    const stored = archiveSnapshotSchema.parse(current.snapshot);
    const snapshot = withoutLifted(stored, await liftedRunTags(tx, id));
    if (snapshot === stored) return;
    const revision = archive.revision + 1;
    const storedDigest = snapshotDigest(snapshot);
    await tx.revision.create({
      data: {
        archiveId: id,
        revision,
        digest: storedDigest,
        snapshot: snapshot as Prisma.InputJsonValue,
      },
    });
    await tx.$executeRaw`
      INSERT INTO "chunks" ("archiveId", "revision", "position", "id", "entryId", "sourceRef",
        "kind", "start", "end", "text", "tokenCount", "embedding")
      SELECT "archiveId", ${revision}, "position", "id", "entryId", "sourceRef", "kind", "start",
        "end", "text", "tokenCount", "embedding"
      FROM "chunks" WHERE "archiveId" = ${id} AND "revision" = ${archive.revision}`;
    await tx.archive.update({
      where: { id },
      data: {
        revision,
        storedDigest,
        summary: summarize(snapshot, await this.settings(tx)) as Prisma.InputJsonValue,
      },
    });
    await dropRevision(tx, id, archive.revision);
  }
  /**
   * Claim native sessions for a writer that records them itself, for `ttlMs` from now; holding
   * again renews the lease and reopens a fulfilled claim (the session is the writer's again until
   * it fulfils). Another claimant's live lease is not taken over.
   */
  async claim(input: {
    claimant: string;
    ttlMs: number;
    sessions: Array<{ source: ClaimSource; sessionId: string }>;
  }) {
    const now = Date.now();
    const expiresAt = new Date(now + input.ttlMs);
    await this.db.$transaction(async (tx) => {
      for (const { source, sessionId } of input.sessions) {
        const held = await tx.claim.findUnique({
          where: { source_sessionId: { source, sessionId } },
        });
        if (
          held &&
          held.claimant !== input.claimant &&
          held.expiresAt.getTime() > now &&
          !held.fulfilledBy
        )
          throw new ClaimHeld(`${source} session ${sessionId} is claimed by another writer`);
        const fields = {
          claimant: input.claimant,
          expiresAt,
          fulfilledBy: null,
          fulfilledAt: null,
        };
        await tx.claim.upsert({
          where: { source_sessionId: { source, sessionId } },
          create: { source, sessionId, ...fields },
          update: fields,
        });
      }
    });
    return { expiresAt: expiresAt.getTime() };
  }
  /**
   * The claimant stored its own version (`archiveId`, an archive in this store) of a claimed
   * session: the claim is fulfilled as of now, and a raw capture of the session (or its Claude
   * subagent transcripts) made while the claim had lapsed is marked superseded: kept, never
   * delivered onward. Null when the session is unclaimed.
   */
  async fulfil(input: {
    claimant: string;
    source: ClaimSource;
    sessionId: string;
    archiveId: string;
  }) {
    const sourceId = await this.sourceId();
    return this.db.$transaction(async (tx) => {
      const claim = await tx.claim.findUnique({
        where: { source_sessionId: { source: input.source, sessionId: input.sessionId } },
      });
      if (!claim) return null;
      if (claim.claimant !== input.claimant)
        throw new ClaimHeld(
          `${input.source} session ${input.sessionId} is claimed by another writer`,
        );
      if (!(await tx.archive.findUnique({ where: { id: input.archiveId }, select: { id: true } })))
        throw new Error('Archive unavailable');
      await tx.claim.update({
        where: { source_sessionId: { source: input.source, sessionId: input.sessionId } },
        data: { fulfilledBy: input.archiveId, fulfilledAt: new Date() },
      });
      const raw = await tx.archive.findMany({
        where: {
          source: input.source,
          id: { not: input.archiveId },
          AND: [
            { summary: { path: ['sourceId'], equals: sourceId } },
            {
              OR: [
                { summary: { path: ['sessionId'], equals: input.sessionId } },
                { summary: { path: ['sessionId'], string_starts_with: `${input.sessionId}/` } },
              ],
            },
          ],
        },
        select: { id: true },
      });
      await tx.archive.updateMany({
        where: {
          OR: [{ id: { in: raw.map((a) => a.id) } }, { partOf: { in: raw.map((a) => a.id) } }],
        },
        data: { supersededBy: input.archiveId },
      });
      return { fulfilledBy: input.archiveId, superseded: raw.map((a) => a.id) };
    });
  }
  /**
   * Whether the collector should leave a native session (modified at `modifiedAt`) to its
   * claimant:
   * - `live`: its lease is running, until `until`;
   * - `fulfilled`: the claimant stored it, and the transcript has not changed since;
   * - `lapsed`: the lease ran out, or the transcript changed after the claim was fulfilled, so it is
   *   captured raw;
   * - `none`: nobody claimed it.
   *
   * A Claude subagent transcript (`<session>/agent-<id>`) follows its session's claim unless it has
   * its own. Codex sub-agent threads are their own sessions: their driver claims each one.
   */
  async claimState(
    source: string,
    sessionId: string,
    modifiedAt?: number,
  ): Promise<{ state: ClaimState; until?: number }> {
    const claim = await this.claimFor(this.db, source, sessionId);
    if (!claim) return { state: 'none' };
    const until = claim.expiresAt.getTime();
    if (until > Date.now()) return { state: 'live', until };
    if (
      claim.fulfilledBy &&
      claim.fulfilledAt &&
      (modifiedAt === undefined || modifiedAt <= claim.fulfilledAt.getTime() + 1_000)
    )
      return { state: 'fulfilled' };
    return { state: 'lapsed' };
  }
  private claimFor(db: Prisma.TransactionClient | PrismaClient, source: string, sessionId: string) {
    const root = sessionId.split('/')[0]!;
    return db.claim.findFirst({
      where: { source, sessionId: { in: [...new Set([sessionId, root])] } },
      orderBy: { sessionId: 'desc' },
    });
  }
  /**
   * Makes a session's parts what its plan says: each part stored as its own row (`partOf` the
   * session, routed to its organizations, superseded with the session), and each part the plan
   * no longer has retired: deleted here, or, while a destination still holds it, kept routed
   * nowhere until sync deletes it there (`forgetDelivery`). Returns the part ids kept and retired.
   */
  async applyParts(
    archiveId: string,
    parts: { snapshot: ArchiveSnapshot; organizations: string[] }[],
  ) {
    return this.db.$transaction(
      async (tx) => {
        // The lock a capture of the session takes: plans and captures of one session serialize.
        await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${archiveId}))`;
        return this.applyPartsIn(tx, archiveId, parts);
      },
      { timeout: 120_000, maxWait: 30_000 },
    );
  }
  private async applyPartsIn(
    tx: Prisma.TransactionClient,
    archiveId: string,
    parts: { snapshot: ArchiveSnapshot; organizations: string[] }[],
  ) {
    const source = await tx.archive.findUnique({
      where: { id: archiveId },
      select: { supersededBy: true, partOf: true },
    });
    if (!source || source.partOf) throw new Error('Archive unavailable');
    const settings = await this.settings(tx);
    const kept: string[] = [];
    for (const part of parts) {
      const id = archiveKey(part.snapshot);
      // A part a person deleted here is never cut again.
      if (await tx.archiveTombstone.findUnique({ where: { id } })) continue;
      const old = await tx.archive.findUnique({
        where: { id },
        select: { partOf: true, revision: true, storedDigest: true },
      });
      if (old && old.partOf === null)
        throw new ArchiveConflict(`A session another writer sent holds part id ${id}`);
      const fields = {
        partOf: archiveId,
        routedTo: [...new Set(part.organizations)].sort(),
        supersededBy: source.supersededBy,
      };
      const storedDigest = snapshotDigest(part.snapshot);
      if (old?.storedDigest === storedDigest)
        await tx.archive.update({ where: { id }, data: fields });
      else
        await writeRevision(
          tx,
          id,
          part.snapshot,
          {
            ...fields,
            digest: storedDigest,
            storedDigest,
            transcriptDigest: transcriptDigest(part.snapshot),
            revision: (old?.revision ?? 0) + 1,
            source: part.snapshot.source,
            projectId: part.snapshot.projectId ?? null,
            actorId: part.snapshot.actor?.id ?? null,
            provider: part.snapshot.runtime?.provider ?? null,
            accessPath: part.snapshot.runtime?.accessPath ?? null,
            capturedAt: part.snapshot.capturedAt,
            summary: summarize(part.snapshot, settings) as Prisma.InputJsonValue,
          },
          old?.revision,
        );
      kept.push(id);
    }
    const retired = await tx.archive.findMany({
      where: { partOf: archiveId, id: { notIn: kept } },
      select: { id: true, receipts: { select: { destination: true } } },
    });
    for (const part of retired)
      if (part.receipts.length)
        await tx.archive.update({ where: { id: part.id }, data: { routedTo: [] } });
      else await tx.archive.deleteMany({ where: { id: part.id } });
    return { kept, retired: retired.map((r) => r.id) };
  }
  /**
   * A destination no longer holds this archive (sync deleted it there): its receipt and queued
   * revision go, and a retired part no destination holds any more is deleted here.
   */
  async forgetDelivery(id: string, destination: string) {
    await this.db.$transaction(async (tx) => {
      await tx.receipt.deleteMany({ where: { archiveId: id, destination } });
      await tx.outbox.deleteMany({ where: { archiveId: id, destination } });
      const tombstone = await tx.archiveTombstone.findUnique({
        where: { id },
        select: { pending: true },
      });
      if (tombstone?.pending.includes(destination))
        await tx.archiveTombstone.update({
          where: { id },
          data: { pending: tombstone.pending.filter((d) => d !== destination) },
        });
    });
    await this.db.archive.deleteMany({
      where: { id, partOf: { not: null }, routedTo: { isEmpty: true }, receipts: { none: {} } },
    });
  }
  /**
   * Which of these copies this destination may keep; every other id this Archive
   * knows (`ids` are this Archive's own) goes:
   * - a part, while its plan routes it there and it isn't superseded;
   * - a whole session, only outside the publishing scope, `cleanup: leaked`, and a current valid plan that
   *   sends the whole session there unredacted and unpruned (its one part holds every entry);
   * - an id with no row here (deleted, or never kept): never.
   */
  async copiesToKeep(
    ids: string[],
    destination: ArchiveDestination,
    routing: Routing,
    /** The digest the destination holds of each copy, where known (its listing, else the receipt). */
    held: ReadonlyMap<string, string> = new Map(),
  ) {
    const { organizationId } = destination;
    const owner = routing.organizations.find((o) => o.id === organizationId);
    const target = destinationIdentity(destination);
    const keep = new Set<string>();
    const rows = await this.db.archive.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        projectId: true,
        partOf: true,
        routedTo: true,
        supersededBy: true,
        source: true,
        provider: true,
        routingPlan: { select: { plan: true, wholeTo: true, wholeDigests: true } },
      },
    });
    for (const row of rows) {
      const routed = {
        ...row,
        runtime: row.provider ? { provider: row.provider } : null,
      };
      if (row.partOf) {
        if (!row.supersededBy && sessionOrganizations(routing, routed).includes(organizationId))
          keep.add(row.id);
        continue;
      }
      // A Muse session's copy is never kept anywhere.
      if (alwaysPersonal(routed)) continue;
      const shared = row.projectId && owner?.kingdomProjects?.[row.projectId];
      if (
        (routing.publish !== 'off' &&
          destinationsFor(routing, [organizationId], shared).some(
            (d) => destinationIdentity(d) === target,
          )) ||
        cleanupFor(routing, organizationId) !== 'leaked' ||
        row.supersededBy
      )
        continue;
      // Kept only while the copy is a revision a plan reviewed, stripped, and sent there whole:
      // later captures don't drop it before the re-plan, and a copy unlike it (one with tool
      // activity, or of a revision no plan read) goes.
      const plan = row.routingPlan;
      const digest = held.get(row.id);
      if (
        plan?.plan &&
        plan.wholeTo.includes(organizationId) &&
        digest &&
        plan.wholeDigests.includes(digest)
      )
        keep.add(row.id);
    }
    return keep;
  }
  /** Copies deleted here that a destination still holds: each tombstone's pending deletes. */
  async pendingDeletes() {
    const rows = await this.db.archiveTombstone.findMany({
      where: { NOT: { pending: { isEmpty: true } } },
      select: { id: true, pending: true },
    });
    return rows.flatMap((row) =>
      [...new Set(row.pending)].map((destination) => ({ archiveId: row.id, destination })),
    );
  }
  /** The ids among these this Archive knows: rows and tombstones. */
  async knownIds(ids: string[]) {
    const [rows, tombstones] = await Promise.all([
      this.db.archive.findMany({ where: { id: { in: ids } }, select: { id: true } }),
      this.db.archiveTombstone.findMany({ where: { id: { in: ids } }, select: { id: true } }),
    ]);
    return new Set([...rows, ...tombstones].map((r) => r.id));
  }
  /**
   * The parts sync still owes a destination, newest first: live, routed to its organization, and
   * without a receipt there for their stored digest (or with a revision still queued). Postgres
   * compares them with the receipts, so what was delivered is never read again. `destinations` are
   * positions in the list passed in; `sessionDestinations` still decides which of them apply.
   */
  async undelivered(destinations: ArchiveDestination[]) {
    const organizations = destinations.map((d) => d.organizationId);
    const identities = destinations.map(destinationIdentity);
    const rows = await this.db.$queryRaw<
      {
        id: string;
        digest: string;
        projectId: string | null;
        partOf: string;
        routedTo: string[];
        source: string;
        provider: string | null;
        destinations: number[];
      }[]
    >`
      SELECT a."id", a."digest", a."projectId", a."partOf", a."routedTo", a."source", a."provider",
        array_agg((d."position" - 1)::int ORDER BY d."position") AS "destinations"
      FROM unnest(${organizations}::text[], ${identities}::text[])
        WITH ORDINALITY AS d("organizationId", "identity", "position")
      JOIN "archives" a ON d."organizationId" = ANY(a."routedTo")
      LEFT JOIN "receipts" r ON r."archiveId" = a."id" AND r."destination" = d."identity"
      LEFT JOIN "outbox" o ON o."archiveId" = a."id" AND o."destination" = d."identity"
      WHERE a."partOf" IS NOT NULL AND a."supersededBy" IS NULL
        AND (r."digest" IS DISTINCT FROM a."storedDigest" OR o."archiveId" IS NOT NULL)
      GROUP BY a."id"
      ORDER BY a."seq" DESC`;
    return rows.map(({ provider, ...row }) => ({
      ...row,
      runtime: provider ? { provider } : null,
    }));
  }
  /**
   * The receipts at a destination that cleanup must look at: every one but those of live parts
   * routed to its organization, which it keeps whatever else they hold. `sessionOrganizations`
   * decides on the few distinct ways parts are routed, and Postgres leaves those parts out.
   */
  async receiptsToReview(destination: ArchiveDestination, routing: Routing) {
    const live = { partOf: { not: null }, supersededBy: null };
    const routes = await this.db.archive.groupBy({
      by: ['source', 'provider', 'routedTo'],
      where: live,
    });
    const kept = routes.filter(({ source, provider, routedTo }) =>
      sessionOrganizations(routing, {
        partOf: 'a part',
        source,
        runtime: provider ? { provider } : null,
        routedTo,
      }).includes(destination.organizationId),
    );
    return this.db.receipt.findMany({
      where: {
        destination: destinationIdentity(destination),
        NOT: {
          archive: {
            ...live,
            OR: kept.map(({ source, provider, routedTo }) => ({
              source,
              provider,
              routedTo: { equals: routedTo },
            })),
          },
        },
      },
      select: { archiveId: true, digest: true },
    });
  }
  /** Deletes a session and leaves its tombstone (`head`), so it is not imported again unchanged. */
  /**
   * Deletes a session and leaves its tombstone (`head`), so it is not imported again unchanged.
   * Its parts are retired first: one a destination holds stays, routed nowhere, until sync has
   * deleted its copies there. Deleting a part retires it the same way, and it is never cut again:
   * its tombstone keeps `applyParts` from restoring it, and its entries become a sticky prune of
   * its session's plan.
   */
  async delete(id: string) {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${id}))`;
      return this.deleteIn(tx, id);
    });
  }
  /** `delete` inside a transaction that already holds the session's lock. */
  private async deleteIn(tx: Prisma.TransactionClient, id: string) {
    {
      const archive = await tx.archive.findUnique({
        where: { id },
        select: {
          digest: true,
          transcriptDigest: true,
          projectId: true,
          partOf: true,
          revision: true,
        },
      });
      if (!archive) return false;
      const tombstone = {
        digest: archive.digest,
        transcriptDigest: archive.transcriptDigest,
        projectId: archive.projectId,
      };
      await tx.archiveTombstone.upsert({
        where: { id },
        create: { id, ...tombstone },
        update: { ...tombstone, deletedAt: new Date() },
      });
      const retire = async (partIds: string[]) => {
        const parts = await tx.archive.findMany({
          where: { id: { in: partIds } },
          select: { id: true, receipts: { select: { destination: true } } },
        });
        for (const part of parts)
          if (part.receipts.length)
            await tx.archive.update({ where: { id: part.id }, data: { routedTo: [] } });
          else await tx.archive.delete({ where: { id: part.id } });
      };
      if (archive.partOf) {
        const plan = await tx.routingPlan.findUnique({ where: { archiveId: archive.partOf } });
        const revision = await tx.revision.findUnique({
          where: { archiveId_revision: { archiveId: id, revision: archive.revision } },
          select: { snapshot: true },
        });
        if (plan?.plan && revision) {
          const stored = storedPlanSchema.parse(plan.plan);
          const entries = archiveSnapshotSchema.parse(revision.snapshot).entries;
          stored.prune.push(
            ...entries.map((e) => ({ entryId: e.id, reason: 'deleted by a person' })),
          );
          await tx.routingPlan.update({
            where: { archiveId: archive.partOf },
            data: { plan: stored as Prisma.InputJsonValue },
          });
        }
        await retire([id]);
        return true;
      }
      const parts = await tx.archive.findMany({ where: { partOf: id }, select: { id: true } });
      await retire(parts.map((p) => p.id));
      // Its own copies' receipts go with the row; the tombstone keeps them until sync confirms.
      const held = await tx.receipt.findMany({
        where: { archiveId: id },
        select: { destination: true },
      });
      await tx.archiveTombstone.update({
        where: { id },
        data: { pending: { push: held.map((r) => r.destination) } },
      });
      await tx.archive.delete({ where: { id } });
      await dropUnnamedVersions(tx);
      return true;
    }
  }
  /** Applies the retention setting; returns the deleted archive ids. */
  async prune(now = Date.now()) {
    const { retentionDays } = await this.settings();
    if (retentionDays === null) return [];
    const expired = await this.db.archive.findMany({
      // A part goes with its session.
      where: { capturedAt: { lt: now - retentionDays * 86_400_000 }, partOf: null },
      select: { id: true },
    });
    const deleted: string[] = [];
    for (const { id } of expired) if (await this.delete(id)) deleted.push(id);
    return deleted;
  }
  /**
   * Deletes every revision but the current one, keeping any an outbox row still names until it is
   * delivered. A growing session's earlier revisions are prefixes of its current one. One revision
   * per statement (its chunks cascade), so no transaction holds a large delete. Outbox rows of
   * superseded archives, which are never delivered, are released first. Stops between statements
   * once `stop()` is called; returns how many went.
   */
  async compact() {
    await this.db.outbox.deleteMany({ where: { archive: { supersededBy: { not: null } } } });
    let removed = 0;
    while (!this.stopping) {
      const rows = await this.db.$queryRaw<{ archiveId: string; revision: number }[]>`
        SELECT r."archiveId", r."revision" FROM "revisions" r
        JOIN "archives" a ON a."id" = r."archiveId"
        WHERE r."revision" < a."revision"
          AND NOT EXISTS (SELECT 1 FROM "outbox" o
            WHERE o."archiveId" = r."archiveId" AND o."revision" = r."revision")
        LIMIT ${COMPACTION_BATCH}`;
      let batch = 0;
      for (const row of rows) {
        if (this.stopping) break;
        batch += await dropRevision(this.db, row.archiveId, row.revision);
      }
      removed += batch;
      if (rows.length < COMPACTION_BATCH || !batch) break;
    }
    return removed;
  }
  /**
   * Releases outbox rows no configured destination will deliver (a removed route), so the
   * revisions they hold can be compacted. `destinations` are the configured identities.
   */
  async releaseOutbox(destinations: string[]) {
    // An empty list is more likely a destinations file that failed to read than no routes at all.
    if (!destinations.length) return 0;
    return (await this.db.outbox.deleteMany({ where: { destination: { notIn: destinations } } }))
      .count;
  }
  private async sweepState() {
    const row = await this.db.setting.findUnique({ where: { key: TOOL_ACTIVITY_SWEEP } });
    return row ? toolActivitySweepSchema.parse(row.value) : undefined;
  }
  /**
   * While `captureToolCallsAndResults` is off, removes the tool activity this Archive took in while
   * it was on: each affected archive gets a new revision without it and the old one is compacted. Resumes where it stopped. An archive that fails is
   * logged, recorded and passed over, and retried on the next run; it never holds up the rest.
   * Returns the archives changed.
   */
  async removePastToolActivity() {
    let changed = 0;
    let retried = false;
    while (!this.stopping) {
      const state = await this.sweepState();
      if (!state) return changed;
      const settings = await this.settings();
      if (settings.captureToolCallsAndResults) {
        await this.db.setting.deleteMany({ where: { key: TOOL_ACTIVITY_SWEEP } });
        return changed;
      }
      const failed = new Set<string>();
      const attempt = async (id: string) => {
        try {
          if (await this.stripToolActivity(id, settings)) changed++;
        } catch (error) {
          failed.add(id);
          console.error(
            JSON.stringify({
              maintenance: 'tool activity removal failed',
              archiveId: id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      };
      if (!retried) {
        retried = true;
        for (const id of state.failed) await attempt(id);
      } else for (const id of state.failed) failed.add(id);
      let { afterSeq, finished } = state;
      if (!finished) {
        const page = await this.db.$queryRaw<{ id: string; seq: bigint; tools: boolean }[]>`
          SELECT a."id", a."seq", jsonb_path_exists(r."snapshot",
            '$.entries[*] ? (@.kind == "tool-call" || @.kind == "tool-result")') AS "tools"
          FROM "archives" a
          JOIN "revisions" r ON r."archiveId" = a."id" AND r."revision" = a."revision"
          WHERE a."seq" > ${BigInt(afterSeq)}
          ORDER BY a."seq" LIMIT ${TOOL_ACTIVITY_BATCH}`;
        finished = page.length < TOOL_ACTIVITY_BATCH;
        for (const archive of page) {
          if (this.stopping) {
            finished = false;
            break;
          }
          if (archive.tools) await attempt(archive.id);
          afterSeq = archive.seq.toString();
        }
      }
      if (finished && !failed.size) {
        await this.db.setting.deleteMany({ where: { key: TOOL_ACTIVITY_SWEEP } });
        return changed;
      }
      await this.db.setting.updateMany({
        where: { key: TOOL_ACTIVITY_SWEEP },
        data: { value: { afterSeq, finished, failed: [...failed] } },
      });
      // Only failures are left: they wait for the next run.
      if (finished) return changed;
    }
    return changed;
  }
  /**
   * While `captureRunSessions` is off, deletes the run sessions this Archive took in while it was
   * on: explicitly stamped (not `run:inferred`), a Foundry subagent type, or tagged a run by a
   * person; a session whose run tag a person removed stays. One page of archives at a
   * time, one archive per statement, resuming where it stopped. Returns the archives deleted.
   */
  async removeRunSessions() {
    let removed = 0;
    while (!this.stopping) {
      const row = await this.db.setting.findUnique({ where: { key: RUN_SESSION_SWEEP } });
      if (!row) return removed;
      if ((await this.settings()).captureRunSessions) {
        await this.db.setting.deleteMany({ where: { key: RUN_SESSION_SWEEP } });
        return removed;
      }
      const { afterSeq } = runSessionSweepSchema.parse(row.value);
      const page = await this.db.archive.findMany({
        where: { seq: { gt: BigInt(afterSeq) } },
        orderBy: { seq: 'asc' },
        take: RUN_SESSION_BATCH,
        select: {
          id: true,
          seq: true,
          revision: true,
          digest: true,
          summary: true,
          tagEdits: { select: { tag: true, added: true } },
          suggestion: { select: { digest: true, by: true, tags: true } },
        },
      });
      let reached = afterSeq;
      let finished = page.length < RUN_SESSION_BATCH;
      for (const archive of page) {
        if (this.stopping) {
          finished = false;
          break;
        }
        const summary = archive.summary as Summary;
        const run =
          droppableRun({ tags: summary.capturedTags, lineage: summary.lineage }) ??
          exemptRun(archive.tagEdits.filter((e) => e.added).map((e) => e.tag));
        if (run && listing(archive, { exempt: 'only' }).length)
          // One statement: a session lifted, or moved on by a capture, meanwhile is left alone.
          removed += await this.db.$executeRaw`
            DELETE FROM "archives" a WHERE a."id" = ${archive.id} AND a."digest" = ${archive.digest}
              AND NOT EXISTS (SELECT 1 FROM "tag_edits" t WHERE t."archiveId" = a."id"
                AND t."added" = false AND t."tag" = ANY(${RUN_TAG_VALUES}))`;
        reached = archive.seq.toString();
      }
      if (finished) {
        await this.db.setting.deleteMany({ where: { key: RUN_SESSION_SWEEP } });
        return removed;
      }
      await this.db.setting.updateMany({
        where: { key: RUN_SESSION_SWEEP },
        data: { value: { afterSeq: reached } },
      });
    }
    return removed;
  }
  private stripToolActivity(id: string, settings: ArchiveSettings) {
    return this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${id}))`;
        const archive = await tx.archive.findUnique({ where: { id } });
        if (!archive) return false;
        const current = await tx.revision.findUnique({
          where: { archiveId_revision: { archiveId: id, revision: archive.revision } },
          select: { snapshot: true },
        });
        if (!current) return false;
        const { snapshot, changed } = withoutToolActivity(
          archiveSnapshotSchema.parse(current.snapshot),
          settings.integrations,
        );
        if (!changed) return false;
        const revision = archive.revision + 1;
        const storedDigest = snapshotDigest(snapshot);
        await tx.revision.create({
          data: {
            archiveId: id,
            revision,
            digest: storedDigest,
            snapshot: snapshot as Prisma.InputJsonValue,
          },
        });
        // What is left is a small share of the text (no tool output), so it is chunked afresh.
        const chunks = chunkArchive(snapshot);
        for (let offset = 0; offset < chunks.length; offset += 1000)
          await tx.chunk.createMany({
            data: chunks.slice(offset, offset + 1000).map(({ encoding: _, ...chunk }, i) => ({
              archiveId: id,
              revision,
              position: offset + i,
              ...chunk,
            })),
          });
        await tx.archive.update({
          where: { id },
          data: {
            revision,
            storedDigest,
            summary: summarize(snapshot, settings) as Prisma.InputJsonValue,
          },
        });
        await dropRevision(tx, id, archive.revision);
        return true;
      },
      { timeout: 120_000, maxWait: 30_000 },
    );
  }
  private maintaining?: Promise<void>;
  private stopping = false;
  /**
   * Retention, compaction, deletion of run sessions and removal of past tool activity (each
   * while its setting is off), then the search index restored if it was
   * dropped. One run at a time (a call during a run joins it), and none while a reclaim runs.
   */
  maintain(now = Date.now()) {
    if (this.reclaiming.state === 'running') return Promise.resolve();
    this.maintaining ??= (async () => {
      try {
        await this.prune(now);
        await this.compact();
        await this.removeRunSessions();
        await this.db.$transaction(dropUnnamedVersions);
        await this.removePastToolActivity();
        await this.fillStoredEvidence();
        if (!this.stopping) await this.ensureSearchIndex();
      } finally {
        this.maintaining = undefined;
      }
    })();
    return this.maintaining;
  }
  /** Stops maintenance after the statement in progress; resolves once it has stopped. */
  async stop() {
    this.stopping = true;
    await this.maintaining;
    await this.filling;
  }
  /**
   * Recreates the trigram index search uses when it is missing or invalid, once compaction and the
   * tool-activity sweep have nothing left (or when `force`d, at the end of a reclaim), so it is built
   * over current rows only. An operator short of disk may drop it before compaction; `reclaim`
   * drops it too. Built concurrently: writes go on. A build already in progress (an invalid index
   * being built) is left alone. Returns whether it built one.
   */
  async ensureSearchIndex(force = false) {
    const [index] = await this.db.$queryRaw<{ valid: boolean; building: boolean }[]>`
      SELECT i."indisvalid" AS "valid",
        -- index_relid is 0 until a build reaches its later phases; the table is known throughout.
        EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p."relid" = i."indrelid")
          AS "building"
      FROM pg_index i JOIN pg_class c ON c."oid" = i."indexrelid"
      WHERE c."relname" = ${SEARCH_INDEX} AND c."relnamespace" = current_schema()::regnamespace`;
    if (index?.valid || index?.building) return false;
    if (!force) {
      const status = await this.maintenanceStatus();
      if (status.supersededRevisions || status.toolActivitySweepPending) return false;
    }
    // An interrupted concurrent build leaves an invalid index behind.
    if (index)
      await this.db.$executeRawUnsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${SEARCH_INDEX}"`);
    await this.db.$executeRawUnsafe(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${SEARCH_INDEX}" ON "chunks" USING GIN ("text" gin_trgm_ops)`,
    );
    return true;
  }
  /** What maintenance has left and what the tables hold, for deciding when to reclaim space. */
  async maintenanceStatus() {
    const [superseded] = await this.db.$queryRaw<{ compactable: bigint; held: bigint }[]>`
      SELECT
        count(*) FILTER (WHERE o."archiveId" IS NULL) AS "compactable",
        count(*) FILTER (WHERE o."archiveId" IS NOT NULL) AS "held"
      FROM "revisions" r JOIN "archives" a ON a."id" = r."archiveId"
      LEFT JOIN LATERAL (SELECT o."archiveId" FROM "outbox" o
        WHERE o."archiveId" = r."archiveId" AND o."revision" = r."revision" LIMIT 1) o ON true
      WHERE r."revision" < a."revision"`;
    const tables = await this.db.$queryRaw<
      { table: string; totalBytes: bigint; liveRows: bigint; deadRows: bigint }[]
    >`
      SELECT c."relname"::text AS "table", pg_total_relation_size(c."oid") AS "totalBytes",
        coalesce(s."n_live_tup", 0) AS "liveRows", coalesce(s."n_dead_tup", 0) AS "deadRows"
      FROM pg_class c LEFT JOIN pg_stat_user_tables s ON s."relid" = c."oid"
      WHERE c."relname" IN ('archives', 'revisions', 'chunks') AND c."relkind" = 'r'
        AND c."relnamespace" = current_schema()::regnamespace
      ORDER BY c."relname"`;
    const [database] = await this.db.$queryRaw<{ bytes: bigint }[]>`
      SELECT pg_database_size(current_database()) AS "bytes"`;
    const sweep = await this.sweepState();
    const runSessionSweep = await this.db.setting.findUnique({ where: { key: RUN_SESSION_SWEEP } });
    return {
      databaseBytes: Number(database!.bytes),
      /** Earlier revisions compaction will delete. */
      supersededRevisions: Number(superseded!.compactable),
      /** Earlier revisions kept until a destination acknowledges them. */
      revisionsAwaitingDelivery: Number(superseded!.held),
      /** Archives the tool-activity sweep has yet to reach. */
      toolActivitySweepPending: Boolean(sweep && !sweep.finished),
      /** Archives whose tool activity could not be removed; retried on each run. */
      toolActivitySweepFailures: sweep?.failed ?? [],
      /** Run sessions the deletion sweep has yet to reach (`captureRunSessions` off). */
      runSessionSweepPending: Boolean(runSessionSweep),
      reclaim: this.reclaiming,
      tables: tables.map((t) => ({
        table: t.table,
        totalBytes: Number(t.totalBytes),
        liveRows: Number(t.liveRows),
        deadRows: Number(t.deadRows),
      })),
    };
  }
  /**
   * Returns the space compaction freed to the operating system. The search index is dropped first,
   * so VACUUM FULL copies only live rows without rebuilding a large GIN index under its exclusive
   * lock; the index is always rebuilt at the end, concurrently, over current rows. Needs free disk
   * for the copied live rows (`maintenanceStatus`). Refused while maintenance runs or has work left.
   */
  async reclaim() {
    if (this.maintaining || this.reclaiming.state === 'running')
      throw new MaintenancePending('Maintenance or a reclaim is running; try again when it ends');
    // Claimed before the first await, so a maintenance run starting meanwhile sees it.
    const idle = this.reclaiming;
    const startedAt = Date.now();
    this.reclaiming = { state: 'running', startedAt };
    const before = await this.maintenanceStatus().catch((error) => {
      this.reclaiming = idle;
      throw error;
    });
    if (
      before.supersededRevisions ||
      before.toolActivitySweepPending ||
      before.runSessionSweepPending
    ) {
      this.reclaiming = idle;
      throw new MaintenancePending(
        'Compaction, run-session deletion or tool-activity removal is still running; reclaim once maintenance finishes',
      );
    }
    const finish = (outcome: { afterBytes?: number; error?: string }) => {
      this.reclaiming = {
        state: 'idle',
        last: { startedAt, finishedAt: Date.now(), beforeBytes: before.databaseBytes, ...outcome },
      };
    };
    void this.rewrite()
      .then(async () => finish({ afterBytes: (await this.maintenanceStatus()).databaseBytes }))
      .catch((error) => finish({ error: error instanceof Error ? error.message : String(error) }));
    return { started: true, beforeBytes: before.databaseBytes };
  }
  /** Reclaim's state in this process: running, or idle with the last run's outcome. */
  reclaiming: {
    state: 'running' | 'idle';
    startedAt?: number;
    last?: {
      startedAt: number;
      finishedAt: number;
      beforeBytes: number;
      afterBytes?: number;
      error?: string;
    };
  } = { state: 'idle' };
  private async rewrite() {
    try {
      await this.db.$executeRawUnsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${SEARCH_INDEX}"`);
      for (const table of ['revisions', 'chunks'])
        await this.db.$executeRawUnsafe(`VACUUM (FULL, ANALYZE) "${table}"`);
    } finally {
      await this.ensureSearchIndex(true);
    }
  }
  /** The host's project map, which evidence is computed under; undefined until a host sends one. */
  async projectMap(db: Prisma.TransactionClient | PrismaClient = this.db) {
    const row = await db.setting.findUnique({ where: { key: PROJECT_MAP } });
    return row ? projectMapSchema.parse(row.value) : undefined;
  }
  async projectMapKey() {
    const map = await this.projectMap();
    return map ? projectMapKey(map) : null;
  }
  /** Saves the host's project map; captures from then on compute evidence under it. */
  async setProjectMap(input: ProjectMap) {
    const map = projectMapSchema.parse(input);
    await this.db.setting.upsert({
      where: { key: PROJECT_MAP },
      create: { key: PROJECT_MAP, value: map },
      update: { value: map },
    });
    // In the background: a request waits on none of it (a router wake has 30 seconds).
    this.fillStoredEvidence().catch((error) =>
      console.error(
        JSON.stringify({
          maintenance: 'stored evidence failed',
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
    return { key: projectMapKey(map) };
  }
  private filling?: Promise<number>;
  /**
   * Evidence for sessions no writer sends again (a transcript the harness cleaned up, an import,
   * a thread captured before the map existed), from the stored snapshot: its start project and the
   * links in its text, never the tool activity the strip dropped. Its key is `stored:<map key>`, so
   * a transcript that does come back recomputes it from the tool calls, and a new map recomputes
   * it here. A filled row's plan, its parent's and its subagents' are due: what they may reach
   * changed. Runs after a map is set and with maintenance, one run at a time (a call during a run
   * joins it). Returns the rows filled.
   */
  fillStoredEvidence() {
    this.filling ??= (async () => {
      try {
        const map = await this.projectMap();
        if (!map) return 0;
        const key = `${STORED_EVIDENCE}${projectMapKey(map)}`;
        const rows = await this.db.archive.findMany({
          where: {
            partOf: null,
            supersededBy: null,
            OR: [{ evidenceKey: null }, { evidenceKey: { startsWith: STORED_EVIDENCE, not: key } }],
          },
          select: { id: true, evidenceKey: true, revision: true },
        });
        let filled = 0;
        for (const { id, evidenceKey, revision } of rows) {
          if (this.stopping) break;
          const stored = await this.db.revision.findUnique({
            where: { archiveId_revision: { archiveId: id, revision } },
            select: { snapshot: true },
          });
          if (!stored) continue;
          const snapshot = archiveSnapshotSchema.parse(stored.snapshot);
          const evidence = {
            ...sessionEvidence(snapshot, new Set(snapshot.entries.map((e) => e.id)), map),
            key,
          };
          await this.db.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${id}))`;
            // A writer's capture since the read wins: only the row as it was read is filled.
            const { count } = await tx.archive.updateMany({
              where: { id, evidenceKey, revision },
              data: { evidence: evidence as Prisma.InputJsonValue, evidenceKey: key },
            });
            if (!count) return;
            filled++;
            await tx.routingPlan.updateMany({
              where: { archiveId: id, due: null },
              data: { due: 'evidence' },
            });
            await this.markRelatedDue(tx, id);
          });
        }
        return filled;
      } finally {
        this.filling = undefined;
      }
    })();
    return this.filling;
  }
  async settings(db: Prisma.TransactionClient | PrismaClient = this.db): Promise<ArchiveSettings> {
    const row = await db.setting.findUnique({ where: { key: 'archive' } });
    // A setting added after the row was saved takes its default.
    return row
      ? archiveSettingsSchema.parse({ ...defaultSettings, ...(row.value as object) })
      : defaultSettings;
  }
  /**
   * Saves settings. Listings are recomputed when the integrations change, since references follow
   * them. Turning `captureToolCallsAndResults` off queues removal of the tool activity already held;
   * turning `captureRunSessions` off queues deletion of the run sessions already held.
   */
  async updateSettings(change: Partial<ArchiveSettings>) {
    const { previous, next } = await this.db.$transaction(async (tx) => {
      // Waits for captures in flight (they hold it shared), so none lands after the sweep passed it.
      await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(${SETTINGS_LOCK})`;
      const previous = await this.settings(tx);
      const next = archiveSettingsSchema.parse({ ...previous, ...change });
      await tx.setting.upsert({
        where: { key: 'archive' },
        create: { key: 'archive', value: next },
        update: { value: next },
      });
      if (previous.captureToolCallsAndResults && !next.captureToolCallsAndResults)
        await tx.setting.upsert({
          where: { key: TOOL_ACTIVITY_SWEEP },
          create: { key: TOOL_ACTIVITY_SWEEP, value: { afterSeq: '0' } },
          update: { value: { afterSeq: '0' } },
        });
      if (next.captureToolCallsAndResults)
        await tx.setting.deleteMany({ where: { key: TOOL_ACTIVITY_SWEEP } });
      if (previous.captureRunSessions && !next.captureRunSessions)
        await tx.setting.upsert({
          where: { key: RUN_SESSION_SWEEP },
          create: { key: RUN_SESSION_SWEEP, value: { afterSeq: '0' } },
          update: { value: { afterSeq: '0' } },
        });
      if (next.captureRunSessions)
        await tx.setting.deleteMany({ where: { key: RUN_SESSION_SWEEP } });
      return { previous, next };
    });
    if (JSON.stringify(previous.integrations) === JSON.stringify(next.integrations)) return next;
    // After the lock is released, so captures go on. Captures from here on summarize with the new
    // integrations themselves; a row a capture moved on meanwhile is left to that capture.
    const archives = await this.db.archive.findMany({ select: { id: true, revision: true } });
    for (const archive of archives) {
      const row = await this.db.revision.findUnique({
        where: { archiveId_revision: { archiveId: archive.id, revision: archive.revision } },
        select: { snapshot: true },
      });
      if (!row) continue;
      await this.db.archive.updateMany({
        where: { id: archive.id, revision: archive.revision },
        data: {
          summary: summarize(
            archiveSnapshotSchema.parse(row.snapshot),
            next,
          ) as Prisma.InputJsonValue,
        },
      });
    }
    return next;
  }
  /** Offered tags with how many archives carry each; an actor sees archive-wide and their own. */
  async tagDefinitions(actorId?: string) {
    const rows = await this.db.tagDefinition.findMany({
      where: { actorId: { in: ['', actorId ?? ''] } },
      orderBy: { tag: 'asc' },
    });
    const archives = await this.list({ exempt: 'include', ...(actorId ? { actorId } : {}) });
    return rows.map((row) => ({
      tag: row.tag,
      ...(row.actorId ? { actorId: row.actorId } : {}),
      ...(row.description ? { description: row.description } : {}),
      archives: archives.filter((archive) => archive.tags.includes(row.tag)).length,
    }));
  }
  async defineTag(input: TagDefinition) {
    const definition = tagDefinitionSchema.parse(input);
    const actorId = definition.actorId ?? '';
    const description = definition.description ?? null;
    await this.db.tagDefinition.upsert({
      where: { actorId_tag: { actorId, tag: definition.tag } },
      create: { actorId, tag: definition.tag, description },
      update: { description },
    });
    return definition;
  }
  async undefineTag(input: { tag: string; actorId?: string }) {
    return (
      (
        await this.db.tagDefinition.deleteMany({
          where: { actorId: input.actorId ?? '', tag: input.tag },
        })
      ).count > 0
    );
  }
  async receipt(id: string, destination: string) {
    return (
      (
        await this.db.receipt.findUnique({
          where: { archiveId_destination: { archiveId: id, destination } },
        })
      )?.digest ?? null
    );
  }
  async pending(id: string, destination: string) {
    const row = await this.db.outbox.findUnique({
      where: { archiveId_destination: { archiveId: id, destination } },
    });
    return row ? { revision: row.revision } : null;
  }
  async enqueue(id: string, destination: string, pending: { revision: number }) {
    await this.db.outbox.upsert({
      where: { archiveId_destination: { archiveId: id, destination } },
      create: { archiveId: id, destination, revision: pending.revision },
      update: {},
    });
  }
  /** Forgets a pending revision compaction removed before anything was sent, so the current one is queued. */
  async dropPending(id: string, destination: string, revision: number) {
    await this.db.outbox.deleteMany({ where: { archiveId: id, destination, revision } });
  }
  async delivered(id: string, destination: string, digest: string) {
    const pending = await this.pending(id, destination);
    await this.db.$transaction([
      this.db.receipt.upsert({
        where: { archiveId_destination: { archiveId: id, destination } },
        create: { archiveId: id, destination, digest },
        update: { digest },
      }),
      this.db.outbox.deleteMany({ where: { archiveId: id, destination } }),
    ]);
    // The revision it held back is compacted unless another destination still waits on it.
    if (pending) await dropRevision(this.db, id, pending.revision);
  }
  /** These archives at one destination: delivered at their latest digest, or pending. */
  async delivery(archiveIds: string[], destination: string) {
    const archives = await this.db.archive.findMany({
      where: { id: { in: archiveIds }, supersededBy: null },
      select: {
        storedDigest: true,
        receipts: { where: { destination }, select: { digest: true } },
      },
    });
    const delivered = archives.filter((a) => a.receipts[0]?.digest === a.storedDigest).length;
    return { delivered, pending: archives.length - delivered };
  }
  /**
   * Sessions due for suggestions, newest first: not exempt, and without suggestions for their
   * current digest and this key (or every non-exempt one with `refresh`). Each comes as a bounded
   * digest, so the tagger never downloads transcripts. `projects` are the archive's routed projects.
   */
  async suggestionQueue(input: {
    key: string;
    limit: number;
    beforeId?: string;
    refresh?: boolean;
  }): Promise<
    { items: SuggestionDue[]; projects: string[]; nextCursor: string | null } | undefined
  > {
    let cursor: bigint | undefined;
    if (input.beforeId) {
      const before = await this.db.archive.findUnique({
        where: { id: input.beforeId },
        select: { seq: true },
      });
      if (!before) return undefined;
      cursor = before.seq;
    }
    const due: { id: string; revision: number; digest: string; summary: Prisma.JsonValue }[] = [];
    let nextCursor: string | null = null;
    scan: for (;;) {
      const rows = await this.db.archive.findMany({
        where: { partOf: null, ...(cursor === undefined ? {} : { seq: { lt: cursor } }) },
        include: { tagEdits: true, suggestion: true },
        orderBy: { seq: 'desc' },
        take: BATCH,
      });
      for (const row of rows) {
        const current = row.suggestion?.digest === row.digest && row.suggestion.key === input.key;
        if ((current && !input.refresh) || exemptRun(listing(row, { exempt: 'include' })[0]!.tags))
          continue;
        due.push(row);
        if (due.length >= input.limit) {
          nextCursor = row.id;
          break scan;
        }
      }
      if (rows.length < BATCH) break;
      cursor = rows.at(-1)!.seq;
    }
    const items: SuggestionDue[] = [];
    for (const archive of due) {
      let session = (archive.summary as Summary).session;
      if (!session) {
        // Captured before summaries carried the digest: computed once and stored.
        const row = await this.db.revision.findUnique({
          where: { archiveId_revision: { archiveId: archive.id, revision: archive.revision } },
          select: { snapshot: true },
        });
        if (!row) continue;
        session = sessionDigest(archiveSnapshotSchema.parse(row.snapshot));
        await this.db.archive.updateMany({
          where: { id: archive.id, digest: archive.digest },
          data: {
            summary: { ...(archive.summary as Summary), session } as Prisma.InputJsonValue,
          },
        });
      }
      items.push({ archiveId: archive.id, digest: archive.digest, session });
    }
    return { items, projects: await this.projects(), nextCursor };
  }
  /** Routed projects: every projectId but the catch-all's and Foundry's test fixture project. */
  private async projects() {
    const rows = await this.db.archive.findMany({
      where: { projectId: { notIn: [UNROUTED, 'P'] } },
      distinct: ['projectId'],
      select: { projectId: true },
      orderBy: { projectId: 'asc' },
    });
    return rows.flatMap((row) => (row.projectId ? [row.projectId] : []));
  }
  /**
   * Records the tagger's suggestions. One for a digest that is no longer current is stale; one for
   * an exempt session is refused. Tags this archive does not offer are dropped: archive-wide
   * definitions and `junk` are offered, and `project:<routed project>` only for a session that is
   * unrouted or has no project.
   */
  async recordSuggestions(results: SuggestionResult[], now = Date.now()) {
    const parsed = z
      .array(
        z.strictObject({
          archiveId: z.string().regex(/^[a-f0-9]{64}$/),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
          key: z.string().min(1).max(128),
          by: z.string().min(1).max(200),
          tags: z.array(tagSchema).max(20),
        }),
      )
      .max(500)
      .parse(results);
    const offered = new Set([
      JUNK_TAG,
      ...(
        await this.db.tagDefinition.findMany({ where: { actorId: '' }, select: { tag: true } })
      ).map((d) => d.tag),
    ]);
    const projects = new Set(await this.projects());
    const outcome = { recorded: 0, stale: 0, refused: 0, dropped: 0 };
    for (const result of parsed) {
      const row = await this.db.archive.findUnique({
        where: { id: result.archiveId },
        include: { tagEdits: true, suggestion: true },
      });
      if (!row || row.digest !== result.digest) {
        outcome.stale++;
        continue;
      }
      if (row.partOf || exemptRun(listing(row, { exempt: 'include' })[0]!.tags)) {
        outcome.refused++;
        continue;
      }
      const weak = !row.projectId || row.projectId === UNROUTED;
      const tags = result.tags.filter(
        (tag) =>
          offered.has(tag) ||
          (weak &&
            tag.startsWith(PROJECT_TAG_PREFIX) &&
            projects.has(tag.slice(PROJECT_TAG_PREFIX.length))),
      );
      outcome.dropped += result.tags.length - tags.length;
      const fields = { digest: result.digest, key: result.key, by: result.by, tags, at: now };
      await this.db.suggestion.upsert({
        where: { archiveId: result.archiveId },
        create: { archiveId: result.archiveId, ...fields },
        update: fields,
      });
      outcome.recorded++;
    }
    return outcome;
  }
  /** A session as the planner reads it: its current revision without tool activity. */
  private async plannedSession(id: string) {
    const row = await this.db.archive.findUnique({
      where: { id },
      include: { tagEdits: true, routingPlan: true },
    });
    // A part, cut here or received as one, is never planned.
    if (!row || row.partOf || (row.summary as Summary).lineage?.kind === 'part') return undefined;
    const revision = await this.db.revision.findUnique({
      where: { archiveId_revision: { archiveId: id, revision: row.revision } },
      select: { snapshot: true },
    });
    if (!revision) return undefined;
    const settings = await this.settings();
    const { snapshot } = withoutToolActivity(
      archiveSnapshotSchema.parse(revision.snapshot),
      settings.integrations,
    );
    const valid = row.routingPlan?.plan ? storedPlanSchema.parse(row.routingPlan.plan) : undefined;
    return { row, snapshot, plan: valid };
  }
  /** The archive of another session of the same writer and source, by its session id. */
  private relatedId(snapshot: Pick<ArchiveSnapshot, 'sourceId' | 'source'>, sessionId: string) {
    return archiveKey({ sourceId: snapshot.sourceId, source: snapshot.source, sessionId });
  }
  /**
   * What validation and the planner need beyond the session: where the plan starts, a person's
   * `route:` decisions, the subagents it spawned (with their evidence), its parent's reach at the
   * spawn, and where each quoted entry's own session is routed.
   */
  private async routingContext(
    session: NonNullable<Awaited<ReturnType<ArchiveStore['plannedSession']>>>,
    routing: Routing,
    /** The planner's charter and model (`routeKey`): a plan made under another is re-planned. */
    key?: string,
    /** `sensitivityKey` when the sensitivity pass runs: work it never checked is re-planned too. */
    checked?: string,
  ) {
    const { row, snapshot } = session;
    // A plan made under another charter is re-planned from the first entry, window by window
    // (`rebuild`), while it keeps governing what publishes; its sticky decisions carry over.
    const governing = session.plan;
    const decided = routeDecisions(row.tagEdits);
    const stored = row.routingPlan?.rebuild as
      | { key?: string; plan?: unknown; edited?: boolean }
      | null
      | undefined;
    const edited = stored?.edited === true;
    const recharter = Boolean(
      governing &&
        key &&
        row.routingPlan &&
        (row.routingPlan.key !== key || (checked && uncheckedWork(governing, checked))),
    );
    // A person's decision mid-rebuild applies to the governing plan at once (a re-apply under its
    // own key); the rebuild goes on afterwards.
    const deferred =
      !edited &&
      recharter &&
      JSON.stringify(row.routingPlan?.overrides ?? []) !== JSON.stringify(decided);
    const entries = snapshot.entries;
    const map = await this.projectMap();
    const evidence = (row.evidence ?? null) as SessionEvidence | null;
    const overrideTags = decided;
    const known = new Set(routing.organizations.map((o) => o.id));
    const overrides = {
      organizations: new Set(
        overrideTags.map((t) => t.slice(ROUTE_TAG_PREFIX.length)).filter((o) => known.has(o)),
      ),
      personal: overrideTags.includes(personalTag),
    };
    const childRows = await this.db.archive.findMany({
      where: {
        partOf: null,
        source: snapshot.source,
        AND: [
          { summary: { path: ['sourceId'], equals: snapshot.sourceId } },
          { summary: { path: ['lineage', 'parentSessionId'], equals: snapshot.sessionId } },
        ],
      },
      select: { projectId: true, summary: true, evidence: true },
    });
    const children = childRows.map((child) => {
      const summary = child.summary as Summary;
      const childEvidence = (child.evidence ?? null) as SessionEvidence | null;
      const spawnEntryId = bySpawn(entries, summary.lineage, summary.sessionId);
      return {
        spawnEntryId,
        organizations: evidencedOrganizations(
          childEvidence,
          routing,
          map,
          undefined,
          child.projectId ?? undefined,
        ),
        evidence: evidenceByOrganization(childEvidence, routing, map),
        description: (summary.lineage?.description ?? summary.session?.task ?? summary.title).slice(
          0,
          300,
        ),
      };
    });
    let parentReach: Set<string> | undefined;
    let parentIssue: string | undefined;
    let parent: { title: string; organizations: string[] } | undefined;
    const lineage = snapshot.lineage;
    if (lineage && lineage.kind !== 'part') {
      const parentSession = await this.plannedSession(
        this.relatedId(snapshot, lineage.parentSessionId),
      );
      if (!parentSession) parentIssue = 'its parent session is not in this Archive';
      else if (!parentSession.plan) parentIssue = 'its parent session has no valid plan yet';
      else {
        const spawn = bySpawn(parentSession.snapshot.entries, lineage, snapshot.sessionId);
        // Without the spawn, the parent's reach is unknown: never the whole of it.
        if (!spawn) parentIssue = 'its spawn entry is not found in its parent session';
        else {
          parentReach = planReach(parentSession.plan, parentSession.snapshot.entries, spawn);
          parent = { title: parentSession.snapshot.title, organizations: [...parentReach] };
        }
      }
    }
    // If a subagent was previously narrowed to personal when its parent had narrower reach, and
    // the parent now reaches an evidenced organization this plan doesn't cover, rebuild from E0 so
    // the child can recover (sticky sensitive/held decisions still carry over).
    const parentExpanded = Boolean(
      governing &&
        !overrides.personal &&
        !alwaysPersonal(snapshot) &&
        row.routingPlan?.due === 'related' &&
        parentReach?.size &&
        (() => {
          const currentReach = planReach(governing, entries);
          const evidenced = evidencedOrganizations(
            evidence,
            routing,
            map,
            undefined,
            snapshot.projectId,
          );
          return [...parentReach].some((org) => !currentReach.has(org) && evidenced.has(org));
        })(),
    );
    const rebuilding = edited || parentExpanded || (recharter && !deferred);
    const plan = rebuilding
      ? stored?.key === key && stored?.plan
        ? storedPlanSchema.parse(stored.plan)
        : undefined
      : governing;
    const at = plan ? entries.findIndex((e) => e.id === plan.throughEntryId) : -1;
    const from = at + 1;
    const root =
      lineage?.kind === 'part'
        ? snapshot.sessionId
        : (lineage?.rootSessionId ?? snapshot.sessionId);
    const foreign = new Map<string, Set<string> | null>();
    const foreignLabel = new Map<string, string>();
    const reachOf = new Map<string, Set<string> | null>();
    for (const entry of entries) {
      if (entry.kind !== 'user' && entry.kind !== 'event') continue;
      const origins = quotedOrigins(entry.text, root);
      if (!origins) continue;
      let reach: Set<string> | null | undefined;
      for (const origin of origins) {
        if (!reachOf.has(origin)) {
          // Unknown, not held here, or not planned: the quoted text stays here.
          const other =
            origin === 'unknown'
              ? undefined
              : await this.plannedSession(this.relatedId(snapshot, origin));
          reachOf.set(origin, other?.plan ? planReach(other.plan, other.snapshot.entries) : null);
        }
        const found = reachOf.get(origin)!;
        if (found === null) reach = null;
        else if (reach !== null)
          reach = reach ? new Set([...reach].filter((o) => found.has(o))) : new Set(found);
      }
      if (reach === undefined) continue;
      foreign.set(entry.id, reach);
      foreignLabel.set(
        entry.id,
        origins.includes('unknown') ? 'another session' : origins.join(', '),
      );
    }
    return {
      personalScope:
        !snapshot.lineage && !overrides.personal && !alwaysPersonal(snapshot)
          ? personalScope(routing)
          : undefined,
      entries,
      map,
      evidence,
      plan,
      from,
      overrides,
      overrideTags,
      children,
      parentReach,
      parentIssue,
      parent,
      governing,
      edited,
      rebuilding,
      deferred,
      parentArchiveId:
        lineage && lineage.kind !== 'part'
          ? this.relatedId(snapshot, lineage.parentSessionId)
          : undefined,
      foreign,
      foreignLabel,
    };
  }
  /**
   * What the routing planner reads for one session: the entries since its plan (up to a budget,
   * each clipped), with their evidence and whether they quote another session, and the context.
   */
  async routingInput(
    archiveId: string,
    routing: Routing,
    key?: string,
    checked?: string,
  ): Promise<RoutingInput> {
    const session = await this.plannedSession(archiveId);
    if (!session) throw new Error('Archive unavailable');
    const context = await this.routingContext(session, routing, key, checked);
    const { row, snapshot } = session;
    const { entries, evidence, map, plan, from } = context;
    const clip = (text: string, max: number) =>
      text.length > max ? `${text.slice(0, max)}… [${text.length - max} more characters]` : text;
    const show = (entry: (typeof entries)[number], index: number, max: number): RoutingEntry => {
      const own = evidence?.anchors.some((a) => a.entryId === entry.id)
        ? evidenceByOrganization(evidence, routing, map, new Set([entry.id]))
        : undefined;
      const foreign = context.foreignLabel.get(entry.id);
      if (isHarnessInstructionEntry(entry))
        return {
          index,
          id: entry.id,
          kind: entry.kind,
          text: '[harness instructions omitted]',
          ...(own && Object.keys(own).length ? { evidence: own } : {}),
        };
      return {
        index,
        id: entry.id,
        kind: entry.kind,
        // Shown as stored, so a redaction quoting it matches byte for byte.
        text: clip(entry.text, max),
        ...(entry.text.length > max ? { clipped: true } : {}),
        ...(foreign ? { foreign } : {}),
        ...(own && Object.keys(own).length ? { evidence: own } : {}),
      };
    };
    const window: RoutingEntry[] = [];
    let used = 0;
    for (let i = from; i < entries.length; i++) {
      const shown = show(entries[i]!, i, ROUTE_WINDOW_CHARS);
      if (window.length && used + shown.text.length > ROUTE_WINDOW_CHARS) break;
      used += shown.text.length;
      window.push(shown);
    }
    const index = new Map(entries.map((e, i) => [e.id, i]));
    const protectedRanges: { from: number; to: number }[] = [];
    if (context.rebuilding && context.governing) {
      const kept = sensitiveEntries(context.governing, entries);
      for (const entry of window) {
        if (!kept.has(entry.id)) continue;
        const previous = protectedRanges.at(-1);
        if (previous && previous.to + 1 === entry.index) previous.to = entry.index;
        else protectedRanges.push({ from: entry.index, to: entry.index });
      }
    }
    const last = plan?.parts.at(-1);
    const startProject = sessionStartProjectId(evidence, snapshot.projectId);
    return {
      archiveId,
      ...(context.personalScope ? { personalScope: context.personalScope } : {}),
      digest: row.digest,
      session: {
        title: snapshot.title,
        source: snapshot.source,
        ...(snapshot.runtime ? { runtime: { provider: snapshot.runtime.provider } } : {}),
        ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
        ...(snapshot.lineage
          ? {
              lineage: {
                kind: snapshot.lineage.kind,
                ...(snapshot.lineage.agentType ? { agentType: snapshot.lineage.agentType } : {}),
                ...(snapshot.lineage.description
                  ? { description: snapshot.lineage.description }
                  : {}),
              },
            }
          : {}),
        ...(startProject
          ? {
              startOrganization:
                routing.organizations.find((o) => o.projects.includes(startProject))?.id ??
                PERSONAL,
            }
          : {}),
      },
      organizations: routing.organizations.map((o) => ({
        id: o.id,
        projects: o.projects,
        roster: o.roster ?? [],
      })),
      total: entries.length,
      through: from + window.length - 1,
      entries: window,
      before: entries
        .slice(Math.max(0, from - 3), from)
        .map((e, i) => show(e, Math.max(0, from - 3) + i, 400)),
      ...(plan || protectedRanges.length
        ? {
            prior: {
              ...(last
                ? {
                    lastPart: {
                      from: index.get(last.firstEntryId) ?? 0,
                      to: index.get(last.lastEntryId) ?? 0,
                      organizations: last.organizations,
                      rationale: last.rationale,
                    },
                  }
                : {}),
              sensitive: [
                ...(plan?.parts
                  .filter((p) => p.sensitive)
                  .map((p) => ({
                    from: index.get(p.firstEntryId) ?? 0,
                    to: index.get(p.lastEntryId) ?? 0,
                  })) ?? []),
                ...protectedRanges,
              ],
              redactions: (plan?.redactions ?? []).map((r) => ({
                entry: index.get(r.entryId) ?? 0,
                reason: r.reason,
              })),
            },
          }
        : {}),
      evidence: evidenceByOrganization(evidence, routing, map),
      children: context.children.map((c) => ({
        description: c.description,
        ...(c.spawnEntryId !== undefined && index.has(c.spawnEntryId)
          ? { spawnedAt: index.get(c.spawnEntryId)! }
          : {}),
        evidence: c.evidence,
      })),
      ...(context.parent ? { parent: context.parent } : {}),
      ...(context.parentArchiveId ? { parentArchiveId: context.parentArchiveId } : {}),
      overrides: context.overrideTags,
    };
  }
  /**
   * Records the planner's answer for one session: validated in code (`validatePlan`), then, when
   * valid, stored and applied (its parts written, the ones it dropped retired). A failed run or a
   * plan that fails validation is held for review and changes nothing that publishes. A dry run
   * returns what would publish and stores nothing.
   */
  async recordPlan(
    body: RecordPlanBody,
    routing: Routing,
    now = Date.now(),
  ): Promise<RecordPlanResult> {
    const session = await this.plannedSession(body.archiveId);
    if (!session) throw new Error('Archive unavailable');
    const context = await this.routingContext(session, routing, body.key, body.checked);
    const { row, snapshot } = session;
    const { entries, plan: prior, governing, rebuilding, deferred } = context;
    // The planner's indices describe the session as it read it.
    const scope = context.personalScope;
    if (row.digest !== body.digest || scope !== body.personalScope) return { status: 'stale' };
    // Nothing new to plan re-applies the plan as it stands (a person's decision changed).
    const reapply =
      body.through === context.from - 1 && Boolean(prior) && !body.proposal?.parts.length;
    if ((body.through < context.from && !reapply) || body.through >= entries.length)
      return { status: 'stale' };
    const record = {
      contextKey: await this.routingContextKey(routing),
      // A decision applied mid-rebuild keeps the governing plan's key: the rebuild resumes.
      key: deferred ? row.routingPlan!.key : body.key,
      by: body.by,
      digest: row.digest,
      // A plan that covers only part of the session (a window) leaves it due.
      entries: body.through === entries.length - 1 ? (row.summary as Summary).entries : -1,
      overrides: context.overrideTags,
      at: now,
    };
    const hold = async (issues: string[], notes: string[] = []) => {
      if (!body.dryRun) {
        const failedCall = !body.proposal && body.failure?.startsWith(FAILED_CALL);
        const before = row.routingPlan;
        const earlier = before?.attempt as FailedCall | null | undefined;
        const inARow =
          before?.digest === row.digest && (earlier?.key ?? before.key) === body.key
            ? triesOf(earlier)
            : 0;
        const attempt = (body.proposal ?? {
          failure: body.failure,
          ...(failedCall ? { tries: inARow + 1, key: body.key } : {}),
        }) as Prisma.InputJsonValue;
        const fields = {
          ...record,
          status: 'held',
          attempt,
          issues,
          notes,
          reviewedAt: null,
          due: null,
          // A re-plan under a new charter that holds stops there; the plan it was replacing stands.
          // One whose call failed was not judged: it stays as it was, to go on at the next try.
          ...(failedCall && (rebuilding || deferred)
            ? { key: before!.key }
            : { rebuild: context.edited ? { edited: true } : Prisma.DbNull }),
          // Nor was a person's decision applied: the next try still has to.
          ...(failedCall ? { overrides: before?.overrides ?? [] } : {}),
        };
        const recorded = await this.underSessionLock(body.archiveId, body.digest, (tx) =>
          tx.routingPlan.upsert({
            where: { archiveId: body.archiveId },
            create: { archiveId: body.archiveId, ...fields },
            update: fields,
          }),
        );
        if (!recorded) return { status: 'stale' as const };
      }
      return { status: 'held' as const, issues, notes };
    };
    if (body.dryRun && body.assumeParentReach) {
      context.parentReach = new Set(body.assumeParentReach);
      context.parentIssue = undefined;
    }
    const holds = await this.heldBy(body.archiveId, routing);
    if (context.parentIssue) return { ...(await hold([context.parentIssue])), holds };
    if (!body.proposal) return { ...(await hold([body.failure ?? 'no plan'])), holds };
    const instructionEntryIds = new Set(entries.filter(isHarnessInstructionEntry).map((e) => e.id));
    // Redactions on harness-injected instruction entries never publish; on rebuild, drop those
    // stale redactions and release holds that existed solely because of an instruction-entry hit.
    const governingRedactions = governing
      ? governing.redactions.filter((r) => !instructionEntryIds.has(r.entryId))
      : [];
    const governingHeld = (() => {
      if (!governing) return new Set<string>();
      const kept = new Set(governing.heldForReview);
      const indexById = new Map(entries.map((e, i) => [e.id, i]));
      for (const part of governing.parts) {
        if (part.sensitive) continue;
        const from = indexById.get(part.firstEntryId);
        const to = indexById.get(part.lastEntryId);
        if (from === undefined || to === undefined) continue;
        const slice = entries.slice(from, to + 1);
        const inPart = new Set(slice.map((e) => e.id));
        const hasInstructionTalk = governing.redactions.some(
          (r) =>
            inPart.has(r.entryId) &&
            instructionEntryIds.has(r.entryId) &&
            PERSONAL_ONLY_REASONS.includes(r.reason),
        );
        if (!hasInstructionTalk) continue;
        const hasRealHoldReason = governingRedactions.some(
          (r) => inPart.has(r.entryId) && (PERSONAL_ONLY_REASONS.includes(r.reason) || r.echoOnly),
        );
        if (!hasRealHoldReason) for (const id of inPart) kept.delete(id);
      }
      return kept;
    })();
    const result = validatePlan(body.proposal, {
      entries,
      routing,
      // The client's word that the pass ran, under this charter and the model it planned with.
      ...(body.checked && body.checked === sensitivityKey(body.by)
        ? { checked: body.checked }
        : {}),
      ...(context.map ? { map: context.map } : {}),
      evidence: context.evidence,
      ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
      ...(prior ? { prior } : {}),
      from: context.from,
      through: body.through,
      clipped: new Set(
        entries
          .slice(context.from, body.through + 1)
          .filter((e) => !instructionEntryIds.has(e.id) && e.text.length > ROUTE_WINDOW_CHARS)
          .map((e) => e.id),
      ),
      overrides: context.overrides,
      children: context.children,
      ...(context.parentReach ? { parentReach: context.parentReach } : {}),
      foreign: context.foreign,
      ...(rebuilding && governing
        ? {
            sensitive: sensitiveEntries(governing, entries, false),
            held: governingHeld,
          }
        : {}),
    });
    if (result.status === 'held') return { ...(await hold(result.issues, result.notes)), holds };
    // A re-plan keeps the decisions of the plan it replaces: its prunes, redactions and sensitive
    // personal entries stay.
    if (rebuilding && governing) {
      result.plan.prune = [
        ...new Map([...governing.prune, ...result.plan.prune].map((p) => [p.entryId, p])).values(),
      ];
      result.plan.redactions = [
        ...new Map(
          [...governingRedactions, ...result.plan.redactions].map((r) => [
            JSON.stringify([r.entryId, r.text]),
            r,
          ]),
        ).values(),
      ];
      // The governing plan's personal-only redactions hold the rebuilt parts that carry them.
      result.notes.push(...holdPersonalTalk(result.plan, entries, routing));
    }
    const sticky = sensitiveEntries(result.plan, entries);
    // Until the re-plan reaches the last entry, it is stored aside and the old plan governs.
    if (rebuilding && body.through < entries.length - 1 && !body.dryRun) {
      const failure = row.routingPlan?.attempt as FailedCall | null | undefined;
      const recorded = await this.underSessionLock(body.archiveId, body.digest, (tx) =>
        tx.routingPlan.update({
          where: { archiveId: body.archiveId },
          data: {
            rebuild: {
              key: body.key,
              plan: result.plan,
              ...(context.edited ? { edited: true } : {}),
            } as Prisma.InputJsonValue,
            due: 'charter',
            // This window was answered: a later failure is the first in a row again.
            ...(triesOf(failure) ? { attempt: { ...failure, tries: 0 } } : {}),
          },
        }),
      );
      if (!recorded) return { status: 'stale' };
      return { status: 'valid', notes: result.notes, parts: [], holds };
    }
    const published = publishedParts(result.plan, entries, context.foreign, sticky).filter(
      (part) =>
        !part.organizations.includes(PERSONAL) || (scope && (body.preview || result.plan.checked)),
    );
    const parts = published.map((part) => {
      const owners = routing.organizations.filter((o) => part.organizations.includes(o.id));
      const cut = partSnapshot(
        snapshot,
        {
          ...part,
          projects: new Set(owners.flatMap((o) => o.projects)),
          kingdomProjects: new Map(owners.flatMap((o) => Object.entries(o.kingdomProjects ?? {}))),
          roster: owners.flatMap((o) => o.roster ?? []),
        },
        result.plan.redactions,
      );
      if (part.organizations.includes(PERSONAL)) cut.tags.push(personalTag, `private:${scope}`);
      return {
        snapshot: cut,
        organizations: part.organizations,
      };
    });
    const outcome = {
      notes: result.notes,
      parts: parts.map((p) => ({
        sessionId: p.snapshot.sessionId,
        organizations: p.organizations,
        entries: p.snapshot.entries.length,
        redacted: p.snapshot.entries.filter((e) => e.text.includes('[redacted: ')).length,
      })),
    };
    if (body.dryRun)
      return {
        status: 'valid',
        ...outcome,
        plan: result.plan,
        ...(body.preview ? { snapshots: parts.map((p) => p.snapshot) } : {}),
        holds,
      };
    // A delta that only moves `through` changes nothing a person reviewed.
    const decisions = (plan?: StoredPlan) =>
      plan && JSON.stringify([plan.parts, plan.prune, plan.redactions]);
    const changed = decisions(rebuilding ? governing : prior) !== decisions(result.plan);
    // The organizations this plan sends the whole reviewed revision to, unredacted and unpruned,
    // and the stripped digests of the revisions plans sent whole there: a whole copy a destination
    // holds of one of those is kept under `cleanup: leaked` with publishing off.
    const all = entries.map((e) => e.id);
    const whole =
      body.through === entries.length - 1 &&
      !result.plan.redactions.length &&
      published.length === 1 &&
      published[0]!.entryIds.length === all.length
        ? [...published[0]!.organizations].sort()
        : [];
    const previous = row.routingPlan;
    const sameWhole =
      previous && JSON.stringify([...previous.wholeTo].sort()) === JSON.stringify(whole);
    const wholeDigests = whole.length
      ? [...new Set([...(sameWhole ? previous.wholeDigests : []), snapshotDigest(snapshot)])].slice(
          -50,
        )
      : [];
    const version = (row.routingPlan?.version ?? 0) + (changed ? 1 : 0);
    const fields = {
      ...record,
      status: 'valid',
      plan: result.plan as Prisma.InputJsonValue,
      // Re-applying the plan as it stands leaves a part-built re-plan to go on from where it is.
      ...(deferred || (reapply && !rebuilding) ? {} : { rebuild: Prisma.DbNull }),
      wholeTo: whole,
      wholeDigests,
      attempt: Prisma.DbNull,
      issues: [],
      notes: result.notes,
      version,
      // A window still to plan keeps it due; otherwise it is not until something changes.
      due: record.entries === -1 ? 'partial' : null,
      ...(changed ? { reviewedAt: null } : {}),
    };
    // The plan and its parts are stored together, against the digest the planner read.
    const applied = await this.underSessionLock(body.archiveId, body.digest, async (tx) => {
      await tx.routingPlan.upsert({
        where: { archiveId: body.archiveId },
        create: { archiveId: body.archiveId, ...fields },
        update: fields,
      });
      const applied = await this.applyPartsIn(tx, body.archiveId, parts);
      if (changed) await this.markRelatedDue(tx, body.archiveId);
      return applied;
    });
    if (!applied) return { status: 'stale' };
    return { status: 'valid', version, ...outcome, retired: applied.retired, holds };
  }
  /**
   * Runs `work` in one transaction under the session's advisory lock (the one its captures take),
   * only while the session is still at `digest`; undefined when it moved on.
   */
  private async underSessionLock<T>(
    archiveId: string,
    digest: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${archiveId}))`;
        const row = await tx.archive.findUnique({
          where: { id: archiveId },
          select: { digest: true },
        });
        if (row?.digest !== digest) return undefined;
        return work(tx);
      },
      { timeout: 120_000, maxWait: 30_000 },
    );
  }
  /** The organizations whose destinations hold this session or one of its parts (receipts). */
  private async heldBy(archiveId: string, routing: Routing) {
    const receipts = await this.db.receipt.findMany({
      where: { OR: [{ archiveId }, { archive: { partOf: archiveId } }] },
      select: { destination: true },
    });
    const byIdentity = new Map(
      routing.destinations.map((d) => [destinationIdentity(d), d.organizationId]),
    );
    return [...new Set(receipts.flatMap((r) => byIdentity.get(r.destination) ?? []))].sort();
  }
  /**
   * Plans for review, most in need first: held ones, then ones with redactions or low confidence
   * a person has not read since they changed. `all` lists every plan.
   */
  async routingPlans(input: { all?: boolean; limit: number }) {
    const rows = await this.db.routingPlan.findMany({
      include: { archive: { select: { summary: true } } },
      orderBy: { at: 'desc' },
    });
    const items = rows.flatMap((row) => {
      const plan = row.plan ? storedPlanSchema.parse(row.plan) : undefined;
      const confidence = plan?.parts.length ? Math.min(...plan.parts.map((p) => p.confidence)) : 1;
      const redactions = plan?.redactions.length ?? 0;
      // A part held for a bad redaction keeps the plan valid but needs a person.
      const heldPart = Boolean(plan?.heldForReview.length);
      const due =
        row.status === 'held' ||
        (row.reviewedAt === null && (redactions > 0 || confidence < 0.6 || heldPart));
      if (!input.all && !due) return [];
      const summary = row.archive.summary as Summary;
      return [
        {
          archiveId: row.archiveId,
          title: summary.title,
          sessionId: summary.sessionId,
          status: row.status,
          version: row.version,
          issues: row.issues,
          notes: row.notes,
          redactions,
          confidence,
          reviewedAt: row.reviewedAt,
          by: row.by,
          at: row.at,
          plan: plan ?? null,
          attempt: row.attempt,
        },
      ];
    });
    items.sort(
      (a, b) =>
        Number(b.status === 'held') - Number(a.status === 'held') || a.confidence - b.confidence,
    );
    return items.slice(0, input.limit);
  }
  /**
   * Sessions due for a routing plan, in the order to plan them: a tree's parents before their
   * subagents, oldest change first. Only rows with no plan, or whose plan something marked due
   * (`RoutingPlan.due`), are read. `decision` (a person's `route:` change), `related` (its parent's
   * or a subagent's plan changed) and `partial` (windows still to plan) are due at once; `new
   * entries` once the session paused (no capture for `pausedMs`) or its plan is older than
   * `intervalMs` plus a stagger of up to `staggerMs` from its id. A session held because the
   * planner's call failed is due again on that same interval, `FAILED_CALL_TRIES` in all; one held
   * for what a plan or a check said waits for a person. Exempt runs, superseded raw
   * captures and parts (cut here or received as parts) are never planned, and an unplanned
   * subagent waits for its parent's plan.
   */
  async routingDue(input: {
    now?: number;
    limit: number;
    intervalMs?: number;
    pausedMs?: number;
    staggerMs?: number;
    /** Only sessions with no plan at all (a backfill). */
    unplanned?: boolean;
    /** Subagents too, before their parent is planned (a dry run judges them on its own plans). */
    withoutParents?: boolean;
    /** The current `routingContextKey`: a plan validated under another is due to re-validate. */
    contextKey?: string;
    /** The planner's current charter and model (`routeKey`): a plan made under another is due. */
    planKey?: string;
    /** `sensitivityKey` when the sensitivity pass will run: work it never checked is due. */
    checked?: string;
  }) {
    const now = input.now ?? Date.now();
    const interval = input.intervalMs ?? 60 * 60_000;
    const paused = input.pausedMs ?? 30 * 60_000;
    const stagger = input.staggerMs ?? 10 * 60_000;
    const intervalPassed = (id: string, at: number) =>
      now >= at + interval + (Number.parseInt(digest(id).slice(0, 8), 16) % (stagger + 1));
    const failed = input.unplanned
      ? []
      : await this.db.routingPlan.findMany({
          where: {
            status: 'held',
            due: null,
            attempt: { path: ['failure'], string_starts_with: FAILED_CALL },
          },
          select: {
            archiveId: true,
            at: true,
            attempt: true,
            plan: true,
            overrides: true,
            archive: { select: { tagEdits: true } },
          },
        });
    const retry = new Set<string>();
    // Failed under this charter: its re-plan is due at the next try, not at every wake.
    const notYet = new Set<string>();
    for (const { archiveId, at, attempt, ...planned } of failed) {
      const call = attempt as FailedCall;
      // A person's decision about parts that already stand is never given up on.
      const owed =
        planned.plan &&
        planned.overrides.join() !== routeDecisions(planned.archive.tagEdits).join();
      if ((owed || triesOf(call) < FAILED_CALL_TRIES) && intervalPassed(archiveId, at))
        retry.add(archiveId);
      else if (call.key === input.planKey) notYet.add(archiveId);
    }
    const { checked } = input;
    // Valid plans only: a re-plan that holds waits for a person, not for the next wake.
    const unchecked = new Set(
      input.unplanned || !checked
        ? []
        : (
            await this.db.routingPlan.findMany({
              where: {
                status: 'valid',
                plan: { path: ['checked'], equals: Prisma.DbNull },
              },
              select: { archiveId: true, plan: true },
            })
          )
            .filter((p) => p.plan && uncheckedWork(storedPlanSchema.parse(p.plan), checked))
            .map((p) => p.archiveId),
    );
    const rows = await this.db.archive.findMany({
      where: {
        partOf: null,
        supersededBy: null,
        OR: [
          { routingPlan: null },
          // A backfill also finishes the sessions it planned only part of.
          ...(input.unplanned
            ? [{ routingPlan: { due: 'partial' } }]
            : [{ routingPlan: { due: { not: null } } }]),
          ...(input.unplanned || !input.contextKey
            ? []
            : [{ routingPlan: { contextKey: { not: input.contextKey } } }]),
          ...(input.unplanned || !input.planKey
            ? []
            : [{ routingPlan: { key: { not: input.planKey } } }]),
          { id: { in: [...retry] } },
          { id: { in: [...unchecked] } },
        ],
      },
      select: {
        id: true,
        revision: true,
        digest: true,
        capturedAt: true,
        summary: true,
        tagEdits: true,
        routingPlan: { select: { due: true, at: true, contextKey: true, key: true } },
      },
    });
    const parentOf = (summary: Summary) =>
      this.relatedId(summary, summary.lineage!.parentSessionId);
    const waiting = rows.filter((r) => !r.routingPlan && (r.summary as Summary).lineage);
    const planned = new Set(
      (
        await this.db.routingPlan.findMany({
          where: {
            archiveId: { in: waiting.map((r) => parentOf(r.summary as Summary)) },
            plan: { not: Prisma.DbNull },
          },
          select: { archiveId: true },
        })
      ).map((p) => p.archiveId),
    );
    const due: { archiveId: string; capturedAt: number; depth: number; reason: string }[] = [];
    for (const row of rows) {
      const summary = row.summary as Summary;
      // The first entry makes an empty capture eligible, without using a slot on every wake.
      if (summary.entries === 0 || summary.onlyToolActivity) continue;
      const lineage = summary.lineage;
      if (lineage?.kind === 'part') continue;
      const view = listing({ ...row, suggestion: null }, { exempt: 'include' })[0]!;
      if (exemptRun(view.tags)) continue;
      const plan = row.routingPlan;
      if (!plan && lineage && !input.withoutParents && !planned.has(parentOf(summary))) continue;
      let reason =
        plan?.due ??
        (plan && input.contextKey && plan.contextKey !== input.contextKey
          ? 'context'
          : retry.has(row.id)
            ? 'retry'
            : plan && input.planKey && plan.key !== input.planKey
              ? 'charter'
              : unchecked.has(row.id)
                ? 'unchecked'
                : 'unplanned');
      if (reason === 'charter' && notYet.has(row.id)) continue;
      if (plan && reason === 'new entries') {
        const pausedNow = now - row.capturedAt >= paused;
        if (!pausedNow && !intervalPassed(row.id, plan.at)) continue;
        if (pausedNow) reason = `${reason}, paused`;
      }
      due.push({
        archiveId: row.id,
        capturedAt: row.capturedAt,
        depth: lineage?.depth ?? (lineage ? 1 : 0),
        reason,
      });
    }
    due.sort((a, b) => a.depth - b.depth || a.capturedAt - b.capturedAt);
    return due
      .slice(0, input.limit)
      .map(({ archiveId, reason, depth }) => ({ archiveId, reason, depth }));
  }
  /** What a plan is validated under: the organizations and the project map. */
  async routingContextKey(routing: Routing) {
    // `personalSpans` too: a switch between hold and redact re-validates every plan's parts.
    return digest(
      JSON.stringify([
        routing.organizations,
        routing.personalSpans,
        await this.projectMapKey(),
        ...(personalPublishing(routing) ? [personalScope(routing)] : []),
      ]),
    ).slice(0, 32);
  }
  /** Marks the plans of a session's parent and subagents due: a change to its plan moves theirs. */
  private async markRelatedDue(tx: Prisma.TransactionClient, archiveId: string) {
    const row = await tx.archive.findUnique({
      where: { id: archiveId },
      select: { summary: true },
    });
    if (!row) return;
    const summary = row.summary as Summary;
    const children = await tx.archive.findMany({
      where: {
        partOf: null,
        source: summary.source,
        AND: [
          { summary: { path: ['sourceId'], equals: summary.sourceId } },
          { summary: { path: ['lineage', 'parentSessionId'], equals: summary.sessionId } },
        ],
      },
      select: { id: true },
    });
    const related = children.map((c) => c.id);
    if (summary.lineage && summary.lineage.kind !== 'part')
      related.push(this.relatedId(summary, summary.lineage.parentSessionId));
    await tx.routingPlan.updateMany({
      where: { archiveId: { in: related }, due: null },
      data: { due: 'related' },
    });
  }
  /** A session's valid plan, checked by the current sensitivity pass and not tagged personal. */
  private async checkedPlan(id: string) {
    const row = await this.db.archive.findUnique({
      where: { id },
      select: {
        summary: true,
        tagEdits: { where: { tag: personalTag, added: true }, select: { tag: true } },
        routingPlan: { select: { plan: true, by: true, status: true } },
      },
    });
    const source = row?.routingPlan;
    if (!source?.plan || source.status !== 'valid' || row?.tagEdits.length) return undefined;
    const plan = storedPlanSchema.parse(source.plan);
    return plan.checked === sensitivityKey(source.by)
      ? { summary: row!.summary as Summary, plan }
      : undefined;
  }
  /**
   * Whether a part may publish as far as the sensitivity pass goes: its session's plan records
   * that the pass checked every window, under the pass's current charter and the plan's model.
   */
  async sensitivityChecked(partId: string, destination?: string) {
    const row = await this.db.archive.findUnique({
      where: { id: partId },
      select: { partOf: true, routedTo: true },
    });
    if (
      !row?.partOf ||
      !row.routedTo.length ||
      (destination && !row.routedTo.includes(destination))
    )
      return false;
    let session = await this.checkedPlan(row.partOf);
    if (!session) return false;
    // A parent decision takes effect before the scheduler has re-planned its children.
    const seen = new Set([row.partOf]);
    while (session.summary.lineage) {
      const lineage: ArchiveSnapshot['lineage'] = session.summary.lineage;
      if (lineage.kind === 'part') return false;
      const id = this.relatedId(session.summary, lineage.parentSessionId);
      if (seen.has(id)) return false;
      seen.add(id);
      // The plan first: only a parent that passes has its transcript read, to find the spawn.
      const parent = await this.checkedPlan(id);
      if (!parent) return false;
      const entries = (await this.plannedSession(id))?.snapshot.entries;
      const spawn = entries && bySpawn(entries, lineage);
      if (!spawn) return false;
      const reach = planReach(parent.plan, entries, spawn);
      if (destination ? !reach.has(destination) : !row.routedTo.some((o) => reach.has(o)))
        return false;
      session = parent;
    }
    return true;
  }
  /**
   * A person read this plan; it leaves the review queue until it changes. Entries held for a bad
   * redaction may be planned again: only `heldForReview` is cleared, in place, under the session's
   * lock, so a plan recorded meanwhile is never overwritten.
   */
  async reviewPlan(archiveId: string, now = Date.now()) {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${archiveId}))`;
      const reviewed = await tx.$executeRaw`
        UPDATE "routing_plans"
        SET "reviewedAt" = ${now},
            "plan" = CASE WHEN "plan" ? 'heldForReview'
              THEN jsonb_set("plan", '{heldForReview}', '[]'::jsonb) ELSE "plan" END
        WHERE "archiveId" = ${archiveId}`;
      return reviewed > 0;
    });
  }

  /**
   * A person drops a session's plan, its sticky decisions with it: the session is planned afresh.
   * Its parts stand until the next plan replaces them.
   */
  async resetPlan(archiveId: string) {
    return this.db.$transaction(async (tx) => {
      const reset = (await tx.routingPlan.deleteMany({ where: { archiveId } })).count > 0;
      if (reset) await this.markRelatedDue(tx, archiveId);
      return reset;
    });
  }
  async close() {
    await this.filling?.catch(() => undefined);
    await this.db.$disconnect();
  }
}

/**
 * Deletes one earlier revision (its chunks cascade) unless it is current or an outbox row names it.
 * Returns how many went (0 or 1).
 */
/**
 * Stores a snapshot as an archive's revision: the row's fields, the revision and its chunks, and
 * the revision it replaces compacted.
 */
async function writeRevision(
  tx: Prisma.TransactionClient,
  id: string,
  snapshot: ArchiveSnapshot,
  fields: Omit<Prisma.ArchiveUncheckedCreateInput, 'id'> & {
    revision: number;
    storedDigest: string;
  },
  oldRevision?: number,
) {
  await tx.archive.upsert({ where: { id }, create: { id, ...fields }, update: fields });
  await tx.revision.create({
    data: {
      archiveId: id,
      revision: fields.revision,
      digest: fields.storedDigest,
      snapshot: snapshot as Prisma.InputJsonValue,
    },
  });
  const chunks = chunkArchive(snapshot);
  for (let offset = 0; offset < chunks.length; offset += 1000)
    await tx.chunk.createMany({
      data: chunks.slice(offset, offset + 1000).map(({ encoding: _, ...chunk }, i) => ({
        archiveId: id,
        revision: fields.revision,
        position: offset + i,
        ...chunk,
      })),
    });
  if (oldRevision !== undefined) await dropRevision(tx, id, oldRevision);
}

/** Deletes the instruction versions no session's list names any more. */
const dropUnnamedVersions = async (tx: Prisma.TransactionClient) => {
  await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(${INSTRUCTIONS_LOCK})`;
  await tx.instructionVersion.deleteMany({ where: { sessions: { none: {} } } });
};

const dropRevision = (
  db: Prisma.TransactionClient | PrismaClient,
  archiveId: string,
  revision: number,
) => db.$executeRaw`
  DELETE FROM "revisions" r
  WHERE r."archiveId" = ${archiveId} AND r."revision" = ${revision}
    AND r."revision" < (SELECT a."revision" FROM "archives" a WHERE a."id" = r."archiveId")
    AND NOT EXISTS (SELECT 1 FROM "outbox" o
      WHERE o."archiveId" = r."archiveId" AND o."revision" = r."revision")`;

/**
 * How a capture is checked and what comes with it: `previousDigest` (the writer's last known
 * digest; checked when given), `cwd` (the session's working directory, for evidence), `restore`
 * (lift this session's tombstone: the writer means to bring a deleted session back).
 */
export type CaptureOptions = {
  previousDigest?: string | null;
  cwd?: string;
  restore?: boolean;
  /**
   * Only recompute the stored row's evidence from this snapshot, when its transcript (source,
   * session, entries) is the row's: for a session another project holds. Nothing else changes.
   */
  evidenceOnly?: boolean;
  nativeTranscriptDigest?: string;
};

/** A capture that lost a race or arrived out of order; the server answers 409. */
export class ArchiveConflict extends Error {}
/** A claim another writer holds, or a fulfil by a writer that does not hold the claim. */
export class ClaimHeld extends Error {}
export { RevisionCompacted };
/** Reclaiming space before compaction and tool-activity removal have finished. 409. */
export class MaintenancePending extends Error {}
