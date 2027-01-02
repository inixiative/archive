#!/usr/bin/env bun
import { resolve } from 'node:path';
import { createNpmReleaseSource, drainActiveWork, runUnitSupervisor } from '@inixiative/daemon';
import { defaultHome } from './agents';
import { runCli } from './cli';
import { archivePackageInfo } from './daemon';
import { upgradeLocalComposeServer } from './update';

const args = process.argv.slice(2);
const mode = args[0] === 'route' ? 'route' : 'collect';
const homeFlagIdx = args.indexOf('--home');
const home = resolve(
  (homeFlagIdx >= 0 && args[homeFlagIdx + 1]) || process.env.ARCHIVE_HOME || defaultHome(),
);
const pkg = archivePackageInfo();

const source = createNpmReleaseSource({
  packageName: '@inixiative/archive',
  versionFeed: 'config',
  ...(pkg ? { installedFallback: { id: pkg.version, dir: pkg.dir } } : {}),
});

const extraFlags = args.slice(1);
const cliArgs = [mode, '--watch', ...extraFlags];

await runUnitSupervisor({
  serviceId: 'archive',
  unitId: mode,
  isPrimaryUnit: mode === 'collect',
  source,
  readyAfterMs: 5_000,
  // Server-first migration-guarded Docker upgrade runs before staging the candidate CLI release.
  ...(mode === 'collect'
    ? {
        applyUpdate: async ({ target, current, build }) => {
          await upgradeLocalComposeServer({
            home,
            targetVersion: target,
            currentVersion: current ?? pkg?.version ?? '0.0.0',
          });
          await build();
        },
      }
    : {}),
  startUnit: async () => {
    const state = { activeCycle: 0, draining: false };

    void runCli(cliArgs, {
      onCycleChange: (active) => {
        state.activeCycle = active ? 1 : 0;
      },
      isDraining: () => state.draining,
    }).catch((error) => {
      console.error(
        `[archive-daemon:${mode}] fatal: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    });

    return {
      activeWorkCount: () => state.activeCycle,
      offerRestart: async (offer) => {
        state.draining = true;
        await drainActiveWork(
          () => state.activeCycle,
          offer.timeoutMs,
          500,
          (msg) => console.log(`[archive-daemon:${mode}] ${msg}`),
        );
        await offer.restart();
      },
    };
  },
});
