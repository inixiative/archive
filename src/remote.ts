import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultHome } from './agents';
import {
  type ArchiveDestination,
  type DescribedDestination,
  isLoopbackHost,
  type Organization,
} from './config';
import type { ProjectMap } from './evidence';
import type { ArchiveChunk, ArchiveSnapshot } from './index';
import { archiveKey, archiveSnapshotSchema } from './index';
import type { InstructionFile, InstructionVersion } from './instructions';
import type { RecordPlanBody, RecordPlanResult, RoutingInput } from './route';
import type {
  ArchiveFilter,
  ArchiveSettings,
  ClaimSource,
  ClaimState,
  EntryRange,
  TagDefinition,
} from './schemas';
import type { SuggestionDue, SuggestionResult } from './suggest';
import type { ArchiveReferenceCount, TagSuggestion } from './tags';

export type ArchiveListing = Omit<ArchiveSnapshot, 'entries'> & {
  id: string;
  revision: number;
  digest: string;
  entries: number;
  models: { model: string; effort?: string; entries: number }[];
  suggestedTags: TagSuggestion[];
  references: ArchiveReferenceCount[];
};

/** A configured destination and how many of its project's archives it holds at their latest. */
export type DestinationStatus = DescribedDestination & { delivered: number; pending: number };
/** A hosted Archive library a held Signet may write to. */
export type ArchiveLibrary = { integrationId: string; resourceId: string; name: string };
export type ArchiveLibraries = { paired: boolean; libraries: ArchiveLibrary[] };
export type RoutedDestination = Pick<ArchiveDestination, 'kind' | 'url' | 'organizationId'> & {
  integrationId?: string;
};
export type RoutingPreview = (Pick<
  ArchiveListing,
  'id' | 'projectId' | 'tags' | 'suggestedTags'
> & {
  /** A part's session; the organizations it publishes to (a session itself: none). */
  partOf: string | null;
  organizations: string[];
  destinations: RoutedDestination[];
})[];
/** What a pass did, or still owes (`held`, `deferred`, `failed`). What is already delivered is not listed. */
export type SyncResult = { id: string; destination: string; status: string };
export type MaintenanceStatus = {
  databaseBytes: number;
  supersededRevisions: number;
  revisionsAwaitingDelivery: number;
  toolActivitySweepPending: boolean;
  toolActivitySweepFailures: string[];
  reclaim: {
    state: 'running' | 'idle';
    startedAt?: number;
    last?: {
      startedAt: number;
      finishedAt: number;
      beforeBytes: number;
      afterBytes?: number;
      error?: string;
    };
  };
  tables: { table: string; totalBytes: number; liveRows: number; deadRows: number }[];
};
/** A project routed to a hosted Archive library through Kingdom. */
/** An organization's Kingdom library: where that organization's sessions publish. */
export type KingdomRoute = {
  personalUserId?: string;
  organizationId: string;
  integrationId: string;
  resourceId: string;
};

export class ArchiveRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** This Archive is older than reading a range of entries: only a whole `read` works on it. */
export class ArchiveRangeUnsupported extends Error {
  constructor() {
    super('This Archive cannot read a range of entries; update it');
  }
}

/** The server's reason for refusing a request: its JSON `error`, else the start of the raw body (a proxy's page). */
export async function refusalDetail(response: Response) {
  const text = (await response.text().catch(() => '')).trim();
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    const error = body.error as { message?: unknown } | string | undefined;
    const message = typeof error === 'string' ? error : (error?.message ?? body.message);
    if (typeof message === 'string') return message.slice(0, 500);
  } catch {}
  return text.replace(/\s+/g, ' ').slice(0, 500) || undefined;
}

/**
 * An Archive server over HTTP. Collectors, the CLI and Foundry write through this; only the
 * server holds the database.
 */
export class ArchiveClient {
  private cachedSourceId?: string;
  constructor(private readonly options: { url: string; token: string; fetch?: typeof fetch }) {}
  async request<T>(
    action: string,
    body: unknown = {},
    { timeoutMs = 30_000 }: { timeoutMs?: number } = {},
  ): Promise<T> {
    const response = await (this.options.fetch ?? fetch)(
      new URL(`api/v1/archive/${action}`, this.options.url),
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${this.options.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok)
      throw new ArchiveRequestError(
        response.status,
        (await refusalDetail(response)) ?? `Archive ${action} failed`,
      );
    return ((await response.json()) as { data: T }).data;
  }
  async sourceId() {
    this.cachedSourceId ??= (await this.request<{ sourceId: string }>('info')).sourceId;
    return this.cachedSourceId;
  }
  head(id: string) {
    return this.request<{
      id: string;
      digest: string;
      revision: number;
      projectId: string | null;
      /** The project map this row's evidence was computed under. */
      evidenceKey?: string | null;
      /** What the session's instruction list was made from (`instructionsKey`). */
      instructionsKey?: string | null;
      /** A tombstone: the session was deleted here; `digest` is the writer's last one. */
      deleted?: true;
    }>('head', { archiveId: id }).catch((error) => {
      if (error instanceof ArchiveRequestError && error.status === 404) return undefined;
      throw error;
    });
  }
  /**
   * Captures a snapshot as the next revision, retrying when another writer got there first. `cwd`
   * is the session's working directory, for the evidence the server computes at ingest.
   */
  async capture(
    input: unknown,
    context: { cwd?: string; evidenceOnly?: boolean; nativeTranscriptDigest?: string } = {},
  ) {
    const snapshot = archiveSnapshotSchema.parse(input);
    const id = archiveKey(snapshot);
    for (let attempt = 0; ; attempt++) {
      const head = await this.head(id);
      try {
        return await this.request<{
          id: string;
          digest: string;
          revision: number;
          changed: boolean;
          /** The run tag a session was dropped for (`captureRunSessions` off); nothing was stored. */
          dropped?: string;
        }>('ingest', {
          snapshot,
          previousDigest: head?.digest ?? null,
          ...(context.cwd ? { cwd: context.cwd } : {}),
          ...(context.nativeTranscriptDigest
            ? { nativeTranscriptDigest: context.nativeTranscriptDigest }
            : {}),
          ...(context.evidenceOnly ? { evidenceOnly: true } : {}),
        });
      } catch (error) {
        const conflict =
          error instanceof ArchiveRequestError &&
          error.status === 409 &&
          error.message === 'Revision conflict';
        if (!conflict || attempt >= 3) throw error;
      }
    }
  }
  /** Claim native sessions this writer records itself, for `ttlMs` (claim again to renew the lease). */
  holdClaims(input: {
    claimant: string;
    ttlMs: number;
    sessions: Array<{ source: ClaimSource; sessionId: string }>;
  }) {
    return this.request<{ expiresAt: number }>('claims/hold', input);
  }
  /** This writer stored its own version (`archiveId`) of a session it claimed. */
  fulfilClaim(input: {
    claimant: string;
    source: ClaimSource;
    sessionId: string;
    archiveId: string;
  }) {
    return this.request<{ fulfilledBy: string; superseded: string[] }>('claims/fulfil', input);
  }
  /**
   * Whether a native session (its transcript modified at `modifiedAt`) is left to its claimant
   * (`live` until `until`, `fulfilled`) or captured (`lapsed`, `none`).
   */
  claimState(source: ClaimSource, sessionId: string, modifiedAt?: number) {
    return this.request<{ state: ClaimState; until?: number }>('claims/state', {
      source,
      sessionId,
      ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    });
  }
  /**
   * Whether this is the machine's own Archive and it keeps instruction files. They are private
   * notes, so nothing is ever sent to another host, whatever it answers. Asked each time: a server
   * is updated under a running collector.
   */
  async keepsInstructions() {
    if (!isLoopbackHost(new URL(this.options.url).hostname)) return false;
    return Boolean((await this.request<{ keepsInstructions?: true }>('info')).keepsInstructions);
  }
  /** Keeps the instruction files a session was given, in this machine's own Archive only. */
  async keepInstructions(id: string, files: InstructionFile[]) {
    if (!(await this.keepsInstructions()))
      throw new Error('Instruction files are kept only by this machine’s own Archive');
    return this.request<{ kept: boolean }>('instructions/keep', { archiveId: id, files });
  }
  /** The instruction files a session was given, in order, each with its scrubbed text. */
  instructions(id: string) {
    return this.request<{ files: (InstructionVersion & { text: string })[] }>('instructions/read', {
      archiveId: id,
    });
  }
  read(id: string, revision?: number) {
    return this.request<{
      id: string;
      revision: number;
      digest: string;
      snapshot: ArchiveSnapshot;
      chunks: ArchiveChunk[];
    }>('read', { archiveId: id, ...(revision ? { revision } : {}) }).catch((error) => {
      if (error instanceof ArchiveRequestError && error.status === 404) return undefined;
      throw error;
    });
  }
  /** A range of a session's entries beside its other fields: what `read` gives, without chunks. */
  async readEntries(id: string, entries: EntryRange, revision?: number) {
    const page = await this.request<{
      id: string;
      revision: number;
      digest: string;
      session: Omit<ArchiveSnapshot, 'entries'>;
      entries: ArchiveSnapshot['entries'];
      totalEntries: number;
    }>('read', { archiveId: id, entries, ...(revision ? { revision } : {}) }).catch((error) => {
      if (!(error instanceof ArchiveRequestError)) throw error;
      if (error.status === 404) return undefined;
      // An Archive from before ranges refuses the field it does not know.
      if (error.status === 400) throw new ArchiveRangeUnsupported();
      throw error;
    });
    if (page && page.totalEntries === undefined) throw new ArchiveRangeUnsupported();
    return page;
  }
  /** Every listing matching the filter, following cursors. */
  async list(filter: ArchiveFilter = {}) {
    const archives: ArchiveListing[] = [];
    let beforeId: string | undefined;
    do {
      const page = await this.request<{ archives: ArchiveListing[]; nextCursor: string | null }>(
        'list',
        { ...filter, limit: 100, ...(beforeId ? { beforeId } : {}) },
      );
      archives.push(...page.archives);
      beforeId = page.nextCursor ?? undefined;
    } while (beforeId);
    return archives;
  }
  search(
    body: ArchiveFilter & { query?: string; budget?: number; limit?: number; beforeId?: string },
  ) {
    return this.request<{
      archives: (Omit<ArchiveListing, 'id' | 'entries'> & {
        archiveId: string;
        chunks: ArchiveChunk[];
        tokenCount: number;
      })[];
      tokenCount: number;
      nextCursor: string | null;
    }>('search', body);
  }
  tag(id: string, change: { add?: string[]; remove?: string[] }) {
    return this.request<{ id: string; tags: string[] }>('tag', { archiveId: id, ...change });
  }
  delete(id: string) {
    return this.request<{ deleted: boolean }>('delete', { archiveId: id });
  }
  settings() {
    return this.request<ArchiveSettings>('settings/read');
  }
  /** What the routing planner reads for one session (the delta since its plan, with context). */
  routingInput(body: { archiveId: string; key?: string; checked?: string }) {
    return this.request<RoutingInput>('routing/input', body, { timeoutMs: 120_000 });
  }
  /** Sessions due for a routing plan, in the order to plan them. */
  async routingDue(body: {
    limit: number;
    unplanned?: boolean;
    withoutParents?: boolean;
    planKey?: string;
    checked?: string;
  }) {
    return (
      await this.request<{ due: { archiveId: string; reason: string; depth?: number }[] }>(
        'routing/due',
        body,
        {
          timeoutMs: 120_000,
        },
      )
    ).due;
  }
  /** Records the planner's answer; the server validates it and, when valid, applies it. */
  recordPlan(body: RecordPlanBody) {
    return this.request<RecordPlanResult>('routing/record', body, { timeoutMs: 120_000 });
  }
  /** Plans for review (held, redacted, low confidence and unread), or every plan with `all`. */
  routingPlans(body: { all?: boolean; limit?: number } = {}) {
    return this.request<{ plans: unknown[] }>('routing/plans', body);
  }
  reviewPlan(archiveId: string) {
    return this.request<{ reviewed: boolean }>('routing/review', { archiveId });
  }
  resetPlan(archiveId: string) {
    return this.request<{ reset: boolean }>('routing/reset', { archiveId });
  }
  /** Sends the host's project map; captures from then on compute their evidence under it. */
  setProjectMap(map: ProjectMap) {
    return this.request<{ key: string }>('projects/set', map);
  }
  /** The project map's key the server computes evidence under, null until a host sent one. */
  async projectMapKey() {
    return (await this.request<{ key: string | null }>('projects/read')).key;
  }
  updateSettings(change: Partial<ArchiveSettings>) {
    return this.request<ArchiveSettings>('settings/update', change);
  }
  defineTag(definition: TagDefinition) {
    return this.request<TagDefinition>('tags/define', definition);
  }
  undefineTag(definition: { tag: string; actorId?: string }) {
    return this.request<{ removed: boolean }>('tags/remove', definition);
  }
  /** Sessions due for tag suggestions, each as a bounded digest. */
  suggestionQueue(body: { key: string; limit: number; beforeId?: string; refresh?: boolean }) {
    return this.request<{ items: SuggestionDue[]; projects: string[]; nextCursor: string | null }>(
      'suggestions/queue',
      body,
      { timeoutMs: 120_000 },
    );
  }
  recordSuggestions(results: SuggestionResult[]) {
    return this.request<{ recorded: number; stale: number; refused: number; dropped: number }>(
      'suggestions/record',
      { results },
    );
  }
  tagDefinitions(actorId?: string) {
    return this.request<{ tags: (TagDefinition & { archives: number })[] }>(
      'tags/list',
      actorId ? { actorId } : {},
    );
  }
  /** Compaction and tool-activity removal still to do, table sizes, and the last reclaim. */
  maintenanceStatus() {
    return this.request<MaintenanceStatus>('maintenance/status');
  }
  /** Starts returning freed space to the operating system; `maintenanceStatus` reports the outcome. */
  reclaim() {
    return this.request<{ started: boolean; beforeBytes: number }>('maintenance/reclaim');
  }
  destinations(filter: { organizationId?: string } = {}) {
    return this.request<{ destinations: DestinationStatus[] }>('destinations/list', filter);
  }
  libraries() {
    return this.request<ArchiveLibraries>('destinations/libraries');
  }
  /** Each archive, its organizations and their destinations; nothing is sent. */
  routes() {
    return this.request<RoutingPreview>('destinations/routes');
  }
  /**
   * Publishes every archive to its organizations' destinations once. A dry run sends and deletes
   * nothing, and reports each copy cleanup would delete under the current settings.
   */
  sync(options: { dryRun?: boolean } = {}) {
    return this.request<SyncResult[]>('destinations/sync', options, { timeoutMs: 600_000 });
  }
  /** Organizations and the projects each owns (routing is per organization, projects are tags). */
  organizations() {
    return this.request<{ organizations: Organization[] }>('organizations/list');
  }
  setOrganization(organization: Organization) {
    return this.request<{ organizations: Organization[] }>('organizations/set', organization);
  }
  removeOrganization(id: string) {
    return this.request<{ removed: boolean }>('organizations/remove', { id });
  }
  /** Publishes an organization to a library; the server verifies its Signet grants sessions.write first. */
  connectDestination(route: KingdomRoute) {
    return this.request<DescribedDestination>('destinations/connect', route);
  }
  removeDestination(route: KingdomRoute) {
    return this.request<{ removed: boolean }>('destinations/remove', route);
  }
}

/** The machine's local Archive server (the `archive` block in @inixiative/config ports). */
export const DEFAULT_URL = 'http://127.0.0.1:4700';

/**
 * A client for this machine's Archive: `ARCHIVE_URL` or the default address, with `ARCHIVE_TOKEN`
 * or the home's `server.token`. Undefined until `archive up` (or `init`) has made a token.
 */
export function localArchive(options: { home?: string; url?: string; fetch?: typeof fetch } = {}) {
  const tokenFile = join(options.home ?? defaultHome(), 'server.token');
  const token =
    process.env.ARCHIVE_TOKEN ??
    (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : undefined);
  if (!token) return undefined;
  return new ArchiveClient({
    url: options.url ?? process.env.ARCHIVE_URL ?? DEFAULT_URL,
    token,
    fetch: options.fetch,
  });
}
