import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import {
  type AgentRunner,
  packageCliPath,
  readAgents,
  readPackageVersion,
  spawnRunner,
} from './agents';
import { isLoopbackHost, isProcessAlive, writeFileAtomic } from './config';
import { DEFAULT_URL } from './remote';

const PACKAGE_NAME = '@inixiative/archive';
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
const IMAGE_PREFIX = 'ghcr.io/inixiative/archive:';
const SEMVER = /^\d+\.\d+\.\d+$/;
const SUBPROCESS_TIMEOUT_MS = 5 * 60_000;
const INSPECT_TIMEOUT_MS = 15_000;

export interface UpdateResult {
  version: string;
  latest: string;
  updated: boolean;
  reason?: 'up-to-date' | 'previously-failed' | 'dry-run' | 'locked';
}

export interface UpdateOptions {
  home: string;
  dryRun?: boolean;
  run?: AgentRunner;
  execPath?: string;
  cliPath?: string;
  bunInstallDir?: string;
  readCurrentVersion?: () => string;
  fetch?: typeof fetch;
}

interface LocalComposeServer {
  probed: boolean;
  present: boolean;
  running: boolean;
  healthy: boolean;
  version?: string;
}

const failedUpdateFile = (home: string) => join(home, 'update.failed');

function readFailedUpdate(home: string): string | undefined {
  const file = failedUpdateFile(home);
  if (!existsSync(file)) return undefined;
  const value = readFileSync(file, 'utf8').trim();
  return SEMVER.test(value) ? value : undefined;
}

function writeFailedUpdate(home: string, version: string) {
  writeFileAtomic(failedUpdateFile(home), `${version}\n`, 0o600);
}

function clearFailedUpdate(home: string) {
  rmSync(failedUpdateFile(home), { force: true });
}

/** True only when `cliPath` lives inside Bun's global install tree, never a checkout or dependency copy. */
function isGlobalBunInstall(
  cliPath = packageCliPath(),
  bunInstallDir = process.env.BUN_INSTALL ?? join(homedir(), '.bun'),
) {
  const root = `${resolve(bunInstallDir, 'install/global/node_modules', PACKAGE_NAME)}${sep}`;
  return resolve(cliPath).startsWith(root);
}

async function fetchLatestVersion(fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(REGISTRY_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`npm registry returned ${response.status}`);
  const body = (await response.json()) as { version?: unknown };
  if (typeof body.version !== 'string')
    throw new Error('npm registry returned an invalid Archive version');
  return body.version;
}

function parseComposeRows(stdout: string): Record<string, unknown>[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  }
  return trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function inspectLocalComposeServer(
  run: AgentRunner,
  composeFile: string,
  home: string,
  version: string,
): LocalComposeServer {
  const env = {
    ARCHIVE_DATA_DIR: home,
    ARCHIVE_VERSION: version,
    ARCHIVE_SERVER_TOKEN: 'x'.repeat(32),
  };
  let ps: ReturnType<AgentRunner>;
  try {
    ps = run(
      [
        'docker',
        'compose',
        '--project-name',
        'archive',
        '--file',
        composeFile,
        'ps',
        '--all',
        '--format',
        'json',
        'archive',
      ],
      { env, timeoutMs: INSPECT_TIMEOUT_MS },
    );
  } catch {
    return { probed: false, present: false, running: false, healthy: false };
  }
  if (ps.code !== 0) return { probed: false, present: false, running: false, healthy: false };
  try {
    const row = parseComposeRows(ps.stdout)[0];
    if (!row) return { probed: true, present: false, running: false, healthy: false };
    const state = String(row.State ?? '').toLowerCase();
    const health = String(row.Health ?? '').toLowerCase();
    const image = String(row.Image ?? '');
    const imageVersion = image.startsWith(IMAGE_PREFIX)
      ? image.slice(IMAGE_PREFIX.length)
      : undefined;
    const running = state === 'running';
    return {
      probed: true,
      present: true,
      running,
      healthy: running && (health === 'healthy' || health === ''),
      ...(imageVersion && SEMVER.test(imageVersion) ? { version: imageVersion } : {}),
    };
  } catch {
    return { probed: false, present: false, running: false, healthy: false };
  }
}

function readAppliedMigrationCount(
  run: AgentRunner,
  composeFile: string,
  home: string,
  version: string,
): number | undefined {
  const env = {
    ARCHIVE_DATA_DIR: home,
    ARCHIVE_VERSION: version,
    ARCHIVE_SERVER_TOKEN: 'x'.repeat(32),
  };
  const query = run(
    [
      'docker',
      'compose',
      '--project-name',
      'archive',
      '--file',
      composeFile,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'archive',
      '-d',
      'archive',
      '-Atc',
      'SELECT count(*) FROM _prisma_migrations',
    ],
    { env, timeoutMs: INSPECT_TIMEOUT_MS },
  );
  if (query.code !== 0) return undefined;
  const count = Number(query.stdout.trim());
  return Number.isInteger(count) && count >= 0 ? count : undefined;
}

/**
 * Exclusive PID+token lockfile. Reclaiming a dead lock renames it aside first so two concurrent
 * reclaimers cannot delete each other's fresh lock, and release verifies the token matches ours.
 */
function acquireUpdateLock(home: string): (() => void) | null {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, 'update.lock');
  const token = `${process.pid}:${Bun.randomUUIDv7()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        writeFileSync(fd, `${token}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (existsSync(file) && readFileSync(file, 'utf8').trim() === token)
            rmSync(file, { force: true });
        } catch {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let existing = '';
      try {
        existing = readFileSync(file, 'utf8').trim();
      } catch {
        continue;
      }
      const pid = Number(existing.split(':')[0]);
      if (isProcessAlive(pid)) return null;
      const stale = `${file}.stale.${Bun.randomUUIDv7()}`;
      try {
        renameSync(file, stale);
        rmSync(stale, { force: true });
      } catch {
        // Another reclaimer moved or removed it first; retry exclusive create once.
      }
    }
  }
  return null;
}

/**
 * Sleeps up to `seconds` in 1-second steps so SIGTERM exits promptly. When `startedVersion` is
 * given for a global Bun install, returns `{ versionChanged: true }` as soon as the package version
 * on disk changes so the watcher exits cleanly and launchd/systemd restarts it on the new code.
 */
export async function waitWatchInterval(
  seconds: number,
  isStopped: () => boolean,
  options: {
    startedVersion?: string;
    cliPath?: string;
    bunInstallDir?: string;
    readCurrentVersion?: () => string;
    sleep?: (ms: number) => Promise<unknown>;
  } = {},
): Promise<{ versionChanged: boolean }> {
  const watchVersion =
    options.startedVersion && isGlobalBunInstall(options.cliPath, options.bunInstallDir)
      ? options.startedVersion
      : undefined;
  const readCurrentVersion = options.readCurrentVersion ?? readPackageVersion;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let i = 0; i < seconds && !isStopped(); i++) {
    if (watchVersion) {
      try {
        if (readCurrentVersion() !== watchVersion) return { versionChanged: true };
      } catch {
        // Brief window while bun swaps package.json on disk; check again next second.
      }
    }
    await sleep(1000);
  }
  return { versionChanged: false };
}

export interface UpgradeLocalComposeOptions {
  readonly home: string;
  readonly targetVersion: string;
  readonly currentVersion: string;
  readonly cliPath?: string;
  readonly execPath?: string;
  readonly run?: AgentRunner;
}

/**
 * Brings the local Docker Compose Archive server up to `targetVersion`, preserving all
 * migration-guarded rollback protections (never rolls back across a forward DB migration or
 * kills a still-starting container). No-op when the configured server is non-loopback or not present.
 */
export async function upgradeLocalComposeServer(
  options: UpgradeLocalComposeOptions,
): Promise<{ updated: boolean; priorVersion?: string }> {
  const home = resolve(options.home);
  const run = options.run ?? spawnRunner;
  const execPath = options.execPath ?? process.execPath;
  const cliPath = options.cliPath ?? packageCliPath();
  const agents = readAgents(join(home, 'agents.json'));
  const serverUrl = agents?.server?.url ?? DEFAULT_URL;
  const composeFile = join(dirname(dirname(cliPath)), 'compose.yaml');
  if (!isLoopbackHost(new URL(serverUrl).hostname)) return { updated: false };

  const preServer = inspectLocalComposeServer(run, composeFile, home, options.currentVersion);
  const priorServerVersion =
    preServer.present &&
    preServer.version &&
    Bun.semver.order(options.targetVersion, preServer.version) > 0
      ? preServer.version
      : undefined;
  if (preServer.present && !preServer.healthy) {
    throw new Error(
      `Local Archive container is not healthy (${preServer.version ?? 'unknown'}); skipping update`,
    );
  }
  if (!priorServerVersion) return { updated: false };

  const release = acquireUpdateLock(home);
  if (!release) {
    throw new Error('Archive update lock is held by another process');
  }
  try {
    const archive = (args: string[], env?: Record<string, string>) =>
      run([execPath, cliPath, ...args, '--home', home], { env, timeoutMs: SUBPROCESS_TIMEOUT_MS });
    const migrationsBefore = readAppliedMigrationCount(
      run,
      composeFile,
      home,
      options.currentVersion,
    );

    const pull = archive(['pull'], { ARCHIVE_VERSION: options.targetVersion });
    if (pull.code) {
      throw new Error(
        `Pulling Archive image ${options.targetVersion} failed${pull.stderr.trim() ? `: ${pull.stderr.trim()}` : ''}`,
      );
    }
    const up = archive(['up'], { ARCHIVE_VERSION: options.targetVersion });
    const postServer = inspectLocalComposeServer(run, composeFile, home, options.targetVersion);
    if (
      up.code !== 0 ||
      !postServer.probed ||
      !postServer.healthy ||
      postServer.version !== options.targetVersion
    ) {
      const detail =
        up.code !== 0
          ? up.stderr.trim() || `exit ${up.code}`
          : !postServer.probed
            ? 'could not inspect container status'
            : postServer.healthy
              ? `running image ${postServer.version ?? 'unknown'} instead of ${options.targetVersion}`
              : 'container did not become healthy';
      if (!postServer.probed || postServer.running) {
        throw new Error(
          `Archive ${options.targetVersion} did not become healthy (${detail}); leaving container untouched`,
        );
      }
      const migrationsAfter = readAppliedMigrationCount(
        run,
        composeFile,
        home,
        options.targetVersion,
      );
      if (
        migrationsBefore === undefined ||
        migrationsAfter === undefined ||
        migrationsAfter !== migrationsBefore
      ) {
        throw new Error(
          `Archive ${options.targetVersion} did not come up healthy (${detail}) and database migration state could not be confirmed unchanged; not rolling back to ${priorServerVersion}`,
        );
      }
      const restored =
        archive(['up'], { ARCHIVE_VERSION: priorServerVersion }).code === 0 &&
        inspectLocalComposeServer(run, composeFile, home, priorServerVersion).healthy;
      if (restored) writeFailedUpdate(home, options.targetVersion);
      throw new Error(
        `Archive ${options.targetVersion} did not come up healthy (${detail})${restored ? `; restored ${priorServerVersion}` : `; restoring ${priorServerVersion} also failed`}`,
      );
    }
    clearFailedUpdate(home);
    return { updated: true, priorVersion: priorServerVersion };
  } finally {
    release();
  }
}

/**
 * Updates a globally installed local Archive to the latest npm version and matching Docker image.
 * Brings the compose server up on `latest` before updating the CLI, reconciles server-behind-CLI
 * skew, refuses to roll back across forward database migrations or kill a still-starting container,
 * and records `update.failed` only when `latest` fails cleanly and the prior version recovers.
 */
export async function runUpdate(options: UpdateOptions): Promise<UpdateResult> {
  const home = resolve(options.home);
  const readCurrentVersion = options.readCurrentVersion ?? readPackageVersion;
  const fetchImpl = options.fetch ?? fetch;
  const run = options.run ?? spawnRunner;
  const execPath = options.execPath ?? process.execPath;
  const cliPath = options.cliPath ?? packageCliPath();

  const version = readCurrentVersion();
  const latest = await fetchLatestVersion(fetchImpl);
  if (!SEMVER.test(latest)) throw new Error(`Invalid Archive version: ${latest}`);

  const agents = readAgents(join(home, 'agents.json'));
  const serverUrl = agents?.server?.url ?? DEFAULT_URL;
  const composeFile = join(dirname(dirname(cliPath)), 'compose.yaml');
  const checksLocalCompose = isLoopbackHost(new URL(serverUrl).hostname);

  const cliNeedsUpdate = Bun.semver.order(latest, version) > 0;
  if (latest === readFailedUpdate(home))
    return { version, latest, updated: false, reason: 'previously-failed' };

  const preServer = checksLocalCompose
    ? inspectLocalComposeServer(run, composeFile, home, version)
    : { probed: false, present: false, running: false, healthy: false };
  const priorServerVersion =
    preServer.present && preServer.version && Bun.semver.order(latest, preServer.version) > 0
      ? preServer.version
      : undefined;

  if (preServer.present && !preServer.healthy)
    throw new Error(
      `Local Archive container is not healthy (${preServer.version ?? 'unknown'}); skipping update`,
    );
  if (!cliNeedsUpdate && !priorServerVersion)
    return { version, latest, updated: false, reason: 'up-to-date' };
  if (options.dryRun) return { version, latest, updated: false, reason: 'dry-run' };
  if (!isGlobalBunInstall(cliPath, options.bunInstallDir))
    throw new Error(
      `archive update only applies to a global Bun install (bun add -g ${PACKAGE_NAME}); pass --dry-run to check versions`,
    );

  const release = acquireUpdateLock(home);
  if (!release) return { version, latest, updated: false, reason: 'locked' };
  try {
    const archive = (args: string[], env?: Record<string, string>) =>
      run([execPath, cliPath, ...args, '--home', home], { env, timeoutMs: SUBPROCESS_TIMEOUT_MS });

    if (priorServerVersion) {
      const migrationsBefore = readAppliedMigrationCount(run, composeFile, home, version);

      const pull = archive(['pull'], { ARCHIVE_VERSION: latest });
      if (pull.code)
        throw new Error(
          `Pulling Archive image ${latest} failed${pull.stderr.trim() ? `: ${pull.stderr.trim()}` : ''}`,
        );

      const up = archive(['up'], { ARCHIVE_VERSION: latest });
      const postServer = inspectLocalComposeServer(run, composeFile, home, latest);
      if (
        up.code !== 0 ||
        !postServer.probed ||
        !postServer.healthy ||
        postServer.version !== latest
      ) {
        const detail =
          up.code !== 0
            ? up.stderr.trim() || `exit ${up.code}`
            : !postServer.probed
              ? 'could not inspect container status'
              : postServer.healthy
                ? `running image ${postServer.version ?? 'unknown'} instead of ${latest}`
                : 'container did not become healthy';
        // Fail closed: roll back only with positive evidence the container stopped and no migration ran.
        if (!postServer.probed || postServer.running)
          throw new Error(
            `Archive ${latest} did not become healthy (${detail}); leaving container untouched`,
          );
        const migrationsAfter = readAppliedMigrationCount(run, composeFile, home, latest);
        if (
          migrationsBefore === undefined ||
          migrationsAfter === undefined ||
          migrationsAfter !== migrationsBefore
        )
          throw new Error(
            `Archive ${latest} did not come up healthy (${detail}) and database migration state could not be confirmed unchanged; not rolling back to ${priorServerVersion}`,
          );
        const restored =
          archive(['up'], { ARCHIVE_VERSION: priorServerVersion }).code === 0 &&
          inspectLocalComposeServer(run, composeFile, home, priorServerVersion).healthy;
        if (restored) writeFailedUpdate(home, latest);
        throw new Error(
          `Archive ${latest} did not come up healthy (${detail})${restored ? `; restored ${priorServerVersion}` : `; restoring ${priorServerVersion} also failed`}`,
        );
      }
    }

    if (cliNeedsUpdate) {
      const install = run([execPath, 'add', '-g', `${PACKAGE_NAME}@${latest}`], {
        timeoutMs: SUBPROCESS_TIMEOUT_MS,
      });
      if (install.code)
        throw new Error(
          `Installing ${PACKAGE_NAME}@${latest} failed${install.stderr.trim() ? `: ${install.stderr.trim()}` : ''}`,
        );
      if (preServer.present && preServer.version) {
        const reapplyCompose = archive(['up'], { ARCHIVE_VERSION: latest });
        if (reapplyCompose.code)
          throw new Error(
            `Re-applying compose for ${latest} failed${reapplyCompose.stderr.trim() ? `: ${reapplyCompose.stderr.trim()}` : ''}`,
          );
      }
    }

    clearFailedUpdate(home);
    return { version, latest, updated: true };
  } finally {
    release();
  }
}
