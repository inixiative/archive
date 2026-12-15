import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentRunner, writeAgents } from '../src/agents';
import { runCli } from '../src/cli';
import { isLoopbackHost } from '../src/config';
import { runUpdate, waitWatchInterval } from '../src/update';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-update-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const globalCli = (bunDir: string) =>
  join(bunDir, 'install/global/node_modules/@inixiative/archive/src/cli.ts');
const registryFetch = (version: string) =>
  (async () => Response.json({ version })) as unknown as typeof fetch;
const psRow = (version: string, state = 'running', health = 'healthy') =>
  JSON.stringify({ State: state, Health: health, Image: `ghcr.io/inixiative/archive:${version}` });

function fakeRunner(
  respond: (
    argv: string[],
    options?: { env?: Record<string, string | undefined>; timeoutMs?: number },
  ) => { code?: number; stdout?: string; stderr?: string } = () => ({}),
) {
  const calls: {
    argv: string[];
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  }[] = [];
  const run: AgentRunner = (argv, options) => {
    calls.push({ argv, env: options?.env, timeoutMs: options?.timeoutMs });
    const r = respond(argv, options);
    return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { calls, run };
}

test('isLoopbackHost matches loopback hosts only and registry rejects non-semver', async () => {
  expect(isLoopbackHost('127.0.0.1')).toBe(true);
  expect(isLoopbackHost('localhost')).toBe(true);
  expect(isLoopbackHost('[::1]')).toBe(true);
  expect(isLoopbackHost('archive.example.com')).toBe(false);

  const home = temp();
  const bunDir = temp();
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0-beta.1'),
    }),
  ).rejects.toThrow(/invalid/i);
});

test('runUpdate skips when up-to-date, older, dry-run, or recorded in update.failed', async () => {
  const home = temp();
  const bunDir = temp();
  writeAgents(join(home, 'agents.json'), {
    server: { url: 'https://archive.example.com' },
    collectors: [],
  });
  const { calls, run } = fakeRunner();
  const base = {
    home,
    bunInstallDir: bunDir,
    cliPath: globalCli(bunDir),
    execPath: '/bin/bun',
    run,
    readCurrentVersion: () => '0.38.0',
  };

  expect(await runUpdate({ ...base, fetch: registryFetch('0.38.0') })).toEqual({
    version: '0.38.0',
    latest: '0.38.0',
    updated: false,
    reason: 'up-to-date',
  });
  expect(await runUpdate({ ...base, fetch: registryFetch('0.37.2') })).toEqual({
    version: '0.38.0',
    latest: '0.37.2',
    updated: false,
    reason: 'up-to-date',
  });
  expect(await runUpdate({ ...base, dryRun: true, fetch: registryFetch('0.39.0') })).toEqual({
    version: '0.38.0',
    latest: '0.39.0',
    updated: false,
    reason: 'dry-run',
  });

  writeFileSync(join(home, 'update.failed'), '0.39.0\n');
  expect(await runUpdate({ ...base, fetch: registryFetch('0.39.0') })).toEqual({
    version: '0.38.0',
    latest: '0.39.0',
    updated: false,
    reason: 'previously-failed',
  });
  expect(calls).toEqual([]);
});

test('runUpdate refuses non-global installs unless --dry-run', async () => {
  const home = temp();
  const bunDir = temp();
  writeAgents(join(home, 'agents.json'), {
    server: { url: 'https://archive.example.com' },
    collectors: [],
  });
  const base = {
    home,
    bunInstallDir: bunDir,
    cliPath: '/Users/me/code/inixiative/archive/src/cli.ts',
    readCurrentVersion: () => '0.38.0',
    fetch: registryFetch('0.39.0'),
  };
  expect(await runUpdate({ ...base, dryRun: true })).toEqual({
    version: '0.38.0',
    latest: '0.39.0',
    updated: false,
    reason: 'dry-run',
  });
  await expect(runUpdate(base)).rejects.toThrow(/global Bun install/i);
});

test('runUpdate updates compose server before CLI, passes explicit ARCHIVE_VERSION on re-apply, and clears update.failed', async () => {
  const home = temp();
  const bunDir = temp();
  writeFileSync(join(home, 'update.failed'), '0.38.1\n');
  let serverVersion = '0.38.0';
  const { calls, run } = fakeRunner((argv, options) => {
    if (argv[0] === 'docker' && argv.includes('ps')) return { stdout: psRow(serverVersion) };
    if (argv[0] === 'docker' && argv.includes('psql')) return { stdout: '7\n' };
    if (argv[2] === 'up') serverVersion = options?.env?.ARCHIVE_VERSION ?? serverVersion;
    return { code: 0 };
  });

  const result = await runUpdate({
    home,
    bunInstallDir: bunDir,
    cliPath: globalCli(bunDir),
    execPath: '/bin/bun',
    run,
    readCurrentVersion: () => '0.38.0',
    fetch: registryFetch('0.39.0'),
  });

  expect(result).toEqual({ version: '0.38.0', latest: '0.39.0', updated: true });
  expect(existsSync(join(home, 'update.failed'))).toBe(false);
  expect(existsSync(join(home, 'update.lock'))).toBe(false);
  const actions = calls
    .filter((c) => c.argv[0] !== 'docker')
    .map((c) => [c.argv[1] === 'add' ? 'bun-add-g' : c.argv[2], c.env?.ARCHIVE_VERSION]);
  expect(actions).toEqual([
    ['pull', '0.39.0'],
    ['up', '0.39.0'],
    ['bun-add-g', undefined],
    ['up', '0.39.0'],
  ]);
  expect(calls.every((c) => (c.timeoutMs ?? 0) > 0)).toBe(true);
});

test('runUpdate reconciles compose server when CLI is already on latest', async () => {
  const home = temp();
  const bunDir = temp();
  let serverVersion = '0.38.0';
  const { calls, run } = fakeRunner((argv, options) => {
    if (argv[0] === 'docker' && argv.includes('ps')) return { stdout: psRow(serverVersion) };
    if (argv[0] === 'docker' && argv.includes('psql')) return { stdout: '7\n' };
    if (argv[2] === 'up') serverVersion = options?.env?.ARCHIVE_VERSION ?? serverVersion;
    return { code: 0 };
  });

  const result = await runUpdate({
    home,
    bunInstallDir: bunDir,
    cliPath: globalCli(bunDir),
    execPath: '/bin/bun',
    run,
    readCurrentVersion: () => '0.39.0',
    fetch: registryFetch('0.39.0'),
  });
  expect(result).toEqual({ version: '0.39.0', latest: '0.39.0', updated: true });
  expect(calls.filter((c) => c.argv[1] === 'add')).toEqual([]);
  expect(calls.filter((c) => c.argv[2] === 'up')).toHaveLength(1);
});

test('localhost without a compose container updates CLI only without touching Docker', async () => {
  const home = temp();
  const bunDir = temp();
  const { calls, run } = fakeRunner((argv) => {
    if (argv[0] === 'docker' && argv.includes('ps')) return { stdout: '' };
    return { code: 0 };
  });
  const result = await runUpdate({
    home,
    bunInstallDir: bunDir,
    cliPath: globalCli(bunDir),
    execPath: '/bin/bun',
    run,
    readCurrentVersion: () => '0.38.0',
    fetch: registryFetch('0.39.0'),
  });
  expect(result).toEqual({ version: '0.38.0', latest: '0.39.0', updated: true });
  expect(calls.filter((c) => c.argv[2] === 'up' || c.argv[2] === 'pull')).toEqual([]);
  expect(calls.filter((c) => c.argv[1] === 'add')).toHaveLength(1);
});

test('unhealthy baseline or pull failure aborts with stderr and without recording update.failed', async () => {
  const home = temp();
  const bunDir = temp();
  const unhealthy = fakeRunner((argv) =>
    argv[0] === 'docker' && argv.includes('ps') ? { stdout: psRow('0.38.0', 'exited', '') } : {},
  );
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: unhealthy.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).rejects.toThrow(/not healthy/i);
  expect(existsSync(join(home, 'update.failed'))).toBe(false);

  const pullFail = fakeRunner((argv) => {
    if (argv[0] === 'docker' && argv.includes('ps')) return { stdout: psRow('0.38.0') };
    if (argv[0] === 'docker' && argv.includes('psql')) return { stdout: '7\n' };
    if (argv[2] === 'pull') return { code: 1, stderr: 'manifest unknown' };
    return { code: 0 };
  });
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: pullFail.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).rejects.toThrow(/manifest unknown/i);
  expect(existsSync(join(home, 'update.failed'))).toBe(false);
});

test('failed latest server: never kills still-starting container, never rolls back forward migrations, and records update.failed only after clean restore', async () => {
  const home = temp();
  const bunDir = temp();

  // 1. Container still starting (e.g. slow migration past compose --wait) -> left untouched, not marked failed.
  const stillStarting = fakeRunner((argv) => {
    if (argv[0] === 'docker' && argv.includes('ps')) {
      return {
        stdout: stillStarting.calls.some((c) => c.argv[2] === 'up')
          ? psRow('0.39.0', 'running', 'starting')
          : psRow('0.38.0'),
      };
    }
    if (argv[0] === 'docker' && argv.includes('psql')) return { stdout: '7\n' };
    if (argv[2] === 'up') return { code: 1, stderr: 'wait timed out' };
    return { code: 0 };
  });
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: stillStarting.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).rejects.toThrow(/leaving container untouched/i);
  expect(stillStarting.calls.filter((c) => c.argv[2] === 'up')).toHaveLength(1);
  expect(existsSync(join(home, 'update.failed'))).toBe(false);

  // 1b. Post-up `docker compose ps` probe fails -> fail closed, leave container untouched.
  const psFailed = fakeRunner((argv) => {
    if (argv[0] === 'docker' && argv.includes('ps'))
      return psFailed.calls.some((c) => c.argv[2] === 'up')
        ? { code: 1, stderr: 'daemon busy' }
        : { stdout: psRow('0.38.0') };
    if (argv[0] === 'docker' && argv.includes('psql')) return { stdout: '7\n' };
    if (argv[2] === 'up') return { code: 1, stderr: 'wait timed out' };
    return { code: 0 };
  });
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: psFailed.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).rejects.toThrow(/leaving container untouched/i);
  expect(psFailed.calls.filter((c) => c.argv[2] === 'up')).toHaveLength(1);
  expect(existsSync(join(home, 'update.failed'))).toBe(false);

  // 2. Container exited AFTER advancing _prisma_migrations OR when either migration count probe fails -> refuses rollback.
  for (const [label, beforeCount, afterCount] of [
    ['advanced', { stdout: '7\n' }, { stdout: '8\n' }],
    ['before-failed', { code: 1 }, { stdout: '8\n' }],
    ['after-failed', { stdout: '7\n' }, { code: 1 }],
  ] as const) {
    let upRan = false;
    const runner = fakeRunner((argv) => {
      if (argv[0] === 'docker' && argv.includes('ps'))
        return { stdout: upRan ? psRow('0.39.0', 'exited', 'unhealthy') : psRow('0.38.0') };
      if (argv[0] === 'docker' && argv.includes('psql')) return upRan ? afterCount : beforeCount;
      if (argv[2] === 'up') {
        upRan = true;
        return { code: 1, stderr: `boot failed (${label})` };
      }
      return { code: 0 };
    });
    await expect(
      runUpdate({
        home,
        bunInstallDir: bunDir,
        cliPath: globalCli(bunDir),
        execPath: '/bin/bun',
        run: runner.run,
        readCurrentVersion: () => '0.38.0',
        fetch: registryFetch('0.39.0'),
      }),
    ).rejects.toThrow(/migration state could not be confirmed unchanged/i);
    expect(runner.calls.filter((c) => c.argv[2] === 'up')).toHaveLength(1);
    expect(existsSync(join(home, 'update.failed'))).toBe(false);
  }

  // 3. Container exited with unchanged migrations -> restores 0.38.0 and records update.failed.
  let currentImage = '0.38.0';
  let currentState = 'running';
  const cleanRollback = fakeRunner((argv, options) => {
    if (argv[0] === 'docker' && argv.includes('ps'))
      return {
        stdout: psRow(
          currentImage,
          currentState,
          currentState === 'running' ? 'healthy' : 'unhealthy',
        ),
      };
    if (argv[0] === 'docker' && argv.includes('psql')) return { stdout: '7\n' };
    if (argv[2] === 'up') {
      currentImage = options?.env?.ARCHIVE_VERSION ?? '0.38.0';
      if (currentImage === '0.39.0') {
        currentState = 'exited';
        return { code: 1, stderr: 'crash on boot' };
      }
      currentState = 'running';
      return { code: 0 };
    }
    return { code: 0 };
  });
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: cleanRollback.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).rejects.toThrow(/restored 0\.38\.0/i);
  expect(readFileSync(join(home, 'update.failed'), 'utf8').trim()).toBe('0.39.0');
});

test('update lock skips live peers, reclaims dead PIDs, and preserves another owner lock on release', async () => {
  const home = temp();
  const bunDir = temp();
  writeAgents(join(home, 'agents.json'), {
    server: { url: 'https://archive.example.com' },
    collectors: [],
  });
  const lockFile = join(home, 'update.lock');
  writeFileSync(lockFile, `${process.pid}:other-token\n`);
  const { calls, run } = fakeRunner();
  const base = {
    home,
    bunInstallDir: bunDir,
    cliPath: globalCli(bunDir),
    execPath: '/bin/bun',
    run,
    readCurrentVersion: () => '0.38.0',
    fetch: registryFetch('0.39.0'),
  };
  expect(await runUpdate(base)).toEqual({
    version: '0.38.0',
    latest: '0.39.0',
    updated: false,
    reason: 'locked',
  });
  expect(calls).toEqual([]);

  writeFileSync(lockFile, '99999999:dead-token\n');
  expect(await runUpdate(base)).toEqual({ version: '0.38.0', latest: '0.39.0', updated: true });
  expect(existsSync(lockFile)).toBe(false);
});

test('waitWatchInterval exits promptly on version change only for global Bun installs', async () => {
  const bunDir = temp();
  let version = '0.38.0';
  let sleeps = 0;
  const globalResult = await waitWatchInterval(30, () => false, {
    startedVersion: '0.38.0',
    cliPath: globalCli(bunDir),
    bunInstallDir: bunDir,
    readCurrentVersion: () => version,
    sleep: async () => {
      sleeps++;
      if (sleeps === 2) version = '0.39.0';
    },
  });
  expect(globalResult).toEqual({ versionChanged: true });
  expect(sleeps).toBe(2);

  // Checkout watcher ignores version changes on disk (e.g. git pull).
  let checkoutSleeps = 0;
  const checkoutResult = await waitWatchInterval(3, () => false, {
    startedVersion: '0.38.0',
    cliPath: '/Users/me/code/inixiative/archive/src/cli.ts',
    bunInstallDir: bunDir,
    readCurrentVersion: () => '0.39.0',
    sleep: async () => {
      checkoutSleeps++;
    },
  });
  expect(checkoutResult).toEqual({ versionChanged: false });
  expect(checkoutSleeps).toBe(3);
});

test('CLI archive update --dry-run prints version status JSON', async () => {
  const home = temp();
  writeAgents(join(home, 'agents.json'), {
    server: { url: 'https://archive.example.com' },
    collectors: [],
  });
  const printed: unknown[] = [];
  const write = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed.push(JSON.parse(String(chunk)));
    return true;
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = registryFetch('9.9.9');
  try {
    await runCli(['update', '--dry-run', '--home', home]);
  } finally {
    globalThis.fetch = origFetch;
    write.mockRestore();
  }
  expect(printed).toEqual([
    {
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      latest: '9.9.9',
      updated: false,
      reason: 'dry-run',
    },
  ]);
});

test('unhealthy latest server blocks CLI update and missing docker binary degrades to CLI-only update', async () => {
  const home = temp();
  const bunDir = temp();

  // Unhealthy server already on latest refuses both CLI update and up-to-date claim.
  const unhealthyLatest = fakeRunner((argv) =>
    argv[0] === 'docker' && argv.includes('ps')
      ? { stdout: psRow('0.39.0', 'running', 'unhealthy') }
      : {},
  );
  await expect(
    runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: unhealthyLatest.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).rejects.toThrow(/not healthy/i);
  expect(unhealthyLatest.calls.filter((c) => c.argv[1] === 'add')).toEqual([]);

  // Missing docker binary (Bun.spawnSync throws ENOENT) still allows CLI-only update.
  const noDocker = fakeRunner((argv) => {
    if (argv[0] === 'docker') throw new Error('ENOENT: docker');
    return { code: 0 };
  });
  expect(
    await runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: noDocker.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).toEqual({ version: '0.38.0', latest: '0.39.0', updated: true });

  // Custom local image (e.g. archive:local) is never overwritten with a release image.
  const customImage = fakeRunner((argv) =>
    argv[0] === 'docker' && argv.includes('ps')
      ? { stdout: JSON.stringify({ State: 'running', Health: 'healthy', Image: 'archive:local' }) }
      : { code: 0 },
  );
  expect(
    await runUpdate({
      home,
      bunInstallDir: bunDir,
      cliPath: globalCli(bunDir),
      execPath: '/bin/bun',
      run: customImage.run,
      readCurrentVersion: () => '0.38.0',
      fetch: registryFetch('0.39.0'),
    }),
  ).toEqual({ version: '0.38.0', latest: '0.39.0', updated: true });
  expect(customImage.calls.filter((c) => c.argv[2] === 'up' || c.argv[2] === 'pull')).toEqual([]);
});
