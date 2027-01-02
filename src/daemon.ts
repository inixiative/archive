import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureService,
  createOsServiceManager,
  type DaemonOptions,
  isSemver,
  registerService,
  type UnitManifestInput,
  unregisterService,
} from '@inixiative/daemon';
import { type AgentsConfig, defaultHome } from './agents';

export const ARCHIVE_COLLECT_LABEL = 'com.inixiative.archive.collect';
export const ARCHIVE_ROUTE_LABEL = 'com.inixiative.archive.route';
export const ARCHIVE_LEGACY_LABELS = [
  'com.inixiative.archive.update',
  'com.inixiative.archive.local',
  'com.inixiative.archive.sync',
] as const;
export const ARCHIVE_DAEMON_ENTRY = 'src/daemonWorker.ts';

/** Finds the installed `@inixiative/archive` package root and semver version on disk. */
export const archivePackageInfo = (
  baseDir = dirname(fileURLToPath(import.meta.url)),
): { version: string; dir: string } | null => {
  let cursor = resolve(baseDir);
  for (let i = 0; i < 4; i++) {
    const pkgPath = join(cursor, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (parsed.name === '@inixiative/archive' && parsed.version && isSemver(parsed.version)) {
          return { version: parsed.version, dir: cursor };
        }
      } catch {
        // Keep walking up.
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
};

export interface InstallArchiveDaemonOptions {
  readonly home?: string;
  readonly daemonOptions?: DaemonOptions;
}

/**
 * Registers Archive's background workers (`collect` + optional `route`) under `@inixiative/daemon`
 * on macOS or Linux, retires legacy `com.inixiative.archive.update` units, and preserves
 * default-on blessed-config auto-updates with rolling restarts.
 */
export const installArchiveDaemon = async (
  config: AgentsConfig,
  options: InstallArchiveDaemonOptions = {},
) => {
  const home = resolve(options.home ?? defaultHome());
  const pkg = archivePackageInfo();
  const units: UnitManifestInput[] = [
    {
      id: 'collect',
      label: ARCHIVE_COLLECT_LABEL,
      entry: ARCHIVE_DAEMON_ENTRY,
      args: ['collect', '--home', home],
      priority: 'background',
      throttleSeconds: 30,
      env: {},
    },
  ];
  if (config.router) {
    const routeArgs = ['route', '--home', home];
    if (config.router.concurrency)
      routeArgs.push('--concurrency', String(config.router.concurrency));
    if (config.router.limit) routeArgs.push('--limit', String(config.router.limit));
    units.push({
      id: 'route',
      label: ARCHIVE_ROUTE_LABEL,
      entry: ARCHIVE_DAEMON_ENTRY,
      args: routeArgs,
      priority: 'background',
      throttleSeconds: 30,
      env: {},
    });
  }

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

  return registerService(
    {
      id: 'archive',
      workingDirectory: home,
      source: { kind: 'npm', packageName: '@inixiative/archive', versionFeed: 'config' },
      ...(pkg && existsSync(join(pkg.dir, ARCHIVE_DAEMON_ENTRY))
        ? { installedFallback: { id: pkg.version, dir: pkg.dir } }
        : {}),
      env: { ARCHIVE_HOME: home },
      drainTimeoutMs: 15 * 60_000,
      units,
    },
    options.daemonOptions,
  );
};

export const setArchiveAutoUpdate = async (
  enabled: boolean,
  daemonOptions?: DaemonOptions,
): Promise<void> => {
  await configureService('archive', { autoUpdate: enabled ? 'apply' : 'off' }, daemonOptions);
};

export const uninstallArchiveDaemon = async (daemonOptions?: DaemonOptions): Promise<void> => {
  if (!daemonOptions?.skipOsUnits) {
    const manager = daemonOptions?.osManager ?? createOsServiceManager();
    for (const label of ARCHIVE_LEGACY_LABELS) {
      await manager.unloadUnit(label, true).catch(() => {});
    }
  }
  await unregisterService('archive', daemonOptions).catch(() => {});
};
