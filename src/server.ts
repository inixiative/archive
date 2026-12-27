import { timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { routingPreview, syncArchives } from './client';
import {
  connectDestination,
  describeDestination,
  destinationIdentity,
  kingdomDestinationSchema,
  organizationSchema,
  readRouting,
  removeDestination,
  removeOrganization,
  sessionDestinations,
  setOrganization,
} from './config';
import { projectMapKey, projectMapSchema } from './evidence';
import { archiveReferenceSchema, archiveSnapshotSchema, selectChunks } from './index';
import { instructionFileSchema } from './instructions';
import { KingdomGrantMissing, pairedDestination, pairedLibraries } from './kingdom';
import { RevisionCompacted } from './revision-compacted';
import { proposedPlanSchema } from './route';
import { CLAIM_SOURCES } from './schemas';
import {
  ArchiveConflict,
  ArchiveStore,
  archiveSettingsSchema,
  ClaimHeld,
  MaintenancePending,
  tagDefinitionSchema,
} from './store';
import type { SuggestionResult } from './suggest';

const ingestSchema = z.strictObject({
  snapshot: archiveSnapshotSchema,
  previousDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  /** The session's working directory, for evidence; never stored in the snapshot. */
  cwd: z.string().max(4096).refine(isAbsolute).optional(),
  /** The writer brings a session deleted here back on purpose (a part a re-plan restored). */
  restore: z.boolean().optional(),
  /** Only recompute the stored row's evidence (a session another project holds). */
  evidenceOnly: z.boolean().optional(),
  nativeTranscriptDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const archiveId = z.string().regex(/^[a-f0-9]{64}$/);
const filterFields = {
  projectId: z.string().max(256).optional(),
  source: archiveSnapshotSchema.shape.source.optional(),
  tag: z.string().min(1).max(120).optional(),
  actorId: z.string().min(1).max(256).optional(),
  reference: archiveReferenceSchema.optional(),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(40).optional(),
  provider: z.string().min(1).max(64).optional(),
  accessPath: z.enum(['subscription', 'api', 'unknown']).optional(),
  exempt: z.enum(['exclude', 'include', 'only']).optional(),
  parts: z.enum(['exclude', 'include', 'only']).optional(),
  suggestedTag: z.string().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  beforeId: archiveId.optional(),
};
const listSchema = z.strictObject(filterFields);
const searchSchema = z.strictObject({
  ...filterFields,
  query: z.string().max(1000).default(''),
  budget: z.number().int().min(16).max(32768).default(2048),
});
const readSchema = z.strictObject({
  archiveId,
  revision: z.number().int().positive().optional(),
  entries: z
    .strictObject({
      from: z.number().int().nonnegative().max(50_000),
      count: z.number().int().positive().max(50_000),
    })
    .optional(),
});
const instructionsReadSchema = z.strictObject({ archiveId });
const instructionsKeepSchema = instructionsReadSchema.extend({
  files: z.array(instructionFileSchema).min(1).max(10_000),
});
const tagSchema = z.strictObject({
  archiveId,
  add: z.array(z.string()).max(100).optional(),
  remove: z.array(z.string()).max(100).optional(),
});
const suggestionQueueSchema = z.strictObject({
  key: z.string().min(1).max(128),
  limit: z.number().int().min(1).max(100).default(20),
  beforeId: archiveId.optional(),
  refresh: z.boolean().optional(),
});
const suggestionRecordSchema = z.strictObject({ results: z.array(z.unknown()).max(500) });
const routingInputSchema = z.strictObject({ archiveId });
const routingInputBodySchema = routingInputSchema.extend({
  key: z.string().min(1).max(128).optional(),
  checked: z.string().min(1).max(64).optional(),
});
const recordPlanSchema = z.strictObject({
  archiveId,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  through: z.number().int().nonnegative(),
  key: z.string().min(1).max(128),
  by: z.string().min(1).max(200),
  proposal: proposedPlanSchema.optional(),
  failure: z.string().max(500).optional(),
  dryRun: z.boolean().optional(),
  preview: z.boolean().optional(),
  assumeParentReach: z.array(z.string().min(1).max(64)).max(50).optional(),
  personalScope: z.string().length(64).optional(),
  checked: z.string().min(1).max(64).optional(),
});
const routingDueSchema = z.strictObject({
  limit: z.number().int().min(1).max(100_000).default(500),
  now: z.number().optional(),
  unplanned: z.boolean().optional(),
  withoutParents: z.boolean().optional(),
  planKey: z.string().min(1).max(128).optional(),
  checked: z.string().min(1).max(64).optional(),
});
const routingPlansSchema = z.strictObject({
  all: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).default(50),
});
const tagListSchema = z.strictObject({ actorId: z.string().min(1).max(256).optional() });
const claimSession = z.strictObject({
  source: z.enum(CLAIM_SOURCES),
  sessionId: z.string().min(1).max(256),
});
const claimHoldSchema = z.strictObject({
  claimant: z.string().min(1).max(256),
  ttlMs: z
    .number()
    .int()
    .min(1_000)
    .max(24 * 60 * 60_000),
  sessions: z.array(claimSession).min(1).max(500),
});
const claimFulfilSchema = claimSession.extend({ claimant: z.string().min(1).max(256), archiveId });
const claimStateSchema = claimSession.extend({ modifiedAt: z.number().optional() });
const tagRemoveSchema = tagDefinitionSchema.pick({ tag: true, actorId: true });
const destinationListSchema = z.strictObject({
  organizationId: kingdomDestinationSchema.shape.organizationId.optional(),
});
const kingdomRouteSchema = kingdomDestinationSchema.pick({
  personalUserId: true,
  organizationId: true,
  integrationId: true,
  resourceId: true,
});

/** Where the server finds its destinations and the Signets `pair` collected. */
export type ArchiveServerConfig = {
  destinationsFile: string;
  kingdomDirectory: string;
  /** Keep the instruction files sessions were given: this machine's own Archive, never a hosted one. */
  keepInstructions?: boolean;
};

/** One deployment, one ownership boundary. No shared cross-tenant database or admin API. */
export function createArchiveHandler(
  store: ArchiveStore,
  token: string,
  config?: ArchiveServerConfig,
) {
  if (token.length < 32)
    throw new Error('ARCHIVE_SERVER_TOKEN must contain at least 32 characters');
  const expected = Buffer.from(`Bearer ${token}`);
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  return async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET')
      return json({ status: 'ok', service: 'archive', protocol: 1 });
    const supplied = Buffer.from(request.headers.get('authorization') ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return json({ error: 'Unauthorized' }, 401);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    try {
      // Clients gzip uploads: smaller, and a proxy WAF (Render's Cloudflare) can't misread session text as an attack.
      const encoding = request.headers.get('content-encoding')?.trim().toLowerCase() || 'identity';
      if (encoding !== 'identity' && encoding !== 'gzip')
        return json({ error: 'Unsupported content encoding' }, 415);
      // Enforce a limit for both fixed-length and streamed/chunked requests, after decompression.
      const reader = (
        encoding === 'gzip'
          ? request.body?.pipeThrough(new DecompressionStream('gzip'))
          : request.body
      )?.getReader();
      if (!reader) return json({ error: 'Body required' }, 400);
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const item = await reader.read().catch((error) => {
          if (encoding === 'gzip') throw new SyntaxError('Invalid gzip body');
          throw error;
        });
        if (item.done) break;
        size += item.value.length;
        if (size > 65_000_000) {
          await reader.cancel();
          return json({ error: 'Body too large' }, 413);
        }
        chunks.push(item.value);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (path === '/api/v1/archive/info') {
        z.strictObject({}).parse(body);
        return json({
          data: {
            sourceId: await store.sourceId(),
            protocol: 2,
            ...(config?.keepInstructions ? { keepsInstructions: true } : {}),
          },
        });
      }
      if (path === '/api/v1/archive/ingest') {
        const { snapshot, previousDigest, cwd, restore, evidenceOnly, nativeTranscriptDigest } =
          ingestSchema.parse(body);
        return json({
          data: await store.capture(snapshot, {
            previousDigest,
            ...(cwd ? { cwd } : {}),
            ...(restore ? { restore } : {}),
            ...(nativeTranscriptDigest ? { nativeTranscriptDigest } : {}),
            ...(evidenceOnly ? { evidenceOnly } : {}),
          }),
        });
      }
      if (path === '/api/v1/archive/projects/set')
        return json({ data: await store.setProjectMap(projectMapSchema.parse(body)) });
      if (path === '/api/v1/archive/projects/read') {
        z.strictObject({}).parse(body);
        const map = await store.projectMap();
        return json({ data: map ? { key: projectMapKey(map), ...map } : { key: null } });
      }
      if (path === '/api/v1/archive/head') {
        const head = await store.head(readSchema.pick({ archiveId: true }).parse(body).archiveId);
        return head ? json({ data: head }) : json({ error: 'Archive unavailable' }, 404);
      }
      if (path === '/api/v1/archive/read') {
        const { archiveId: id, revision, entries } = readSchema.parse(body);
        const archive = entries
          ? await store.readEntries(id, entries, revision)
          : await store.read(id, revision);
        return archive ? json({ data: archive }) : json({ error: 'Archive unavailable' }, 404);
      }
      if (config?.keepInstructions && path === '/api/v1/archive/instructions/keep') {
        const { archiveId: id, files } = instructionsKeepSchema.parse(body);
        return json({ data: { kept: await store.keepInstructions(id, files) } });
      }
      if (config?.keepInstructions && path === '/api/v1/archive/instructions/read') {
        const files = await store.instructions(instructionsReadSchema.parse(body).archiveId);
        return files ? json({ data: { files } }) : json({ error: 'Archive unavailable' }, 404);
      }
      if (path === '/api/v1/archive/list') {
        const { limit, beforeId, ...filter } = listSchema.parse(body);
        const result = await store.page(filter, limit, beforeId);
        if (!result) return json({ error: 'Invalid cursor' }, 400);
        return json({ data: { archives: result.items, nextCursor: result.nextCursor } });
      }
      if (path === '/api/v1/archive/search') {
        const { query, budget, limit, beforeId, ...filter } = searchSchema.parse(body);
        const lower = query.toLowerCase();
        const result = await store.page(filter, limit, beforeId, async (listings) => {
          if (!query) return new Set(listings.map((a) => a.id));
          const hits = await store.matching(
            listings.map((a) => a.id),
            query,
          );
          for (const a of listings)
            if ([a.title, ...a.tags].some((text) => text.toLowerCase().includes(lower)))
              hits.add(a.id);
          return hits;
        });
        if (!result) return json({ error: 'Invalid cursor' }, 400);
        let remaining = budget;
        const archives = [];
        for (const a of result.items) {
          const selected =
            remaining >= 16
              ? selectChunks((await store.read(a.id))!.chunks, query, remaining)
              : { chunks: [], tokenCount: 0 };
          remaining -= selected.tokenCount;
          const { id, entries: _entries, ...listing } = a;
          archives.push({ archiveId: id, ...listing, ...selected });
        }
        return json({
          data: { archives, tokenCount: budget - remaining, nextCursor: result.nextCursor },
        });
      }
      if (path === '/api/v1/archive/tag') {
        const input = tagSchema.parse(body);
        if (!(await store.read(input.archiveId)))
          return json({ error: 'Archive unavailable' }, 404);
        return json({ data: await store.tag(input.archiveId, input) });
      }
      if (path === '/api/v1/archive/claims/hold')
        return json({ data: await store.claim(claimHoldSchema.parse(body)) });
      if (path === '/api/v1/archive/claims/fulfil') {
        const fulfilled = await store.fulfil(claimFulfilSchema.parse(body));
        return fulfilled ? json({ data: fulfilled }) : json({ error: 'Claim unavailable' }, 404);
      }
      if (path === '/api/v1/archive/claims/state') {
        const input = claimStateSchema.parse(body);
        return json({
          data: await store.claimState(input.source, input.sessionId, input.modifiedAt),
        });
      }
      if (path === '/api/v1/archive/suggestions/queue') {
        const queue = await store.suggestionQueue(suggestionQueueSchema.parse(body));
        return queue ? json({ data: queue }) : json({ error: 'Invalid cursor' }, 400);
      }
      if (path === '/api/v1/archive/suggestions/record')
        return json({
          data: await store.recordSuggestions(
            suggestionRecordSchema.parse(body).results as SuggestionResult[],
          ),
        });
      if (path === '/api/v1/archive/delete') {
        const input = readSchema.pick({ archiveId: true }).parse(body);
        return (await store.delete(input.archiveId))
          ? json({ data: { archiveId: input.archiveId, deleted: true } })
          : json({ error: 'Archive unavailable' }, 404);
      }
      if (path === '/api/v1/archive/settings/read') {
        z.strictObject({}).parse(body);
        return json({ data: await store.settings() });
      }
      if (path === '/api/v1/archive/settings/update')
        return json({
          data: await store.updateSettings(archiveSettingsSchema.partial().parse(body)),
        });
      if (path === '/api/v1/archive/maintenance/status') {
        z.strictObject({}).parse(body);
        return json({ data: await store.maintenanceStatus() });
      }
      if (path === '/api/v1/archive/maintenance/reclaim') {
        z.strictObject({}).parse(body);
        return json({ data: await store.reclaim() });
      }
      if (path === '/api/v1/archive/tags/list')
        return json({
          data: { tags: await store.tagDefinitions(tagListSchema.parse(body).actorId) },
        });
      if (path === '/api/v1/archive/tags/define')
        return json({ data: await store.defineTag(tagDefinitionSchema.parse(body)) });
      if (path === '/api/v1/archive/tags/remove')
        return json({ data: { removed: await store.undefineTag(tagRemoveSchema.parse(body)) } });
      if (config && path === '/api/v1/archive/destinations/list') {
        const { organizationId } = destinationListSchema.parse(body);
        const routing = readRouting(config.destinationsFile);
        const archives = await store.list({ exempt: 'include', parts: 'include' });
        const destinations = [];
        for (const destination of routing.destinations)
          if (!organizationId || destination.organizationId === organizationId) {
            const routed = archives.filter((a) =>
              sessionDestinations(routing, a).includes(destination),
            );
            destinations.push({
              ...describeDestination(destination),
              ...(await store.delivery(
                routed.map((a) => a.id),
                destinationIdentity(destination),
              )),
            });
          }
        return json({ data: { destinations } });
      }
      if (config && path === '/api/v1/archive/routing/input')
        return json({
          data: await (async () => {
            const input = routingInputBodySchema.parse(body);
            return store.routingInput(
              input.archiveId,
              readRouting(config.destinationsFile),
              input.key,
              input.checked,
            );
          })(),
        });
      if (config && path === '/api/v1/archive/routing/record')
        return json({
          data: await store.recordPlan(
            recordPlanSchema.parse(body),
            readRouting(config.destinationsFile),
          ),
        });
      if (path === '/api/v1/archive/routing/due') {
        const input = routingDueSchema.parse(body);
        const contextKey = config
          ? await store.routingContextKey(readRouting(config.destinationsFile))
          : undefined;
        return json({
          data: {
            due: await store.routingDue({ ...input, ...(contextKey ? { contextKey } : {}) }),
          },
        });
      }
      if (path === '/api/v1/archive/routing/plans')
        return json({ data: { plans: await store.routingPlans(routingPlansSchema.parse(body)) } });
      if (path === '/api/v1/archive/routing/review')
        return json({
          data: { reviewed: await store.reviewPlan(routingInputSchema.parse(body).archiveId) },
        });
      if (path === '/api/v1/archive/routing/reset')
        return json({
          data: { reset: await store.resetPlan(routingInputSchema.parse(body).archiveId) },
        });
      if (config && path === '/api/v1/archive/organizations/list') {
        z.strictObject({}).parse(body);
        return json({
          data: { organizations: readRouting(config.destinationsFile).organizations },
        });
      }
      if (config && path === '/api/v1/archive/organizations/set')
        return json({
          data: {
            organizations: setOrganization(config.destinationsFile, organizationSchema.parse(body)),
          },
        });
      if (config && path === '/api/v1/archive/organizations/remove') {
        const { id } = organizationSchema.pick({ id: true }).parse(body);
        return json({ data: { removed: removeOrganization(config.destinationsFile, id) } });
      }
      if (config && path === '/api/v1/archive/destinations/routes') {
        z.strictObject({}).parse(body);
        return json({ data: await routingPreview(store, readRouting(config.destinationsFile)) });
      }
      if (config && path === '/api/v1/archive/destinations/sync') {
        const { dryRun } = z.strictObject({ dryRun: z.boolean().optional() }).parse(body);
        return json({
          data: await syncArchives(store, readRouting(config.destinationsFile), {
            ...(dryRun ? { dryRun } : {}),
          }),
        });
      }
      if (config && path === '/api/v1/archive/destinations/libraries') {
        z.strictObject({}).parse(body);
        return json({ data: await pairedLibraries(config.kingdomDirectory) });
      }
      if (config && path === '/api/v1/archive/destinations/connect') {
        const route = kingdomRouteSchema.parse(body);
        const destination = await pairedDestination(config.kingdomDirectory, route);
        return json({ data: connectDestination(config.destinationsFile, destination) });
      }
      if (config && path === '/api/v1/archive/destinations/remove') {
        const route = kingdomRouteSchema.parse(body);
        const configured = readRouting(config.destinationsFile).destinations.find(
          (d) =>
            d.kind === 'kingdom' &&
            d.organizationId === route.organizationId &&
            d.integrationId === route.integrationId &&
            d.resourceId === route.resourceId,
        );
        return json({
          data: {
            removed: configured
              ? removeDestination(config.destinationsFile, {
                  organizationId: route.organizationId,
                  identity: destinationIdentity(configured),
                })
              : false,
          },
        });
      }
      return json({ error: 'Not found' }, 404);
    } catch (error) {
      if (
        error instanceof ArchiveConflict ||
        error instanceof ClaimHeld ||
        error instanceof MaintenancePending
      )
        return json({ error: error.message }, 409);
      if (error instanceof RevisionCompacted) return json({ error: error.message }, 410);
      if (error instanceof Error && error.message === 'Archive unavailable')
        return json({ error: error.message }, 404);
      if (error instanceof KingdomGrantMissing) return json({ error: error.message }, 403);
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return json({ error: 'Invalid archive request' }, 400);
      return json({ error: 'Archive operation failed' }, 500);
    }
  };
}

export async function startArchiveServer(options: {
  databaseUrl: string;
  token: string;
  port?: number;
  hostname?: string;
  config?: ArchiveServerConfig;
}) {
  const store = new ArchiveStore(options.databaseUrl);
  try {
    // Maintenance (retention, compaction, tool-activity removal) runs in the background at start,
    // where it also compacts what earlier versions kept, and hourly. It only changes this archive.
    const maintain = () =>
      store.maintain().catch((error) =>
        console.error(
          JSON.stringify({
            maintenance: 'failed',
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    let maintenance = maintain();
    const retention = setInterval(() => {
      maintenance = maintain();
    }, 3_600_000);
    retention.unref();
    const server = Bun.serve({
      port: options.port ?? 4700,
      hostname: options.hostname ?? '127.0.0.1',
      maxRequestBodySize: 65_000_000,
      // Seconds; a suggestion queue page may read large snapshots that have no stored digest yet.
      idleTimeout: 255,
      fetch: createArchiveHandler(store, options.token, options.config),
    });
    return {
      server,
      store,
      async close() {
        clearInterval(retention);
        await server.stop(true);
        // Maintenance stops after its current statement; it resumes on the next start.
        await store.stop();
        await maintenance;
        await store.close();
      },
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}
