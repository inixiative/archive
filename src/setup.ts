import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type AgentsConfig,
  defaultHistoryDirectory,
  defaultHome,
  installAgents,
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
  PERSONAL,
  type Routing,
  readRouting,
  setOrganization,
  setPublish,
} from './config';
import { isTranscriptSource, type TranscriptSource } from './import';
import { UNROUTED } from './index';
import { pairingRequest, pairWithKingdom } from './kingdom';
import { ArchiveClient, type ArchiveLibrary, DEFAULT_URL } from './remote';

const ORGANIZATION_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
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
  /** Library UUIDs or names to request and disambiguate when multiple grants exist. */
  libraries?: string[];
  /** Local project ID for collector and organization routing (defaults to basename of projectRoot). */
  projectId?: string;
  /** Local project checkout directory (defaults to process.cwd()). */
  projectRoot?: string;
  /** Shared Kingdom project UUID for scoped publishing. */
  kingdomProjectId?: string;
  /** Transcript sources to configure collectors for (defaults to detected claude-code/codex). */
  sources?: TranscriptSource[];
  /** Open the Kingdom review URL in the default browser (defaults to true). */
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
  detectSources?: () => TranscriptSource[];
  historyDirectory?: (source: TranscriptSource) => string;
  installAgents?: typeof installAgents;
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
  destination: DescribedDestination;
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

/** Best-effort open of an HTTP(S) review URL in the OS default browser; never throws. */
export function openBrowserUrl(
  url: string,
  options: { platform?: NodeJS.Platform; spawn?: typeof Bun.spawn; which?: typeof Bun.which } = {},
) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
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

/** Starts the local Docker Archive stack (initializing home and server token if needed). */
export function ensureLocalArchiveUp(options: { home: string; tokenFile?: string }) {
  return runLocalArchiveCompose('up', options);
}

/** Returns true when Docker daemon responds to `docker info`. */
export function checkDockerAvailable() {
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

/** Returns true when the Claude CLI is available on PATH. */
export function checkClaudeCliAvailable() {
  return Bun.which('claude') !== null;
}

/** Converts an arbitrary display string into an identifier matching Archive's slug grammar. */
export function slugifyIdentifier(raw: string, maxLength = 64) {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/[.-]{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, maxLength)
    .replace(/[.-]+$/g, '');
}

function deriveOrganizationId(input: {
  explicit?: string;
  owner: string | null;
  organization?: string;
  libraryName: string;
}) {
  if (input.explicit !== undefined) {
    if (
      input.explicit === PERSONAL ||
      input.explicit.length > 64 ||
      !ORGANIZATION_ID_PATTERN.test(input.explicit)
    ) {
      throw new SetupError(
        `Invalid organizationId "${input.explicit}": expected lowercase letters, digits, dots, or hyphens (and not "${PERSONAL}").`,
      );
    }
    return input.explicit;
  }
  for (const candidate of [input.owner, input.organization, input.libraryName]) {
    if (!candidate) continue;
    const slug = slugifyIdentifier(candidate);
    if (slug && slug !== PERSONAL) return slug;
  }
  return 'kingdom';
}

/** Selects the target hosted Archive library from the grants approved during pairing. */
export function selectArchiveLibrary(
  available: readonly ArchiveLibrary[],
  requested?: readonly string[],
): ArchiveLibrary {
  if (available.length === 0) {
    throw new SetupError(
      'No Archive library write grant (sessions.write) was approved during pairing. Re-run setup and approve access to an Archive library in Kingdom.',
    );
  }
  if (available.length === 1 && available[0]) return available[0];
  const selector = requested?.[0]?.trim();
  if (selector) {
    const exact = available.filter(
      (library) => library.resourceId === selector || library.name === selector,
    );
    if (exact.length === 1 && exact[0]) return exact[0];
    const caseInsensitive = available.filter(
      (library) => library.name.toLowerCase() === selector.toLowerCase(),
    );
    if (caseInsensitive.length === 1 && caseInsensitive[0]) return caseInsensitive[0];
  }
  const list = available.map((library) => `${library.name} (${library.resourceId})`).join(', ');
  throw new SetupError(
    `Multiple Archive libraries are available: ${list}. Pass --library <id-or-name> to choose one.`,
  );
}

/** Detects installed transcript history directories among Claude Code and Codex, defaulting to Claude Code. */
export function detectTranscriptSources(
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

/**
 * One-command Archive setup: runs preflight checks, ensures the local Archive is up, pairs with
 * Kingdom, requests explicit capture consent, wires organization/destination/scoped publishing,
 * configures collectors and router, and installs agents on macOS.
 */
export async function setupArchive(
  input: SetupArchiveInput,
  deps: SetupArchiveDeps = {},
): Promise<SetupArchiveResult> {
  if (!input.kingdom) throw new SetupError('setup requires a Kingdom API URL (--kingdom)');
  destinationUrl(input.kingdom);

  const home = resolve(input.home ?? defaultHome());
  const configFile = input.config ? resolve(input.config) : destinationsFile(home);
  const tokenFile = input.tokenFile ? resolve(input.tokenFile) : join(home, 'server.token');
  const localUrl = input.url ?? process.env.ARCHIVE_URL ?? DEFAULT_URL;
  const projectRoot = resolve(input.projectRoot ?? process.cwd());
  const projectId = (input.projectId ?? basename(projectRoot)).trim();
  if (!projectId || projectId.length > 256 || projectId === UNROUTED) {
    throw new SetupError(
      `Invalid projectId "${projectId}": must be a non-empty identifier other than "${UNROUTED}".`,
    );
  }
  if (input.kingdomProjectId !== undefined && !z.uuid().safeParse(input.kingdomProjectId).success) {
    throw new SetupError(`Invalid kingdomProjectId "${input.kingdomProjectId}": expected a UUID.`);
  }
  if (input.organizationId !== undefined) {
    deriveOrganizationId({ explicit: input.organizationId, owner: null, libraryName: '' });
  }
  if (input.sources !== undefined) {
    if (input.sources.length === 0 || input.sources.some((source) => !isTranscriptSource(source))) {
      throw new SetupError('sources must contain one or more valid transcript sources');
    }
  }

  const warnings: string[] = [];

  // 1. Preflight checks
  const checkDocker = deps.checkDocker ?? checkDockerAvailable;
  if (!(await checkDocker())) {
    throw new SetupError('Docker is not running. Start Docker Desktop and try again.');
  }
  const checkClaude = deps.checkClaude ?? checkClaudeCliAvailable;
  if (!(await checkClaude())) {
    warnings.push(
      'Claude CLI was not found on PATH. The Archive router uses your personal Claude login to classify work vs personal session parts; install Claude Code and sign in so routing can run.',
    );
  }

  // 2. Ensure local Archive is running and read its sourceId
  const fetchSourceId = async () => {
    if (deps.sourceId) return deps.sourceId();
    const token = process.env.ARCHIVE_TOKEN ?? readArchiveToken(tokenFile);
    if (!token) throw new Error('Local Archive is not initialized');
    return new ArchiveClient({ url: localUrl, token }).sourceId();
  };

  let startedLocalArchive = false;
  let sourceId: string;
  try {
    sourceId = await fetchSourceId();
  } catch (error) {
    if (!deps.ensureUp && !isLoopbackHost(new URL(localUrl).hostname)) throw error;
    await (deps.ensureUp ?? ensureLocalArchiveUp)({ home, tokenFile });
    startedLocalArchive = true;
    sourceId = await fetchSourceId();
  }

  // 3. Pair with Kingdom
  const openUrl = deps.openUrl ?? openBrowserUrl;
  const currentDestinations = readRouting(configFile).destinations;
  const request = pairingRequest({
    kingdom: input.kingdom,
    organization: input.organization,
    libraries: input.libraries,
    destinations: currentDestinations,
  });
  const paired = await pairWithKingdom({
    kingdom: input.kingdom,
    name: input.name ?? `${hostname()} Archive`,
    sourceId,
    directory: kingdomDirectory(home),
    request,
    onReview: (review) => {
      if (deps.onReview) deps.onReview(review);
      else console.error(formatPairingReview(review));
      if (input.openBrowser !== false) {
        void Promise.resolve(openUrl(review.review)).catch(() => false);
      }
    },
    onError:
      deps.onError ??
      ((error) =>
        console.error(`Still waiting: ${error instanceof Error ? error.message : String(error)}`)),
    confirmOwner: async (owner) => {
      if (input.yes) return true;
      if (deps.confirmOwner) return deps.confirmOwner(owner);
      const ownerLabel = owner.ownerName ?? 'this Kingdom account';
      if (!process.stdin.isTTY) {
        throw new SetupError(`Registered with ${ownerLabel}; rerun with --yes to accept it`);
      }
      const answer = prompt(`Kingdom registered this Archive with ${ownerLabel}. Accept? [y/N]`);
      return /^y(es)?$/i.test(answer?.trim() ?? '');
    },
    socketOptions: deps.socketOptions,
  });

  // 4. Select target hosted library
  const library = selectArchiveLibrary(paired.libraries, input.libraries);
  const localOrganizationId = deriveOrganizationId({
    explicit: input.organizationId,
    owner: paired.owner,
    organization: input.organization,
    libraryName: library.name,
  });

  // 5. Explicit capture consent (R-2026-12-11-02) before wiring publishing
  const ownerName = paired.owner ?? input.organization ?? library.name;
  const consentMessage = `Send ${projectId} sessions from ${projectRoot} to ${ownerName}? Personal parts stay on this computer. Past sessions are not sent.`;
  let captureConfirmed = false;
  if (input.yes) {
    captureConfirmed = true;
  } else if (deps.confirmCapture) {
    captureConfirmed = await deps.confirmCapture({
      message: consentMessage,
      projectId,
      projectRoot,
      ownerName,
    });
  } else if (process.stdin.isTTY) {
    const answer = prompt(`${consentMessage} [y/N]`);
    captureConfirmed = /^y(es)?$/i.test(answer?.trim() ?? '');
  } else {
    warnings.push(
      'Capture consent was not confirmed in non-interactive mode; publishing was left unchanged. Rerun with --yes to enable publishing.',
    );
  }

  // 6. Wire routing config (organization, destination, and optional scoped publish)
  const existingOrg = readRouting(configFile).organizations.find(
    (org) => org.id === localOrganizationId,
  );
  const projects = [...new Set([...(existingOrg?.projects ?? []), projectId])];
  const kingdomProjects = {
    ...(existingOrg?.kingdomProjects ?? {}),
    ...(input.kingdomProjectId ? { [projectId]: input.kingdomProjectId } : {}),
  };
  setOrganization(configFile, {
    id: localOrganizationId,
    projects,
    ...(Object.keys(kingdomProjects).length ? { kingdomProjects } : {}),
  });
  const destination = connectDestination(configFile, {
    kind: 'kingdom',
    organizationId: localOrganizationId,
    url: input.kingdom,
    credentialFile: paired.credentialFile,
    integrationId: library.integrationId,
    resourceId: library.resourceId,
  });

  let publish = readRouting(configFile).publish;
  let published = false;
  if (captureConfirmed) {
    if (input.kingdomProjectId) {
      const existingForSameScope =
        typeof publish === 'object' &&
        publish.organizationId === localOrganizationId &&
        publish.integrationId === library.integrationId &&
        publish.resourceId === library.resourceId
          ? publish.projectIds
          : [];
      publish = setPublish(configFile, {
        organizationId: localOrganizationId,
        integrationId: library.integrationId,
        resourceId: library.resourceId,
        projectIds: [...new Set([...existingForSameScope, input.kingdomProjectId])],
      });
      published = true;
    } else {
      warnings.push(
        'Publishing was left unchanged because no --kingdom-project-id was provided. Pass --kingdom-project-id <uuid> to scope publishing to this project.',
      );
    }
  }

  // 7. Wire collectors & router in agents.json
  const agentsFile = join(home, 'agents.json');
  const historyDirectory = deps.historyDirectory ?? defaultHistoryDirectory;
  const sources =
    input.sources && input.sources.length > 0
      ? [...new Set(input.sources)]
      : deps.detectSources
        ? [...new Set(deps.detectSources())]
        : detectTranscriptSources(historyDirectory);

  let agents = readAgents(agentsFile);
  const collectorNames: string[] = [];
  for (const source of sources) {
    const collectorName = collectorNameFor(projectId, source);
    collectorNames.push(collectorName);
    const existing = agents?.collectors.find((collector) => collector.name === collectorName);
    const { catchAll: _, ...rest } = existing ?? {};
    const projectRoots = [...new Set([...(existing?.projectRoots ?? []), projectRoot])];
    agents = upsertCollector(agents, {
      ...rest,
      name: collectorName,
      source,
      directory: resolve(existing?.directory ?? historyDirectory(source)),
      projectId,
      projectRoots,
      worktrees: true,
    });
  }
  const nextAgents: AgentsConfig = {
    ...(agents ?? { collectors: [] }),
    router: agents?.router ?? {},
  };
  const savedAgents = writeAgents(agentsFile, nextAgents);

  const platform = deps.platform ?? process.platform;
  const shouldInstallAgents = input.installAgents !== false && platform === 'darwin';
  if (shouldInstallAgents) {
    (deps.installAgents ?? installAgents)(savedAgents, { home });
  }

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
    collectors: collectorNames,
    routerEnabled: true,
    agentsInstalled: shouldInstallAgents,
    warnings,
  };
}
