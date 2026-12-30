import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { UNROUTED } from './index';

export const PERSONAL = 'personal';
export const projectIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id !== UNROUTED, `${UNROUTED} sessions stay on this machine`);
const projectId = projectIdSchema;
const cleanupMode = z.enum(['off', 'leaked', 'all']);
/** An organization: the owner a set of projects belongs to, and where its sessions publish. */
export const organizationIdSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/)
  .max(64);
const organizationId = organizationIdSchema;
/** A remote Archive this one syncs to directly with its server token. */
const archiveDestination = z
  .strictObject({
    kind: z.literal('archive'),
    organizationId,
    url: z.url(),
    tokenEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]+$/)
      .optional(),
    tokenFile: z.string().max(4096).refine(isAbsolute, 'tokenFile must be absolute').optional(),
  })
  .refine(
    (d) => Boolean(d.tokenEnv) !== Boolean(d.tokenFile),
    'Set exactly one of tokenEnv or tokenFile',
  );
/**
 * A hosted Archive reached through Kingdom: this Archive presents the Signet it was paired with,
 * granting sessions.write on that Archive's library.
 */
export const kingdomDestinationSchema = z.strictObject({
  kind: z.literal('kingdom'),
  organizationId,
  url: z.url(),
  personalUserId: z.uuid().optional(),
  credentialFile: z.string().max(4096).refine(isAbsolute, 'credentialFile must be absolute'),
  integrationId: z.uuid(),
  resourceId: z.uuid(),
});
export const archiveDestinationSchema = z
  .union([archiveDestination, kingdomDestinationSchema])
  .refine(
    (d) => (d.organizationId === PERSONAL) === (d.kind === 'kingdom' && Boolean(d.personalUserId)),
    'Personal requires a Kingdom Signet and its user id',
  );
export type ArchiveDestination = z.infer<typeof archiveDestinationSchema>;

/** The projects an organization owns. A project belongs to at most one organization. */
export const organizationSchema = z.strictObject({
  id: organizationId.refine((id) => id !== PERSONAL, 'Personal is not an organization'),
  projects: z.array(projectId).max(1000),
  /** Explicit collector id -> shared Kingdom project UUID. A repository name or tag is never a link. */
  kingdomProjects: z.record(projectId, z.uuid()).optional(),
  /** Coworkers' names, so the routing planner recognizes remarks about them. */
  roster: z.array(z.string().min(1).max(100)).max(500).optional(),
});
/**
 * Where sessions publish: one archive per organization, not per project. Each project belongs to
 * an organization, and each organization has its destinations. What publishes is a session's
 * parts, to the organizations its validated routing plan gives them (`routedTo`); the session
 * itself, and one not planned or held, publishes nowhere. `project:` tags are for search only.
 */
export const routingSchema = z
  .strictObject({
    organizations: z.array(organizationSchema).max(50),
    destinations: z.array(archiveDestinationSchema).max(100),
    /**
     * The go-live switch. `off` (the default): sessions are planned and plans validated and
     * applied here, and sync only deletes the whole-session copies destinations hold; nothing new
     * publishes to an organization. `on`: parts publish, and re-plans delete what they drop.
     */
    publish: z
      .union([
        z.enum(['off', 'on']),
        kingdomDestinationSchema
          .pick({ organizationId: true, integrationId: true, resourceId: true })
          .extend({ projectIds: z.array(z.uuid()).min(1).max(1000) }),
      ])
      .default('off'),
    /**
     * What sync deletes at destinations. `off` (the default): nothing; pending deletes stay
     * queued. `leaked`: what routing doesn't send there, keeping (outside the publishing scope) a whole copy
     * whose current valid plan sends the whole session there unredacted and unpruned. `all`: the
     * same, keeping no whole copy. `cleanupFor` overrides it per organization.
     */
    cleanup: cleanupMode.default('off'),
    cleanupFor: z.record(organizationId, cleanupMode).default({}),
    /**
     * Talk that is personal for every organization (career or job, investor or advisor, remarks
     * about coworkers), found in a work part by the planner or the sensitivity pass. `hold` (the
     * default): the whole part stays personal and goes to review (`route review`). `redact`: the
     * span is redacted and the part publishes.
     */
    personalSpans: z.enum(['hold', 'redact']).default('hold'),
  })
  .superRefine((routing, ctx) => {
    const ids = routing.organizations.map((o) => o.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', message: 'Organization ids must be unique' });
    const projects = routing.organizations.flatMap((o) => o.projects);
    if (new Set(projects).size !== projects.length)
      ctx.addIssue({ code: 'custom', message: 'A project belongs to at most one organization' });
    const owners = new Map<string, string>();
    for (const org of routing.organizations) {
      for (const [local, shared] of Object.entries(org.kingdomProjects ?? {})) {
        if (!org.projects.includes(local))
          ctx.addIssue({ code: 'custom', message: 'Link only projects owned by the organization' });
        if (
          (owners.has(shared) && owners.get(shared) !== org.id) ||
          routing.organizations.some((o) => o.id !== org.id && o.projects.includes(shared))
        )
          ctx.addIssue({
            code: 'custom',
            message: 'A shared project belongs to only one organization',
          });
        owners.set(shared, org.id);
      }
    }
    const personal = routing.destinations.filter((d) => d.organizationId === PERSONAL);
    if (
      personal.length > 1 ||
      (personal[0] &&
        routing.destinations.some(
          (d) => d !== personal[0] && destinationIdentity(d) === destinationIdentity(personal[0]!),
        ))
    )
      ctx.addIssue({ code: 'custom', message: 'Personal requires a single private library' });
    for (const d of routing.destinations)
      if (d.organizationId !== PERSONAL && !ids.includes(d.organizationId))
        ctx.addIssue({ code: 'custom', message: `Unknown organization ${d.organizationId}` });
  });
export type Routing = z.output<typeof routingSchema>;
export const personalPublishing = (routing: Routing) =>
  routing.publish === 'on' &&
  routing.destinations.some(
    (d) => d.kind === 'kingdom' && d.organizationId === PERSONAL && !!d.personalUserId,
  );
export type Organization = z.infer<typeof organizationSchema>;
const noRouting = (): Routing => ({
  organizations: [],
  destinations: [],
  publish: 'off',
  cleanup: 'off',
  cleanupFor: {},
  personalSpans: 'hold',
});

/** Private regular file owned by this user; a symlink or group/world access is refused. */
export function readTokenFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
      throw new Error('Token file must be a regular file owned by you with mode 0600');
    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}
export const destinationToken = (destination: z.infer<typeof archiveDestination>) =>
  destination.tokenFile ? readTokenFile(destination.tokenFile) : process.env[destination.tokenEnv!];

export const isLoopbackHost = (hostname: string) =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

/** True when `pid` is a live process owned by the current user (ESRCH = gone, EPERM = another user). */
export function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Writes `content` to `file` atomically via a unique sibling temp file and rename. */
export function writeFileAtomic(file: string, content: string, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: mode === 0o600 ? 0o700 : 0o755 });
  const temp = `${file}.${Bun.randomUUIDv7()}.tmp`;
  writeFileSync(temp, content, { mode, flag: 'wx' });
  renameSync(temp, file);
  chmodSync(file, mode);
}

export function destinationUrl(input: string) {
  const url = new URL(input);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))
  )
    throw new Error('Archive destination requires HTTPS or loopback HTTP and no URL credentials');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export function readRouting(file: string): Routing {
  return existsSync(file)
    ? routingSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
    : noRouting();
}

/** What routing reads of an archive: a part, and its plan's organizations. */
export type RoutedArchive = {
  projectId?: string | null;
  partOf?: string | null;
  routedTo?: readonly string[];
  source: string;
  runtime?: { provider: string } | null;
};

/**
 * Muse (Meta's Muse Spark) is for personal use only (Aron, 2026-11-01: "its 100% personal stuff"):
 * a session Muse ran, collected (`muse`) or driven by Foundry (provider `meta`), reaches no
 * organization, whatever its plan, evidence or a person's `route:` tag says.
 */
export const alwaysPersonal = (session: Pick<RoutedArchive, 'source' | 'runtime'>) =>
  session.source === 'muse' || session.runtime?.provider === 'meta';

/**
 * The organizations an archive publishes to: a part's, from its session's validated plan, among
 * those the routing declares. A session (not a part) publishes to none.
 */
export function sessionOrganizations(routing: Routing, session: RoutedArchive): string[] {
  if (!session.partOf || alwaysPersonal(session)) return [];
  const routed = new Set(session.routedTo ?? []);
  if (routed.has(PERSONAL))
    return routed.size === 1 && personalPublishing(routing) ? [PERSONAL] : [];
  return routing.organizations.filter((o) => routed.has(o.id)).map((o) => o.id);
}

/** Narrow the already routed organizations to the configured library and linked shared projects. */
export function destinationsFor(
  routing: Routing,
  organizations: string[],
  project?: string | null,
) {
  const scope = routing.publish;
  if (typeof scope === 'string')
    return routing.destinations.filter((d) => organizations.includes(d.organizationId));
  if (
    !project ||
    !scope.projectIds.includes(project) ||
    !organizations.includes(scope.organizationId)
  )
    return [];
  const owner = routing.organizations.find((o) => o.id === scope.organizationId);
  if (organizations.length !== 1 || !Object.values(owner?.kingdomProjects ?? {}).includes(project))
    return [];
  return routing.destinations.filter(
    (d) =>
      d.kind === 'kingdom' &&
      d.organizationId === scope.organizationId &&
      d.integrationId === scope.integrationId &&
      d.resourceId === scope.resourceId,
  );
}
export const sessionDestinations = (routing: Routing, session: RoutedArchive) =>
  destinationsFor(routing, sessionOrganizations(routing, session), session.projectId);
export function destinationIdentity(destination: ArchiveDestination) {
  const url = destinationUrl(destination.url);
  return JSON.stringify([
    url.origin,
    new URL(destination.url).pathname,
    destination.kind === 'archive'
      ? 'standalone'
      : ['kingdom', destination.integrationId, destination.resourceId],
  ]);
}
/**
 * The server's configuration: routing (organizations and their destinations) and the Kingdom pairing. Compose mounts it at the same
 * absolute path, so the CLI and the server read one file and the paths in it resolve for both.
 */
export const configDirectory = (home: string) => join(home, 'config');
export const destinationsFile = (home: string) => join(configDirectory(home), 'destinations.json');
export const kingdomDirectory = (home: string) => join(configDirectory(home), 'kingdom');

/** A destination as reported: never a token, and no credential file for Kingdom entries. */
export const describeDestination = (destination: ArchiveDestination) => ({
  configured: true as const,
  kind: destination.kind,
  organizationId: destination.organizationId,
  url: destination.url,
  ...(destination.kind === 'kingdom'
    ? { integrationId: destination.integrationId, resourceId: destination.resourceId }
    : destination.tokenFile
      ? { tokenFile: destination.tokenFile }
      : { tokenEnv: destination.tokenEnv }),
});
export type DescribedDestination = ReturnType<typeof describeDestination>;

function writeRouting(file: string, input: Routing) {
  const routing = routingSchema.parse(input);
  writeFileAtomic(file, `${JSON.stringify(routing, null, 2)}\n`, 0o600);
  return routing;
}

const sameRoute = (a: ArchiveDestination, organizationId: string, identity: string) =>
  a.organizationId === organizationId && destinationIdentity(a) === identity;

/** Adds or replaces an organization's destination; an organization not declared yet is added empty. */
export function connectDestination(file: string, input: unknown) {
  const destination = archiveDestinationSchema.parse(input);
  destination.url = destinationUrl(destination.url).href;
  const routing = readRouting(file);
  if (
    destination.organizationId !== PERSONAL &&
    !routing.organizations.some((o) => o.id === destination.organizationId)
  )
    routing.organizations.push({ id: destination.organizationId, projects: [] });
  const identity = destinationIdentity(destination);
  const index = routing.destinations.findIndex((item) =>
    sameRoute(item, destination.organizationId, identity),
  );
  if (index < 0) routing.destinations.push(destination);
  else routing.destinations[index] = destination;
  writeRouting(file, routing);
  return describeDestination(destination);
}

/** Stops publishing an organization to a destination (by `destinationIdentity`); receipts remain. */
export function removeDestination(
  file: string,
  route: { organizationId: string; identity: string },
) {
  const routing = readRouting(file);
  const kept = routing.destinations.filter(
    (item) => !sameRoute(item, route.organizationId, route.identity),
  );
  if (kept.length === routing.destinations.length) return false;
  writeRouting(file, { ...routing, destinations: kept });
  return true;
}

/**
 * Declares an organization and the projects it owns (replacing its list). A project another
 * organization owns is refused: move it by removing it there first.
 */
export function setOrganization(file: string, input: Organization) {
  const organization = organizationSchema.parse(input);
  const routing = readRouting(file);
  const others = routing.organizations.filter((o) => o.id !== organization.id);
  const taken = organization.projects.filter((p) => others.some((o) => o.projects.includes(p)));
  if (taken.length)
    throw new Error(`Projects already in another organization: ${taken.join(', ')}`);
  const index = routing.organizations.findIndex((o) => o.id === organization.id);
  const roster = organization.roster ?? routing.organizations[index]?.roster;
  const inherited = routing.organizations[index]?.kingdomProjects;
  const kingdomProjects =
    organization.kingdomProjects ??
    Object.fromEntries(
      Object.entries(inherited ?? {}).filter(([project]) =>
        organization.projects.includes(project),
      ),
    );
  // Setting the projects keeps the roster unless one is given.
  const next = {
    ...organization,
    ...(roster ? { roster } : {}),
    ...(Object.keys(kingdomProjects).length ? { kingdomProjects } : {}),
  };
  if (index < 0) routing.organizations.push(next);
  else routing.organizations[index] = next;
  return writeRouting(file, routing).organizations;
}

/** Removes an organization and its destinations; its projects then stay on this machine. */
export function removeOrganization(file: string, id: string) {
  const routing = readRouting(file);
  if (!routing.organizations.some((o) => o.id === id)) return false;
  writeRouting(file, {
    ...routing,
    organizations: routing.organizations.filter((o) => o.id !== id),
    destinations: routing.destinations.filter((d) => d.organizationId !== id),
  });
  return true;
}

/** The cleanup mode at an organization's destinations: its override, else the default. */
export const cleanupFor = (routing: Routing, organizationId: string) =>
  routing.cleanupFor[organizationId] ?? routing.cleanup;

/** Sets cleanup for every organization, or overrides it for one. */
export function setCleanup(file: string, mode: Routing['cleanup'], organizationId?: string) {
  const routing = readRouting(file);
  const next = organizationId
    ? { ...routing, cleanupFor: { ...routing.cleanupFor, [organizationId]: mode } }
    : { ...routing, cleanup: mode };
  const written = writeRouting(file, next);
  return { cleanup: written.cleanup, cleanupFor: written.cleanupFor };
}

/** Whether career, investor and coworker talk in a work part holds the part or is redacted. */
export function setPersonalSpans(file: string, personalSpans: Routing['personalSpans']) {
  return writeRouting(file, { ...readRouting(file), personalSpans }).personalSpans;
}

/** A scoped launch needs a live link and one paired library. Replacing the scope never enables other destinations. */
export function setPublish(file: string, publish: Routing['publish']) {
  const routing = readRouting(file);
  if (typeof publish !== 'string') {
    const scoped = { ...routing, publish };
    for (const projectId of publish.projectIds)
      if (destinationsFor(scoped, [publish.organizationId], projectId).length !== 1)
        throw new Error('Expected a linked project and a single configured Kingdom library');
  }
  return writeRouting(file, { ...routing, publish }).publish;
}
