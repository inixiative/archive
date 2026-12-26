import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentRunner,
  type AgentsConfig,
  agentStatus,
  agentsConfigSchema,
  agentUnits,
  collectionGroups,
  defaultHome,
  installAgents,
  machineProjects,
  packageCliPath,
  planAgents,
  readAgents,
  readPackageVersion,
  renderPlist,
  renderSystemdUnit,
  uninstallAgents,
} from '../src/agents';
import { runCli } from '../src/cli';
import { archiveRequest } from '../src/client';
import { archiveDestinationSchema, destinationsFile, readTokenFile } from '../src/config';
import { startArchiveServer } from '../src/server';
import { freshStore, testDatabaseUrl } from './db';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-agents-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const collector = {
  name: 'claude-code.kingdom',
  source: 'claude-code' as const,
  directory: '/Users/me/.claude/projects',
  projectId: 'kingdom',
  projectRoots: ['/Users/me/code/kingdom', '/Users/me/code/kingdom & co'],
  worktrees: true,
  atlas: true,
};
const codex = {
  name: 'codex.kingdom',
  source: 'codex' as const,
  directory: '/Users/me/.codex/sessions',
  projectId: 'kingdom',
  projectRoots: ['/Users/me/code/kingdom'],
};
const config: AgentsConfig = {
  server: { url: 'http://127.0.0.1:4700' },
  collectors: [collector, codex],
};
const unitOptions = (home: string) => ({ home, execPath: '/bin/bun', cliPath: '/pkg/src/cli.ts' });

function fakeRunner(
  respond: (argv: string[]) => { code?: number; stdout?: string; stderr?: string } = () => ({}),
) {
  const calls: string[][] = [];
  const run: AgentRunner = (argv) => {
    calls.push(argv);
    const r = respond(argv);
    return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { calls, run };
}

test('many projects sharing several histories need one collector per project and history', () => {
  const collectors = Array.from({ length: 6 }, (_, history) =>
    Array.from({ length: 20 }, (_, project) => ({
      name: `antigravity-${history}.project-${project}`,
      source: 'antigravity',
      directory: `/history/${history}`,
      projectId: `project-${project}`,
      projectRoots: [`/work/${project}`],
    })),
  ).flat();
  const groups = collectionGroups(agentsConfigSchema.parse({ collectors }));
  expect(groups).toHaveLength(6);
  expect(groups.every((group) => group.peers.length === 20)).toBe(true);
});

test('agents schema requires slug names, absolute paths and unique collectors', () => {
  expect(agentsConfigSchema.safeParse(config).success).toBe(true);
  expect(
    agentsConfigSchema.safeParse({ collectors: [{ ...collector, name: 'Bad Name' }] }).success,
  ).toBe(false);
  expect(
    agentsConfigSchema.safeParse({ collectors: [{ ...collector, projectRoots: ['relative'] }] })
      .success,
  ).toBe(false);
  expect(
    agentsConfigSchema.safeParse({ collectors: [{ ...collector, projectRoots: [] }] }).success,
  ).toBe(false);
  expect(agentsConfigSchema.safeParse({ collectors: [collector, collector] }).success).toBe(false);
  expect(agentsConfigSchema.safeParse({ collectors: [], extra: 1 }).success).toBe(false);
});

test('one unit runs every collector, with the runtime and --home only when non-default', () => {
  expect(packageCliPath()).toBe(join(import.meta.dir, '..', 'src', 'cli.ts'));
  const home = '/tmp/archive-home';
  const units = agentUnits(config, unitOptions(home));
  expect(units.map((u) => u.label)).toEqual(['com.inixiative.archive.collect']);
  expect(units[0]!.args.slice(2)).toEqual(['collect', '--watch', '--home', home]);
  expect(units[0]!.stdout).toBe(`${home}/logs/com.inixiative.archive.collect.out.log`);
  expect(agentUnits({ collectors: [codex] }, unitOptions(defaultHome()))[0]!.args).toEqual([
    '/bin/bun',
    '/pkg/src/cli.ts',
    'collect',
    '--watch',
  ]);
  expect(agentUnits({ collectors: [] }, unitOptions(home))).toEqual([]);
});

test('plist and systemd unit rendering', () => {
  const [unit] = agentUnits(config, unitOptions('/tmp/h'));
  const plist = renderPlist(unit!);
  expect(renderPlist({ ...unit!, args: [...unit!.args, 'a & <b>'] })).toContain(
    '<string>a &amp; &lt;b&gt;</string>',
  );
  expect(plist).toContain('<key>Label</key>\n  <string>com.inixiative.archive.collect</string>');
  expect(plist).toContain('<string>--watch</string>');
  expect(plist).toContain('<key>KeepAlive</key>\n  <true/>');
  expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
  expect(plist).toContain('<key>ThrottleInterval</key>\n  <integer>30</integer>');
  expect(plist).toContain('<key>WorkingDirectory</key>\n  <string>/tmp/h</string>');
  expect(plist).toContain(
    '<key>StandardErrorPath</key>\n  <string>/tmp/h/logs/com.inixiative.archive.collect.err.log</string>',
  );
  if (process.platform === 'darwin') {
    const file = join(temp(), 'unit.plist');
    writeFileSync(file, plist);
    expect(Bun.spawnSync(['plutil', '-lint', file]).exitCode).toBe(0);
  }
  const service = renderSystemdUnit({ ...unit!, args: [...unit!.args, '100%', '$HOME', 'a"b'] });
  expect(service).toContain('ExecStart="/bin/bun" "/pkg/src/cli.ts" "collect"');
  expect(service).toContain('"100%%" "$$HOME" "a\\"b"');
  expect(service).toContain('Restart=always\nRestartSec=30');
  expect(service).toContain(
    'StandardOutput=append:/tmp/h/logs/com.inixiative.archive.collect.out.log',
  );
  expect(service).toContain('WantedBy=default.target');
});

test('planning writes changed units, keeps identical ones and removes only undeclared Archive units', () => {
  const units = agentUnits(
    { ...config, router: {} },
    { ...unitOptions('/tmp/h'), claudeBin: '/bin/claude' },
  );
  const plan = planAgents(
    units,
    [
      { label: 'com.inixiative.archive.collect', content: renderPlist(units[0]!) },
      { label: 'com.inixiative.archive.route', content: 'old' },
      // The units of one process per collector, from before every collector ran in one.
      { label: 'com.inixiative.archive.collect.claude-code.kingdom', content: 'old' },
      { label: 'com.inixiative.archive.collect.codex.kingdom' },
      { label: 'com.inixiative.foundry' },
    ],
    'darwin',
    '/LA',
  );
  expect(plan.unchanged).toEqual(['com.inixiative.archive.collect']);
  expect(plan.write.map((w) => w.file)).toEqual(['/LA/com.inixiative.archive.route.plist']);
  expect(plan.remove).toEqual([
    'com.inixiative.archive.collect.claude-code.kingdom',
    'com.inixiative.archive.collect.codex.kingdom',
  ]);
});

test('launchd install writes plists, reloads with I/O error retry, prunes and uninstalls', () => {
  const home = temp(),
    dir = join(temp(), 'LaunchAgents');
  mkdirSync(dir);
  writeFileSync(join(dir, 'com.inixiative.archive.collect.gone.plist'), 'stale');
  writeFileSync(join(dir, 'com.inixiative.foundry.plist'), 'other');
  let failures = 1;
  const { calls, run } = fakeRunner((argv) => {
    if (argv[1] === 'bootstrap' && argv[3]!.endsWith('archive.collect.plist') && failures-- > 0)
      return { code: 5, stderr: 'Bootstrap failed: 5: Input/output error' };
    if (argv[1] === 'print') return { stdout: 'state = running\n\tpid = 4242\n' };
    return {};
  });
  const options = {
    dir,
    run,
    uid: 501,
    sleep: () => {},
    platform: 'darwin' as const,
    ...unitOptions(home),
  };
  const result = installAgents(config, options);
  expect(result.removed).toEqual(['com.inixiative.archive.collect.gone']);
  expect(result.loaded).toEqual(['com.inixiative.archive.collect']);
  expect(existsSync(join(dir, 'com.inixiative.archive.collect.gone.plist'))).toBe(false);
  expect(existsSync(join(dir, 'com.inixiative.foundry.plist'))).toBe(true);
  expect(readFileSync(join(dir, 'com.inixiative.archive.collect.plist'), 'utf8')).toContain(
    '<string>collect</string>',
  );
  expect(existsSync(join(home, 'logs'))).toBe(true);
  const commands = calls.map((c) => c.slice(0, 3).join(' '));
  expect(commands[0]).toBe('launchctl bootout gui/501/com.inixiative.archive.collect.gone');
  expect(commands.filter((c) => c === 'launchctl bootstrap gui/501')).toHaveLength(2);
  expect(calls).toContainEqual(['launchctl', 'bootout', 'gui/501/com.inixiative.archive.collect']);

  calls.length = 0;
  const again = installAgents(config, options);
  expect(again).toMatchObject({ loaded: [], removed: [] });
  expect(again.unchanged).toEqual(['com.inixiative.archive.collect']);
  expect(calls.every((c) => c[1] === 'print')).toBe(true);

  writeFileSync(
    join(home, 'logs', 'com.inixiative.archive.collect.out.log'),
    'one\n{\n  "imported": 1\n}\n',
  );
  const status = agentStatus(config, options);
  expect(status.find((s) => s.label === 'com.inixiative.archive.collect')).toMatchObject({
    declared: true,
    installed: true,
    loaded: true,
    pid: 4242,
    lastOut: '{"imported":1}',
  });

  expect(() =>
    installAgents(config, {
      ...options,
      run: fakeRunner((argv) =>
        argv[1] === 'bootstrap' ? { code: 1, stderr: 'nope' } : { code: 1 },
      ).run,
    }),
  ).toThrow('bootstrap failed');

  expect(uninstallAgents(options).removed).toEqual(['com.inixiative.archive.collect']);
  expect(existsSync(join(dir, 'com.inixiative.foundry.plist'))).toBe(true);
  expect(existsSync(join(dir, 'com.inixiative.archive.collect.plist'))).toBe(false);
});

test('systemd install reloads the daemon and enables units', () => {
  const home = temp(),
    dir = join(temp(), 'systemd');
  const { calls, run } = fakeRunner((argv) =>
    argv[2] === 'show' ? { stdout: 'ActiveState=active\nMainPID=7\n' } : {},
  );
  const options = { dir, run, platform: 'linux' as const, ...unitOptions(home) };
  const service = 'com.inixiative.archive.collect';
  installAgents({ collectors: [codex] }, options);
  expect(existsSync(join(dir, `${service}.service`))).toBe(true);
  expect(calls).toEqual([
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', `${service}.service`],
    ['systemctl', '--user', 'restart', `${service}.service`],
  ]);
  calls.length = 0;
  expect(installAgents({ collectors: [] }, options).removed).toEqual([service]);
  expect(calls).toEqual([
    ['systemctl', '--user', 'disable', '--now', `${service}.service`],
    ['systemctl', '--user', 'daemon-reload'],
  ]);
});

test('agents CLI edits agents.json declaratively', async () => {
  const home = temp();
  const cli = (...args: string[]) => runCli(['agents', ...args, '--home', home]);
  await cli(
    'add-collector',
    '--name',
    'codex.archive',
    '--source',
    'codex',
    '--project-id',
    'archive',
    '--project-root',
    '/w/archive',
    '--worktrees',
  );
  await cli(
    'add-collector',
    '--name',
    'claude',
    '--source',
    'claude-code',
    '--project-id',
    'p',
    '--project-root',
    '/w/a',
    '--project-root',
    '/w/b',
    '--directory',
    '/h/claude',
    '--atlas',
  );
  await cli(
    'add-collector',
    '--name',
    'codex.archive',
    '--source',
    'codex',
    '--project-id',
    'archive2',
    '--project-root',
    '/w/archive',
  );
  await cli('server', '--url', 'http://127.0.0.1:4799');
  const file = join(home, 'agents.json');
  expect(readAgents(file)).toEqual({
    server: { url: 'http://127.0.0.1:4799' },
    collectors: [
      {
        name: 'claude',
        source: 'claude-code',
        directory: '/h/claude',
        projectId: 'p',
        projectRoots: ['/w/a', '/w/b'],
        atlas: true,
      },
      {
        name: 'codex.archive',
        source: 'codex',
        directory: join(homedir(), '.codex/sessions'),
        projectId: 'archive2',
        projectRoots: ['/w/archive'],
      },
    ],
  });
  await cli('remove-collector', '--name', 'claude');
  expect(readAgents(file)).toMatchObject({ collectors: [{ name: 'codex.archive' }] });
  await expect(cli('server')).rejects.toThrow('--url');
  // The router's per-wake cap is written for the unit to pass on as `route --watch --limit`.
  await cli('router', '--limit', '40', '--concurrency', '3');
  expect(readAgents(file)?.router).toEqual({ concurrency: 3, limit: 40 });
  await cli('router');
  expect(readAgents(file)?.router).toEqual({});
  await cli('router', 'off');
  expect(readAgents(file)?.router).toBeUndefined();
  await expect(runCli(['agents', 'install', '--home', temp()])).rejects.toThrow('agents.json');
});

test('token files: exactly one credential source, private regular file, read at request time', async () => {
  const dir = temp();
  const file = join(dir, 'archive.token');
  const base = { kind: 'archive', organizationId: 'p', url: 'https://a.example/' };
  expect(archiveDestinationSchema.safeParse({ ...base, tokenFile: file }).success).toBe(true);
  expect(archiveDestinationSchema.safeParse({ ...base, tokenFile: 'relative.token' }).success).toBe(
    false,
  );
  expect(
    archiveDestinationSchema.safeParse({ ...base, tokenFile: file, tokenEnv: 'X_TOKEN' }).success,
  ).toBe(false);
  expect(archiveDestinationSchema.safeParse(base).success).toBe(false);

  const token = 'synthetic-archive-token-file-000000000000';
  writeFileSync(file, `${token}\n`, { mode: 0o644 });
  expect(() => readTokenFile(file)).toThrow('0600');
  chmodSync(file, 0o600);
  expect(readTokenFile(file)).toBe(token);
  const link = join(dir, 'link.token');
  symlinkSync(file, link);
  expect(() => readTokenFile(link)).toThrow();

  await freshStore('serve');
  const instance = await startArchiveServer({
    databaseUrl: testDatabaseUrl('serve'),
    token,
    port: 0,
  });
  try {
    const destination = archiveDestinationSchema.parse({
      ...base,
      url: instance.server.url.href,
      tokenFile: file,
    });
    if (destination.kind !== 'archive') throw new Error('Expected a direct Archive destination');
    writeFileSync(file, 'wrong\n');
    await expect(
      archiveRequest(destination, 'search', { query: '', projectId: 'p' }),
    ).rejects.toThrow('401');
    writeFileSync(file, `${token}\n`);
    expect(
      (await archiveRequest(destination, 'search', { query: '', projectId: 'p' })).data.archives,
    ).toEqual([]);

    const home = temp();
    await runCli([
      'connect',
      '--home',
      home,
      '--url',
      instance.server.url.href,
      '--organization-id',
      'p',
      '--token-file',
      file,
    ]);
    const saved = JSON.parse(readFileSync(destinationsFile(home), 'utf8'));
    expect(saved).toEqual({
      organizations: [{ id: 'p', projects: [] }],
      destinations: [
        { organizationId: 'p', url: instance.server.url.href, tokenFile: file, kind: 'archive' },
      ],
      publish: 'off',
      cleanup: 'off',
      cleanupFor: {},
      personalSpans: 'hold',
    });
  } finally {
    await instance.close();
  }
});

test('a catch-all collector is unrouted with no roots; a named collector is routed against its source peers', () => {
  const catchAll = {
    name: 'claude-code.unrouted',
    source: 'claude-code' as const,
    directory: '/Users/me/.claude/projects',
    projectId: 'unrouted',
    projectRoots: [],
    catchAll: true,
  };
  const withCatchAll = {
    ...config,
    exclude: ['/Users/me/scratch'],
    collectors: [collector, codex, catchAll],
  };
  expect(agentsConfigSchema.safeParse(withCatchAll).success).toBe(true);
  expect(
    agentsConfigSchema.safeParse({ collectors: [{ ...catchAll, projectId: 'kingdom' }] }).success,
  ).toBe(false);
  expect(
    agentsConfigSchema.safeParse({ collectors: [{ ...catchAll, projectRoots: ['/w'] }] }).success,
  ).toBe(false);
  expect(
    agentsConfigSchema.safeParse({ collectors: [{ ...collector, projectId: 'unrouted' }] }).success,
  ).toBe(false);
  const [plan] = collectionGroups(withCatchAll, 'claude-code.unrouted');
  if (!plan) throw new Error('Expected a group');
  expect(plan.only).toBe(1);
  expect(plan.peers[1]).toMatchObject({ catchAll: true, projectId: 'unrouted' });
  expect(plan.peers.map((p) => p.projectId)).toEqual(['kingdom', 'unrouted']);
  // Without a name, every history is a group, run for every collector.
  expect(collectionGroups(withCatchAll).map((g) => [g.names, g.only])).toEqual([
    [['claude-code.kingdom', 'claude-code.unrouted'], undefined],
    [['codex.kingdom'], undefined],
  ]);
  expect(plan.filters.exclude).toContain('/Users/me/scratch');
  expect(plan.filters.exclude).toContain('**/decision-receipts');
  expect(plan.projects.map((p) => p.projectId)).toEqual(['kingdom', 'kingdom']);
  expect(plan.server).toEqual({ url: 'http://127.0.0.1:4700' });
  // A collector over another history directory is not a peer.
  const elsewhere = {
    ...collector,
    name: 'claude-code.work',
    directory: '/Users/me/.claude-work/projects',
  };
  expect(
    collectionGroups(
      { collectors: [collector, elsewhere, catchAll] },
      'claude-code.work',
    )[0]!.peers.map((p) => p.directory),
  ).toEqual(['/Users/me/.claude-work/projects']);
  expect(() => collectionGroups(withCatchAll, 'missing')).toThrow('No collector named missing');
  expect(
    archiveDestinationSchema.safeParse({
      kind: 'archive',
      projectId: 'unrouted',
      url: 'https://a.example/',
      tokenEnv: 'T',
    }).success,
  ).toBe(false);
});

test('a unit that fails to load does not stop the others, and is reloaded by the next install', () => {
  const home = temp(),
    dir = join(temp(), 'LaunchAgents');
  mkdirSync(dir);
  const collectFile = join(dir, 'com.inixiative.archive.collect.plist');
  const routeFile = join(dir, 'com.inixiative.archive.route.plist');
  // Both units run an older version.
  writeFileSync(collectFile, 'old collect');
  writeFileSync(routeFile, 'old route');
  const running = new Set(['collect', 'route']);
  const failing = new Set(['route']);
  const run: AgentRunner = (argv) => {
    const name = (argv.at(-1) ?? '').replace(/.*com\.inixiative\.archive\.|\.plist$/g, '');
    if (argv[1] === 'print') return { code: running.has(name) ? 0 : 1, stdout: '', stderr: '' };
    if (argv[1] === 'bootout') running.delete(name);
    if (argv[1] === 'bootstrap') {
      if (failing.has(name)) return { code: 1, stdout: '', stderr: 'nope' };
      running.add(name);
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const options = {
    dir,
    run,
    uid: 501,
    sleep: () => {},
    platform: 'darwin' as const,
    ...unitOptions(home),
  };
  const routed = { ...config, router: {} };
  expect(() => installAgents(routed, options)).toThrow('com.inixiative.archive.route');
  // The unit that loaded runs the new file; the one that failed keeps its old file.
  expect(readFileSync(collectFile, 'utf8')).toContain('<string>--watch</string>');
  expect(readFileSync(routeFile, 'utf8')).toBe('old route');
  failing.clear();
  const again = installAgents(routed, options);
  expect(again.loaded).toEqual(['com.inixiative.archive.route']);
  expect(again.unchanged).toEqual(['com.inixiative.archive.collect']);
  expect(readFileSync(routeFile, 'utf8')).toContain('<string>route</string>');
});

test('machineProjects: every non-catch-all project and its checkout roots', () => {
  const project = (name: string, projectId: string, root: string, catchAll = false) => ({
    name,
    source: 'claude-code' as const,
    directory: '/Users/someone/.claude/projects',
    projectId,
    projectRoots: [root],
    ...(catchAll ? { catchAll: true } : {}),
  });
  expect(
    machineProjects({
      collectors: [
        project('claude-code.template', 'template', '/nonexistent/template'),
        project('claude-code.unrouted', 'unrouted', '/nonexistent', true),
      ],
    }),
  ).toEqual([{ projectId: 'template', roots: new Set(['/nonexistent/template']) }]);
});

test('collect with no flags runs every collector; a failing history stops only itself; --watch re-reads agents.json, says when a failure clears and beats hourly', async () => {
  const token = 'synthetic-archive-collect-token-00000000';
  await freshStore('serve');
  const instance = await startArchiveServer({
    databaseUrl: testDatabaseUrl('serve'),
    token,
    port: 0,
  });
  const home = temp();
  const claude = join(temp(), 'projects');
  const codexHistory = join(temp(), 'sessions');
  const museHistory = join(temp(), 'muse');
  mkdirSync(claude);
  mkdirSync(codexHistory);
  writeFileSync(join(home, 'server.token'), `${token}\n`);
  const session = (id: string, cwd: string) =>
    writeFileSync(
      join(claude, `${id}.jsonl`),
      JSON.stringify({
        sessionId: id,
        cwd,
        type: 'user',
        uuid: `${id}-1`,
        message: { content: 'Work' },
      }),
    );
  session('k', '/w/kingdom');
  session('t', '/w/tribe');
  writeFileSync(
    join(codexHistory, 'c.jsonl'),
    [
      { type: 'session_meta', payload: { id: 'c', cwd: '/w/kingdom' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n'),
  );
  const collector = (
    name: string,
    projectId: string,
    source: 'claude-code' | 'codex' | 'muse' = 'claude-code',
    directory = claude,
  ) => ({ name, source, directory, projectId, projectRoots: [`/w/${projectId}`] });
  const kingdom = collector('claude-code.kingdom', 'kingdom');
  const codexKingdom = collector('codex.kingdom', 'kingdom', 'codex', codexHistory);
  // Declared first: its history directory does not exist yet.
  const muse = collector('muse.kingdom', 'kingdom', 'muse', museHistory);
  const file = join(home, 'agents.json');
  const agents = (collectors: AgentsConfig['collectors']) =>
    writeFileSync(file, JSON.stringify({ server: { url: instance.server.url.href }, collectors }));
  agents([muse, kingdom, codexKingdom]);
  // The CLI's output, one JSON value a write; anything else written passes through.
  const printed: unknown[] = [];
  const passThrough = process.stdout.write.bind(process.stdout);
  const write = spyOn(process.stdout, 'write').mockImplementation((chunk, ...rest) => {
    const text = String(chunk);
    if (!/^[[{]/.test(text)) return passThrough(chunk, ...(rest as []));
    printed.push(JSON.parse(text));
    return true;
  });
  const errors: unknown[] = [];
  const error = spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(JSON.parse(String(line)));
  });
  const totals = (counts: Record<string, number>) => ({
    imported: 0,
    unchanged: 0,
    held: 0,
    dropped: 0,
    failed: 0,
    ...counts,
  });
  const museFailed = {
    collect: 'failed',
    collectors: ['muse.kingdom'],
    error: expect.stringContaining('no such file or directory'),
  };
  try {
    // One run: the missing history is reported, the others still run, and the run fails.
    await runCli(['collect', '--home', home]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(errors).toEqual([museFailed]);
    expect(printed).toEqual([
      {
        ms: expect.any(Number),
        totals: totals({ imported: 2 }),
        collectors: {
          'claude-code.kingdom': expect.objectContaining({ imported: 1, skipped: 1 }),
          'codex.kingdom': expect.objectContaining({ imported: 1 }),
        },
      },
    ]);
    const projects = async () =>
      (await instance.store.list({ exempt: 'include' }))
        .map((a) => `${a.source}:${a.sessionId}:${a.projectId}`)
        .sort();
    expect(await projects()).toEqual(['claude-code:k:kingdom', 'codex:c:kingdom']);
    // A repair runs every history too, and reports the one it could not read.
    printed.length = errors.length = 0;
    await runCli(['repair', '--home', home]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    const { collect: _, ...repairFailed } = museFailed;
    expect(errors).toEqual([{ repair: 'failed', ...repairFailed }]);
    expect(printed).toEqual([
      [
        expect.objectContaining({ collector: 'claude-code.kingdom', unchanged: 1 }),
        expect.objectContaining({ collector: 'codex.kingdom', unchanged: 1 }),
      ],
    ]);

    // Watching, 30 one-second waits a scan:
    // 1 prints everything and the failure; 2 prints nothing; before 3 the muse history appears
    // and a collector is declared: 3 prints the recovery and the new collector's import; 4 prints
    // nothing; before 5 an hour passes: 5 prints the heartbeat.
    printed.length = errors.length = 0;
    let waits = 0;
    let offset = 0;
    const wait = Bun.sleep;
    const realNow = Date.now;
    const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms) => {
      if (ms !== 1000) return wait(ms);
      waits++;
      if (waits === 31) {
        mkdirSync(museHistory);
        agents([muse, kingdom, collector('claude-code.tribe', 'tribe'), codexKingdom]);
      }
      if (waits === 91) offset = 61 * 60_000;
      if (waits >= 121) process.emit('SIGTERM');
    });
    try {
      await runCli(['collect', '--watch', '--home', home]);
    } finally {
      sleep.mockRestore();
      clock.mockRestore();
    }
    expect(errors).toEqual([museFailed, { collect: 'recovered', collectors: ['muse.kingdom'] }]);
    expect(printed).toEqual([
      {
        ms: expect.any(Number),
        totals: totals({ unchanged: 2 }),
        collectors: {
          'claude-code.kingdom': expect.objectContaining({ unchanged: 1, skipped: 1 }),
          'codex.kingdom': expect.objectContaining({ unchanged: 1 }),
        },
      },
      {
        ms: expect.any(Number),
        totals: totals({ imported: 1, unchanged: 2 }),
        collectors: {
          'muse.kingdom': expect.objectContaining({ imported: 0 }),
          'claude-code.tribe': expect.objectContaining({ imported: 1 }),
        },
      },
      { heartbeat: true, ms: expect.any(Number), collectors: 4, totals: totals({ unchanged: 3 }) },
    ]);
    expect(await projects()).toEqual([
      'claude-code:k:kingdom',
      'claude-code:t:tribe',
      'codex:c:kingdom',
    ]);
  } finally {
    process.exitCode = 0;
    write.mockRestore();
    error.mockRestore();
    await instance.close();
  }
}, 60_000);

test('updater unit preserves caller PATH order, strips relative entries, escapes systemd env, and toggles via agents updater', async () => {
  const home = temp();
  const units = agentUnits(
    { collectors: [codex], updater: {} },
    { ...unitOptions(home), searchPath: '/custom/bin:/usr/local/bin:/usr/bin' },
  );
  const update = units.find((u) => u.label === 'com.inixiative.archive.update');
  expect(update).toBeDefined();
  expect(update!.args.slice(2)).toEqual(['update', '--watch', '--home', home]);
  expect(update!.env?.PATH).toBe('/custom/bin:/usr/local/bin:/usr/bin');

  // Default PATH keeps caller entries ahead of dirname(execPath) and drops relative entries like `.`.
  const previousPath = process.env.PATH;
  process.env.PATH = '.:/Users/me/.local/bin:/usr/local/bin:relative/dir';
  try {
    const ordered = agentUnits(
      { collectors: [codex], updater: {} },
      { home, execPath: '/Users/me/.bun/bin/bun', cliPath: '/pkg/src/cli.ts' },
    ).find((u) => u.label === 'com.inixiative.archive.update');
    expect(ordered?.env?.PATH).toBe('/Users/me/.local/bin:/usr/local/bin:/Users/me/.bun/bin');
  } finally {
    process.env.PATH = previousPath;
  }

  const plist = renderPlist(update!);
  expect(plist).toContain('<key>EnvironmentVariables</key>');
  expect(plist).toContain(
    '<key>PATH</key>\n    <string>/custom/bin:/usr/local/bin:/usr/bin</string>',
  );
  if (process.platform === 'darwin') {
    const file = join(temp(), 'update.plist');
    writeFileSync(file, plist);
    expect(Bun.spawnSync(['plutil', '-lint', file]).exitCode).toBe(0);
  }

  const service = renderSystemdUnit({ ...update!, env: { PATH: '/opt/$dir/100%:/usr/bin' } });
  expect(service).toContain('Environment="PATH=/opt/$dir/100%%:/usr/bin"');
  expect(readPackageVersion()).toMatch(/^\d+\.\d+\.\d+$/);

  const dir = temp();
  const { run } = fakeRunner();
  const installed = installAgents(
    { collectors: [codex], updater: {} },
    { dir, platform: 'darwin', uid: 501, run, ...unitOptions(home) },
  );
  expect(installed.loaded).toContain('com.inixiative.archive.update');
  const uninstalled = uninstallAgents({ home, dir, platform: 'darwin', uid: 501, run });
  expect(uninstalled.removed).toContain('com.inixiative.archive.update');

  const printed: unknown[] = [];
  const write = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed.push(JSON.parse(String(chunk)));
    return true;
  });
  try {
    await runCli(['agents', 'updater', '--home', home]);
    expect(readAgents(join(home, 'agents.json'))?.updater).toEqual({});
    await runCli(['agents', 'updater', 'off', '--home', home]);
    expect(readAgents(join(home, 'agents.json'))?.updater).toBeUndefined();
  } finally {
    write.mockRestore();
  }
});
