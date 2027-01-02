import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  configureService,
  createNpmReleaseSource,
  createOsServiceManager,
  type DaemonOptions,
  fetchDaemonConfig,
  isSemver,
  launchdPlistPath,
  launchdTarget,
  registerService,
  systemdUnitPath,
  type UnitManifestInput,
  unregisterService,
} from '@inixiative/daemon';
import {
  type AgentsConfig,
  agentUnits,
  defaultHome,
  packageCliPath,
  readAgents,
  readPackageVersion,
} from './agents';

export const ARCHIVE_COLLECT_LABEL = 'com.inixiative.archive.collect';
export const ARCHIVE_ROUTE_LABEL = 'com.inixiative.archive.route';
export const ARCHIVE_LEGACY_LABELS = [
  'com.inixiative.archive.update',
  'com.inixiative.archive.local',
  'com.inixiative.archive.sync',
] as const;
export const ARCHIVE_DAEMON_ENTRY = 'src/daemonWorker.ts';
const ARCHIVE_PACKAGE_NAME = '@inixiative/archive';

/** Returns the installed `@inixiative/archive` package directory and semver version on disk. */
export const archivePackageInfo = (): { version: string; dir: string } | null => {
  const dir = dirname(dirname(packageCliPath()));
  try {
    const version = readPackageVersion();
    if (isSemver(version) && existsSync(join(dir, ARCHIVE_DAEMON_ENTRY))) {
      return { version, dir };
    }
  } catch {
    // Ignore missing/invalid package.json.
  }
  return null;
};

export const createArchiveReleaseSource = () => {
  const pkg = archivePackageInfo();
  const inManagedRelease = Boolean(process.env.INIXIATIVE_DAEMON_RELEASE_DIR);
  return createNpmReleaseSource({
    packageName: ARCHIVE_PACKAGE_NAME,
    versionFeed: 'config',
    ...(pkg && !inManagedRelease ? { installedFallback: { id: pkg.version, dir: pkg.dir } } : {}),
  });
};

const installExtraPathEntries = (): string[] => {
  const tmp = resolve(tmpdir());
  const raw = process.env.PATH ?? '';
  const entries = [
    ...raw
      .split(':')
      .map((entry) => entry.trim())
      .filter(
        (entry) =>
          entry.length > 0 &&
          isAbsolute(entry) &&
          !entry.includes('/_npx/') &&
          !entry.includes('/bunx-') &&
          !entry.startsWith(`${tmp}/`) &&
          existsSync(entry),
      ),
    ...(isAbsolute(process.execPath) ? [dirname(process.execPath)] : []),
  ];
  return [...new Set(entries)];
};

export interface InstallArchiveDaemonOptions {
  readonly home?: string;
  readonly claudeBin?: string;
  readonly daemonOptions?: DaemonOptions;
  /**
   * When invoked from inside the legacy `com.inixiative.archive.update` unit itself, remove its
   * unit file and issue a detached non-blocking unload as the final step so launchd's SIGTERM
   * timeout never kills the migration mid-registration.
   */
  readonly selfUnloadLegacyUpdater?: boolean;
}

const LEGACY_UPDATER_LABEL = 'com.inixiative.archive.update';

const legacyUnitFilePath = (label: string): string | null => {
  if (process.platform === 'darwin') return launchdPlistPath(label);
  if (process.platform === 'linux') return systemdUnitPath(label);
  return null;
};

const detachSelfUnloadLegacyUpdater = (): void => {
  const unitFile = legacyUnitFilePath(LEGACY_UPDATER_LABEL);
  if (unitFile) rmSync(unitFile, { force: true });
  const cmd =
    process.platform === 'darwin'
      ? ['launchctl', 'bootout', launchdTarget(LEGACY_UPDATER_LABEL)]
      : process.platform === 'linux'
        ? ['systemctl', '--user', 'disable', '--now', `${LEGACY_UPDATER_LABEL}.service`]
        : null;
  if (!cmd) return;
  try {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Non-fatal: the unit file is already removed so it will not respawn on next login.
  }
};

/**
 * Registers Archive's background workers (`collect` + optional `route`) under `@inixiative/daemon`
 * on macOS or Linux using `agentUnits` for authoritative unit arguments (wake limit, Claude binary
 * path, home), retires legacy `com.inixiative.archive.update`/`.local`/`.sync` units, and applies
 * `config.updater` so explicit opt-outs stay honored.
 */
export const installArchiveDaemon = async (
  config: AgentsConfig,
  options: InstallArchiveDaemonOptions = {},
) => {
  const home = resolve(options.home ?? defaultHome());
  const pkg = archivePackageInfo();
  const inManagedRelease = Boolean(process.env.INIXIATIVE_DAEMON_RELEASE_DIR);

  // Derive collect/route flags from `agentUnits` so --limit (ROUTER_WAKE_LIMIT), --claude-bin,
  // --concurrency, and --home stay single-sourced. Always include `collect` when installed even if
  // collectors are added later, and drop `--watch` (added by daemonWorker).
  const declared = agentUnits(
    {
      ...config,
      collectors: config.collectors.length
        ? config.collectors
        : [
            {
              name: '_placeholder',
              directory: home,
              source: 'claude-code',
              projectRoots: [home],
              projectId: '_placeholder',
            },
          ],
    },
    { home, ...(options.claudeBin ? { claudeBin: options.claudeBin } : {}) },
  ).filter((u) => u.label === ARCHIVE_COLLECT_LABEL || u.label === ARCHIVE_ROUTE_LABEL);

  const units: UnitManifestInput[] = declared.map((u) => {
    const id = u.label === ARCHIVE_ROUTE_LABEL ? 'route' : 'collect';
    // u.args = [execPath, cliPath, command, '--watch', ...flags]
    const workerArgs = u.args.slice(2).filter((arg) => arg !== '--watch');
    if (!workerArgs.includes('--home')) workerArgs.push('--home', home);
    return {
      id,
      label: u.label,
      entry: ARCHIVE_DAEMON_ENTRY,
      args: workerArgs,
      priority: 'background',
      throttleSeconds: 30,
      env: {},
    };
  });

  const existingAutoUpdate = (await fetchDaemonConfig(options.daemonOptions).catch(() => null))
    ?.services.archive?.autoUpdate;

  // Register and load the new daemon units FIRST so migrating from inside the legacy updater unit
  // never leaves the machine without collectors or coordinator if launchd interrupts retirement.
  const registration = await registerService(
    {
      id: 'archive',
      workingDirectory: home,
      source: { kind: 'npm', packageName: ARCHIVE_PACKAGE_NAME, versionFeed: 'config' },
      staging: 'app',
      ...(pkg && !inManagedRelease ? { installedFallback: { id: pkg.version, dir: pkg.dir } } : {}),
      env: { ARCHIVE_HOME: home },
      extraPathEntries: installExtraPathEntries(),
      drainTimeoutMs: 15 * 60_000,
      units,
    },
    options.daemonOptions,
  );

  // Seed autoUpdate from agents.json on first registration, or honor an explicit agents.json
  // opt-out, without clobbering an explicit `archive daemon auto-update off|check` override.
  if (existingAutoUpdate === undefined || (!config.updater && existingAutoUpdate === 'apply')) {
    await configureService(
      'archive',
      { autoUpdate: config.updater ? 'apply' : 'off' },
      options.daemonOptions,
    );
  }

  // Retire legacy separate updater/sync/local units (and stale route unit if router turned off)
  // LAST, after the replacement units and coordinator are registered and loaded.
  if (!options.daemonOptions?.skipOsUnits) {
    const manager = options.daemonOptions?.osManager ?? createOsServiceManager();
    if (!config.router) {
      await manager.unloadUnit(ARCHIVE_ROUTE_LABEL, true).catch(() => {});
    }
    const deferSelfUpdater = Boolean(
      options.selfUnloadLegacyUpdater && !options.daemonOptions?.osManager,
    );
    for (const label of ARCHIVE_LEGACY_LABELS) {
      if (deferSelfUpdater && label === LEGACY_UPDATER_LABEL) continue;
      await manager.unloadUnit(label, true).catch(() => {});
    }
    if (deferSelfUpdater) {
      detachSelfUnloadLegacyUpdater();
    }
  }

  return registration;
};

export const setArchiveAutoUpdate = async (
  enabled: boolean,
  daemonOptions?: DaemonOptions,
): Promise<void> => {
  await configureService('archive', { autoUpdate: enabled ? 'apply' : 'off' }, daemonOptions);
};

/**
 * Migrates a machine still running any legacy `com.inixiative.archive.{update,local,sync}` unit
 * onto `@inixiative/daemon` (installing `collect`/`route` + coordinator first, then retiring the
 * legacy units). Gated on legacy unit presence so uninstalled or `agents.json`-only machines are
 * never resurrected and partial failures retry cleanly.
 */
export const migrateLegacyArchiveUpdater = async (
  options: { readonly home?: string; readonly daemonOptions?: DaemonOptions } = {},
): Promise<boolean> => {
  const home = resolve(options.home ?? defaultHome());
  const agents = readAgents(join(home, 'agents.json'));
  if (!agents) return false;
  if (options.daemonOptions?.skipOsUnits) return false;

  const manager = options.daemonOptions?.osManager ?? createOsServiceManager();
  let hasLegacyUnit = false;
  for (const label of ARCHIVE_LEGACY_LABELS) {
    if (await manager.isLoaded(label).catch(() => false)) {
      hasLegacyUnit = true;
      break;
    }
    if (!options.daemonOptions?.osManager) {
      const unitFile = legacyUnitFilePath(label);
      if (unitFile && existsSync(unitFile)) {
        hasLegacyUnit = true;
        break;
      }
    }
  }
  if (!hasLegacyUnit) return false;

  await installArchiveDaemon(agents, {
    home,
    selfUnloadLegacyUpdater: true,
    ...(options.daemonOptions ? { daemonOptions: options.daemonOptions } : {}),
  });
  return true;
};

export const uninstallArchiveDaemon = async (
  daemonOptions?: DaemonOptions,
): Promise<{ removed: string[] }> => {
  const removed: string[] = [];
  if (!daemonOptions?.skipOsUnits) {
    const manager = daemonOptions?.osManager ?? createOsServiceManager();
    // Unconditionally unload collect, route, and legacy units even on pre-daemon 0.39.x machines
    // that have no daemon manifest yet.
    const labels = [ARCHIVE_COLLECT_LABEL, ARCHIVE_ROUTE_LABEL, ...ARCHIVE_LEGACY_LABELS];
    for (const label of labels) {
      if (await manager.isLoaded(label)) {
        await manager.unloadUnit(label, true);
        removed.push(label);
      } else {
        await manager.unloadUnit(label, true).catch(() => {});
      }
    }
  }
  try {
    await unregisterService('archive', daemonOptions);
    if (!removed.includes('archive')) removed.push('archive');
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
    if (code !== 'ENOENT') throw error;
  }
  return { removed };
};
