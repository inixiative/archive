import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type CollectionGroup,
  type CollectionSource,
  collectionRoots,
  defaultExclusions,
  excludeGlob,
  type FolderFilters,
  folderGlob,
  git,
  UNROUTED,
} from './collector';
import { writeFileAtomic } from './config';
import type { ProjectMap } from './evidence';
import { TRANSCRIPT_SOURCES, type TranscriptSource } from './import';
import { repositorySlug } from './tags';

export const defaultHome = () => join(homedir(), '.local/share/archive');
export const AGENT_LABEL_PREFIX = 'com.inixiative.archive.';
/** History each provider writes by default. */
export const defaultHistoryDirectory = (source: TranscriptSource) =>
  join(
    homedir(),
    {
      antigravity: '.gemini/antigravity/conversations',
      codex: '.codex/sessions',
      'claude-code': '.claude/projects',
      muse: '.local/share/muse/sessions',
    }[source],
  );

const absolute = z.string().max(4096).refine(isAbsolute, 'Path must be absolute');
/** Folder globs, normalized; an empty entry is refused, never read as "all". */
const folderGlobs = (normalize: (entry: string) => string) =>
  z
    .array(
      z
        .string()
        .max(4096)
        .transform((entry, ctx) => {
          try {
            return normalize(entry);
          } catch (error) {
            ctx.addIssue({ code: 'custom', message: (error as Error).message });
            return z.NEVER;
          }
        }),
    )
    .max(100);
export const collectorAgentSchema = z
  .strictObject({
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
    source: z.enum(TRANSCRIPT_SOURCES),
    directory: absolute,
    projectId: z.string().min(1).max(256),
    projectRoots: z.array(absolute).max(100),
    /**
     * Where this project's checkouts used to live (`~/Desktop/inixiative/template`): evidence
     * resolves paths there to the project. Nothing is collected or routed from them.
     */
    formerRoots: z.array(absolute).max(100).optional(),
    worktrees: z.boolean().optional(),
    subdirectories: z.boolean().optional(),
    /** Every session no other collector of this source claims; projectId `unrouted`, never synced. */
    catchAll: z.boolean().optional(),
    atlas: z.boolean().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.catchAll && (c.projectId !== UNROUTED || c.projectRoots.length))
      ctx.addIssue({
        code: 'custom',
        message: `A catch-all collector has projectId ${UNROUTED} and no roots`,
      });
    if (!c.catchAll && (c.projectId === UNROUTED || !c.projectRoots.length))
      ctx.addIssue({
        code: 'custom',
        message: `A collector needs a root and a projectId other than ${UNROUTED}`,
      });
  });
export const agentsConfigSchema = z
  .strictObject({
    /** The Archive server collectors write to; the token is the home's `server.token`. */
    server: z.strictObject({ url: z.url() }).optional(),
    /** Only sessions in folders these globs name are collected, by any collector. */
    include: folderGlobs(folderGlob).optional(),
    /** Never collected, by any collector; added to the default exclusions (decision receipts). */
    exclude: folderGlobs(excludeGlob).optional(),
    collectors: z.array(collectorAgentSchema).max(100),
    /**
     * The routing scheduler (`archive route --watch`), installed beside the collectors when
     * declared: it plans sessions on the machine's personal Claude login and applies the plans.
     */
    router: z
      .strictObject({
        concurrency: z.number().int().min(1).max(8).optional(),
        /** Sessions one wake plans at most (`route --watch --limit`); the rest wait for the next. */
        limit: z.number().int().min(1).max(10_000).optional(),
      })
      .optional(),
    /**
     * The local auto-updater (`archive update --watch`), installed beside the collectors when
     * declared: it polls npm for newer released versions and updates the local server and CLI.
     */
    updater: z.strictObject({}).optional(),
  })
  .refine(
    (c) => new Set(c.collectors.map((x) => x.name)).size === c.collectors.length,
    'Collector names must be unique',
  );
export type AgentsConfig = z.infer<typeof agentsConfigSchema>;
export type CollectorAgent = z.infer<typeof collectorAgentSchema>;

export const readAgents = (file: string): AgentsConfig | undefined =>
  existsSync(file) ? agentsConfigSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : undefined;
export function writeAgents(file: string, input: AgentsConfig) {
  const config = agentsConfigSchema.parse(input);
  writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  return config;
}
export function upsertCollector(config: AgentsConfig | undefined, collector: CollectorAgent) {
  const collectors = (config?.collectors ?? []).filter((c) => c.name !== collector.name);
  return { ...config, collectors: [...collectors, collectorAgentSchema.parse(collector)] };
}

export interface AgentUnit {
  label: string;
  /** Full argv: runtime, CLI entrypoint, command. */
  args: string[];
  workingDirectory: string;
  stdout: string;
  stderr: string;
  /** Environment variables baked into the supervisor unit when it needs tools off launchd's bare PATH. */
  env?: Record<string, string>;
}
export interface AgentUnitOptions {
  home: string;
  execPath?: string;
  /** Defaults to this package's own CLI, wherever it is installed. */
  cliPath?: string;
  /** The Claude CLI the router runs; defaults to the one on PATH now. */
  claudeBin?: string;
  /** PATH embedded in units that invoke external tools (docker, bun); defaults to the install-time PATH. */
  searchPath?: string;
}
export const packageCliPath = () => fileURLToPath(new URL('./cli.ts', import.meta.url));
export const readPackageVersion = () =>
  (
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    }
  ).version;

/**
 * Install-time PATH for supervisor units that invoke external tools (`docker`, `bun`). Preserves
 * caller PATH order first (dropping relative entries), then appends the runtime's directory so
 * `bun` is reachable without shadowing binaries earlier on the user's PATH.
 */
function agentSearchPath(execPath = process.execPath, currentPath = process.env.PATH ?? '') {
  const entries = [
    ...currentPath.split(':').filter((entry) => entry.length > 0 && isAbsolute(entry)),
    ...(isAbsolute(execPath) ? [dirname(execPath)] : []),
  ];
  return [...new Set(entries)].join(':');
}

const source = (c: CollectorAgent): CollectionSource => ({
  directory: c.directory,
  source: c.source,
  projectRoots: c.projectRoots,
  projectId: c.projectId,
  ...(c.worktrees ? { worktrees: true } : {}),
  ...(c.subdirectories ? { subdirectories: true } : {}),
  ...(c.catchAll ? { catchAll: true } : {}),
  ...(c.atlas ? { atlas: true } : {}),
});

/**
 * Every project on the machine and the directories that are its checkouts (worktrees included,
 * read now), as the collectors tag `project:` with: what `projectPaths` resolves paths against.
 */
export function machineProjects(config: AgentsConfig) {
  return config.collectors
    .filter((c) => !c.catchAll)
    .map((c) => ({ projectId: c.projectId, roots: collectionRoots(source(c)) }));
}

/**
 * The project map the server computes evidence under (`projects/set`): every project's roots and
 * worktrees, read now, and the GitHub repositories its checkouts' `origin` points at.
 */
export function machineProjectMap(config: AgentsConfig): ProjectMap {
  const roots = new Map<string, Set<string>>();
  const worktrees = new Map<string, Set<string>>();
  const former = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, projectId: string, paths: Iterable<string>) => {
    const set = into.get(projectId) ?? new Set<string>();
    for (const path of paths) set.add(path);
    into.set(projectId, set);
  };
  for (const collector of config.collectors.filter((c) => !c.catchAll)) {
    const declared = collectionRoots({ ...source(collector), worktrees: false });
    add(roots, collector.projectId, declared);
    add(
      former,
      collector.projectId,
      (collector.formerRoots ?? []).map((root) => resolve(root)),
    );
    add(
      worktrees,
      collector.projectId,
      [...collectionRoots(source(collector))].filter((root) => !declared.has(root)),
    );
  }
  const remotes = new Map<string, string | undefined>();
  return {
    projects: [...roots]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([projectId, set]) => {
        const sorted = [...set].sort();
        const repositories = new Set<string>();
        for (const root of sorted) {
          if (!remotes.has(root)) {
            const url = git(root, 'remote', 'get-url', 'origin');
            remotes.set(root, url?.includes('github.com') ? repositorySlug(url) : undefined);
          }
          const repository = remotes.get(root);
          if (repository) repositories.add(repository);
        }
        const found = [...(worktrees.get(projectId) ?? [])].filter((w) => !set.has(w)).sort();
        const formerRoots = [...(former.get(projectId) ?? [])].sort();
        return {
          projectId,
          roots: sorted,
          ...(found.length ? { worktrees: found } : {}),
          ...(formerRoots.length ? { formerRoots } : {}),
          repositories: [...repositories].sort(),
        };
      }),
  };
}

/**
 * The collectors of agents.json by history: one group per source and directory, each with its
 * peers (in declared order), the folder filters, every project on the machine (for `project:`
 * tags) and the server. Collectors over the same history compete for its sessions; another
 * directory is another history. With a name, only that collector's group, run for it alone.
 */
export function collectionGroups(config: AgentsConfig, name?: string): CollectionGroup[] {
  const filters: FolderFilters = {
    ...(config.include?.length ? { include: config.include } : {}),
    exclude: [...defaultExclusions(), ...(config.exclude ?? [])],
  };
  const projects = config.collectors.filter((c) => !c.catchAll).map(source);
  const histories = new Map<string, CollectorAgent[]>();
  for (const collector of config.collectors) {
    const key = JSON.stringify([collector.source, resolve(collector.directory)]);
    histories.set(key, [...(histories.get(key) ?? []), collector]);
  }
  const groups = [...histories.values()].map((named) => ({
    names: named.map((c) => c.name),
    peers: named.map(source),
    filters,
    projects,
    ...(config.server ? { server: config.server } : {}),
  }));
  if (name === undefined) return groups;
  const group = groups.find((g) => g.names.includes(name));
  if (!group) throw new Error(`No collector named ${name} in agents.json`);
  return [{ ...group, only: group.names.indexOf(name) }];
}

/**
 * Sessions the router plans per wake by default. About 22k tokens a session with the sensitivity
 * pass on (measured 2026-11-01), so a wake stays near 0.7M.
 */
export const ROUTER_WAKE_LIMIT = 30;

/**
 * The supervised units: one collector process (`collect --watch`) running every declared
 * collector, re-reading agents.json each scan so edits apply live, and the router when declared.
 */
export function agentUnits(config: AgentsConfig, options: AgentUnitOptions): AgentUnit[] {
  const home = resolve(options.home);
  const execPath = options.execPath ?? process.execPath;
  const searchPath = options.searchPath ?? agentSearchPath(execPath);
  const claudeBin = config.router
    ? (options.claudeBin ?? Bun.which('claude') ?? undefined)
    : undefined;
  const base = [execPath, options.cliPath ?? packageCliPath()];
  const homeArgs = home === resolve(defaultHome()) ? [] : ['--home', home];
  const unit = (suffix: string, command: string[], env?: Record<string, string>): AgentUnit => {
    const label = AGENT_LABEL_PREFIX + suffix;
    return {
      label,
      args: [...base, ...command, ...homeArgs],
      workingDirectory: home,
      stdout: join(home, 'logs', `${label}.out.log`),
      stderr: join(home, 'logs', `${label}.err.log`),
      ...(env ? { env } : {}),
    };
  };
  const updaterEnv: Record<string, string> = {
    ...(searchPath ? { PATH: searchPath } : {}),
    ...(process.env.BUN_INSTALL ? { BUN_INSTALL: process.env.BUN_INSTALL } : {}),
  };
  return [
    ...(config.collectors.length ? [unit('collect', ['collect', '--watch'])] : []),
    ...(config.router
      ? [
          unit('route', [
            'route',
            '--watch',
            // launchd and systemd start units with a bare PATH: the Claude CLI is named in full.
            ...(claudeBin ? ['--claude-bin', claudeBin] : []),
            ...(config.router.concurrency
              ? ['--concurrency', String(config.router.concurrency)]
              : []),
            // A large due set (a backfill's worth) is spread across wakes, not planned in one burst.
            '--limit',
            String(config.router.limit ?? ROUTER_WAKE_LIMIT),
          ]),
        ]
      : []),
    ...(config.updater
      ? [
          unit(
            'update',
            ['update', '--watch'],
            Object.keys(updaterEnv).length ? updaterEnv : undefined,
          ),
        ]
      : []),
  ];
}

const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function renderPlist(unit: AgentUnit) {
  const string = (value: string) => `<string>${xml(value)}</string>`;
  const envEntries = Object.entries(unit.env ?? {});
  const envBlock = envEntries.length
    ? `\n  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries
        .map(([k, v]) => `    <key>${xml(k)}</key>\n    ${string(v)}`)
        .join('\n')}\n  </dict>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(unit.label)}
  <key>ProgramArguments</key>
  <array>
${unit.args.map((arg) => `    ${string(arg)}`).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  ${string(unit.workingDirectory)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  ${string(unit.stdout)}
  <key>StandardErrorPath</key>
  ${string(unit.stderr)}${envBlock}
</dict>
</plist>
`;
}

// systemd expands % specifiers everywhere; ExecStart also expands $, whereas Environment= treats $ literally.
const systemdEscape = (value: string) => value.replace(/%/g, '%%').replace(/\$/g, '$$$$');
const systemdQuote = (arg: string) =>
  `"${systemdEscape(arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))}"`;
const systemdEnvQuote = (value: string) =>
  `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
export function renderSystemdUnit(unit: AgentUnit) {
  const envLines = Object.entries(unit.env ?? {})
    .map(([k, v]) => `Environment=${systemdEnvQuote(`${k}=${v}`)}\n`)
    .join('');
  return `[Unit]
Description=Archive ${unit.label.slice(AGENT_LABEL_PREFIX.length)}

[Service]
${envLines}ExecStart=${unit.args.map(systemdQuote).join(' ')}
WorkingDirectory=${systemdEscape(unit.workingDirectory)}
Restart=always
RestartSec=30
StandardOutput=append:${systemdEscape(unit.stdout)}
StandardError=append:${systemdEscape(unit.stderr)}

[Install]
WantedBy=default.target
`;
}

export type AgentPlatform = 'darwin' | 'linux';
export const unitFileName = (label: string, platform: AgentPlatform) =>
  label + (platform === 'darwin' ? '.plist' : '.service');
const ownedLabel = (label: string) =>
  label === `${AGENT_LABEL_PREFIX}local` ||
  label === `${AGENT_LABEL_PREFIX}sync` ||
  label === `${AGENT_LABEL_PREFIX}route` ||
  label === `${AGENT_LABEL_PREFIX}collect` ||
  label === `${AGENT_LABEL_PREFIX}update` ||
  // One unit per collector, before every collector ran in one process.
  label.startsWith(`${AGENT_LABEL_PREFIX}collect.`);
/** Labels of Archive units present in a supervisor directory. */
export function installedLabels(dir: string, platform: AgentPlatform) {
  const extension = unitFileName('', platform);
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((file) => file.endsWith(extension))
        .map((file) => file.slice(0, -extension.length))
        .filter(ownedLabel)
        .sort()
    : [];
}

export interface AgentPlan {
  write: { label: string; file: string; content: string }[];
  unchanged: string[];
  remove: string[];
}
/** Pure: which unit files to write, keep, or remove, given what is on disk. */
export function planAgents(
  units: AgentUnit[],
  installed: { label: string; content?: string }[],
  platform: AgentPlatform,
  dir: string,
): AgentPlan {
  const current = new Map(installed.map((i) => [i.label, i.content]));
  const render = platform === 'darwin' ? renderPlist : renderSystemdUnit;
  const plan: AgentPlan = { write: [], unchanged: [], remove: [] };
  for (const unit of units) {
    const content = render(unit);
    if (current.get(unit.label) === content) plan.unchanged.push(unit.label);
    else
      plan.write.push({
        label: unit.label,
        file: join(dir, unitFileName(unit.label, platform)),
        content,
      });
  }
  const wanted = new Set(units.map((u) => u.label));
  plan.remove = installed.map((i) => i.label).filter((l) => ownedLabel(l) && !wanted.has(l));
  return plan;
}

export type AgentRunner = (
  argv: string[],
  options?: { env?: Record<string, string | undefined>; timeoutMs?: number },
) => { code: number; stdout: string; stderr: string };
export const spawnRunner: AgentRunner = (argv, options) => {
  const run = Bun.spawnSync(argv, {
    ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
    ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
};
export interface AgentHostOptions {
  home?: string;
  platform?: AgentPlatform;
  /** Supervisor directory; defaults to ~/Library/LaunchAgents or ~/.config/systemd/user. */
  dir?: string;
  run?: AgentRunner;
  uid?: number;
  sleep?: (ms: number) => void;
  execPath?: string;
  cliPath?: string;
}
function host(options: AgentHostOptions) {
  const platform =
    options.platform ??
    (process.platform === 'darwin' || process.platform === 'linux'
      ? process.platform
      : (() => {
          throw new Error('Agents support macOS launchd and Linux systemd only');
        })());
  const home = resolve(options.home ?? defaultHome());
  const dir =
    options.dir ??
    join(homedir(), platform === 'darwin' ? 'Library/LaunchAgents' : '.config/systemd/user');
  const run = options.run ?? spawnRunner;
  const domain = `gui/${options.uid ?? process.getuid?.()}`;
  const sleep = options.sleep ?? Bun.sleepSync;
  const file = (label: string) => join(dir, unitFileName(label, platform));
  const systemctl = (...args: string[]) => run(['systemctl', '--user', ...args]);
  const unload = (label: string) => {
    if (platform === 'darwin') run(['launchctl', 'bootout', `${domain}/${label}`]);
    else systemctl('disable', '--now', `${label}.service`);
  };
  const load = (label: string) => {
    if (platform === 'linux') {
      const enabled = systemctl('enable', `${label}.service`);
      const started = systemctl('restart', `${label}.service`);
      if (enabled.code || started.code) throw new Error(`systemctl failed for ${label}`);
      return;
    }
    run(['launchctl', 'bootout', `${domain}/${label}`]);
    // bootout returns before launchd finishes tearing down; bootstrap then fails with I/O error 5.
    for (let attempt = 1; ; attempt++) {
      const result = run(['launchctl', 'bootstrap', domain, file(label)]);
      if (!result.code) return;
      if (attempt >= 5 || (result.code !== 5 && !/Input\/output error/.test(result.stderr)))
        throw new Error(`launchctl bootstrap failed for ${label}: ${result.stderr.trim()}`);
      sleep(1000);
    }
  };
  const loaded = (label: string) => {
    if (platform === 'darwin') {
      const result = run(['launchctl', 'print', `${domain}/${label}`]);
      if (result.code) return { loaded: false };
      const pid = /\bpid = (\d+)/.exec(result.stdout)?.[1];
      return { loaded: true, pid: pid ? Number(pid) : undefined };
    }
    const result = systemctl('show', `${label}.service`, '--property=ActiveState,MainPID');
    const state = /ActiveState=(\w+)/.exec(result.stdout)?.[1];
    const pid = Number(/MainPID=(\d+)/.exec(result.stdout)?.[1] ?? 0);
    return { loaded: state === 'active' || state === 'activating', pid: pid || undefined };
  };
  const remove = (labels: string[]) => {
    for (const label of labels) {
      unload(label);
      rmSync(file(label), { force: true });
    }
    if (platform === 'linux' && labels.length) systemctl('daemon-reload');
  };
  return { platform, home, dir, file, load, loaded, remove, systemctl };
}

/** Writes and (re)loads declared agents; removes Archive units no longer declared. */
export function installAgents(config: AgentsConfig, options: AgentHostOptions = {}) {
  const h = host(options);
  const units = agentUnits(config, {
    home: h.home,
    execPath: options.execPath,
    cliPath: options.cliPath,
  });
  mkdirSync(join(h.home, 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(h.dir, { recursive: true });
  const installed = installedLabels(h.dir, h.platform).map((label) => ({
    label,
    content: readFileSync(h.file(label), 'utf8'),
  }));
  const plan = planAgents(units, installed, h.platform, h.dir);
  h.remove(plan.remove);
  const previous = new Map(installed.map((i) => [i.label, i.content]));
  const write = (file: string, content: string) => writeFileAtomic(file, content, 0o644);
  const loaded: string[] = [];
  const failed: { label: string; error: string }[] = [];
  // Write and load one unit at a time. A unit that fails to load gets its old file back (or none),
  // so the next install sees it as changed and loads it, instead of trusting a stale running copy.
  const install = (label: string, content?: string) => {
    try {
      if (content !== undefined) {
        write(h.file(label), content);
        if (h.platform === 'linux') h.systemctl('daemon-reload');
      }
      h.load(label);
      loaded.push(label);
    } catch (error) {
      failed.push({ label, error: error instanceof Error ? error.message : String(error) });
      if (content === undefined) return;
      const old = previous.get(label);
      try {
        if (old === undefined) rmSync(h.file(label), { force: true });
        else write(h.file(label), old);
        if (h.platform === 'linux') h.systemctl('daemon-reload');
        // Loading stopped the unit that ran before; bring it back as it was.
        if (old !== undefined) h.load(label);
      } catch {}
    }
  };
  for (const { label, content } of plan.write) install(label, content);
  // Unchanged units that are not running are loaded again.
  for (const label of plan.unchanged) if (!h.loaded(label).loaded) install(label);
  if (failed.length)
    throw new Error(
      `Archive agents failed to load: ${failed.map((f) => `${f.label} (${f.error})`).join('; ')}`,
    );
  return {
    platform: h.platform,
    dir: h.dir,
    loaded,
    unchanged: plan.unchanged.filter((l) => !loaded.includes(l)),
    removed: plan.remove,
  };
}

export function uninstallAgents(options: AgentHostOptions = {}) {
  const h = host(options);
  const labels = installedLabels(h.dir, h.platform);
  h.remove(labels);
  return { platform: h.platform, dir: h.dir, removed: labels };
}

/** Last log entry: CLI output is pretty JSON, so the last top-level value, compacted; else the last line. */
function lastEntry(file: string) {
  if (!existsSync(file)) return undefined;
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 65_536));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString('utf8').trimEnd().split('\n');
    // Source ships to consumers compiled against older libs, so no findLastIndex.
    let start = lines.length - 1;
    while (start >= 0 && lines[start] !== '{' && lines[start] !== '[') start--;
    if (start >= 0)
      try {
        return JSON.stringify(JSON.parse(lines.slice(start).join('\n'))).slice(0, 500);
      } catch {}
    return lines.at(-1) || undefined;
  } finally {
    closeSync(fd);
  }
}

export function agentStatus(config: AgentsConfig | undefined, options: AgentHostOptions = {}) {
  const h = host(options);
  const units = config
    ? agentUnits(config, { home: h.home, execPath: options.execPath, cliPath: options.cliPath })
    : [];
  const declared = new Set(units.map((u) => u.label));
  const labels = [...new Set([...declared, ...installedLabels(h.dir, h.platform)])].sort();
  return labels.map((label) => ({
    label,
    declared: declared.has(label),
    installed: existsSync(h.file(label)),
    ...h.loaded(label),
    lastOut: lastEntry(join(h.home, 'logs', `${label}.out.log`)),
    lastErr: lastEntry(join(h.home, 'logs', `${label}.err.log`)),
  }));
}
