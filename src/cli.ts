#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  type DaemonOptions,
  fetchActiveReleaseEntry,
  fetchReleaseState,
  isSemver,
  runServiceDaemonCli,
} from '@inixiative/daemon';
import {
  agentStatus,
  collectionGroups,
  defaultHistoryDirectory,
  defaultHome,
  machineProjectMap,
  readAgents,
  readPackageVersion,
  upsertCollector,
  writeAgents,
} from './agents';
import { importChatGPTThread } from './chatgpt';
import { archiveRequest, type SyncBackoff, searchRemotes, syncArchives } from './client';
import {
  type CollectionGroup,
  type CollectorCache,
  type CollectResult,
  collectSessionsForGroups,
  defaultExclusions,
  excludeGlob,
  type FolderFilters,
  folderGlob,
  scanIsWorthPrinting,
  scanTotals,
  sessionMetadata,
  UNROUTED,
} from './collector';
import {
  archiveDestinationSchema,
  connectDestination,
  destinationsFile,
  isLoopbackHost,
  kingdomDirectory,
  readRouting,
  removeOrganization,
  setCleanup,
  setOrganization,
  setPersonalSpans,
  setPublish,
} from './config';
import {
  installArchiveDaemon,
  migrateLegacyArchiveUpdater,
  setArchiveAutoUpdate,
  uninstallArchiveDaemon,
} from './daemon';
import { stampedRun } from './exemption';
import { isTranscriptSource, type TranscriptSource } from './import';
import { importTranscriptFile } from './import-file';
import type { InstructionFile } from './instructions';
import { pairingRequest, pairWithKingdom, verifyKingdomDestination } from './kingdom';
import { previewImports } from './preview';
import { ArchiveClient, DEFAULT_URL } from './remote';
import {
  initLocalArchiveHome,
  pairingCallbacks,
  readArchiveToken,
  runLocalArchiveCompose,
  SetupError,
  setupArchive,
} from './setup';
import { isGlobalBunInstall, runUpdate, waitWatchInterval } from './update';

/** Applies pending schema migrations to the archive database. */
export function migrate(databaseUrl: string) {
  const schema = fileURLToPath(new URL('../prisma/schema.prisma', import.meta.url));
  const run = Bun.spawnSync(
    [process.execPath, 'x', 'prisma', 'migrate', 'deploy', '--schema', schema],
    { env: { ...process.env, DATABASE_URL: databaseUrl }, stdout: 'ignore', stderr: 'pipe' },
  );
  if (!run.success) throw new Error(`Archive migration failed: ${run.stderr.toString().trim()}`);
}

/** A watching collector with nothing new to say still prints a line this often. */
const HEARTBEAT_MS = 60 * 60_000;
const omitMs = ({ ms: _, ...result }: CollectResult & { ms: number }) => result;

export interface RollingLoopControl {
  readonly onCycleChange?: (active: boolean) => void;
  readonly isDraining?: () => boolean;
}

export async function runCli(
  args = Bun.argv.slice(2),
  rollingControl?: RollingLoopControl,
  daemonOptions?: DaemonOptions,
) {
  if (args[0] === 'daemon') {
    const code = await runServiceDaemonCli('archive', args.slice(1), daemonOptions);
    if (code !== 0) process.exitCode = code;
    return;
  }
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      home: { type: 'string', default: defaultHome() },
      config: { type: 'string' },
      url: { type: 'string' },
      kind: { type: 'string', default: 'archive' },
      'project-id': { type: 'string' },
      'kingdom-project-id': { type: 'string' },
      'organization-id': { type: 'string' },
      'personal-user-id': { type: 'string' },
      project: { type: 'string', multiple: true },
      'integration-id': { type: 'string' },
      'resource-id': { type: 'string' },
      'credential-file': { type: 'string' },
      kingdom: { type: 'string' },
      organization: { type: 'string' },
      library: { type: 'string', multiple: true },
      'token-env': { type: 'string' },
      'token-file': { type: 'string' },
      file: { type: 'string' },
      directory: { type: 'string' },
      source: { type: 'string' },
      title: { type: 'string' },
      'session-id': { type: 'string' },
      id: { type: 'string' },
      query: { type: 'string', default: '' },
      'project-root': { type: 'string', multiple: true },
      'former-root': { type: 'string', multiple: true },
      worktrees: { type: 'boolean', default: false },
      subdirectories: { type: 'boolean', default: false },
      'catch-all': { type: 'boolean', default: false },
      include: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      agent: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'access-path': { type: 'string' },
      atlas: { type: 'boolean', default: false },
      tag: { type: 'string', multiple: true },
      untag: { type: 'string', multiple: true },
      description: { type: 'string' },
      exempt: { type: 'string' },
      suggested: { type: 'string' },
      batch: { type: 'string', default: '8' },
      concurrency: { type: 'string', default: '2' },
      refresh: { type: 'boolean', default: false },
      limit: { type: 'string' },
      port: { type: 'string' },
      'capture-tool-calls-and-results': { type: 'string' },
      'capture-run-sessions': { type: 'string' },
      'retention-days': { type: 'string' },
      'claude-bin': { type: 'string' },
      'claude-config-dir': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      backfill: { type: 'boolean', default: false },
      'no-sensitivity': { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
      'no-agents': { type: 'boolean', default: false },
      'setup-code': { type: 'string' },
      all: { type: 'boolean', default: false },
      roster: { type: 'string', multiple: true },
      'all-organizations': { type: 'boolean', default: false },
      name: { type: 'string' },
      hostname: { type: 'string', default: '127.0.0.1' },
      watch: { type: 'boolean', default: false },
      sync: { type: 'boolean', default: false },
      'keep-instructions': { type: 'boolean', default: false },
      remote: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
  });
  const home = resolve(v.home!),
    config = v.config ?? destinationsFile(home),
    tokenFile = v['token-file'] ? resolve(v['token-file']) : join(home, 'server.token'),
    startedVersion = readPackageVersion();
  const watchLoop = async (
    seconds: number,
    watch: boolean,
    step: () => Promise<number | undefined>,
    onFinally?: () => Promise<void> | void,
    shouldStop?: () => boolean,
  ) => {
    let stopped = false;
    const stop = () => {
      stopped = true;
    };
    const isStopped = () =>
      stopped || Boolean(rollingControl?.isDraining?.()) || Boolean(shouldStop?.());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      do {
        if (isStopped()) break;
        rollingControl?.onCycleChange?.(true);
        let waitSeconds: number | undefined;
        try {
          waitSeconds = (await step()) ?? seconds;
        } finally {
          rollingControl?.onCycleChange?.(false);
        }
        if (isStopped()) break;
        if (
          watch &&
          (await waitWatchInterval(waitSeconds, isStopped, { startedVersion })).versionChanged
        )
          break;
      } while (watch && !isStopped());
    } finally {
      await onFinally?.();
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  };
  // Not console.log: with Prisma loaded, console.log to a pipe stops at 64 KB.
  const output = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  const command = positionals[0];
  if (v.help || !command) {
    process.stdout.write(
      'Archive: init | up | down | pull | update | serve | setup | pair | connect | preview | import | collect | repair | list | export | instructions | tag | tags | suggest | route | routes | sync | search | settings | maintenance | organizations | agents | daemon\n' +
        'up | down | pull   (the local Archive: bundled compose.yaml with Postgres, data in --home)\n' +
        'daemon <status|enable|disable|pause|resume|restart|update|auto-update|logs>   (manage Archive’s background daemon service)\n' +
        'update [--dry-run] [--watch]   (update a global Bun Archive install and its local Docker server to the latest npm release; --watch wakes hourly)\n' +
        "serve [--port 4700 --hostname 127.0.0.1] [--sync] [--keep-instructions]   (DATABASE_URL; token from ARCHIVE_SERVER_TOKEN or --token-file; --keep-instructions is for this machine's own Archive, never a hosted one)\n" +
        'import --file PATH --source codex|claude-code|muse|antigravity|chatgpt --project-id ID [--tag TAG]\n' +
        'collect --directory HISTORY --source codex|claude-code|muse|antigravity (--project-root CWD [--project-root ...] --project-id ID [--worktrees] [--subdirectories] | --catch-all) [--include GLOB ...] [--exclude GLOB ...] [--atlas] [--watch]\n' +
        'collect [--watch]   (every collector agents.json declares, in one process: one walk per history directory, each session to the collector it routes to; agents.json is re-read each scan)\n' +
        'collect --agent NAME [--watch]   (one collector from agents.json, routed against the others, re-read each scan)\n' +
        'repair [--agent NAME]   (every collector once, from the transcripts still on disk: re-captures each session as it routes now, taking over one another project holds only when that row holds another transcript, and reports every session re-imported or refused)\n' +
        'list | search --query TEXT [--remote]   [--project-id ID] [--source S] [--tag T] [--suggested T] [--exempt exclude|include|only] [--provider P] [--model M] [--effort E] [--access-path subscription|api|unknown]\n' +
        'instructions --id ID   (the CLAUDE.md files that Claude Code session was given, secrets scrubbed; kept on this machine only)\n' +
        'export --id ID | tag --id ID [--tag TAG ...] [--untag TAG ...]\n' +
        'tags list | tags define --tag TAG [--description TEXT] | tags remove --tag TAG   (the category tags the archive offers)\n' +
        'suggest [--limit N] [--batch 8] [--concurrency 2] [--model claude-haiku-5-5] [--refresh]   (tag suggestions on the Claude subscription; test and Oracle runs are exempt)\n' +
        "pair --kingdom KINGDOM_API_URL [--name NAME] [--organization SLUG|ID] [--library ID|NAME ...] [--no-open] [--yes]   (register this Archive with Kingdom, asking for sessions.write and sessions.delete on those libraries, by default the ones its Kingdom destinations name, else the owner's; claim the review code there, then confirm the owner)\n" +
        'setup --kingdom KINGDOM_API_URL [--organization SLUG|ID] [--organization-id ID] [--library ID|NAME ...] [--project-id ID] [--project-root DIR] [--kingdom-project-id UUID] [--source S] [--name NAME] [--setup-code CODE] [--no-open] [--no-agents] [--yes]   (start the local Archive, pair with Kingdom, connect a hosted library, configure collectors and router, and optionally enable scoped publishing after explicit consent)\n' +
        'connect --url HTTPS_URL --organization-id ID (--token-env ENV | --token-file PATH)   (a remote Archive an organization publishes to, for serve --sync)\n' +
        'connect --kind kingdom --url KINGDOM_API_URL --credential-file PATH --integration-id UUID --resource-id UUID --organization-id ID   (a hosted Archive through Kingdom)\n' +
        'organizations list | organizations set --id ID [--project ID ...] [--roster NAME ...] | organizations remove --id ID   (the projects each organization owns, and coworker names for the planner; what publishes is the parts of each session, to the organizations its validated plan gives them)\n' +
        'route [--watch] [--concurrency 2] [--limit N] [--model claude-sonnet-5-6] [--claude-bin PATH] [--claude-config-dir DIR] [--dry-run] [--no-sensitivity]   (plan due sessions on the personal Claude login: parts × organizations, each work part checked again by a second call unless --no-sensitivity; --watch wakes every 2 minutes)\n' +
        'route --backfill [--dry-run]   (plan every session and print the plan against what destinations hold now) | route plans [--all] | route review --id ID | route reset --id ID\n' +
        'cleanup [ORG] [off|leaked|all] [--all-organizations]   (what sync deletes at destinations, default off; with ORG, that organization only; leaked or all for every organization needs --all-organizations) | sync --dry-run   (per destination, the ids cleanup would delete now)\n' +
        'personal-spans [hold|redact]   (career, investor or coworker talk found in a work part: hold, the default, keeps the whole part personal for route review; redact publishes it redacted)\n' +
        'organizations link --id ORG --project-id LOCAL --kingdom-project-id UUID   (assign a collector to a shared project on reviewed parts)\n' +
        'publish [on|off] | publish projects --organization-id ORG --integration-id ID --resource-id ID --project UUID ...   (on covers every organization, projects only the selected library and shared project IDs)\n' +
        'sync | routes   (the server publishes to, or previews, its destinations once)\n' +
        "settings [--capture-tool-calls-and-results true|false] [--capture-run-sessions true|false] [--retention-days N|off]   (read, or change, this Archive's settings)\n" +
        'maintenance status | maintenance reclaim   (compaction left to do and table sizes; return freed space to the OS once compaction is done)\n' +
        'agents add-collector --name N --source codex|claude-code|muse|antigravity (--project-id ID --project-root DIR [--project-root ...] [--worktrees] [--subdirectories] [--former-root DIR ...] | --catch-all) [--directory HISTORY] [--atlas]   (former roots: where the checkouts used to live, for evidence only)\n' +
        'agents router [--concurrency N] [--limit N] | agents router off   (install the routing scheduler beside the collectors; --limit caps the sessions a wake plans, default 30)\n' +
        'agents updater | agents updater off   (install the hourly auto-updater beside the collectors)\n' +
        'agents remove-collector --name N | folders [--include GLOB ...] [--exclude GLOB ...] | server --url URL | install | uninstall | status\n' +
        `Data commands talk to the Archive server at --url (default ${DEFAULT_URL}) with the token in --token-file (default <home>/server.token) or ARCHIVE_TOKEN.\n`,
    );
    return;
  }
  const exemptMode = (value: string): 'exclude' | 'include' | 'only' => {
    if (value !== 'exclude' && value !== 'include' && value !== 'only')
      throw new Error('--exempt is exclude, include or only');
    return value;
  };
  const whole = (value: string, name: string, max: number) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > max)
      throw new Error(`--${name} must be a whole number from 1 to ${max}`);
    return parsed;
  };
  const readToken = () => readArchiveToken(tokenFile);
  if (command === 'init') {
    output(initLocalArchiveHome(home, tokenFile));
    return;
  }
  if (command === 'up' || command === 'down' || command === 'pull') {
    // The machine's one local Archive: the bundled compose file, with its data in the home.
    output(runLocalArchiveCompose(command, { home, tokenFile }));
    return;
  }
  if (command === 'update') {
    let lastNotice: string | undefined;
    let migrated = false;
    await watchLoop(
      3600,
      Boolean(v.watch),
      async () => {
        try {
          const result = await runUpdate({ home, dryRun: v['dry-run'] });
          if (!v.watch || result.updated) output(result);
          else if (result.reason === 'previously-failed' || result.reason === 'locked') {
            const line = JSON.stringify({ update: result.reason, latest: result.latest });
            if (lastNotice !== line) console.error(line);
            lastNotice = line;
          } else lastNotice = undefined;
          if (
            !v['dry-run'] &&
            isGlobalBunInstall() &&
            (process.platform === 'darwin' || process.platform === 'linux')
          ) {
            try {
              migrated = await migrateLegacyArchiveUpdater({ home, daemonOptions });
            } catch (migrationError) {
              console.error(
                JSON.stringify({
                  update: 'migrate-failed',
                  error: (migrationError as Error).message,
                }),
              );
            }
          }
        } catch (error) {
          if (!v.watch) throw error;
          console.error(JSON.stringify({ update: 'failed', error: (error as Error).message }));
        }
        return undefined;
      },
      undefined,
      () => migrated,
    );
    return;
  }
  const databaseUrl = () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required');
    return url;
  };
  if (command === 'serve') {
    const url = databaseUrl();
    migrate(url);
    // why: only the server needs the generated database client.
    const { startArchiveServer } = await import('./server');
    const instance = await startArchiveServer({
      databaseUrl: url,
      token: process.env.ARCHIVE_SERVER_TOKEN ?? readToken() ?? '',
      port: Number(v.port ?? process.env.PORT ?? 4700),
      hostname: v.hostname,
      config: {
        destinationsFile: config,
        kingdomDirectory: kingdomDirectory(home),
        keepInstructions: v['keep-instructions'],
      },
    });
    output({ listening: instance.server.url.href, sync: v.sync });
    let stopped = false;
    // One process owns the database connection: the server and its sync share it.
    // Failed deliveries back off across cycles instead of being re-sent every 30 seconds.
    const backoff: SyncBackoff = new Map();
    // Each destination's own listing is reconciled every ten minutes, not every cycle.
    const reconciled = new Map<string, number>();
    const sync = (async () => {
      while (v.sync && !stopped) {
        try {
          const results = await syncArchives(instance.store, readRouting(config), {
            backoff,
            reconciled,
          });
          const failed = results.filter((r) => r.status.startsWith('failed'));
          if (failed.length) console.error(JSON.stringify({ sync: 'failed', archives: failed }));
        } catch {
          console.error(JSON.stringify({ sync: 'unavailable' }));
        }
        await waitWatchInterval(30, () => stopped);
      }
    })();
    const stop = async () => {
      stopped = true;
      await sync;
      await instance.close();
      process.exit(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return;
  }
  if (command === 'pair') {
    if (!v.kingdom) throw new Error('pair requires --kingdom KINGDOM_API_URL');
    const local = new ArchiveClient({
      url: v.url ?? DEFAULT_URL,
      token: process.env.ARCHIVE_TOKEN ?? readToken() ?? '',
    });
    output(
      await pairWithKingdom({
        kingdom: v.kingdom,
        name: v.name ?? `${hostname()} Archive`,
        sourceId: await local.sourceId(),
        directory: kingdomDirectory(home),
        request: pairingRequest({
          kingdom: v.kingdom,
          organization: v.organization,
          libraries: v.library,
          destinations: readRouting(config).destinations,
        }),
        ...pairingCallbacks({
          openBrowser: !v['no-open'],
          yes: Boolean(v.yes),
        }),
      }),
    );
    return;
  }
  if (command === 'setup') {
    if (!v.kingdom) throw new SetupError('setup requires --kingdom KINGDOM_API_URL');
    if (v['project-root'] && v['project-root'].length > 1)
      throw new SetupError('setup accepts at most one --project-root');
    let sources: TranscriptSource[] | undefined;
    if (v.source !== undefined) {
      const entries = v.source
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (entries.length === 0)
        throw new SetupError(
          'Invalid --source; expected one or more of codex, claude-code, muse, or antigravity',
        );
      sources = entries.map((entry) => {
        if (!isTranscriptSource(entry))
          throw new SetupError(
            `Invalid --source "${entry}"; expected codex, claude-code, muse, or antigravity`,
          );
        return entry;
      });
    }
    output(
      await setupArchive({
        kingdom: v.kingdom,
        home,
        config,
        tokenFile,
        ...(v.url ? { url: v.url } : {}),
        ...(v.name ? { name: v.name } : {}),
        ...(v.organization ? { organization: v.organization } : {}),
        ...(v['organization-id'] ? { organizationId: v['organization-id'] } : {}),
        ...(v.library?.length ? { libraries: v.library } : {}),
        ...(v['project-id'] ? { projectId: v['project-id'] } : {}),
        ...(v['project-root']?.[0] ? { projectRoot: v['project-root'][0] } : {}),
        ...(v['kingdom-project-id'] ? { kingdomProjectId: v['kingdom-project-id'] } : {}),
        ...(sources ? { sources } : {}),
        ...(v['setup-code'] ? { setupCode: v['setup-code'] } : {}),
        ...(v['no-open'] ? { openBrowser: false } : {}),
        yes: Boolean(v.yes),
        installAgents: !v['no-agents'],
      }),
    );
    return;
  }
  if (command === 'connect') {
    const destination = archiveDestinationSchema.parse(
      v.kind === 'kingdom'
        ? {
            kind: 'kingdom',
            organizationId: v['organization-id'],
            url: v.url,
            personalUserId: v['personal-user-id'],
            credentialFile: v['credential-file'] && resolve(v['credential-file']),
            integrationId: v['integration-id'],
            resourceId: v['resource-id'],
          }
        : {
            kind: 'archive',
            organizationId: v['organization-id'],
            url: v.url,
            tokenEnv: v['token-env'] ?? (v['token-file'] ? undefined : 'ARCHIVE_TOKEN'),
            tokenFile: v['token-file'] && resolve(v['token-file']),
          },
    );
    // Verify credentials and protocol before saving; no records uploaded by setup.
    if (destination.kind === 'kingdom') await verifyKingdomDestination(destination);
    else {
      const probe = await archiveRequest(destination, 'search', {
        query: '',
        budget: 16,
        limit: 1,
      });
      if (!Array.isArray(probe.data?.archives))
        throw new Error('Destination is not an Archive-compatible endpoint');
    }
    output(connectDestination(config, destination));
    return;
  }
  if (command === 'cleanup') {
    // `cleanup MODE` sets the default; `cleanup ORG MODE` overrides it for one organization.
    const [first, second] = positionals.slice(1);
    const mode = second ?? first;
    if (mode !== 'off' && mode !== 'leaked' && mode !== 'all') {
      const routing = readRouting(config);
      output({ cleanup: routing.cleanup, cleanupFor: routing.cleanupFor });
    } else {
      // Deleting at every organization's destinations is asked for by name, never by default.
      if (!second && mode !== 'off' && !v['all-organizations'])
        throw new Error(
          `cleanup ${mode} without an organization applies to every organization: name one (cleanup ORG ${mode}) or pass --all-organizations`,
        );
      output(setCleanup(config, mode, second ? first : undefined));
    }
    return;
  }
  if (command === 'personal-spans') {
    const value = positionals[1];
    if (value !== 'hold' && value !== 'redact')
      output({ personalSpans: readRouting(config).personalSpans });
    else output({ personalSpans: setPersonalSpans(config, value) });
    return;
  }
  if (command === 'publish') {
    const value = positionals[1];
    if (value === 'projects') {
      if (!v['organization-id'] || !v['integration-id'] || !v['resource-id'] || !v.project?.length)
        throw Error('Expected an organization, integration, library and shared project IDs');
      output({
        publish: setPublish(config, {
          organizationId: v['organization-id'],
          integrationId: v['integration-id'],
          resourceId: v['resource-id'],
          projectIds: v.project,
        }),
      });
      return;
    }
    if (value !== 'on' && value !== 'off') output({ publish: readRouting(config).publish });
    else output({ publish: setPublish(config, value) });
    return;
  }
  if (command === 'organizations') {
    const action = positionals[1] ?? 'list';
    if (action === 'link') {
      const org = readRouting(config).organizations.find((o) => o.id === v.id);
      const local = v['project-id'],
        shared = v['kingdom-project-id'];
      if (!org || !local || !shared)
        throw Error('Expected an organization, a collector id and a shared project UUID');
      setOrganization(config, {
        ...org,
        kingdomProjects: { ...org.kingdomProjects, [local]: shared },
      });
      output({ organizationId: org.id, projectId: local, kingdomProjectId: shared });
      return;
    }
    if (action === 'list') output(readRouting(config).organizations);
    else if (action === 'set') {
      if (!v.id) throw new Error('organizations set requires --id');
      output(
        setOrganization(config, {
          id: v.id,
          projects: v.project ?? [],
          ...(v.roster ? { roster: v.roster } : {}),
        }),
      );
    } else if (action === 'remove') {
      if (!v.id) throw new Error('organizations remove requires --id');
      output({ removed: removeOrganization(config, v.id) });
    } else throw new Error('Unknown organizations command; use --help');
    return;
  }
  if (command === 'agents') {
    const file = join(home, 'agents.json');
    const current = readAgents(file);
    const action = positionals[1];
    const base = { collectors: [], ...current };
    if (action === 'add-collector') {
      const catchAll = v['catch-all'];
      if (!v.name || !v.source || (!catchAll && (!v['project-id'] || !v['project-root'])))
        throw new Error(
          'add-collector requires --name, --source, and --project-id with --project-root (or --catch-all)',
        );
      const source = v.source as TranscriptSource;
      output(
        writeAgents(
          file,
          upsertCollector(current, {
            name: v.name,
            source,
            directory: resolve(v.directory ?? defaultHistoryDirectory(source)),
            projectId: catchAll ? UNROUTED : v['project-id']!,
            projectRoots: catchAll ? [] : v['project-root']!.map((root) => resolve(root)),
            ...(v['former-root']?.length
              ? { formerRoots: v['former-root'].map((root) => resolve(root)) }
              : {}),
            ...(v.worktrees ? { worktrees: true } : {}),
            ...(v.subdirectories ? { subdirectories: true } : {}),
            ...(catchAll ? { catchAll: true } : {}),
            ...(v.atlas ? { atlas: true } : {}),
          }),
        ),
      );
    } else if (action === 'folders') {
      const { include: _, exclude: __, ...rest } = base;
      output(
        writeAgents(file, {
          ...rest,
          ...(v.include?.length ? { include: v.include } : {}),
          ...(v.exclude?.length ? { exclude: v.exclude } : {}),
        }),
      );
    } else if (action === 'remove-collector') {
      if (!v.name) throw new Error('remove-collector requires --name');
      output(
        writeAgents(file, {
          ...base,
          collectors: base.collectors.filter((c) => c.name !== v.name),
        }),
      );
    } else if (action === 'router') {
      const { router: _, ...rest } = base;
      output(
        writeAgents(
          file,
          positionals[2] === 'off'
            ? rest
            : {
                ...rest,
                router: {
                  ...(v.concurrency !== '2'
                    ? { concurrency: whole(v.concurrency!, 'concurrency', 8) }
                    : {}),
                  ...(v.limit ? { limit: whole(v.limit, 'limit', 10_000) } : {}),
                },
              },
        ),
      );
    } else if (action === 'updater') {
      const { updater: _, ...rest } = base;
      const off = positionals[2] === 'off';
      await setArchiveAutoUpdate(!off);
      output(writeAgents(file, off ? rest : { ...rest, updater: {} }));
    } else if (action === 'server') {
      if (!v.url) throw new Error('agents server requires --url');
      output(writeAgents(file, { ...base, server: { url: v.url } }));
    } else if (action === 'install') {
      if (!current) throw new Error('No agents.json; declare agents first');
      output(await installArchiveDaemon(current, { home }));
    } else if (action === 'uninstall') {
      output(await uninstallArchiveDaemon());
    } else if (action === 'status') output(agentStatus(current, { home }));
    else throw new Error('Unknown agents command; use --help');
    return;
  }
  if (command === 'preview') {
    if (Boolean(v.file) === Boolean(v.directory) || !isTranscriptSource(v.source))
      throw new Error(
        'Preview requires one --file or --directory and --source codex|claude-code|muse|antigravity',
      );
    output(previewImports(v.file ?? v.directory!, v.source, Number(v.limit ?? 100)));
    return;
  }
  if (command === 'search' && v.remote) {
    const results = await searchRemotes(readRouting(config).destinations, v.query!);
    output(results);
    if (results.some((r) => 'error' in r)) process.exitCode = 1;
    return;
  }
  const token = process.env.ARCHIVE_TOKEN ?? readToken();
  if (!token) throw new Error('No Archive token: run `archive init` or set ARCHIVE_TOKEN');
  const agentsFile = join(home, 'agents.json');
  const archive = new ArchiveClient({ url: v.url ?? DEFAULT_URL, token });
  // Collectors from agents.json write to the server it declares, unless --url; one client a URL.
  const clients = new Map<string, ArchiveClient>([[v.url ?? DEFAULT_URL, archive]]);
  const writer = (group: Pick<CollectionGroup, 'server'>) => {
    const url = v.url ?? group.server?.url ?? DEFAULT_URL;
    if (!clients.has(url)) clients.set(url, new ArchiveClient({ url, token }));
    return clients.get(url)!;
  };
  if ((command === 'list' || command === 'search') && (v.tag?.length ?? 0) > 1)
    throw new Error('Filter by one --tag at a time');
  const filter = {
    ...(v['project-id'] ? { projectId: v['project-id'] } : {}),
    ...(v.source ? { source: v.source as TranscriptSource | 'foundry' | 'chatgpt' } : {}),
    ...(v.tag?.length ? { tag: v.tag[0] } : {}),
    ...(v.provider ? { provider: v.provider } : {}),
    ...(v.model ? { model: v.model } : {}),
    ...(v.effort ? { effort: v.effort } : {}),
    ...(v['access-path']
      ? { accessPath: v['access-path'] as 'subscription' | 'api' | 'unknown' }
      : {}),
    ...(v.exempt === undefined ? {} : { exempt: exemptMode(v.exempt) }),
    ...(v.suggested ? { suggestedTag: v.suggested } : {}),
  };
  if (command === 'settings') {
    const flag = (name: string) => {
      const value = v[name as 'capture-run-sessions'];
      if (value !== undefined && value !== 'true' && value !== 'false')
        throw new Error(`--${name} is true or false`);
      return value === undefined ? undefined : value === 'true';
    };
    const capture = flag('capture-tool-calls-and-results');
    const runs = flag('capture-run-sessions');
    const retention = v['retention-days'];
    const change = {
      ...(capture === undefined ? {} : { captureToolCallsAndResults: capture }),
      ...(runs === undefined ? {} : { captureRunSessions: runs }),
      ...(retention === undefined
        ? {}
        : {
            retentionDays: retention === 'off' ? null : whole(retention, 'retention-days', 36_500),
          }),
    };
    output(
      Object.keys(change).length ? await archive.updateSettings(change) : await archive.settings(),
    );
  } else if (command === 'maintenance') {
    const action = positionals[1] ?? 'status';
    if (action === 'status') output(await archive.maintenanceStatus());
    else if (action === 'reclaim') output(await archive.reclaim());
    else throw new Error('Unknown maintenance command; use --help');
  } else if (command === 'routes') output(await archive.routes());
  else if (command === 'tags') {
    const action = positionals[1] ?? 'list';
    if (action === 'list') output(await archive.tagDefinitions());
    else if (action === 'define' || action === 'remove') {
      if (v.tag?.length !== 1) throw new Error(`tags ${action} requires one --tag`);
      output(
        action === 'define'
          ? await archive.defineTag({
              tag: v.tag[0]!,
              ...(v.description ? { description: v.description } : {}),
            })
          : await archive.undefineTag({ tag: v.tag[0]! }),
      );
    } else throw new Error('Unknown tags command; use --help');
  } else if (command === 'suggest') {
    // Session content goes to this machine's own Claude login, so only this machine's Archive is read.
    if (!isLoopbackHost(new URL(v.url ?? DEFAULT_URL).hostname))
      throw new Error('suggest reads only this machine’s Archive');
    const { runSuggestions } = await import('./suggest');
    const { claudeSuggestModel } = await import('./suggest-claude');
    const concurrency = whole(v.concurrency!, 'concurrency', 8);
    const model = await claudeSuggestModel({
      home,
      ...(v.model ? { model: v.model } : {}),
      concurrency,
    });
    // Collectors' roots name the projects whose ids are opaque (a Foundry or Kingdom id).
    const projectLabels: Record<string, string> = {};
    for (const collector of readAgents(agentsFile)?.collectors ?? [])
      if (collector.projectRoots.length)
        projectLabels[collector.projectId] = [
          ...new Set([projectLabels[collector.projectId], ...collector.projectRoots]),
        ]
          .filter(Boolean)
          .join(', ');
    try {
      output(
        await runSuggestions(archive, {
          model,
          batch: whole(v.batch!, 'batch', 20),
          concurrency,
          ...(v.limit ? { limit: whole(v.limit, 'limit', 100_000) } : {}),
          refresh: v.refresh,
          projectLabels,
          progress: (line) => console.error(line),
        }),
      );
    } finally {
      await model.close();
    }
  } else if (command === 'route') {
    // Session content goes to this machine's own Claude login, so only this machine's Archive is read.
    if (!isLoopbackHost(new URL(v.url ?? DEFAULT_URL).hostname))
      throw new Error('route reads only this machine’s Archive');
    const action = positionals[1];
    if (action === 'plans') {
      output(await archive.routingPlans({ all: v.all, limit: Number(v.limit ?? 50) }));
      return;
    }
    if (action === 'review' || action === 'reset') {
      if (!v.id) throw new Error(`route ${action} requires --id`);
      output(action === 'review' ? await archive.reviewPlan(v.id) : await archive.resetPlan(v.id));
      return;
    }
    if (action) throw new Error('Unknown route command; use --help');
    const { runBackfill, runRouting } = await import('./route');
    const { claudeRouteModel } = await import('./suggest-claude');
    const concurrency = whole(v.concurrency!, 'concurrency', 8);
    const model = await claudeRouteModel({
      home,
      concurrency,
      ...(v.model ? { model: v.model } : {}),
      ...(v['claude-bin'] ? { bin: v['claude-bin'] } : {}),
      ...(v['claude-config-dir'] ? { configDir: resolve(v['claude-config-dir']) } : {}),
    });
    if (v.backfill) {
      try {
        const agents = readAgents(agentsFile);
        if (agents && !v['dry-run']) await archive.setProjectMap(machineProjectMap(agents));
        output(
          await runBackfill(archive, model, {
            concurrency,
            ...(v['dry-run'] ? { dryRun: true } : {}),
            ...(v['no-sensitivity'] ? { sensitivity: false } : {}),
            ...(v.limit ? { limit: whole(v.limit, 'limit', 100_000) } : {}),
            progress: (line) => console.error(line),
          }),
        );
      } finally {
        await model.close();
      }
      return;
    }
    await watchLoop(
      120,
      Boolean(v.watch),
      async () => {
        try {
          // Evidence follows the machine's projects as they are now: worktree lists are cached
          // only until a repository's worktrees change.
          const agents = readAgents(agentsFile);
          if (agents) await archive.setProjectMap(machineProjectMap(agents));
          const report = await runRouting(archive, model, {
            concurrency,
            ...(v.limit ? { limit: whole(v.limit, 'limit', 100_000) } : {}),
            ...(v['dry-run'] ? { dryRun: true } : {}),
            ...(v['no-sensitivity'] ? { sensitivity: false } : {}),
            progress: (line) => console.error(line),
          });
          if (!v.watch || report.due) output(report);
        } catch (error) {
          if (!v.watch) throw error;
          console.error(JSON.stringify({ route: 'unavailable', error: (error as Error).message }));
        }
        return undefined;
      },
      () => model.close(),
    );
  } else if (command === 'sync') {
    const results = await archive.sync(v['dry-run'] ? { dryRun: true } : {});
    if (v['dry-run']) {
      // Per destination, what cleanup would delete under the current settings.
      const byDestination: Record<string, { wouldDelete: number; ids: string[] }> = {};
      for (const r of results.filter((r) => r.status === 'would delete')) {
        const row = byDestination[r.destination] ?? { wouldDelete: 0, ids: [] };
        row.wouldDelete++;
        row.ids.push(r.id);
        byDestination[r.destination] = row;
      }
      output({
        dryRun: true,
        destinations: byDestination,
        other: results.filter((r) => r.status !== 'would delete'),
      });
      return;
    }
    output(results);
    if (results.some((r) => r.status.startsWith('failed'))) process.exitCode = 1;
  } else if (command === 'import') {
    if (!v.file || (v.source !== 'chatgpt' && !isTranscriptSource(v.source)) || !v['project-id'])
      throw new Error(
        'Import requires --file, --source codex|claude-code|muse|antigravity|chatgpt and --project-id',
      );
    const sourceId = await archive.sourceId();
    const instructions: InstructionFile[] = [];
    const snapshot =
      v.source === 'chatgpt'
        ? importChatGPTThread(JSON.parse(readFileSync(v.file, 'utf8')), {
            sourceId,
            projectId: v['project-id'],
            title: v.title,
          })
        : importTranscriptFile(v.file, {
            source: v.source as TranscriptSource,
            sourceId,
            projectId: v['project-id'],
            sessionId: v['session-id'],
            title: v.title,
            instructions,
          });
    const run = stampedRun();
    snapshot.tags = [...new Set([...(run ? [run] : []), ...(v.tag ?? [])])];
    const cwd =
      v.source === 'chatgpt'
        ? undefined
        : sessionMetadata(v.file, v.source as TranscriptSource)?.cwd;
    const captured = await archive.capture(snapshot, cwd ? { cwd } : {});
    if (instructions.length && (await archive.keepsInstructions()))
      await archive.keepInstructions(captured.id, instructions);
    output({
      ...captured,
      entries: snapshot.entries.length,
      coverage: snapshot.coverage,
    });
  } else if (command === 'list') output(await archive.list(filter));
  else if (command === 'collect') {
    // No collector named and none described by flags: every collector agents.json declares.
    const everyCollector =
      !v.agent &&
      !v.directory &&
      !v.source &&
      !v['project-root'] &&
      !v['project-id'] &&
      !v['catch-all'] &&
      !v.worktrees &&
      !v.subdirectories &&
      !v.atlas &&
      !v.include?.length &&
      !v.exclude?.length &&
      !v.tag?.length;
    const flagged = () => {
      const catchAll = v['catch-all'];
      if (
        !v.directory ||
        !isTranscriptSource(v.source) ||
        (!catchAll && (!v['project-root'] || !v['project-id']))
      )
        throw new Error(
          'Collect requires --agent, or --directory, --source and --project-root with --project-id (or --catch-all)',
        );
      const collector = {
        directory: v.directory,
        source: v.source,
        projectRoots: catchAll ? [] : v['project-root']!,
        projectId: catchAll ? UNROUTED : v['project-id']!,
        worktrees: v.worktrees,
        subdirectories: v.subdirectories,
        catchAll,
        atlas: v.atlas,
        tags: v.tag,
      };
      const group: CollectionGroup = {
        names: [v['project-id'] ?? UNROUTED],
        peers: [collector],
        only: 0,
        filters: {
          ...(v.include?.length ? { include: v.include.map(folderGlob) } : {}),
          exclude: [...defaultExclusions(), ...(v.exclude ?? []).map(excludeGlob)],
        },
        projects: [collector],
      };
      return [group];
    };
    // Collectors from agents.json re-read it each scan, so routing follows edits without a restart.
    const plan = () => {
      if (!v.agent && !everyCollector) return flagged();
      const config = readAgents(agentsFile);
      if (!config) throw new Error('No agents.json; declare agents first');
      return collectionGroups(config, v.agent);
    };
    plan();
    // One cache for every collector: each history file is remembered once.
    const cache: CollectorCache = new Map();
    // A watching collector prints a scan only when it says something new (`scanIsWorthPrinting`),
    // a failure when it starts or changes and again when it clears, and a heartbeat hourly.
    const lastPrinted = new Map<string, CollectResult>();
    const failing = new Map<string, string>();
    let printedAt = 0;
    await watchLoop(30, Boolean(v.watch), async () => {
      let groups: CollectionGroup[];
      try {
        groups = plan();
      } catch (error) {
        if (!v.watch) throw error;
        console.error(
          JSON.stringify({ collect: 'agents.json unusable', error: (error as Error).message }),
        );
        return 30;
      }
      const started = Date.now();
      const { results, failures } = await collectSessionsForGroups(groups, writer, { cache });
      const ms = Date.now() - started;
      const failed = new Set<string>();
      for (const { names, error } of failures) {
        const key = names.join();
        const line = JSON.stringify({ collect: 'failed', collectors: names, error });
        failed.add(key);
        if (!v.watch || failing.get(key) !== line) console.error(line);
        failing.set(key, line);
      }
      for (const { names } of groups) {
        const key = names.join();
        if (failing.has(key) && !failed.has(key)) {
          console.error(JSON.stringify({ collect: 'recovered', collectors: names }));
          failing.delete(key);
        }
      }
      const print = [...results].filter(
        ([name, result]) => !v.watch || scanIsWorthPrinting(result, lastPrinted.get(name)),
      );
      for (const [name, result] of print) lastPrinted.set(name, result);
      const totals = scanTotals(results.values());
      const heartbeat = v.watch && !print.length && Date.now() - printedAt >= HEARTBEAT_MS;
      // `agents status` shows a line's first 500 characters: totals come first.
      if (heartbeat) output({ heartbeat: true, ms, collectors: results.size, totals });
      else if (print.length && everyCollector)
        output({
          ms,
          totals,
          collectors: Object.fromEntries(print.map(([name, result]) => [name, omitMs(result)])),
        });
      else for (const [, result] of print) output({ ...result, ms });
      if (heartbeat || print.length) printedAt = Date.now();
      if (!v.watch && (failures.length || [...results.values()].some((r) => r.failed)))
        process.exitCode = 1;
      return undefined;
    });
  } else if (command === 'repair') {
    // Every collector once, as the collectors route today, taking over a session another project
    // holds only when its row holds another transcript (a subagent's, under its parent's key).
    const config = readAgents(agentsFile);
    if (!config) throw new Error('No agents.json; declare agents first');
    // One walk per history, as `collect` makes; with --agent, that collector's sessions only.
    const groups = collectionGroups(config, v.agent);
    // Sessions whose evidence predates the machine's projects are re-sent, so evidence is current.
    await writer(config).setProjectMap(machineProjectMap(config));
    const { results, failures } = await collectSessionsForGroups(groups, writer, { repair: true });
    for (const { names, error } of failures)
      console.error(JSON.stringify({ repair: 'failed', collectors: names, error }));
    const repaired = config.collectors
      .filter((c) => results.has(c.name))
      .map((c) => ({ collector: c.name, ...results.get(c.name)! }));
    if (failures.length || repaired.some((result) => result.failed)) process.exitCode = 1;
    output(repaired);
  } else if (command === 'instructions') {
    if (!v.id) throw new Error('Valid --id required');
    output((await archive.instructions(v.id)).files);
  } else if (command === 'search')
    output(
      await archive.search({
        ...filter,
        query: v.query,
        limit: Math.min(100, Number(v.limit ?? 100)),
      }),
    );
  else if (command === 'export' || command === 'tag') {
    if (!v.id) throw new Error('Valid --id required');
    if (command === 'export') {
      const read = await archive.read(v.id);
      if (!read) throw new Error('Valid --id required');
      output(read.snapshot);
    } else {
      if (!v.tag?.length && !v.untag?.length)
        throw new Error('Tag requires at least one --tag or --untag');
      output(await archive.tag(v.id, { add: v.tag, remove: v.untag }));
    }
  } else throw new Error('Unknown command; use --help');
}

if (import.meta.main) {
  if (process.env.ARCHIVE_DELEGATED !== '1' && !process.env.INIXIATIVE_DAEMON_RELEASE_DIR) {
    const currentEntry = resolve(fileURLToPath(import.meta.url));
    // Only delegate global Bun installs to a strictly newer daemon-managed stable release so
    // local checkouts, worktrees, and newer manual global installs never run older code.
    if (isGlobalBunInstall(currentEntry)) {
      const stable = (await fetchReleaseState('archive')).stable;
      const currentVersion = readPackageVersion();
      const activeEntry =
        stable && isSemver(stable) && Bun.semver.order(stable, currentVersion) > 0
          ? fetchActiveReleaseEntry('archive', 'src/cli.ts')
          : null;
      if (activeEntry && resolve(activeEntry) !== currentEntry) {
        const delegated = spawnSync(process.execPath, [activeEntry, ...process.argv.slice(2)], {
          stdio: 'inherit',
          env: { ...process.env, ARCHIVE_DELEGATED: '1' },
        });
        process.exit(delegated.status ?? 1);
      }
    }
  }
  runCli().catch((error) => {
    console.error(
      process.env.ARCHIVE_DEBUG
        ? error
        : error instanceof SetupError
          ? error.message
          : 'Archive command failed. Check arguments, server and destination access, and local paths. Use --help for usage. Set ARCHIVE_DEBUG=1 for details.',
    );
    process.exitCode = 1;
  });
}
