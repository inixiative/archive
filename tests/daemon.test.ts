import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OsServiceManager, OsUnitSpec } from '@inixiative/daemon';
import { fetchDaemonStatus } from '@inixiative/daemon';
import {
  ARCHIVE_COLLECT_LABEL,
  ARCHIVE_LEGACY_LABELS,
  ARCHIVE_ROUTE_LABEL,
  installArchiveDaemon,
  setArchiveAutoUpdate,
  uninstallArchiveDaemon,
} from '../src/daemon';

const dirs: string[] = [];
const makeTemp = (prefix = 'archive-daemon-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeMemoryManager = (): OsServiceManager & {
  loaded: Map<string, OsUnitSpec>;
  unloaded: string[];
} => {
  const loaded = new Map<string, OsUnitSpec>();
  const unloaded: string[] = [];
  return {
    loaded,
    unloaded,
    isLoaded: async (label) => loaded.has(label),
    pidOf: async (label) => (loaded.has(label) ? 7777 : null),
    installUnit: async (unit) => {
      const existed = loaded.has(unit.label);
      loaded.set(unit.label, unit);
      return { changed: !existed, path: `/mock/${unit.label}` };
    },
    unloadUnit: async (label) => {
      unloaded.push(label);
      loaded.delete(label);
    },
  };
};

describe('Archive @inixiative/daemon adoption', () => {
  test('installs collect + optional route units, retires legacy updater unit, and supports autoUpdate toggles', async () => {
    const daemonHomeDir = makeTemp('daemon-');
    const archiveHome = makeTemp('archive-');
    const osManager = makeMemoryManager();

    const reg = await installArchiveDaemon(
      { collectors: [], router: { concurrency: 3, limit: 25 } },
      {
        home: archiveHome,
        daemonOptions: { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' },
      },
    );
    expect(reg.enabled).toBe(true);
    expect(osManager.loaded.has(ARCHIVE_COLLECT_LABEL)).toBe(true);
    expect(osManager.loaded.has(ARCHIVE_ROUTE_LABEL)).toBe(true);
    for (const legacy of ARCHIVE_LEGACY_LABELS) {
      expect(osManager.unloaded).toContain(legacy);
    }
    expect(osManager.loaded.get(ARCHIVE_ROUTE_LABEL)?.programArguments).toContain('--concurrency');

    // Turning router off unloads the route unit cleanly.
    await installArchiveDaemon(
      { collectors: [] },
      {
        home: archiveHome,
        daemonOptions: { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' },
      },
    );
    expect(osManager.loaded.has(ARCHIVE_COLLECT_LABEL)).toBe(true);
    expect(osManager.loaded.has(ARCHIVE_ROUTE_LABEL)).toBe(false);

    // Toggling autoUpdate writes config.json scoped to archive.
    await setArchiveAutoUpdate(false, { daemonHomeDir, osManager });
    const [statusOff] = await fetchDaemonStatus('archive', { daemonHomeDir, osManager });
    expect(statusOff?.autoUpdate).toBe('off');

    await setArchiveAutoUpdate(true, { daemonHomeDir, osManager });
    const [statusOn] = await fetchDaemonStatus('archive', { daemonHomeDir, osManager });
    expect(statusOn?.autoUpdate).toBe('apply');

    await uninstallArchiveDaemon({ daemonHomeDir, osManager });
    expect(osManager.loaded.has(ARCHIVE_COLLECT_LABEL)).toBe(false);
  });
});
