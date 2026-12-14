# Archive

> Part of [inixiative](https://www.inixiative.com), technology for cooperation. See [all the projects](https://github.com/inixiative).

Keeps every agent session, local-first, and syncs to the archives you choose. MIT-licensed. It captures Claude Code, Codex, Antigravity, Muse and Foundry sessions; run it on its own or connect through Foundry and Kingdom.

## What runs today

- Public transcript extraction, exact-project collection, immutable revisions in Postgres (only the current one is kept) (pgvector and pg_trgm enabled), lexical search and lossless text chunks.
- An authenticated HTTP server, published image, Compose deployment with its own Postgres, Railway configuration and a Render blueprint.
- An HTTP client the CLI, collectors and Foundry write through; only the server holds the database.
- Multiple explicit destinations, durable publication receipts/outbox, conflict detection and retry after interruption.

Each deployment is one ownership boundary with one access token. Kingdom supplies account-based sharing. Use distinct deployments and credentials for personal and organization archives.

## Local setup

Run one Archive per machine with Docker Compose. It runs the published image with its own Postgres, on the `archive` block of the shared port registry (`bunx @inixiative/config ports archive`): HTTP on loopback 4700, Postgres on loopback 6132.

```sh
bun add --global @inixiative/archive
archive up      # creates ~/.local/share/archive/server.token, then docker compose up
archive down
```

`up` runs the `compose.yaml` that ships in the package (project `archive`) with `ARCHIVE_DATA_DIR` set to the archive home and the server token from its `server.token`. Postgres data lives in `$ARCHIVE_DATA_DIR/postgres` and the server's configuration (`destinations.json`, destination token files, the Kingdom pairing) in `$ARCHIVE_DATA_DIR/config`, so both survive rebuilds and volume prunes. Compose mounts the config directory at the same absolute path, so the CLI and the server read one `destinations.json` and every path in it resolves for both. `up` runs the image tagged with the CLI's own version, so a cached `latest` can never sit under a newer config layout; set `ARCHIVE_VERSION` to run another. Running Compose directly requires an absolute `ARCHIVE_DATA_DIR` and an `ARCHIVE_VERSION`; build from a checkout with `ARCHIVE_VERSION=local docker compose -f compose.yaml -f compose.build.yaml up -d --build`.

`archive serve` (the image's command) applies the schema migrations before it starts the server; a server started in a process of your own does not (see HTTP API). The server requires bearer authentication for data endpoints; `/health` has no session data. Every other command talks to it over HTTP at `--url` (default `http://127.0.0.1:4700`) with the token in `--token-file` (default `~/.local/share/archive/server.token`) or `ARCHIVE_TOKEN`:

```sh
archive preview --directory /path/to/history --source codex
archive import --file /path/to/session.jsonl --source codex --project-id inixiative --tag coding
archive collect --directory /path/to/history --source codex --project-root /exact/session/cwd --project-id inixiative --watch
archive list
archive search --query 'migration'
```

Use `--source antigravity` for native Antigravity SQLite histories. The agent default is `~/.gemini/antigravity/conversations`. For CLI sessions, configure a separate collector group with `directory` set to the absolute path of `~/.gemini/antigravity-cli/conversations` and the same project roots. Preview both directories before collecting. Archive reads committed visible user and assistant messages, including compacted history, and links subagents to the launch entry in their parent session. A launch marker carries no tool text. A child without a matching launch stays local. Separate conversations may share earlier turns. It records model names when available. Reasoning, editor context, attachments, tools and legacy protobuf backup files are excluded. A readable transcript still needs a matching workspace to be collected. The usual routing and sensitivity checks apply.

Use `--source claude-code` for Claude histories and `--source muse` for Muse Code's (`~/.local/share/muse/sessions`: each session, and each of its subagents, is a `session.jsonl` in a directory of its own, `<session>/subagent/<child>/`; a subagent is its own session with `lineage` to its parent, and runs in its parent's working directory). Muse sessions are personal only (see `docs/ROUTING.md`). Collection matches the exact working-directory metadata recorded by the provider. Repeat `--project-root` to map several checkouts to one project; `--worktrees` also accepts every current git worktree of each root, re-read on each scan. Nested checkouts are separate mappings unless `--subdirectories` lets a root also take the directories below it; the longest matching root wins. `--catch-all` (no roots) takes every session no other collector of that source claims, as projectId `unrouted`; `unrouted` belongs to no organization, so its project never routes it anywhere; like every other session it leaves the machine only as routing-plan parts the evidence ties to an organization (see Routing). **Folder filters** decide first, for every kind of match (exact roots, worktrees, subdirectories, catch-alls): `include` and `exclude` globs over the session's working directory, in the style of Atlas's `include`/`ignore` and Gloss's `exclude` (`--include`/`--exclude` here; `include`/`exclude` in `agents.json`). A glob names folders and covers everything below them. Entries are normalized: `~/` expands to the home directory (taken literally), a leading `./`, a trailing `/**` and trailing slashes go (Atlas's `dir/**` names `dir` too), and a relative glob matches at any depth (`bench/.runs` is `**/bench/.runs`); an empty entry, one naming every folder or one with a `..` segment is refused, and so is an exclude that covers the home directory or the filesystem root (`**`, `*`, `~`), which would stop capture silently. Exclude wins over include: excluding is the conservative side, since a session collected by mistake leaves the machine with its project's sync. With an `include` list, only folders it names are collected at all. Decision receipts (`**/decision-receipts`: Foundry's primed Warden and middleware hosts, the repeat report's, the tagger's) are always excluded. Temp directories (test fixtures, agent scratchpads) stay out of subdirectory and catch-all matches; an exact root inside one is explicit and still matches. Unknown directories, symlinks and sessions without usable metadata are skipped. Incomplete or changing files remain at source and retry on the next scan. The collector rescans every 30 seconds. A session whose digest the server already holds is not sent again, and a watching collector does not re-read a file whose size and mtime have not moved since its last outcome (it re-checks a stored session against the server every 10 minutes, so one the server lost is captured again; one deleted there leaves a tombstone, so its unchanged transcript stays deleted however a collector tags it, and a resumed session comes back under today's routing). A session is captured into one project; a collector leaves one another project holds with that project (`held`, with `heldBy` naming it: most often a checkout or worktree retired after capture, whose path now routes elsewhere), except one the catch-all holds as `unrouted`, which moves to the project that now claims it. Each scan prints its counts (`imported`, `unchanged`, `skipped`, `held`, `dropped`, `failed`) and, for what it decided that scan, `refused` (with the reason) and `heldBy`; a watching collector does not repeat a decision for a file that has not changed. Collectors compete only with collectors over the same history directory. `archive repair [--agent NAME]` runs every collector in `agents.json` once from the transcripts still on disk, re-capturing each session as it routes now. It takes over a session another project holds only when that row holds another transcript (no entry in common): a row captured before subagent transcripts had their own identity holds a subagent's content under its parent's key and the subagent's project, which the guard would otherwise refuse forever. A row holding its own transcript keeps its project; it reports every session re-imported, with the project it left, and every refusal with its reason. A watching collector waits out a server that is still starting. `serve --sync` backs off failed deliveries: 30 seconds after the first failure, doubling to at most 30 minutes, cleared on delivery. An archive a destination refuses waits alone, and is tried again at once when it has a new revision; a destination that does not answer (or answers 5xx) is skipped for all its archives until it is due.

A search hit is the session's listing (its `source`, `sessionId`, `projectId`, `lineage`, models, tags and references) plus the chunks that matched, so a client can open the session where it ran: Foundry opens a `source: "foundry"` hit's thread by its `sessionId`.

To run the server without Docker, point `DATABASE_URL` at a Postgres with the `vector` and `pg_trgm` extensions available and run `archive serve [--port 4700] [--sync]`. Set `ARCHIVE_DEBUG=1` to see the underlying error when a command fails.

## Connect to BYO hosting

Every deployment runs the published image `ghcr.io/inixiative/archive` (tags: version, `latest`, commit SHA), built from main for amd64 and arm64, with `DATABASE_URL` pointing at Postgres 15 or later with pgvector, HTTPS in front, and a unique `ARCHIVE_SERVER_TOKEN` of at least 32 characters. It needs nothing else. The Render blueprint provisions the database, the image and a generated token together. On Railway, add a pgvector Postgres service and the image as a service with `DATABASE_URL` referencing it (`railway.json` builds the Dockerfile when deploying from the repository instead).

The local Archive publishes onward to destinations. Place the destination's token in a private file under the server's config directory (`chmod 600`, owned by you) or an environment variable, then run:

```sh
archive organizations set --id inixiative --project inixiative --project template --project kingdom
archive connect --url https://your-archive.example --organization-id inixiative --token-file ~/.local/share/archive/config/credentials/inixiative.token
archive search --remote --query 'migration'
```

`setup` is an alias for `connect`. Setup verifies access before saving `<home>/config/destinations.json` and does not upload; the Compose server (`serve --sync`) reads it and publishes every 30 seconds. `sync` and `routes` ask that server to run the same publication, or preview it, once. The URL locates the server; the token grants access. Configuration stores only the token file path (`tokenFile`) or environment variable name (`--token-env`, `tokenEnv`), never the token. A token file is read on every request, so rotating it needs no restart; symlinks and files readable by group or others are refused. Redirects are refused; only HTTPS or loopback HTTP is allowed.

## Always-on local archiving

`archive agents` declares collectors in `~/.local/share/archive/agents.json` and installs them as launchd agents (macOS) or systemd user units (Linux). They run on the host, where the session histories are, and write to the local Archive server:

```sh
archive agents add-collector --name claude-code.inixiative --source claude-code --project-id inixiative --project-root ~/code/inixiative --worktrees
archive agents add-collector --name codex.inixiative --source codex --project-id inixiative --project-root ~/code/inixiative --worktrees
archive agents add-collector --name muse.unrouted --source muse --catch-all
archive agents server --url http://127.0.0.1:4700   # only when not the default
archive agents install
archive agents status
```

`add-collector` upserts by `--name` (lowercase letters, digits, `.` and `-`); `--directory` defaults to `~/.claude/projects` or `~/.codex/sessions`, and `--project-root`, `--worktrees`, `--subdirectories`, `--catch-all` and `--atlas` behave as for `collect`. `remove-collector --name N`, `folders [--include GLOB ...] [--exclude GLOB ...]` (replaces both folder lists; no flag clears them) and `server --url URL` edit the same file. `install` writes one unit, `com.inixiative.archive.collect`, running `collect --watch`, which runs every declared collector in one process: each scan re-reads `agents.json`, walks each history directory once, and hands each session to the collector of its source it routes to, so edits to roots and folder filters apply without a reinstall. A root's git worktrees are listed again only when what the repository records about them changes (its `worktrees` entries and their `gitdir` files), and at least every ten minutes. A history that cannot be read stops only itself; a one-shot run reports it and exits 1. A watching collector prints a scan only when it imported or decided something, or a held, dropped or failed count moved since the line it last printed; a failure when it starts and again when it clears; and, after an hour with nothing to say, a heartbeat of totals. Each line starts with its totals, so `agents status` shows them. `collect --agent <name>` still runs one collector alone. The unit runs the current Bun with this package's own `src/cli.ts`, restarts on exit (30 second throttle), works in the archive home and logs to `logs/<label>.{out,err}.log` there. Re-running `install` reloads only changed or stopped units and removes Archive units no longer declared, including the `com.inixiative.archive.collect.<name>` units of one process per collector. Units are written and loaded one at a time; a unit that fails to load gets its previous file back, so the next `install` loads it again, and `install` reports every failure after trying the rest (including the retired `local` and `sync` units); other launchd agents are untouched. `uninstall` removes every Archive unit; `status` reports each unit's load state, PID and last log entry. Re-run `install` after upgrading the package if its install path changes.

`@inixiative/archive/agents` exports the pure pieces for integrations: `agentsConfigSchema`, `agentUnits`, `renderPlist`, `renderSystemdUnit` and `planAgents`, plus `installAgents`, `uninstallAgents` and `agentStatus` with an injectable command runner and supervisor directory.

## Connect through Kingdom

Kingdom is the permission hub. Your machine's Archive talks directly only to local pieces, such as your local Foundry. It reaches a hosted Archive through Kingdom, by presenting a Signet.

First, pair this Archive with Kingdom:

```sh
bun run archive pair --kingdom https://api.your-kingdom.example --name "Work laptop" --organization your-org
```

`pair` registers this Archive with Kingdom as an **Installation**, named by a key kept in `<home>/config/kingdom/<kingdom host>/`. The same key is reused for every owner it registers with. It then asks to be registered as an integration, saying what it needs, and prints a review code with a link:

- `--organization SLUG|ID`: the organization it belongs to;
- `--library ID|NAME` (repeatable): `sessions.write` and `sessions.delete` (routing's deletes, below) on those hosted libraries. Without it, the libraries this Archive's Kingdom destinations already name, or else every hosted Archive library of the owner.

Open the link. The review opens with that owner and those libraries selected; change them if you need to, and approve. The command waits for approval, then shows which owner it was registered with and asks you to accept. Pass `--yes` to accept without the prompt; without a terminal, `--yes` is required. Only then does it collect the Signet (0600) and list the libraries it may write to. Confirming the owner protects you if someone else claimed your code into their own owner.

Next, publish an organization to one of those libraries:

```sh
bun run archive connect --kind kingdom --url https://api.your-kingdom.example --credential-file ~/.local/share/archive/config/kingdom/KINGDOM_HOST/signet-SIGNET.json --integration-id HOSTED_ARCHIVE_INTEGRATION --resource-id LIBRARY --organization-id inixiative
```

`connect` checks that the Signet grants `sessions.write` on that library before it saves anything. `serve --sync` then sends each changed session through `POST /api/v1/access/execute`. Every call carries the Signet's access token and a fresh DPoP proof (`@inixiative/signet` renews the token).

Kingdom enforces the grant on every write:

- It accepts only snapshots whose `sourceId` is this Archive's.
- It records the paired integration on the session's actor.
- It resolves a revision conflict from this source by writing over the hosted head. Older captures are still refused.

Each write is usage on the Signet. Revoke the Signet, or pause the local Archive integration in Kingdom, to stop it. `search --remote` uses `documents.search` when the Signet grants it.

Kingdom keeps no archive store. It forwards each write to the hosted Archive server, whose own token stays in Kingdom as an encrypted credential.

Foundry writes its captures to the local Archive server through `@inixiative/archive/remote`.

## Routing

One archive per organization, not per project. `destinations.json` declares `organizations` (each an `id`, the `projects` it owns, a project belonging to at most one, and an optional `roster` of coworkers' names) and `destinations` (each naming its `organizationId`). There is no backwards compatibility: a `destinations.json` written before 0.23.0 (a bare list of destinations with `projectId`) is refused until it is rewritten in this shape.

**What publishes is a session's parts, as its routing plan says.** The local Archive keeps each whole session. A routing planner (below) cuts each session into **parts**, contiguous entry ranges, and gives each part the organizations whose work it is, several when it is work for each; uncertain entries stay on this machine. A part is its own local row (`<sessionId>#part-<first entry id>`, lineage `kind: "part"` with `firstEntryId`/`lastEntryId`, `partOf` its session) holding the range's entries with the plan's prunes and redactions applied, its own title, no recorded references, only its organizations' `project:` tags and projectId, and never tool activity. The session itself publishes nowhere, and neither does a session with no plan yet or one whose plan was held: an unplanned session publishes nowhere. `project:` tags are for search only and never route. Parts stay out of local listings, search (`parts: "include" | "only"` asks for them), suggestions and retention, are superseded with their session, and go when it is deleted.

### Optional Personal hosting

In Kingdom, select Personal and open Integrations → Connect Archive. Pair this machine under that same user with a Signet for the new private library. Use the user ID and library IDs from that pairing.

```sh
archive connect --kind kingdom --url "$KINGDOM_API" --credential-file "$PERSONAL_SIGNET_FILE" \
  --organization-id personal --personal-user-id "$USER_ID" \
  --integration-id "$ARCHIVE_ID" --resource-id "$LIBRARY_ID"
```

With publishing on, this enables a separate private destination. The planner must explicitly select Personal and a second check must approve the contents. Reviews, uncertain classifications, manual local holds, unresolved children, sensitive entries and unplanned sessions stay local. Earlier local decisions do not authorize new uploads. Replacing the private library requires fresh decisions. The original stays on the machine. The project-only publish setting excludes Personal.

### Routing plans

Empty captures wait for the first routable entry before taking a place in a routing batch. A person's answer inside a tool result counts. Muse sessions stay personal, including later messages, and require no model calls.

**Routing plans.** The planner runs on the host (`archive route --watch`, the `route` agent beside the collectors): Claude Sonnet 5.5 at low effort, no tools, on primed, text-only sessions of the machine's **default (personal) Claude login**, whatever `CLAUDE_CONFIG_DIR` says (`--claude-config-dir` names another login on purpose). Its runs are never captured: they run in `decision-receipts`, which collectors exclude, and a run that died has its directory and primed transcripts swept by the next. It reads the session stripped of tool activity, since its last plan (a delta, in windows for long sessions), with the session's **evidence**: what its tool calls wrote and read in which project, computed at ingest before the tool-activity strip and kept on the row only, never in a snapshot (the shell parser's write mode: redirections, `sed -i`, `cp`/`mv` targets, `mkdir`/`touch`/`rm`, git commands with `-C`/`--work-tree`, `gh pr|issue` with `-R`/`--repo`, mutating `gh api`, package-manager runs, Codex patches and `exec` cells with their own `workdir`, Foundry `tool` entries). The host sends its project map (every collector's roots and worktrees, and the GitHub repositories they push to) with `projects/set`; collectors send each session's working directory with its capture. Code validates every plan before it routes anything; it can narrow, never widen:
- organizations come from a closed set (the routing's, and `personal`), and parts are ordered, disjoint ranges of the entries planned;
- an organization is allowed for a part only when that part's own entries (or a subagent spawned in it) carry evidence for it, the session started in one of its projects, or a person decided it (a `route:<organization>` tag edit);
- every redaction quotes its entry byte for byte, for a listed reason (`coworker`, `career`, `personal-life`, `investor`, `secret`, `other`), and is replaced with `[redacted: <reason>]` wherever its text appears in the part;
- entries quoting another session (cross-session messages, subagent messages and results) publish only where that session is routed; a subagent reaches only where its parent's plan reached at the spawn, and waits for that plan;
- a person's `route:personal` keeps the session here; sensitive personal parts, prunes and redactions are sticky across re-plans (`route reset --id` drops a plan and its sticky decisions).
A failed run, an unparseable answer or a plan that fails validation is held for review and changes nothing that publishes; confidence orders the review queue and never gates. `route plans` lists held plans and those with redactions or low confidence a person has not read (`route review --id` marks one read); `--all` lists every plan.

**Going live.** `publish` in `destinations.json` (`archive publish on|off`) is the go-live switch, `off` by default: sessions are planned and plans validated and applied here, and nothing new publishes to an organization. Cleanup is independent and defaults to off. Turn it on once plans pass review. Scoped publishing selects one library and specific linked projects. A copy in another library or from another project remains outside that scope.

### Former roots, re-planning and scheduling

**Former roots.** A collector in `agents.json` may name `formerRoots`: where its project's checkouts used to live (`~/Desktop/inixiative/template`). Evidence resolves paths there to the project; nothing is collected or routed from them. Codex rollouts Codex moved to `archived_sessions` are collected with the rest.

**Re-planning.** A plan made under another charter or model is re-planned with the model from the first entry, one window a pass, while the old plan keeps governing what publishes; its sticky prunes, redactions and sensitive personal entries carry over, and the new plan replaces it once it reaches the last entry. A session with no evidence for any organization holds without a model call.

**Scheduling.** `route --watch` wakes every two minutes, sends the project map, and plans the due sessions, at most `--concurrency` at once and at most `--limit` a wake (30 by default for the installed `route` agent, so a backfill's worth spreads across wakes). Only unplanned sessions and plans something marked due are read: new content (due once the session paused, about 30 minutes without a capture, or about an hour after its plan, staggered by up to ten minutes), a person's `route:` change, a parent's or subagent's plan changing, or a change to the organizations or project map (all at once; a plan with no new entries is re-applied and re-validated without a model call). A session longer than one window (300k characters) plans one window a pass. Exempt runs, superseded raw captures and parts received from another Archive are never planned. `archive agents router [--concurrency N]` declares the agent; `agents install` installs it with the collectors. The planner sees entries whole; one longer than a window is shown cut and can't publish unless pruned. A subagent whose spawn entry can't be found in its parent (Codex subagents, Claude subagents without meta) holds.

### Deletion

**Deletion.** With cleanup enabled, when a re-plan drops a part from an organization, moves it, or its session is superseded, sync deletes it at that organization's destinations (a direct Archive's `delete`; Kingdom's `sessions.delete` through the paired Signet), then forgets the receipt; a part no destination still holds and no plan routes is deleted here. Deleting a session here, or retention pruning it, retires its parts first: they are deleted at their destinations before they go here. Deleting a part retires it the same way, and its session's later plans never cut it again. Whether sync deletes anything at a destination is `cleanup` in `destinations.json` (`archive cleanup [ORG] off|leaked|all`; `leaked` or `all` for every organization needs `--all-organizations`), with per-organization overrides in `cleanupFor`. `off` (the default) deletes nothing there: no receipt deletes, no reconciliation, and pending deletes stay queued. `leaked` deletes what routing doesn't send there, keeping a whole copy outside the publishing scope only when what the destination holds is a revision a plan reviewed (stripped of tool activity) and sent whole to that organization, unredacted and unpruned: it survives later captures and re-plans that keep it whole, and a copy unlike it (sent with tool activity, or of a revision no plan read) goes; `all` keeps no whole copy. Deletes run with publishing off too. `archive sync --dry-run` prints, per destination, the ids cleanup would delete under the current settings, and sends nothing. Rollout: install with publish and cleanup off (nothing new publishes), backfill so plans exist, then `archive cleanup ORG leaked`. Candidates come from this Archive's receipts, its tombstones (a session deleted or pruned here keeps the destinations that held it until each confirms the delete; a refusal stays queued), and, every ten minutes, each destination's own listing of this Archive's copies (`sourceId`), so a copy with no receipt here is found too. Another Archive's copies are never touched; through Kingdom, whose `documents.read` lists the newest documents without a source, only ids this Archive knows are taken. At most 100 deletes per destination a cycle. A part routed somewhere again is sent with `restore` (honored for parts only), so a direct destination lifts its tombstone instead of swallowing it. Deleting at a destination does not undo what was read there before. A removed destination can't be reached: its copies are deleted once it is configured again.

`archive route --backfill [--dry-run]` plans every session that has no plan yet and prints, per session, what its destinations hold now against what the plan publishes.

### Routing over HTTP

The server manages routes over HTTP too, so Foundry can read and set them. Only Kingdom destinations are set this way, through the Signets `pair` collected; direct token destinations stay CLI-only.

| Action | Body | Returns |
|---|---|---|
| `destinations/list` | `organizationId?` | `destinations`: each as `connect` reports it, with `delivered` (the organization's archives acknowledged at their latest digest) and `pending` |
| `organizations/list` | none | `organizations`: each `id` and its `projects` |
| `organizations/set` | `id`, `projects` | `organizations` |
| `organizations/remove` | `id` | `removed` |
| `destinations/libraries` | none | `paired`, and the `libraries` (`integrationId`, `resourceId`, `name`) the held Signets may write to |
| `destinations/connect` | `organizationId`, `integrationId`, `resourceId` | the saved destination, after Kingdom confirms `sessions.write` on the library (403 otherwise); an organization not declared yet is added with no projects |
| `destinations/remove` | `organizationId`, `integrationId`, `resourceId` | `removed` |
| `destinations/routes` | none | each archive (parts included) with its `partOf`, `organizations` and their destinations; nothing is sent |
| `destinations/sync` | none | one publication to every destination: `id`, `destination`, `status` (`published`, `unchanged`, `deleted`, `deferred …`, `failed …`) per archive and route |
| `routing/due` | `limit?` | sessions due for a plan, in planning order, with why |
| `routing/input` | `archiveId` | what the planner reads: the entries since the plan, their evidence, the plan so far, subagents, parent, organizations |
| `routing/record` | `archiveId`, `digest`, `through`, `key`, `by`, `proposal?` or `failure?`, `dryRun?` | `status` (`valid`, `held`, `stale`), `version`, `issues`, `notes`, the `parts` it publishes, `retired` |

`routing/plans` (`all?`, `limit?`), `routing/review` and `routing/reset` (`archiveId`) are the review queue's actions; they need no configuration. `@inixiative/archive/remote`'s `ArchiveClient` wraps these as `routingDue()`, `routingInput()`, `recordPlan()`, `routingPlans()`, `reviewPlan()` and `resetPlan()`, and `destinations()`, `libraries()`, `connectDestination()`, `removeDestination()`, `routes()` and `sync()`. The sync loop picks up changes within 30 seconds.

## Tags and references

The archive owns its tag system. It keeps two different things apart:

- **Tags** are concepts: the `atlas:<concept>` of repository files a session's tool calls touched (collectors with `--atlas`, from `atlas graph --json`), collector `--tag`s, and tags people add. **Suggestions** (`suggestedTags`) are the tagger's (`origin: "model"`, below) and are never applied. A person applies one with `tag --tag`; tags a person applied or removed never show as suggestions.
- **Run tags** mark sessions that are not a person's work: `run:test` (tests, probes), `run:oracle` (Oracle and bench evaluations) and `run:foundry` (sessions Foundry starts itself: Wardens, the chorus, middleware roles, classifiers). The harness that runs a session stamps it explicitly, one of three ways: a run tag on the snapshot it writes (or `collect --tag`); `ARCHIVE_RUN=test|oracle|foundry` in the environment of a process that writes snapshots (Foundry, `archive import`); or a `.archive-run` file holding the run kind in the working directory the runner made, or an ancestor (`stampRunDirectory` in `@inixiative/archive/exemption`), which collectors read at capture. A marker counts only below every collector root: one at the filesystem root, the home directory, or at or above a collector root is ignored, so a stray file never stamps a project's sessions, and `stampRunDirectory` refuses those places and a git work tree's root. Foundry's own subagents are `run:foundry` by the agent type Claude Code records for them (`foundry-root`, `foundry-dispatch`, `foundry-warden`: in-session Wardens inside a person's session; `d-`/`w-` and 16 hex digits: its decision hosts); Foundry refuses those types to anyone else, so a person's subagents (`general-purpose`, `Explore`, …) are never caught. *Interim, until every fixture and runner stamps:* the archive also infers `run:test` from Foundry's test fixture identities (project `P`, the `watch-A`/`watch-B` threads) and from working directories (temp directories, scratchpads, `decision-receipts`), `run:foundry` from Foundry's primed hosts (`decision-receipts/primed-<host>/fixture`), and `run:oracle` from Oracle eval workspaces, `.oracle` and bench run checkouts; the collector writes `run:inferred` beside a tag it guessed from a directory. Inferences only exempt: they never make a session one an Archive drops. These guesses go once the stamps cover them. An ACP thread (`acp`, `acp:<client>`) is a person's Foundry session from Zed, T3 or Paseo, never a run. A session captured before 0.23.0 with an inferred run tag lacks `run:inferred` and reads as explicitly stamped; re-capture it (`archive repair`) before turning `captureRunSessions` off. A session captured earlier keeps its tags until it is captured again. Whether run sessions are kept at all is the `captureRunSessions` setting (below). A kept, exempt session feeds nothing that learns from sessions: suggestions, retention scoring, correction mining (`foundry repeats`) or agent context. `list` and `search` leave exempt sessions out unless asked (`exempt: "include"` or `"only"`); routing and sync still see every session. Removing the run tag (`tag --untag run:test`) lifts the exemption.
- **Project tags** name the projects a session worked in, not where it lives, and are for search only (routing follows plans): a collector tags each session (subagents included) `project:<projectId>` for every project whose roots or worktrees, in any collector of `agents.json` and of either source, hold a path it accessed: its working directory, the path arguments of file tools (Read, Edit, Write, Glob, Grep, notebooks), the path arguments, `cd` and `git -C` targets of shell commands (Claude Code's Bash; Codex's exec_command, shell and `exec` cells, best effort), Codex patch file headers and a call's `workdir`. Mentions never count: text written by Write or Edit, heredoc bodies, quoted strings with spaces, subagent prompts, messages, and user or assistant prose. Relative paths resolve against the working directory (and a `cd` before them); the longest root wins, and a project's own root counts even when it holds its own worktrees. Naming a container root itself, one that holds other projects' roots (`ls ~/code/inixiative`), tags nothing. It reads the raw transcript, before any tool-activity strip, and never changes the session's own project: an org-level session (cwd `~/code/inixiative`) stays in its project and carries `project:kingdom`, `project:template` and the rest it touched. The tagger's `project:` suggestion for an unrouted session is a different thing: where it belongs.
- **References** point at items in an integration. Collectors record the session's GitHub repository and branch (`owner/repo`, `owner/repo/tree/branch`); linked GitHub pull requests, issues and commits (`owner/repo#24`, `owner/repo@sha`) and Linear issues (`KEY-12`) are found in the text and counted. A link is a mention, not proof of work. The archive's settings list the integrations it references: GitHub and Linear are recognized natively, and any other integration names the link prefix of its items (for example `https://acme.atlassian.net/browse/`); the item is what follows. Prefixes are literal, so settings cannot make matching slow.

```sh
bun run archive tag --id ARCHIVE_ID --tag reviewed --untag debugging
```

## The tagger

The **tagger** suggests, for every session that is not exempt: `junk` (empty, aborted, probes, accidental starts), up to three of the archive-wide category tags (`tags define`), and `project:<id>` when the session landed `unrouted` or without a project. It runs on the machine's Claude subscription: Claude Haiku 5.5 on primed, text-only Claude Code sessions from `@inixiative/agent-session` (no tools, MCP servers, user settings or instruction files; an API-key login is refused). The model judges every due session, in batches of short digests (counts, the first prompts, tools used, first and last replies), never whole transcripts; nothing is decided by keyword or size rules first. The only skip: a session is asked about once per digest, and is due again only when it changes or when the prompt, model or tag definitions do (`--refresh` asks again, for example after adding a project). Suggestions for an older digest are not shown. It reads only this machine's Archive, since session content goes to this machine's Claude login. Each run prints its calls and tokens.

```sh
bun run archive tags define --tag debugging --description "Diagnosing and fixing a failure"
bun run archive suggest [--limit N] [--batch 8] [--concurrency 2] [--refresh]
bun run archive list --suggested junk
bun run archive list --exempt only
```

Tag edits apply to that archive without a new revision, survive re-capture, and do not sync. Offered tags are defined archive-wide or for one actor.

## Actors, runtime and lineage

Each session can name its **actor**: a `user`, a `service` such as an API-key run, or a `job` (its id is the job name), with the `integrationId` it ran under when there is one. An organization's archive mostly holds its members' work, filterable per person. Entries the model produced record its `model` and `effort` (from Claude Code assistant records and Codex turn context, per turn); listings summarize them per session as `models` and filter by `model` and `effort`. Each session also records its `runtime`: `provider` (`anthropic` for Claude Code, Codex's `model_provider`) and `accessPath` (`subscription`, `api` or `unknown`), with `evidence` `transcript` when the transcript proves it (a subscription's rate-limit window: Claude Code `quotaLimits`, Codex `rate_limits.plan_type`) or `harness` when the collector read the harness login instead (Claude Code's `oauthAccount` unless its settings supply an API key; Codex `auth.json`). A subagent run is its own session with `lineage`: `kind` (`subagent` or `fork`; `part` is a routing part, under Routing), `parentSessionId`, and what the harness recorded (`agentType`, `agentName`, `description`, `toolUseId`, `depth`; Claude Code's `agent-<id>.meta.json`, Codex's subagent `session_meta`). A Claude Code subagent transcript (`<session>/subagents/agent-<id>.jsonl`) is the session `<session>/agent-<id>`, never its parent's, with the agent id from its records or its file name; its `rootSessionId` is the thread, its `parentSessionId` the agent that spawned it (`meta.json` `parentAgentId`) or the thread, and `isFork` makes it a `fork`. A tree of sessions written by its driver (Foundry: a thread, its subagents, theirs) also carries `rootSessionId` (the tree's root) and `parentEntryId` (the parent's entry that spawned it), with `parentSessionId` the direct parent. Example: `models: [{model: 'claude-opus-5-5', effort: 'medium'}]`, `runtime: {provider: 'anthropic', accessPath: 'subscription', evidence: 'harness'}`.

## Claims

A driver that records its own sessions (Foundry, for the native sessions it runs) **claims** them with a lease:
- **Holding.** `claims/hold` takes the lease, and holding again renews it. A re-hold also reopens a fulfilled claim. Another claimant's live, unfulfilled lease is never taken over; a fulfilled claim can be taken by another claimant.
- **What the collector skips.** It skips a claimed session while the lease is live, or once the claim is **fulfilled** and the transcript has not changed since. `claims/fulfil` names this store's archive that covers the session, and only the claimant can fulfil.
- **What it falls back to.** Every session is kept. A lapsed, unfulfilled claim (the driver died), or a change made after fulfilment with no live lease, is captured raw on the next scan.
- **Superseded captures.** A raw capture of a fulfilled session is marked `supersededBy` the driver's archive. It is kept, and never delivered onward.
- **Subagents.** A Claude subagent transcript follows its session's claim. A Codex sub-agent thread is its own session, so the driver claims each one.
- **Checking.** `claims/state` reports `none`, `live` (with `until`), `fulfilled` or `lapsed`. The collector asks before it parses a transcript, and asks again when a lease it saw runs out.

## Retention, compaction and tool activity

The **retention** setting (`retentionDays`, off by default) deletes archives whose latest capture is older than that, leaving each a tombstone like `delete` does. A tombstone (`archive_tombstones`) keeps the session key, the writer's last digest (what `head` answers, with `deleted: true`, revision 0 and the deleted session's `projectId`) and the transcript's own digest (`transcriptDigest`: source, session and entries, without tags, references, runtime or project). A capture of the same transcript is answered unchanged, however it is tagged (a new collector, an Atlas or project-list change), and the tombstone takes the writer's new digest; a resumed session (new entries) is stored again and the tombstone goes. With only a tombstone held there is no revision to conflict with, so any `previousDigest`, none included, is accepted. Tombstones are never pruned: each is one small row, and pruning one would let a transcript still on disk (Codex keeps its rollouts indefinitely) be imported again, only for retention to delete it again. The setting applies only to the Archive it is set on (another Archive's own setting governs its copy), but a deletion here does reach destinations: the session's parts are retired and its tombstone queues deletes at every destination that held it, which sync runs once that organization's `cleanup` is on (`leaked` or `all`; off by default; Deletion, under Routing).

**Compaction.** Each capture stores the session as a new immutable revision and deletes the revision it replaces, so an Archive holds only each session's current revision (a growing session's earlier revisions are prefixes of it). A revision an outbox row still names stays until that destination acknowledges it. Revision numbers keep counting. `read` with an earlier `revision` answers 410 (`Revision N was compacted`); one that never existed answers 404.

**Tool activity.** The `captureToolCallsAndResults` setting (on by default) says whether this Archive keeps tool calls and tool results. Off, the server drops `tool-call` and `tool-result` entries from every snapshot it ingests, whoever writes it (collectors, Foundry, a syncing Archive), and marks the snapshot's coverage `partial` with an omission saying so. What the person said or decided through a tool is not tool activity, and the importers record it as theirs (one recogniser per shape, `src/tool-activity.ts`):
- `user`: Claude Code's AskUserQuestion answers (`The user answered: "question"="answer"`, or the older `Your questions have been answered: …`), a rejected tool use or plan with typed feedback (`… the user said: …`), and Codex `request_user_input` answers, written with their questions;
- `event`: asking to clarify instead of answering; a rejection without feedback (`{"rejected": tool, "command"?}`); an ExitPlanMode approval, with the approved plan.

The strip keeps them too, re-deriving them from tool results captured before the importers did. Links found only in dropped tool output (a PR `gh pr create` opened) are recorded in `references` (at most 100; a coverage omission counts any cut). Two kinds of call stay as small `event`s with the call's id and `callId`: a subagent spawn (`Agent`, `Task`, `spawn_agent`), so a child's `lineage.toolUseId` still resolves, and a Codex `request_user_input_async` question whose answer message (`<send_user_message_question_reply>`, kept as an event) does not carry it. Foundry wraps native tool output in JSON and asks no questions through tools today, so these shapes are not looked for inside Foundry captures.

The ingest `digest` stays the digest of the snapshot as its writer sent it, so a collector's unchanged session stays unchanged and a change only to tool activity stores nothing new. `head` also returns `storedDigest`, the digest of what this Archive holds and publishes onward; `read` and `search` return the digest of the revision they return, which is that stored digest. Turning the setting off queues removal of the tool activity already held: each affected session gets one new revision without it, and the old one is compacted. That new revision is published to the session's destinations like any change, so a destination converges to the stripped copy even where it keeps tool activity itself: we keep no tool activity anywhere (Aron, 2026-10-18), so this is intended. Turning the setting back on keeps new tool activity from then on; it does not restore what was removed, and an unchanged session stays as stored.

## Run sessions and maintenance

**Run sessions.** The `captureRunSessions` setting (on by default, as an open-source Archive has always kept them) says whether this Archive keeps run sessions (`run:test`, `run:oracle`, `run:foundry`; "Run tags" above). On, they are kept and exempt. Off, ingest drops those with an explicit stamp (a run tag the writer or a person put there, not one marked `run:inferred`; `ARCHIVE_RUN`; a `.archive-run` marker; a Foundry subagent type), and keeps inferred ones exempt. It drops them, whoever writes them (collectors, Foundry's own writes, a syncing Archive): nothing is stored, a copy already held is deleted, and the answer carries `dropped` (the run tag) with the writer's digest, so a syncing Archive records the delivery and a collector counts it `dropped` and does not send it again. A session whose run tag a person removed is a person's session and stays: the stored copy loses that tag (a new revision), and later captures are stored without it, so a destination with the setting off keeps it too. Turning the setting off queues deletion of the explicitly stamped run sessions already held, one page of archives at a time and one archive per statement, resuming where it stopped (`maintenance status`: `runSessionSweepPending`); turning it back on cancels the sweep and keeps new run sessions from then on. Each Archive applies its own setting; a run session deleted here is deleted at its destinations like any deletion (Deletion, under Routing).

**Maintenance** (retention, compaction, deletion of run sessions, removal of past tool activity, then rebuilding the search index if it is missing) runs in the background at server start and hourly; an upgrade from an Archive that kept every revision compacts it there, one revision per statement. Shutting the server down stops it after the statement in progress; the next start resumes. A session whose tool activity cannot be removed is logged, listed in `maintenance status` and retried on the next run, without holding up the rest. Outbox rows no configured route will deliver (a removed destination, a superseded capture) are released, so the revisions they held are compacted. Maintenance and reclaim never run at once, and an index build already in progress is left to finish. Deleted rows free space inside Postgres; `maintenance reclaim` returns it to the operating system once compaction is done: it drops the trigram search index, runs `VACUUM (FULL, ANALYZE)` on `revisions` and `chunks` (each table locked while it is rewritten; needs free disk for the live rows) and rebuilds the index concurrently over current rows. `maintenance status` reports what is left, the table sizes and the last reclaim. On a disk too full to compact, drop the index first (`DROP INDEX CONCURRENTLY chunks_text_idx`): search still works without it, and maintenance rebuilds it when compaction finishes.

```sh
bun run archive settings --capture-tool-calls-and-results false
bun run archive settings --capture-run-sessions false
bun run archive maintenance status
bun run archive maintenance reclaim
```

## HTTP API

To run this server in a process of your own, call `migrate(databaseUrl)` (`@inixiative/archive/cli`) and then `startArchiveServer({ databaseUrl, token })` (`@inixiative/archive/server`), which does not migrate; `createArchiveHandler(store, token)` mounts the same handler in a server you already run. Both refuse a token shorter than 32 characters.

All data endpoints are `POST /api/v1/archive/<action>` with a JSON body and `Authorization: Bearer <token>`:

| Action | Body | Returns |
|---|---|---|
| `ingest` | `snapshot`, `previousDigest`, `cwd?` (the session's working directory, for evidence), `restore?` (lift this session's tombstone: a part routed here again) | id, digest, revision, changed, `dropped?` (the run tag, when `captureRunSessions` is off) |
| `projects/set`, `projects/read` | `projects: [{projectId, roots, repositories}]` | the project map's `key`; captures compute evidence under it |
| `read` | `archiveId`, `revision?` | snapshot and chunks; 410 for a compacted revision |
| `list` | filters, `limit?`, `beforeId?` | metadata, `nextCursor` |
| `search` | filters, `query`, `budget?`, `limit?`, `beforeId?` | matching chunks within the token budget |
| `tag` | `archiveId`, `add?`, `remove?` | tags |
| `delete` | `archiveId` | deleted |
| `head` | `archiveId` | `digest` (as its writer sent it), `storedDigest`, `revision`, `projectId`, `supersededBy` |
| `settings/read`, `settings/update` | `integrations?`, `retentionDays?`, `captureToolCallsAndResults?`, `captureRunSessions?` | settings |
| `maintenance/status` | none | `supersededRevisions` (left to compact), `revisionsAwaitingDelivery`, `toolActivitySweepPending`, `toolActivitySweepFailures`, table sizes, `reclaim` state |
| `maintenance/reclaim` | none | `started`; 409 while maintenance runs or has work left, or a reclaim runs |
| `tags/list`, `tags/define`, `tags/remove` | `tag`, `actorId?`, `description?` | offered tags with usage counts |
| `claims/hold` | `claimant`, `ttlMs`, `sessions: [{source, sessionId}]` | `expiresAt` (holding again renews and reopens); 409 while another claimant's unfulfilled lease is live |
| `claims/fulfil` | `claimant`, `source`, `sessionId`, `archiveId` | `fulfilledBy`, `superseded` (raw captures marked); 404 when unclaimed or the archive is missing, 409 for another claimant |
| `claims/state` | `source`, `sessionId`, `modifiedAt?` | `state`: `none`, `live` (+ `until`), `fulfilled` or `lapsed` |
| `suggestions/queue` | `key`, `limit?`, `beforeId?`, `refresh?` | sessions due for suggestions, as digests; routed `projects` |
| `suggestions/record` | `results` (`archiveId`, `digest`, `key`, `by`, `tags`) | recorded, stale (digest moved on), refused (exempt), dropped (tags not offered) |
| `destinations/list`, `destinations/libraries`, `destinations/connect`, `destinations/remove`, `destinations/routes`, `destinations/sync` | see [Routing](#routing) | routes |

Filters are `projectId`, `source`, `tag`, `suggestedTag`, `exempt`, `actorId`, `model`, `effort`, `provider`, `accessPath` and `reference` (`{integration, ref}`); `archive list` and `archive search` take them as flags, except `actorId` and `reference`, which only the HTTP API takes. Jev integration is not enabled. Session content must not be sent to Jev without selecting that service for the relevant ownership boundary.

## Limits

- Public text/tool records only; no reconstruction of private reasoning or unsupported media. Coverage accompanies each snapshot.
- No automatic secret scrubber. Publication includes recorded public session content.
- Sync publishes local records to destinations; it does not mirror remote records locally. It deletes at a destination only as routing plans and `cleanup` say (off by default; see **Deletion** above).
- Local search budgets are per session; hosted search budgets are across a response. Remote search queries every configured route; each response identifies its destination.
- A removed destination keeps what it holds. Existing copies keep their original owner's access rules.
- Deployment credentials, operational receipts and machine-specific routing belong outside the repository.

## Development

Tests create their own databases (`archive_test_*`) in the machine's Archive Postgres, so run `archive up` (or `docker compose up -d postgres`) first, or point `ARCHIVE_TEST_DATABASE_URL` at another pgvector Postgres:

```sh
archive up
bun run check
```

Schema changes go in `prisma/schema.prisma` with a migration (`bunx prisma migrate dev --name <change>` against a development database).

See [provenance](docs/PROVENANCE.md), [license](LICENSE), and [goals](tickets/README.md). The historical tickets describe earlier scope; this implementation now includes explicit provider collection and authenticated standalone hosting.

### ChatGPT conversation text

`archive import --file conversation.json --source chatgpt --project-id personal` accepts the JSON result of the desktop ChatGPT conversation reader (`thread`, `page`, and `turns`). This is a partial text capture, not a ChatGPT account export: tools, attachments, alternate branches and resolved citation targets are unavailable. ChatGPT conversations retain their own source identity.
