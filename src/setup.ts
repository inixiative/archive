import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type AgentHostOptions,
  type AgentsConfig,
  defaultHistoryDirectory,
  defaultHome,
  readAgents,
  readPackageVersion,
  upsertCollector,
  writeAgents,
} from './agents';
import {
  connectDestination,
  type DescribedDestination,
  destinationsFile,
  destinationUrl,
  isLoopbackHost,
  kingdomDirectory,
  organizationIdSchema,
  PERSONAL,
  projectIdSchema,
  type Routing,
  readRouting,
  setOrganization,
  setPublish,
} from './config';
import { installArchiveDaemon } from './daemon';
import { isTranscriptSource, type TranscriptSource } from './import';
import { existingPairedCredential, pairingRequest, pairWithKingdom } from './kingdom';
import { ArchiveClient, type ArchiveLibrary, DEFAULT_URL } from './remote';

const DEFAULT_DETECT_SOURCES: readonly TranscriptSource[] = ['claude-code', 'codex'];

/** Actionable setup failure safe to display directly in CLI output without debug mode. */
export class SetupError extends Error {}

export interface PairingReview {
  reviewCode: string;
  review: string;
  expiresAt: string;
}

export interface CaptureConsentPrompt {
  message: string;
  projectId: string;
  projectRoot: string;
  ownerName: string;
}

export interface SetupArchiveInput {
  /** Kingdom API URL (HTTPS, or loopback HTTP for local testing). */
  kingdom: string;
  /** Local Archive data directory (defaults to ~/.local/share/archive). */
  home?: string;
  /** Routing destinations file (defaults to <home>/config/destinations.json). */
  config?: string;
  /** Local Archive server token file (defaults to <home>/server.token). */
  tokenFile?: string;
  /** Local Archive server URL (defaults to ARCHIVE_URL or http://127.0.0.1:4700). */
  url?: string;
  /** Installation name registered in Kingdom (defaults to "<hostname> Archive"). */
  name?: string;
  /** Kingdom organization slug or ID to request during pairing. */
  organization?: string;
  /** Local organization slug written to destinations.json (defaults to slugified owner). */
  organizationId?: string;
  /** Library UUIDs or names to request and disambiguate when pairing. */
  libraries?: string[];
  /** Local project ID for collector and organization routing (defaults to basename of projectRoot). */
  projectId?: string;
  /** Local project checkout directory (defaults to process.cwd()). */
  projectRoot?: string;
  /** Shared Kingdom project UUID for scoped publishing. */
  kingdomProjectId?: string;
  /** Transcript sources to configure collectors for (defaults to detected claude-code/codex). */
  sources?: TranscriptSource[];
  /** Kingdom Setup page session code to bind pairing directly in-page (disables auto browser open). */
  setupCode?: string;
  /** Open the Kingdom review URL in the default browser (defaults to true, or false when setupCode is set). */
  openBrowser?: boolean;
  /** Skip interactive owner confirmation and capture consent prompts. */
  yes?: boolean;
  /** Install launchd agents on macOS after updating agents.json (defaults to true). */
  installAgents?: boolean;
}

export interface SetupArchiveDeps {
  checkDocker?: () => Promise<boolean> | boolean;
  checkClaude?: () => Promise<boolean> | boolean;
  ensureUp?: (options: { home: string; tokenFile: string }) => Promise<unknown> | unknown;
  sourceId?: () => Promise<string>;
  openUrl?: (url: string) => Promise<boolean> | boolean;
  onReview?: (review: PairingReview) => void;
  onError?: (error: unknown) => void;
  confirmOwner?: (owner: { ownerName: string | null; owner: unknown }) => Promise<boolean>;
  confirmCapture?: (prompt: CaptureConsentPrompt) => Promise<boolean>;
  historyDirectory?: (source: TranscriptSource) => string;
  installAgents?: (config: AgentsConfig, options?: AgentHostOptions) => unknown | Promise<unknown>;
  platform?: NodeJS.Platform;
  socketOptions?: { pollMs?: number; retryBaseMs?: number; authTimeoutMs?: number };
}

export interface SetupArchiveResult {
  home: string;
  configFile: string;
  agentsFile: string;
  sourceId: string;
  startedLocalArchive: boolean;
  owner: string | null;
  organizationId: string;
  projectId: string;
  projectRoot: string;
  kingdomProjectId?: string;
  credentialFile: string;
  library: ArchiveLibrary;
  destination: DescribedDestination | null;
  published: boolean;
  publish: Routing['publish'];
  collectors: string[];
  routerEnabled: boolean;
  agentsInstalled: boolean;
  warnings: string[];
}

/** Formats the Kingdom pairing review prompt cleanly for terminal stderr. */
export function formatPairingReview(review: Pick<PairingReview, 'review' | 'reviewCode'>) {
  return `Open this link in your browser to approve this computer:\n  ${review.review}\nCode: ${review.reviewCode}`;
}

/** Best-effort open of an HTTPS (or loopback HTTP) review URL in the OS default browser; never throws. */
export function openBrowserUrl(
  url: string,
  options: { platform?: NodeJS.Platform; spawn?: typeof Bun.spawn; which?: typeof Bun.which } = {},
) {
  try {
    const parsed = new URL(url);
    if (
      parsed.username ||
      parsed.password ||
      (parsed.protocol !== 'https:' &&
        !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)))
    ) {
      return false;
    }
    const platform = options.platform ?? process.platform;
    const command = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : undefined;
    if (!command) return false;
    const resolved = (options.which ?? Bun.which)(command);
    if (!resolved) return false;
    const child = (options.spawn ?? Bun.spawn)([resolved, parsed.href], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Shared pairing callbacks for `archive pair` and `archive setup`. */
export function pairingCallbacks(
  options: {
    openBrowser?: boolean;
    yes?: boolean;
    onReview?: (review: PairingReview) => void;
    onError?: (error: unknown) => void;
    confirmOwner?: (owner: { ownerName: string | null; owner: unknown }) => Promise<boolean>;
    openUrl?: (url: string) => Promise<boolean> | boolean;
  } = {},
) {
  const openUrl = options.openUrl ?? openBrowserUrl;
  return {
    onReview: (review: PairingReview) => {
      if (options.onReview) options.onReview(review);
      else console.error(formatPairingReview(review));
      if (options.openBrowser !== false) {
        void Promise.resolve(openUrl(review.review)).catch(() => false);
      }
    },
    onError:
      options.onError ??
      ((error: unknown) =>
        console.error(`Still waiting: ${error instanceof Error ? error.message : String(error)}`)),
    confirmOwner: async (owner: { ownerName: string | null; owner: unknown }) => {
      if (options.yes) return true;
      if (options.confirmOwner) return options.confirmOwner(owner);
      const ownerLabel = owner.ownerName ?? 'this Kingdom account';
      if (!process.stdin.isTTY) {
        throw new SetupError(`Registered with ${ownerLabel}; rerun with --yes to accept it`);
      }
      const answer = prompt(`Kingdom registered this Archive with ${ownerLabel}. Accept? [y/N]`);
      return /^y(es)?$/i.test(answer?.trim() ?? '');
    },
  };
}

/** Reads the local Archive server token from disk, or returns undefined if missing. */
export function readArchiveToken(tokenFile: string) {
  return existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : undefined;
}

/** Creates the Archive home directory (0700) and generates a server token (0600) if absent. */
export function initLocalArchiveHome(home: string, tokenFile = join(home, 'server.token')) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!existsSync(tokenFile))
    writeFileSync(tokenFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(tokenFile, 0o600);
  return { initialized: true as const, home, tokenFile };
}

/** Runs docker compose for the bundled local Archive stack (`up`, `down`, or `pull`). */
export function runLocalArchiveCompose(
  command: 'up' | 'down' | 'pull',
  options: { home: string; tokenFile?: string },
) {
  const home = resolve(options.home);
  const tokenFile = options.tokenFile ? resolve(options.tokenFile) : join(home, 'server.token');
  if (command === 'up') initLocalArchiveHome(home, tokenFile);
  const compose = fileURLToPath(new URL('../compose.yaml', import.meta.url));
  const archiveVersion = process.env.ARCHIVE_VERSION ?? readPackageVersion();
  const composeCommand = {
    up: { args: ['up', '--detach', '--wait'], result: { running: DEFAULT_URL, home } },
    pull: { args: ['pull', 'archive'], result: { pulled: archiveVersion, home } },
    down: { args: ['down'], result: { stopped: true } },
  }[command];
  const run = Bun.spawnSync(
    ['docker', 'compose', '--project-name', 'archive', '--file', compose, ...composeCommand.args],
    {
      env: {
        ...process.env,
        ARCHIVE_DATA_DIR: home,
        ARCHIVE_VERSION: archiveVersion,
        // Compose requires the variable even to stop or pull; neither needs the real token.
        ARCHIVE_SERVER_TOKEN: readArchiveToken(tokenFile) ?? 'x'.repeat(32),
      },
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  if (!run.success) throw new SetupError(`docker compose ${command} failed`);
  return composeCommand.result;
}

function checkDockerAvailable() {
  try {
    const run = Bun.spawnSync(['docker', 'info'], {
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: 10_000,
    });
    return run.success;
  } catch {
    return false;
  }
}

function checkClaudeCliAvailable() {
  return Bun.which('claude') !== null;
}

function slugifyIdentifier(raw: string, maxLength = 64) {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/[.-]{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, maxLength)
    .replace(/[.-]+$/g, '');
}

function validateOrganizationId(value: string) {
  if (value === PERSONAL || !organizationIdSchema.safeParse(value).success) {
    throw new SetupError(
      `Invalid organizationId "${value}": expected lowercase letters, digits, dots, or hyphens (and not "${PERSONAL}").`,
    );
  }
  return value;
}

function deriveOrganizationId(input: {
  explicit?: string;
  owner: string | null;
  organization?: string;
  libraryName: string;
}) {
  if (input.explicit !== undefined) return validateOrganizationId(input.explicit);
  for (const candidate of [input.owner, input.organization, input.libraryName]) {
    if (!candidate) continue;
    const slug = slugifyIdentifier(candidate);
    if (slug && slug !== PERSONAL && organizationIdSchema.safeParse(slug).success) return slug;
  }
  return 'kingdom';
}

function formatLibraryList(libraries: readonly ArchiveLibrary[]) {
  return libraries.map((library) => `${library.name} (${library.resourceId})`).join(', ');
}

function selectArchiveLibrary(
  available: readonly ArchiveLibrary[],
  requested?: readonly string[],
): ArchiveLibrary {
  if (available.length === 0) {
    throw new SetupError(
      'No Archive library write grant (sessions.write) was approved during pairing. Re-run setup and approve access to an Archive library in Kingdom.',
    );
  }
  const selectors = (requested ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (selectors.length === 0) {
    if (available.length === 1 && available[0]) return available[0];
    throw new SetupError(
      `Multiple Archive libraries are available: ${formatLibraryList(available)}. Pass --library <id-or-name> to choose one.`,
    );
  }
  const matched = new Map<string, ArchiveLibrary>();
  const unmatched: string[] = [];
  for (const selector of selectors) {
    const exact = available.filter(
      (library) => library.resourceId === selector || library.name === selector,
    );
    const hits = exact.length
      ? exact
      : available.filter((library) => library.name.toLowerCase() === selector.toLowerCase());
    if (hits.length === 0) {
      unmatched.push(selector);
      continue;
    }
    for (const hit of hits) matched.set(`${hit.integrationId}:${hit.resourceId}`, hit);
  }
  if (unmatched.length > 0 || matched.size !== 1) {
    throw new SetupError(
      `Requested library (${selectors.join(', ')}) did not uniquely match an approved Archive library. Available: ${formatLibraryList(available)}.`,
    );
  }
  const [selected] = matched.values();
  if (!selected) {
    throw new SetupError(
      `Requested library (${selectors.join(', ')}) did not match an approved Archive library. Available: ${formatLibraryList(available)}.`,
    );
  }
  return selected;
}

function detectTranscriptSources(
  historyDirectory: (source: TranscriptSource) => string = defaultHistoryDirectory,
): TranscriptSource[] {
  const detected = DEFAULT_DETECT_SOURCES.filter((source) => existsSync(historyDirectory(source)));
  return detected.length > 0 ? [...detected] : ['claude-code'];
}

function collectorNameFor(projectId: string, source: TranscriptSource) {
  const suffix = `-${source}`;
  const base = slugifyIdentifier(projectId, 64 - suffix.length) || 'project';
  return `${base}${suffix}`;
}

function validateEndpointUrl(raw: string, label: string) {
  try {
    return destinationUrl(raw);
  } catch (error) {
    throw new SetupError(
      `Invalid ${label} URL "${raw}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateSetupInput(input: SetupArchiveInput, deps: SetupArchiveDeps) {
  if (!input.kingdom) throw new SetupError('setup requires a Kingdom API URL (--kingdom)');
  validateEndpointUrl(input.kingdom, 'Kingdom');

  const home = resolve(input.home ?? defaultHome());
  const configFile = input.config ? resolve(input.config) : destinationsFile(home);
  const tokenFile = input.tokenFile ? resolve(input.tokenFile) : join(home, 'server.token');
  const localUrl = input.url ?? process.env.ARCHIVE_URL ?? DEFAULT_URL;
  const parsedLocalUrl = validateEndpointUrl(localUrl, 'Archive server');
  const projectRoot = resolve(input.projectRoot ?? process.cwd());
  const projectId = (input.projectId ?? basename(projectRoot)).trim();
  if (!projectIdSchema.safeParse(projectId).success) {
    throw new SetupError(
      `Invalid projectId "${projectId}": must be a non-empty identifier other than "unrouted".`,
    );
  }
  if (input.kingdomProjectId !== undefined && !z.uuid().safeParse(input.kingdomProjectId).success) {
    throw new SetupError(`Invalid kingdomProjectId "${input.kingdomProjectId}": expected a UUID.`);
  }
  if (input.organizationId !== undefined) validateOrganizationId(input.organizationId);
  if (input.sources !== undefined) {
    if (input.sources.length === 0 || input.sources.some((source) => !isTranscriptSource(source))) {
      throw new SetupError('sources must contain one or more valid transcript sources');
    }
  }
  if (!input.yes && !deps.confirmOwner && !process.stdin.isTTY) {
    throw new SetupError(
      'Interactive confirmation requires a TTY; rerun with --yes in non-interactive environments.',
    );
  }
  return { home, configFile, tokenFile, localUrl, parsedLocalUrl, projectRoot, projectId };
}

async function ensureLocalSourceId(options: {
  home: string;
  tokenFile: string;
  localUrl: string;
  parsedLocalUrl: URL;
  deps: SetupArchiveDeps;
}) {
  const fetchSourceId = async () => {
    if (options.deps.sourceId) return options.deps.sourceId();
    const token = process.env.ARCHIVE_TOKEN ?? readArchiveToken(options.tokenFile);
    if (!token) throw new Error('Local Archive is not initialized');
    return new ArchiveClient({ url: options.localUrl, token }).sourceId();
  };
  try {
    return { sourceId: await fetchSourceId(), startedLocalArchive: false };
  } catch (error) {
    if (!options.deps.ensureUp && !isLoopbackHost(options.parsedLocalUrl.hostname)) throw error;
    const ensureUp = options.deps.ensureUp ?? ((args) => runLocalArchiveCompose('up', args));
    await ensureUp({ home: options.home, tokenFile: options.tokenFile });
    return { sourceId: await fetchSourceId(), startedLocalArchive: true };
  }
}

async function confirmCaptureConsent(options: {
  input: SetupArchiveInput;
  deps: SetupArchiveDeps;
  projectId: string;
  projectRoot: string;
  ownerName: string;
  warnings: string[];
}) {
  const message = `Send ${options.projectId} sessions from ${options.projectRoot} to ${options.ownerName}? Personal parts stay on this computer. Past sessions are not sent.`;
  if (options.input.yes) return true;
  if (options.deps.confirmCapture) {
    return options.deps.confirmCapture({
      message,
      projectId: options.projectId,
      projectRoot: options.projectRoot,
      ownerName: options.ownerName,
    });
  }
  if (process.stdin.isTTY) {
    const answer = prompt(`${message} [y/N]`);
    return /^y(es)?$/i.test(answer?.trim() ?? '');
  }
  options.warnings.push(
    'Capture consent was not confirmed in non-interactive mode; routing and publishing were left unchanged. Rerun with --yes to enable capture.',
  );
  return false;
}

function wireRoutingConfig(options: {
  configFile: string;
  organizationId: string;
  projectId: string;
  kingdomProjectId?: string;
  kingdomUrl: string;
  credentialFile: string;
  library: ArchiveLibrary;
  warnings: string[];
}) {
  const existingOrganization = readRouting(options.configFile).organizations.find(
    (organization) => organization.id === options.organizationId,
  );
  const projects = [...new Set([...(existingOrganization?.projects ?? []), options.projectId])];
  const nextKingdomProjects = {
    ...(existingOrganization?.kingdomProjects ?? {}),
    ...(options.kingdomProjectId ? { [options.projectId]: options.kingdomProjectId } : {}),
  };
  setOrganization(options.configFile, {
    id: options.organizationId,
    projects,
    ...(Object.keys(nextKingdomProjects).length ? { kingdomProjects: nextKingdomProjects } : {}),
  });
  const destination = connectDestination(options.configFile, {
    kind: 'kingdom',
    organizationId: options.organizationId,
    url: options.kingdomUrl,
    credentialFile: options.credentialFile,
    integrationId: options.library.integrationId,
    resourceId: options.library.resourceId,
  });

  const currentPublish = readRouting(options.configFile).publish;
  if (currentPublish === 'on') {
    return { destination, publish: currentPublish, published: true };
  }
  if (typeof currentPublish === 'object') {
    const sameScope =
      currentPublish.organizationId === options.organizationId &&
      currentPublish.integrationId === options.library.integrationId &&
      currentPublish.resourceId === options.library.resourceId;
    if (!sameScope) {
      options.warnings.push(
        `Publishing is currently scoped to organization "${currentPublish.organizationId}"; leaving publish unchanged. Run \`archive publish on\` for multi-organization publishing.`,
      );
      return { destination, publish: currentPublish, published: false };
    }
    if (!options.kingdomProjectId) {
      options.warnings.push(
        'Publishing was left unchanged because no --kingdom-project-id was provided. Pass --kingdom-project-id <uuid> to scope publishing to this project.',
      );
      return { destination, publish: currentPublish, published: false };
    }
    const linkedProjectIds = new Set(Object.values(nextKingdomProjects));
    const retainedProjectIds = currentPublish.projectIds.filter((id) => linkedProjectIds.has(id));
    const publish = setPublish(options.configFile, {
      organizationId: options.organizationId,
      integrationId: options.library.integrationId,
      resourceId: options.library.resourceId,
      projectIds: [...new Set([...retainedProjectIds, options.kingdomProjectId])],
    });
    return { destination, publish, published: true };
  }
  if (!options.kingdomProjectId) {
    options.warnings.push(
      'Publishing was left unchanged because no --kingdom-project-id was provided. Pass --kingdom-project-id <uuid> to scope publishing to this project.',
    );
    return { destination, publish: currentPublish, published: false };
  }
  const publish = setPublish(options.configFile, {
    organizationId: options.organizationId,
    integrationId: options.library.integrationId,
    resourceId: options.library.resourceId,
    projectIds: [options.kingdomProjectId],
  });
  return { destination, publish, published: true };
}

async function wireProjectAgents(options: {
  home: string;
  agentsFile: string;
  projectId: string;
  projectRoot: string;
  localUrl: string;
  explicitUrl?: string;
  sources?: TranscriptSource[];
  install: boolean;
  deps: SetupArchiveDeps;
}) {
  const historyDirectory = options.deps.historyDirectory ?? defaultHistoryDirectory;
  const sources =
    options.sources && options.sources.length > 0
      ? [...new Set(options.sources)]
      : detectTranscriptSources(historyDirectory);

  let agents = readAgents(options.agentsFile);
  const collectorNames: string[] = [];
  for (const source of sources) {
    const collectorName = collectorNameFor(options.projectId, source);
    collectorNames.push(collectorName);
    const existing = agents?.collectors.find((collector) => collector.name === collectorName);
    const { catchAll: _, ...rest } = existing ?? {};
    const projectRoots = [...new Set([...(existing?.projectRoots ?? []), options.projectRoot])];
    agents = upsertCollector(agents, {
      ...rest,
      name: collectorName,
      source,
      directory: resolve(existing?.directory ?? historyDirectory(source)),
      projectId: options.projectId,
      projectRoots,
      worktrees: true,
    });
  }
  const nonDefaultServer =
    options.explicitUrl &&
    destinationUrl(options.explicitUrl).href !== destinationUrl(DEFAULT_URL).href
      ? { url: options.localUrl }
      : undefined;
  const nextAgents: AgentsConfig = {
    ...(agents ?? { collectors: [] }),
    ...(nonDefaultServer ? { server: nonDefaultServer } : {}),
    router: agents?.router ?? {},
    updater: agents?.updater ?? {},
  };
  const savedAgents = writeAgents(options.agentsFile, nextAgents);

  const platform = options.deps.platform ?? process.platform;
  const agentsInstalled = options.install && (platform === 'darwin' || platform === 'linux');
  if (agentsInstalled) {
    if (options.deps.installAgents) {
      await options.deps.installAgents(savedAgents, { home: options.home });
    } else {
      await installArchiveDaemon(savedAgents, { home: options.home });
    }
  }
  return { collectors: collectorNames, routerEnabled: true, agentsInstalled };
}

/**
 * One-command Archive setup: runs preflight checks, ensures the local Archive is up, pairs with
 * Kingdom, requests explicit capture consent, wires organization/destination/scoped publishing,
 * configures collectors and router, and installs background daemon units on macOS and Linux.
 */
export async function setupArchive(
  input: SetupArchiveInput,
  deps: SetupArchiveDeps = {},
): Promise<SetupArchiveResult> {
  const { home, configFile, tokenFile, localUrl, parsedLocalUrl, projectRoot, projectId } =
    validateSetupInput(input, deps);
  const warnings: string[] = [];

  if (!(await (deps.checkDocker ?? checkDockerAvailable)())) {
    throw new SetupError('Docker is not running. Start Docker Desktop and try again.');
  }
  if (!(await (deps.checkClaude ?? checkClaudeCliAvailable)())) {
    warnings.push(
      'Claude CLI was not found on PATH. The Archive router uses your personal Claude login to classify work vs personal session parts; install Claude Code and sign in so routing can run.',
    );
  }

  const { sourceId, startedLocalArchive } = await ensureLocalSourceId({
    home,
    tokenFile,
    localUrl,
    parsedLocalUrl,
    deps,
  });

  const targetOrganizationId =
    input.organizationId ??
    (input.organization ? slugifyIdentifier(input.organization) || undefined : undefined);
  const scopedDestinations =
    targetOrganizationId && targetOrganizationId !== PERSONAL
      ? readRouting(configFile).destinations.filter(
          (destination) => destination.organizationId === targetOrganizationId,
        )
      : [];
  const archiveKingdomDir = kingdomDirectory(home);
  const existingPaired = input.libraries?.length
    ? await existingPairedCredential(archiveKingdomDir, input.kingdom, input.libraries)
    : null;
  const paired =
    existingPaired ??
    (await pairWithKingdom({
      kingdom: input.kingdom,
      name: input.name ?? `${hostname()} Archive`,
      sourceId,
      directory: archiveKingdomDir,
      request: pairingRequest({
        kingdom: input.kingdom,
        organization: input.organization,
        libraries: input.libraries,
        destinations: scopedDestinations,
      }),
      ...(input.setupCode ? { setupCode: input.setupCode } : {}),
      ...pairingCallbacks({
        openBrowser: input.openBrowser ?? !input.setupCode,
        yes: input.yes,
        onReview: deps.onReview,
        onError: deps.onError,
        confirmOwner: deps.confirmOwner,
        openUrl: deps.openUrl,
      }),
      socketOptions: deps.socketOptions,
    }));

  const library = selectArchiveLibrary(paired.libraries, input.libraries);
  const localOrganizationId = deriveOrganizationId({
    explicit: input.organizationId,
    owner: paired.owner,
    organization: input.organization,
    libraryName: library.name,
  });
  const agentsFile = join(home, 'agents.json');
  const ownerName = paired.owner ?? input.organization ?? library.name;
  const captureConfirmed = await confirmCaptureConsent({
    input,
    deps,
    projectId,
    projectRoot,
    ownerName,
    warnings,
  });

  if (!captureConfirmed) {
    return {
      home,
      configFile,
      agentsFile,
      sourceId,
      startedLocalArchive,
      owner: paired.owner,
      organizationId: localOrganizationId,
      projectId,
      projectRoot,
      ...(input.kingdomProjectId ? { kingdomProjectId: input.kingdomProjectId } : {}),
      credentialFile: paired.credentialFile,
      library,
      destination: null,
      published: false,
      publish: readRouting(configFile).publish,
      collectors: [],
      routerEnabled: Boolean(readAgents(agentsFile)?.router),
      agentsInstalled: false,
      warnings,
    };
  }

  const { destination, publish, published } = wireRoutingConfig({
    configFile,
    organizationId: localOrganizationId,
    projectId,
    kingdomProjectId: input.kingdomProjectId,
    kingdomUrl: input.kingdom,
    credentialFile: paired.credentialFile,
    library,
    warnings,
  });
  const { collectors, routerEnabled, agentsInstalled } = await wireProjectAgents({
    home,
    agentsFile,
    projectId,
    projectRoot,
    localUrl,
    explicitUrl: input.url,
    sources: input.sources,
    install: input.installAgents !== false,
    deps,
  });

  return {
    home,
    configFile,
    agentsFile,
    sourceId,
    startedLocalArchive,
    owner: paired.owner,
    organizationId: localOrganizationId,
    projectId,
    projectRoot,
    ...(input.kingdomProjectId ? { kingdomProjectId: input.kingdomProjectId } : {}),
    credentialFile: paired.credentialFile,
    library,
    destination,
    published,
    publish,
    collectors,
    routerEnabled,
    agentsInstalled,
    warnings,
  };
}
