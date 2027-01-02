#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { releaseDirectory, runUnitSupervisor } from '@inixiative/daemon';
import { defaultHome } from './agents';
import { runCli } from './cli';
import { archivePackageInfo, createArchiveReleaseSource } from './daemon';
import { reapplyLocalComposeServer, upgradeLocalComposeServer } from './update';

const args = process.argv.slice(2);
const mode = args[0] === 'route' ? 'route' : 'collect';
const homeFlagIdx = args.indexOf('--home');
const home = resolve(
  (homeFlagIdx >= 0 && args[homeFlagIdx + 1]) || process.env.ARCHIVE_HOME || defaultHome(),
);
const pkg = archivePackageInfo();
const source = createArchiveReleaseSource();
const extraFlags = args.slice(1);
const cliArgs = [mode, '--watch', ...extraFlags];

await runUnitSupervisor({
  serviceId: 'archive',
  unitId: mode,
  isPrimaryUnit: mode === 'collect',
  source,
  // Follower mode: the coordinator daemon (`com.inixiative.daemon`) checks blessed versions and
  // signals `collect` via trigger file so Archive runs its Docker server-first `applyUpdate`.
  pollUpdates: false,
  readyAfterMs: 5_000,
  // Reconcile any server-behind-CLI skew on collect boot (e.g. if Docker Desktop was off earlier).
  ...(mode === 'collect' && pkg
    ? {
        beforeBoot: async () => {
          try {
            await upgradeLocalComposeServer({
              home,
              targetVersion: pkg.version,
              currentVersion: pkg.version,
            });
          } catch (error) {
            console.error(
              `[archive-daemon:collect] server reconcile notice: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },
      }
    : {}),
  // Run server-first migration-guarded Docker upgrade in BOTH collect and route modes so even a
  // held route unit never stages a newer CLI without upgrading the local server first.
  applyUpdate: async ({ target, current, build }) => {
    const serverResult = await upgradeLocalComposeServer({
      home,
      targetVersion: target,
      currentVersion: current ?? pkg?.version ?? '0.0.0',
    });
    await build();
    if (serverResult.updated) {
      const stagedCliPath = join(
        releaseDirectory('archive', target),
        'node_modules',
        '@inixiative',
        'archive',
        'src',
        'cli.ts',
      );
      if (existsSync(stagedCliPath)) {
        reapplyLocalComposeServer({ home, targetVersion: target, cliPath: stagedCliPath });
      }
    }
  },
  startUnit: async () => {
    const state = { activeCycle: 0, draining: false };

    const cliPromise = runCli(cliArgs, {
      onCycleChange: (active) => {
        state.activeCycle = active ? 1 : 0;
      },
      isDraining: () => state.draining,
    });
    cliPromise.catch((error) => {
      console.error(
        `[archive-daemon:${mode}] fatal: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    });

    return {
      activeWorkCount: () => state.activeCycle,
      offerRestart: async (offer) => {
        state.draining = true;
        // Wait for runCli's watchLoop AND its onFinally cleanup (e.g. model.close()) to finish.
        await Promise.race([cliPromise.catch(() => {}), Bun.sleep(offer.timeoutMs)]);
        await offer.restart();
      },
    };
  },
});
