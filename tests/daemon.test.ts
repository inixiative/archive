import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OsServiceManager, OsUnitSpec } from '@inixiative/daemon';
import { fetchDaemonStatus } from '@inixiative/daemon';
import { type AgentRunner, ROUTER_WAKE_LIMIT, writeAgents } from '../src/agents';
import { runCli } from '../src/cli';
import {
  ARCHIVE_COLLECT_LABEL,
  ARCHIVE_LEGACY_LABELS,
  ARCHIVE_ROUTE_LABEL,
  installArchiveDaemon,
  migrateLegacyArchiveUpdater,
  setArchiveAutoUpdate,
  uninstallArchiveDaemon,
} from '../src/daemon';
import { upgradeLocalComposeServer } from '../src/update';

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
  events: string[];
} => {
  const loaded = new Map<string, OsUnitSpec>();
  const unloaded: string[] = [];
  const events: string[] = [];
  return {
    loaded,
    unloaded,
    events,
    isLoaded: async (label) => loaded.has(label),
    pidOf: async (label) => (loaded.has(label) ? 7777 : null),
    installUnit: async (unit) => {
      events.push(`install:${unit.label}`);
      const existed = loaded.has(unit.label);
      loaded.set(unit.label, unit);
      return { changed: !existed, path: `/mock/${unit.label}` };
    },
    unloadUnit: async (label) => {
      events.push(`unload:${label}`);
      unloaded.push(label);
      loaded.delete(label);
    },
  };
};

describe('Archive @inixiative/daemon adoption', () => {
  test('preserves route wake limit and claude-bin, honors config.updater opt-out, and unloads legacy units even without a manifest', async () => {
    const daemonHomeDir = makeTemp('daemon-');
    const archiveHome = makeTemp('archive-');
    const osManager = makeMemoryManager();
    const daemonOptions = { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' };

    // Install with router: {} (defaults) and updater: {} (enabled).
    const reg = await installArchiveDaemon(
      { collectors: [], router: {}, updater: {} },
      {
        home: archiveHome,
        claudeBin: '/opt/custom/claude',
        daemonOptions,
      },
    );
    expect(reg.enabled).toBe(true);
    expect(reg.manifest.staging).toBe('app');
    expect(osManager.loaded.has(ARCHIVE_COLLECT_LABEL)).toBe(true);
    expect(osManager.loaded.has(ARCHIVE_ROUTE_LABEL)).toBe(true);
    for (const legacy of ARCHIVE_LEGACY_LABELS) {
      expect(osManager.unloaded).toContain(legacy);
    }

    // Route unit inherits ROUTER_WAKE_LIMIT and --claude-bin from agentUnits.
    const routeUnit = reg.manifest.units.find((u) => u.id === 'route');
    expect(routeUnit?.args).toContain('--claude-bin');
    expect(routeUnit?.args).toContain('/opt/custom/claude');
    expect(routeUnit?.args).toContain('--limit');
    expect(routeUnit?.args).toContain(String(ROUTER_WAKE_LIMIT));

    const [statusOn] = await fetchDaemonStatus('archive', { daemonHomeDir, osManager });
    expect(statusOn?.autoUpdate).toBe('apply');

    // Installing without `updater` preserves autoUpdate opt-out ('off').
    await installArchiveDaemon(
      { collectors: [] },
      {
        home: archiveHome,
        daemonOptions,
      },
    );
    expect(osManager.loaded.has(ARCHIVE_ROUTE_LABEL)).toBe(false);
    const [statusOff] = await fetchDaemonStatus('archive', { daemonHomeDir, osManager });
    expect(statusOff?.autoUpdate).toBe('off');

    // Explicit toggle flips it back on cleanly.
    await setArchiveAutoUpdate(true, { daemonHomeDir, osManager });
    const [statusBackOn] = await fetchDaemonStatus('archive', { daemonHomeDir, osManager });
    expect(statusBackOn?.autoUpdate).toBe('apply');

    // Uninstalling removes both daemon units and reports them.
    const uninstalled = await uninstallArchiveDaemon({ daemonHomeDir, osManager });
    expect(uninstalled.removed).toContain(ARCHIVE_COLLECT_LABEL);
    expect(osManager.loaded.has(ARCHIVE_COLLECT_LABEL)).toBe(false);

    // Pre-daemon machine with legacy collect/route/update loaded and NO manifest still unloads all of them.
    const legacyManager = makeMemoryManager();
    for (const label of [ARCHIVE_COLLECT_LABEL, ARCHIVE_ROUTE_LABEL, ARCHIVE_LEGACY_LABELS[0]]) {
      legacyManager.loaded.set(label, {
        label,
        description: label,
        programArguments: ['/bun', 'cli.ts'],
        workingDirectory: archiveHome,
        stdoutPath: '/tmp/out',
        stderrPath: '/tmp/err',
        priority: 'background',
        throttleSeconds: 30,
        env: {},
      });
    }
    const legacyRemoved = await uninstallArchiveDaemon({
      daemonHomeDir: makeTemp('empty-daemon-'),
      osManager: legacyManager,
    });
    expect(legacyRemoved.removed).toEqual(
      expect.arrayContaining([
        ARCHIVE_COLLECT_LABEL,
        ARCHIVE_ROUTE_LABEL,
        ARCHIVE_LEGACY_LABELS[0],
      ]),
    );
    expect(legacyManager.loaded.size).toBe(0);
  });

  test('upgradeLocalComposeServer honors update.failed bounce-loop guard and refuses rollback past forward migrations', async () => {
    const archiveHome = makeTemp('archive-upgrade-');
    writeFileSync(join(archiveHome, 'update.failed'), '0.41.0\n');

    await expect(
      upgradeLocalComposeServer({
        home: archiveHome,
        targetVersion: '0.41.0',
        currentVersion: '0.40.0',
        run: () => ({ code: 0, stdout: '', stderr: '' }),
      }),
    ).rejects.toThrow('failed on a previous server upgrade attempt');

    // Forward migration guard: container stops unhealthy after migration count increases -> no rollback.
    rmSync(join(archiveHome, 'update.failed'));
    let migrationCalls = 0;
    let inspectCalls = 0;
    const calledArgs: string[][] = [];
    const fakeRun: AgentRunner = (args) => {
      calledArgs.push(args);
      if (args.includes('ps')) {
        inspectCalls++;
        if (inspectCalls === 1) {
          // Pre-upgrade: running healthy 0.39.0
          return {
            code: 0,
            stdout: JSON.stringify({
              Service: 'archive',
              Image: 'ghcr.io/inixiative/archive:0.39.0',
              State: 'running',
              Health: 'healthy',
            }),
            stderr: '',
          };
        }
        // Post-upgrade: exited unhealthy on 0.41.0
        return {
          code: 0,
          stdout: JSON.stringify({
            Service: 'archive',
            Image: 'ghcr.io/inixiative/archive:0.41.0',
            State: 'exited',
            Health: 'unhealthy',
          }),
          stderr: '',
        };
      }
      if (args.includes('psql')) {
        migrationCalls++;
        // Migration count advanced from 5 -> 6!
        return { code: 0, stdout: migrationCalls === 1 ? '5\n' : '6\n', stderr: '' };
      }
      if (args.includes('up')) {
        return { code: 1, stdout: '', stderr: 'boom' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    await expect(
      upgradeLocalComposeServer({
        home: archiveHome,
        targetVersion: '0.41.0',
        currentVersion: '0.40.0',
        run: fakeRun,
      }),
    ).rejects.toThrow('not rolling back to 0.39.0');
    // Only one `up` call (no rollback `up` after forward migration).
    expect(calledArgs.filter((a) => a.includes('up'))).toHaveLength(1);
  });

  test('migrateLegacyArchiveUpdater gates on legacy unit presence, registers before retiring, and archive daemon auto-update survives agents install', async () => {
    const daemonHomeDir = makeTemp('daemon-migrate-');
    const archiveHome = makeTemp('archive-migrate-');
    const osManager = makeMemoryManager();
    const daemonOptions = { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' };

    // No agents.json -> no-op
    expect(await migrateLegacyArchiveUpdater({ home: archiveHome, daemonOptions })).toBe(false);

    // agents.json present, but NO legacy unit loaded (e.g. after agents uninstall) -> no-op!
    writeAgents(join(archiveHome, 'agents.json'), { collectors: [], updater: {} });
    expect(await migrateLegacyArchiveUpdater({ home: archiveHome, daemonOptions })).toBe(false);
    expect(osManager.loaded.size).toBe(0);

    // Simulate legacy updater unit loaded -> migrates, installing collect BEFORE unloading legacy updater
    osManager.loaded.set(ARCHIVE_LEGACY_LABELS[0], {
      label: ARCHIVE_LEGACY_LABELS[0],
      description: ARCHIVE_LEGACY_LABELS[0],
      programArguments: ['/bun', 'cli.ts', 'update', '--watch'],
      workingDirectory: archiveHome,
      stdoutPath: '/tmp/out',
      stderrPath: '/tmp/err',
      priority: 'background',
      throttleSeconds: 30,
      env: {},
    });

    expect(await migrateLegacyArchiveUpdater({ home: archiveHome, daemonOptions })).toBe(true);
    expect(osManager.loaded.has(ARCHIVE_COLLECT_LABEL)).toBe(true);
    expect(osManager.loaded.has(ARCHIVE_LEGACY_LABELS[0])).toBe(false);
    expect(osManager.events.indexOf(`install:${ARCHIVE_COLLECT_LABEL}`)).toBeLessThan(
      osManager.events.indexOf(`unload:${ARCHIVE_LEGACY_LABELS[0]}`),
    );

    // Second call is a no-op because legacy units are gone
    expect(await migrateLegacyArchiveUpdater({ home: archiveHome, daemonOptions })).toBe(false);

    // `archive daemon auto-update off` persists across a subsequent `agents install`
    const out: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((line) => {
      out.push(`${String(line)}\n`);
    });
    try {
      await runCli(['daemon', 'auto-update', 'off'], undefined, daemonOptions);
      await installArchiveDaemon(
        { collectors: [], updater: {} },
        { home: archiveHome, daemonOptions },
      );
      out.length = 0;
      await runCli(['daemon', 'status', '--json'], undefined, daemonOptions);
      const statuses = JSON.parse(out.join('')) as Array<{ id: string; autoUpdate: string }>;
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.id).toBe('archive');
      expect(statuses[0]?.autoUpdate).toBe('off');
    } finally {
      logSpy.mockRestore();
    }
  });
});
