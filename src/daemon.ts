import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  configureService,
  createNpmReleaseSource,
  createOsServiceManager,
  type DaemonOptions,
  isSemver,
  registerService,
  serviceManifestPath,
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
}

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

  // Retire legacy separate updater/sync/local units (and stale route unit if router turned off).
  if (!options.daemonOptions?.skipOsUnits) {
    const manager = options.daemonOptions?.osManager ?? createOsServiceManager();
    for (const label of ARCHIVE_LEGACY_LABELS) {
      await manager.unloadUnit(label, true).catch(() => {});
    }
    if (!config.router) {
      await manager.unloadUnit(ARCHIVE_ROUTE_LABEL, true).catch(() => {});
    }
  }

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

  // Sync explicit opt-out / opt-in from agents.json `updater` key into unified daemon config.
  await configureService(
    'archive',
    { autoUpdate: config.updater ? 'apply' : 'off' },
    options.daemonOptions,
  );

  return registration;
};

export const setArchiveAutoUpdate = async (
  enabled: boolean,
  daemonOptions?: DaemonOptions,
): Promise<void> => {
  await configureService('archive', { autoUpdate: enabled ? 'apply' : 'off' }, daemonOptions);
};

/**
 * Migrates a machine still running the legacy `com.inixiative.archive.update` unit onto
 * `@inixiative/daemon` (installing `collect`/`route` on the stamped launcher, registering the
 * coordinator, and unloading legacy units). No-op when `agents.json` is absent or an Archive
 * daemon manifest already exists.
 */
export const migrateLegacyArchiveUpdater = async (
  options: { readonly home?: string; readonly daemonOptions?: DaemonOptions } = {},
): Promise<boolean> => {
  const home = resolve(options.home ?? defaultHome());
  if (existsSync(serviceManifestPath('archive', options.daemonOptions))) return false;
  const agents = readAgents(join(home, 'agents.json'));
  if (!agents) return false;
  await installArchiveDaemon(agents, {
    home,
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
