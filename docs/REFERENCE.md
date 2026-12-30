# @inixiative/archive Technical Reference

CLI, HTTP API, storage, routing, and package export reference for `@inixiative/archive` (`v0.38.14`).

For installation and quick start, see [README.md](../README.md).

## Contents

- [Environment variables](#environment-variables)
- [CLI command catalog](#cli-command-catalog)
- [Supported sources and extraction rules](#supported-sources-and-extraction-rules)
- [Host agents and collection rules](#host-agents-and-collection-rules)
- [Routing, cleanup, and Kingdom pairing](#routing-cleanup-and-kingdom-pairing)
- [Tags, references, and the tagger](#tags-references-and-the-tagger)
- [Actors, runtime, and lineage](#actors-runtime-and-lineage)
- [Claims](#claims)
- [Retention, tool activity, and maintenance](#retention-tool-activity-and-maintenance)
- [HTTP API](#http-api)
- [Package exports](#package-exports)

---

## Environment variables

In the table below, `<home>` is the `--home` directory (default `~/.local/share/archive`).

| Variable | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | `archive serve`, Prisma | none (required) | Postgres 15+ connection string (`vector` and `pg_trgm` extensions required). |
| `ARCHIVE_SERVER_TOKEN` | `archive serve`, Compose, Docker | `<home>/server.token` (required for Docker, Render, and Railway) | Server bearer token (minimum 32 characters). |
| `ARCHIVE_TOKEN` | CLI data commands, `localArchive()` | `<home>/server.token` | Client bearer token; overrides `--token-file`. |
| `ARCHIVE_URL` | `localArchive()` | `http://127.0.0.1:4700` | Target Archive server URL for `localArchive()`. |
| `PORT` | `archive serve`, Docker, Render | `4700` | Server HTTP listen port when `--port` is omitted. |
| `ARCHIVE_VERSION` | `archive up`, `archive pull`, Compose | CLI package version | Tag for `ghcr.io/inixiative/archive:<tag>`. |
| `ARCHIVE_DATA_DIR` | Compose (`compose.yaml`) | `--home` (set by `archive up`) | Absolute host directory holding `postgres/` and `config/`. |
| `ARCHIVE_PORT` | Compose (`compose.yaml`) | `4700` | Loopback HTTP port mapped to container port `4700`. |
| `ARCHIVE_POSTGRES_PORT` | Compose (`compose.yaml`) | `6132` | Loopback Postgres port mapped to container port `5432`. |
| `ARCHIVE_POSTGRES_PASSWORD` | Compose (`compose.yaml`) | `archive` | Password for the bundled Compose Postgres database. |
| `ARCHIVE_RUN` | `archive import`, writers using `@inixiative/archive/exemption` | unset | Stamps snapshots with `run:test`, `run:oracle`, or `run:foundry` when set to `test`, `oracle`, or `foundry`. |
| `ARCHIVE_DEBUG` | CLI | unset | When set to a non-empty value (such as `1`), prints full error details instead of the short error summary. |
| `ARCHIVE_TEST_DATABASE_URL` | `bun test tests` | a throwaway Postgres container per run | Base Postgres URL for isolated `archive_test_*` test databases. |
| `CLAUDE_CONFIG_DIR` | `archive suggest` | `~/.claude` | Claude login directory for `suggest`. (`route` ignores this and uses the default `~/.claude` login unless `--claude-config-dir` is passed explicitly.) |
| `BUN_INSTALL` | `archive update`, updater unit | `~/.bun` | Global Bun installation root checked before self-updating. |

---

## CLI command catalog

Global options accepted across commands:

- `--home DIR`: Archive home directory (default `~/.local/share/archive`).
- `--config PATH`: Path to `destinations.json` (default `<home>/config/destinations.json`).
- `--url URL`: Archive server base URL for data commands (default `http://127.0.0.1:4700`).
- `--token-file PATH`: Bearer token file (default `<home>/server.token`). Overridden by `ARCHIVE_TOKEN`.

### Lifecycle and server

- `archive init`: Creates `<home>` (mode `0700`) and `<home>/server.token` (mode `0600`, 32 random bytes as 64 hex characters) if absent.
- `archive up | down | pull`: Runs the bundled `compose.yaml` under Docker Compose project `archive` with `ARCHIVE_DATA_DIR=<home>` and `ARCHIVE_VERSION=<cli version>` (or `$ARCHIVE_VERSION`). Postgres data persists in `<home>/postgres` and configuration in `<home>/config`, mounted at the same absolute path inside the container so token and credential file paths resolve identically on host and container.
- `archive serve [--port 4700] [--hostname 127.0.0.1] [--sync] [--keep-instructions]`: Runs Prisma migrations against `DATABASE_URL` and starts the HTTP server. With `--sync`, publishes queued changes every 30 seconds with exponential failure backoff (30 seconds doubling up to 30 minutes, cleared on delivery). A refused archive waits alone and retries immediately on a new revision; an unreachable or 5xx destination backs off for all its archives until due. `--keep-instructions` keeps [instruction files](#instruction-files); the bundled `compose.yaml` passes it, and a hosted Archive must not.
- `archive update [--dry-run] [--watch]`: Updates a global Bun `@inixiative/archive` install and its local Docker Compose server to the latest npm release. `--watch` polls hourly. Refuses to run against a repo checkout or local dependency copy.

### Inspection, import, collection, and query

- `archive preview (--file PATH | --directory DIR) --source codex|claude-code|muse|antigravity [--limit 100]`: Parses transcripts locally and prints preview metadata without writing to the server.
- `archive import --file PATH --source codex|claude-code|muse|antigravity|chatgpt --project-id ID [--session-id ID] [--title TEXT] [--tag TAG ...]`: Imports one transcript file and captures it on the server.
- `archive collect [--watch]`: Runs every collector declared in `<home>/agents.json` in one process, re-reading `agents.json` on each 30-second scan.
- `archive collect --agent NAME [--watch]`: Runs one named collector from `agents.json`, still routing against its peers over the same history directory.
- `archive collect --directory HISTORY --source codex|claude-code|muse|antigravity (--project-root CWD [--project-root ...] --project-id ID [--worktrees] [--subdirectories] | --catch-all) [--include GLOB ...] [--exclude GLOB ...] [--atlas] [--tag TAG ...] [--watch]`: Runs a single flag-configured collector.
- `archive repair [--agent NAME]`: Runs every collector in `agents.json` once against transcripts still on disk, updates the server's project map first, and re-captures sessions under current routing. Takes over a session held by another project only when the stored row holds a different transcript (no entry IDs in common, fixing historical subagent collisions).
- `archive list [filters]`: Pages through all matching session listings.
- `archive search --query TEXT [--remote] [--limit 100] [filters]`: Searches local chunks within the server's default 2,048-token budget (limit clamped to 100). With `--remote`, queries every configured destination (ignoring local filter flags) and returns per-destination results.
- `archive export --id ARCHIVE_ID`: Writes the full stored `ArchiveSnapshot` JSON to stdout.
- `archive instructions --id ARCHIVE_ID`: Writes the [instruction files](#instruction-files) that session was given, in order, as `{ type, path, hash, givenAt, text }`.
- `archive tag --id ARCHIVE_ID [--tag TAG ...] [--untag TAG ...]`: Adds or removes manual tag edits without creating a new revision, except removing a `run:*` tag (`run:test`, `run:oracle`, or `run:foundry`), which stores a new revision without that tag so the rescued copy is what syncs onward.

Filter flags for `list` and local `search`: `--project-id ID`, `--source S`, `--tag T` (at most one), `--suggested T`, `--exempt exclude|include|only`, `--provider P`, `--model M`, `--effort E`, `--access-path subscription|api|unknown`.

### Tags and suggestions

- `archive tags list`: Lists offered category tag definitions and usage counts.
- `archive tags define --tag TAG [--description TEXT]`: Defines an archive-wide category tag.
- `archive tags remove --tag TAG`: Removes a category tag definition.
- `archive suggest [--limit N] [--batch 8] [--concurrency 2] [--model claude-haiku-5-5] [--refresh]`: Runs the tagger on bounded digests against the loopback Archive server using the local Claude subscription login.

### Organizations, destinations, routing, and sync

- `archive organizations list`: Lists declared organizations, owned projects, `kingdomProjects` links, and coworker rosters.
- `archive organizations set --id ID [--project ID ...] [--roster NAME ...]`: Declares an organization and replaces its project list (preserving existing `roster` and `kingdomProjects` for retained projects unless replaced). A project can belong to at most one organization; `unrouted` cannot be an organization's project, and `personal` cannot be an organization id.
- `archive organizations link --id ORG --project-id LOCAL --kingdom-project-id UUID`: Links a local collector `projectId` to a shared Kingdom project UUID for scoped publishing.
- `archive organizations remove --id ID`: Removes an organization and its destinations; its projects stay local.
- `archive setup --kingdom KINGDOM_API_URL [--organization SLUG|ID] [--organization-id ID] [--library ID|NAME ...] [--project-id ID] [--project-root DIR] [--kingdom-project-id UUID] [--source S] [--name NAME] [--no-open] [--no-agents] [--yes]`: One-command local setup: checks Docker and Claude CLI availability, starts the local Archive if needed, pairs with Kingdom, prompts for explicit capture consent, wires the organization/destination/scoped publishing in `destinations.json`, configures collectors and router in `agents.json`, and installs launchd agents on macOS.
- `archive pair --kingdom KINGDOM_API_URL [--name NAME] [--organization SLUG|ID] [--library ID|NAME ...] [--no-open] [--yes]`: Registers this Archive as an Installation with Kingdom, prints a human-readable review link and code (opening the browser unless `--no-open`) requesting `sessions.write` and `sessions.delete`, waits for approval, confirms the registered owner (or accepts immediately with `--yes`, required without a TTY), and writes the Signet credential (mode `0600`) under `<home>/config/kingdom/<host>/`.
- `archive connect --url HTTPS_URL --organization-id ID (--token-env ENV | --token-file PATH)`: Verifies access and saves a direct remote Archive destination. Defaults to `--token-env ARCHIVE_TOKEN` if neither `--token-env` nor `--token-file` is passed.
- `archive connect --kind kingdom --url KINGDOM_API_URL --credential-file PATH --integration-id UUID --resource-id UUID --organization-id ID [--personal-user-id UUID]`: Verifies the Signet grants `sessions.write` on the library and saves a Kingdom destination. `--organization-id personal` requires `--personal-user-id`.
- `archive route [--watch] [--concurrency 2] [--limit N] [--model claude-sonnet-5-5] [--claude-bin PATH] [--claude-config-dir DIR] [--dry-run] [--no-sensitivity]`: Plans due sessions on the local Archive (loopback only). `--watch` wakes every 2 minutes.
- `archive route --backfill [--dry-run] [--limit N] [--no-sensitivity]`: Plans every unplanned session and prints what destinations currently hold against what the new plans publish.
- `archive route plans [--all] [--limit 50]`: Lists plans awaiting review (held, redacted, or low-confidence unread plans), or all plans with `--all`.
- `archive route review --id ARCHIVE_ID`: Marks a plan read in the review queue.
- If the planner hits a provider rate limit, the session stays due for the next watch pass or manual run. That holds for the sensitivity pass's calls too. Existing privacy decisions remain in force. A sensitivity check that fails for any other reason, or whose answer can't be read, keeps its part local; the run's report counts them as `failed` and `unreadable`.
- `archive route reset --id ARCHIVE_ID`: Clears a session's routing plan and its sticky decisions so it re-plans from scratch.
- `archive personal-spans [hold|redact]`: Reads or sets handling of career, investor, and coworker spans found inside work parts (`hold` by default keeps the whole part personal for review; `redact` redacts the span and allows the part to publish).
- `archive publish [on|off]`: Reads or sets the global outbound publishing switch (`off` by default).
- `archive publish projects --organization-id ORG --integration-id UUID --resource-id UUID --project UUID ...`: Restricts publishing to one Kingdom library and specific linked shared project UUIDs (excludes personal hosting).
- `archive cleanup [ORG] [off|leaked|all] [--all-organizations]`: Reads or sets destination deletion behavior (`off` by default). Passing `leaked` or `all` without an organization name requires `--all-organizations`.
- `archive routes`: Previews every archive (including parts), its target organizations, and its destinations without sending anything.
- `archive sync [--dry-run]`: Runs one publication and cleanup cycle on the server, and lists what it sent, deleted, held or failed; what is already delivered is neither read nor listed. With `--dry-run`, prints per-destination archive IDs that cleanup would delete without sending or deleting anything.

### Settings, maintenance, and host agents

- `archive settings [--capture-tool-calls-and-results true|false] [--capture-run-sessions true|false] [--retention-days N|off]`: Reads or updates Archive-wide settings.
- `archive maintenance [status|reclaim]`: `status` reports database bytes, compaction backlog, pending sweeps, table sizes, and reclaim state. `reclaim` runs `VACUUM (FULL, ANALYZE)` on `revisions` and `chunks` after dropping and rebuilding the trigram index (returns 409 while maintenance is running or has pending work).
- `archive agents add-collector --name N --source codex|claude-code|muse|antigravity (--project-id ID --project-root DIR [--project-root ...] [--worktrees] [--subdirectories] [--former-root DIR ...] | --catch-all) [--directory HISTORY] [--atlas]`: Upserts a collector in `agents.json` (names match `/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/`, max 64 chars).
- `archive agents remove-collector --name N`: Removes a collector from `agents.json`.
- `archive agents folders [--include GLOB ...] [--exclude GLOB ...]`: Replaces both `include` and `exclude` folder filter lists in `agents.json` (passing no flags clears both).
- `archive agents server --url URL`: Sets the server URL in `agents.json` when collectors target a non-default URL.
- `archive agents router [--concurrency N] [--limit N] | off`: Enables or removes the supervised `route --watch` unit (default `--limit 30`, concurrency 1 to 8).
- `archive agents updater | off`: Enables or removes the supervised hourly `update --watch` unit.
- `archive agents install | uninstall | status`: Installs, removes, or inspects launchd (macOS) or systemd user (Linux) units.

---

## Supported sources and extraction rules

### Claude Code (`--source claude-code`)

- Default history directory: `~/.claude/projects`.
- Main session files live as `<sessionId>.jsonl`. Subagent transcripts (`<sessionId>/subagents/agent-<id>.jsonl`) are imported as distinct sessions with `sessionId` set to `<parentSessionId>/agent-<agentId>`, `rootSessionId` set to the thread ID, and `lineage` populated from `agent-<id>.meta.json` (`parentAgentId`, `agentType`, `description`, `isFork` -> `kind: 'fork'`).
- Per-entry `model` and `effort` are extracted from assistant records. Subscription evidence comes from transcript `quotaLimits` or `~/.claude` OAuth login state (unless settings configure an API key).

#### Instruction files

Claude Code records the `CLAUDE.md` files it gives a session in that session's log (those it starts with, and a deeper folder's when it first reads there), and deletes the log after about 30 days. This machine's own Archive keeps them, so a session can later be read beside the rules it was given.

- **What is read:** The `User` and `Project` types only, from the explicit list in `src/instructions.ts`. Memory files (`AutoMem`), `CLAUDE.local.md` (`Local`), and any type Claude Code adds later are never read.
- **What is stored:** Each version once, in `instruction_versions`, under the hash of its text, with secrets scrubbed (`@inixiative/secret-scratch`) before anything is stored. A session's list (`session_instructions`) holds the path, type, hash, and when the file was given, by the log's own record. A file that changes during a session is listed once per version. Deleting a session by any route drops its list, and a version goes when no list names it.
- **What never leaves:** These are private notes. They are kept beside the snapshot, never in it, so they reach no entry, search, summary, suggestion, routing plan, export, published part, or other Archive. A server keeps them only when started with `--keep-instructions`, and `ArchiveClient` sends them only to a loopback address. A hosted Archive has the empty tables from the shared schema, and its `instructions/*` endpoints answer `404`.
- **Sessions archived before:** `head` returns what a session's list was made from (`instructionsKey`). A collector compares it with each log it reads and sends the files when they differ, so sessions already stored get their lists while their logs are still on disk. A session its driver records itself (Foundry, see [Claims](#claims)) is not read, so it has none.

### Codex (`--source codex`)

- Default history directory: `~/.codex/sessions`.
- Rollout files moved by Codex into `archived_sessions` are collected alongside active rollouts.
- Per-turn `model` and `effort` come from turn context records; `provider` comes from `model_provider`; subscription evidence comes from `rate_limits.plan_type` or `auth.json`.
- Commands and file changes Codex ran inside an `exec` cell (`item_completed` records) are read as `exec_command` and `apply_patch` tool calls: the command, its working directory, and the paths changed. Command output and diffs are not included.
- Subagent and forked rollouts record their own `session_meta` first and carry `lineage` pointing at the parent thread.
- What a person types in Codex itself or in T3 Code (`originator` is `T3 Code`, or `t3code_desktop` in older sessions) is a user turn. Every prompt is an event in a `codex exec`, SDK or MCP session, in a subagent's session, and in a session whose originator is neither Codex nor T3 Code.

### Antigravity (`--source antigravity`)

- Default history directory: `~/.gemini/antigravity/conversations` (`*.db` SQLite databases, up to 1 GB, opened read-only with `PRAGMA trusted_schema=OFF` and `immutable=1` when no `-wal` file exists).
- For Antigravity CLI sessions, add a separate collector with `--directory ~/.gemini/antigravity-cli/conversations` and the same project roots.
- A message typed in the terminal while Claude Code works is a user entry when its own record names a person (`origin.kind` is `human`).
- In the default Claude Code history, the collector checks T3 Code's delivered local prompt attachments against the adjacent T3 installation's read-only message records. A queued interruption needs a unique human web message in the same Claude session. Queue operations, duplicate prompts and child sessions supply no interruptions. The ordinary file importer alone does no lookup. The collector uses the original transcript digest for deletion matching.
- Messages T3 Code sends in the user's role are events: a message whose T3 header says the user did not send it (`[T3 Code: the agent in T3 thread … sent this message, not the user.]`, or a scheduled task's prompt), a delegated task's result (`Delegated task … in child thread … [completed]:`, any status) or the pointer Codex gets in its place (`Delegated task finished. Read the result with task_status …`), and a watched pull request's update. The wording at the start of the message decides, so this needs no T3 installation. In Claude Code and Codex it applies only to sessions T3 Code ran, so a relay pasted elsewhere stays the person's. In the default Claude Code and Codex histories, T3's own records also settle its other notices, and a unique human web message with the same text stays a user turn.
- Completed delegated reviews with a matching T3 server relay in Claude Code, Codex or Antigravity are events. Their source reference ends in `:t3-review`. Scope and report travel through normal part routing and redaction. They supply no human turn. A Codex pointer holds no report, so it gets no label.
- For T3 Code, use a distinct collector name per project with `--source antigravity --directory ~/.t3/userdata/providers/antigravity`. The collector descends into each instance’s `antigravity-acp/conversations` directory. Reuse the project roots and worktree settings you want to capture. Each history has its own project matching and optional catch-all.
- When the configured history is exactly `~/.t3/userdata/providers/antigravity`, the collector opens the adjacent T3 state database (`~/.t3/userdata/statev2.sqlite`) read-only. For top-level sessions, it matches plain prompts and current requests inside T3 envelopes to web messages marked human in the same native session. Only a unique exact match on both sides becomes a user turn. Missing metadata, duplicate wording and agent messages stay events. Runtime instructions are excluded from extracted requests. The collector passes the original transcript digest to local ingest so that attribution changes alone cannot restore a deleted session. This digest stays out of published snapshots. Unverified JSON input gets a text label to distinguish it from recorded feedback, with an ellipsis if the label would exceed the entry limit. A new scan of the history after a restart can recover attribution when T3 was unavailable.
- Reads committed visible user and assistant messages (including compacted history) and subagent launch markers (`spawn-<childUuid>`). Links subagents to their parent session via `lineage` (`parentSessionId`, `parentEntryId`, `rootSessionId`). A child without a matching launch marker in its parent stays local during routing.
- Records model names from `gen_metadata` when available. Reads the path of each file read, write and edit and the command of each shell run as tool calls, so a session gets the same routing evidence and `project:` tags as one from Claude Code or Codex. They are dropped from the stored copy when tool capture is off, and never publish in a part. Excludes reasoning, editor context, attachments, every other tool argument and result, and legacy protobuf backup files (`coverage.completeness` is `partial`). A readable database still requires a matching workspace path to be collected.

### Muse (`--source muse`)

- Default history directory: `~/.local/share/muse/sessions`.
- Each session and each subagent is a `session.jsonl` in its own directory (`<session>/subagent/<child>/`). Subagents inherit their parent's working directory and carry `lineage` to the parent.
- Muse sessions (`source: 'muse'` or `runtime.provider === 'meta'`) are strictly personal (`alwaysPersonal` in `src/config.ts`): they never publish to any organization regardless of evidence, routing plans, or `route:` tags, and require no routing model calls.

### ChatGPT desktop conversation text (`--source chatgpt`)

`archive import --file conversation.json --source chatgpt --project-id personal` accepts the JSON output of the desktop ChatGPT conversation reader (`{ thread: { id, kind: "chatgpt", title }, page: { order: "newest_first", hasMore }, turns: [...] }`). This is a partial text capture, not a full ChatGPT account export: tool activity, attachments, alternate branches, and citation targets are excluded, and `coverage.omissions` notes when `page.hasMore` is true.

---

## Host agents and collection rules

### Matching and precedence

1. **Folder filters apply first** to every match type (exact roots, worktrees, subdirectories, catch-alls):
   - Globs name folders and cover everything below them.
   - Normalization: `~/` expands literally to the home directory; leading `./`, trailing `/**`, and trailing slashes are stripped; relative globs match at any depth (`bench/.runs` becomes `**/bench/.runs`).
   - Empty globs, `.`, `..` segments, and excludes covering `/` or `~` are rejected.
   - Exclude wins over include. If `include` is non-empty, only folders it matches are collected.
   - `**/decision-receipts` is always excluded (covers routing/tagger runs and Foundry decision hosts).
2. **Temporary directories** (`/tmp`, `/private/tmp`, `/var/folders`, `os.tmpdir()`) are excluded from `--subdirectories` and `--catch-all` matches; an explicit `--project-root` inside a temp directory still matches.
3. **Longest matching root wins** among collectors over the same history directory. Unknown directories, symlinks, and transcripts lacking usable metadata are skipped; incomplete or actively changing files retry on the next 30-second scan.
4. **Worktree caching:** Git worktrees for `--worktrees` roots are refreshed when the repository's `worktrees` metadata changes and at least every 10 minutes.
5. **Change detection and project ownership:** Watching collectors cache file size and mtime and skip unchanged files, re-checking stored sessions against the server every 10 minutes so deleted or lost rows are reconciled on disk. A session already held by another project stays with that project (`held`, reporting `heldBy`), except a session held as `unrouted` by a catch-all, which moves to the project that now claims it.

### Supervised units (`archive agents install`)

`install` manages up to three units under the `com.inixiative.archive.` prefix:

- `com.inixiative.archive.collect`: runs `archive collect --watch` for all collectors in `agents.json`.
- `com.inixiative.archive.route`: runs `archive route --watch` when `router` is declared in `agents.json`.
- `com.inixiative.archive.update`: runs `archive update --watch` when `updater` is declared in `agents.json`.

Units run the current Bun binary against this package's `src/cli.ts`, work in `<home>`, restart on exit with a 30-second throttle, and log to `<home>/logs/<label>.{out,err}.log`. Re-running `install` reloads only changed or stopped units, removes retired Archive units (including legacy per-collector `com.inixiative.archive.collect.<name>` units), and rolls back individual unit files that fail to load. Watching collectors print a scan line only when imports, decisions, or held/dropped/failed counts change, plus an hourly heartbeat starting with `totals` so `archive agents status` displays current counters.

---

## Routing, cleanup, and Kingdom pairing

### Routing configuration (`destinations.json`)

`<home>/config/destinations.json` holds `organizations`, `destinations`, `publish` (`"off"`, `"on"`, or a scoped project object), `cleanup` (`"off"`, `"leaked"`, `"all"`), `cleanupFor` (per-organization cleanup overrides), and `personalSpans` (`"hold"` or `"redact"`).

- Direct destinations (`kind: "archive"`) require HTTPS or loopback HTTP, reject URL credentials and redirects, and read `tokenFile` (must be a regular file, non-symlink, owned by current user, mode `0600`) on every request so token rotation requires no restart.
- Kingdom destinations (`kind: "kingdom"`) send `sessions.write`, `sessions.delete`, `documents.search`, and `documents.read` operations through the paired Signet credential (`@inixiative/signet` renews access tokens and attaches fresh DPoP proofs on each request).

### Routing plans and validation

The routing planner (`archive route --watch`) uses Claude Sonnet 5.5 at low effort on primed, text-only sessions of the default personal Claude login (`~/.claude`), isolated in `decision-receipts` (excluded from capture; dead run directories and transcripts are swept on the next run).

- **Evidence table:** Computed at ingest before tool-activity stripping and stored locally on `archives.evidence` (never included in snapshots). Extracts file writes and reads across file tools, shell redirections, `sed -i`, `cp`/`mv`, `mkdir`/`touch`/`rm`, `git -C`/`--work-tree`, `gh pr|issue -R`, mutating `gh api`, package-manager runs, Codex patches and `exec` `workdir`, and Foundry tool entries, mapped against the host project map (`projects/set`, including `formerRoots`).
- **Parts:** Each valid plan cuts entries into ordered, disjoint contiguous ranges (`<sessionId>#part-<firstEntryId>`, `lineage.kind: "part"` with `parentKind: "subagent" | "fork"` when the source session had lineage, `firstEntryId`/`lastEntryId`, and `partOf` pointing at the source session). Parts strip tool activity, apply prunes and exact-quote redactions (`[redacted: <reason>]` for `coworker`, `career`, `personal-life`, `investor`, `secret`, `other`), carry only their target organizations' `project:` tags and `projectId`, and stay out of default local `list`/`search` (`parts: "include" | "only"` exposes them), suggestions, and retention.
- **Validation guards (can narrow, never widen):**
  - Target organizations must exist in `destinations.json` (or be `personal`).
  - An organization is allowed on a part only if entries in that range (or a subagent spawned inside it) carry evidence for that organization, the session started in one of its projects, or a person added a `route:<organization>` tag edit.
  - Entries quoting another session (`cross-session-message`, `teammate-message`, `agent-message`, `task-notification`) publish only where that referenced session routes. A subagent publishes only where its parent's plan reached at the spawn entry and waits for the parent's plan.
  - A person's `route:personal` tag keeps the session local. Sensitive personal parts, prunes, and redactions are sticky across re-plans until `archive route reset --id <archiveId>`.
  - A second sensitivity pass checks each work part unless `--no-sensitivity` is passed; only checked plans publish when `publish` is on.
  - Any model error, parse failure, or validation violation holds the attempt for `archive route plans` without altering currently published parts.
  - A session held because the model call itself failed (an error or a timeout) is tried again about once an hour, up to 3 times, then stays held. While a person's `route:` decision about an already planned session is still unapplied, it goes on trying at that pace. A held plan, a refused answer or a privacy hold is never retried; it waits for a person or new entries.
- **Scheduling and windows:** `route --watch` wakes every 2 minutes, refreshes the project map, and plans up to `--limit` due sessions (default 30 in the installed unit) at `--concurrency` workers (default 2, max 8). Sessions longer than one 300,000-character window plan one window per pass; an individual entry longer than one window cannot publish unless pruned. A session with no evidence for any organization holds without a model call. Empty captures wait for the first routable entry (a user answer inside a tool result counts). Plans built under an older charter or model rebuild window by window while the prior valid plan keeps governing until the rebuild reaches the last entry.

### Optional personal hosting

To sync personal parts to a private Kingdom library, pair under your Personal owner in Kingdom and connect with `--organization-id personal --personal-user-id <USER_ID>`:

```sh
archive connect \
  --kind kingdom \
  --url https://api.kingdom.example \
  --credential-file ~/.local/share/archive/config/kingdom/api.kingdom.example/signet-01950000-0000-7000-8000-000000000009.json \
  --organization-id personal \
  --personal-user-id 01950000-0000-7000-8000-000000000008 \
  --integration-id 01950000-0000-7000-8000-000000000007 \
  --resource-id 01950000-0000-7000-8000-000000000006
```

Personal hosting requires `publish: "on"` (scoped `publish projects` excludes personal), explicit `personal` selection by the planner, and approval by the sensitivity check. Held plans, uncertain classifications, unresolved subagents, sensitive entries, and unplanned sessions stay local.

### Cleanup and remote deletion

When a re-plan drops a part, a session is superseded, or a session/part is deleted locally, sync queues deletes at destinations (`delete` for direct Archives; `sessions.delete` for Kingdom) governed by `cleanup` and `cleanupFor`:

- `off` (default): No remote deletes or reconciliation; pending deletes remain queued.
- `leaked`: Deletes copies routing does not send to that destination, keeping a pre-parts whole copy outside the publishing scope only if the current valid plan reviewed that exact stripped revision and sent it whole to that organization unredacted and unpruned.
- `all`: Deletes every unrouted copy, keeping no whole copies.

Cleanup runs even while `publish` is `off`, capped at 100 deletes per destination per cycle. Candidates come from local receipts, tombstone `pending` lists, and (every 10 minutes) remote reconciliation: direct destinations list copies filtered by this Archive's `sourceId`, while Kingdom destinations list via `documents.read` and restrict candidates to archive IDs this Archive knows (another Archive's copies are never touched). A part routed back to a direct destination sends `restore: true` to lift its tombstone.

---

## Tags, references, and the tagger

- **Conceptual tags and manual edits:** Collectors apply `--tag` values and optional `--atlas` concept tags (`atlas:<concept>` from `atlas graph --json`). Manual edits (`archive tag`) are stored in `tag_edits`, survive re-capture, and do not sync or bump revisions, except removing a `run:*` tag, which stores a new revision without it (the rescued copy is what syncs onward).
- **Project tags (`project:<projectId>`):** Search-only tags (never used for routing) added by collectors for every project in `agents.json` whose roots or worktrees hold paths accessed by file tools, shell commands (`cd`, `git -C`, path args), Codex patches, or `workdir` in the raw transcript. Prose mentions and container roots holding other projects' roots do not tag.
- **Integration references:** Collectors record git repository and branch references (`owner/repo`, `owner/repo/tree/branch`), and Archive counts text mentions of GitHub PRs/issues/commits (`owner/repo#24`, `owner/repo@sha`) and Linear issues (`KEY-12`). Custom integrations in `settings.integrations` match literal URL prefixes (`{ key, name, prefix }`).
- **Run tags and exemptions (`@inixiative/archive/exemption`):** `run:test`, `run:oracle`, and `run:foundry` exempt automated runs from suggestions, default `list`/`search` (`--exempt include|only` reveals them), and learning consumers. Explicit stamps come from snapshot tags, `ARCHIVE_RUN=test|oracle|foundry`, a `.archive-run` marker written via `stampRunDirectory` below collector roots, or Foundry subagent types (`foundry-root`, `foundry-dispatch`, `foundry-warden`, `d-`/`w-` + 16 hex chars). Interim path-based guesses carry `run:inferred` and are exempt without being dropped when `captureRunSessions` is `false`. Removing a run tag (`archive tag --id <id> --untag run:test`) rescues the session as human work.
- **Category tagger (`archive suggest`):** Uses Claude Haiku 5.5 on primed, text-only sessions of the local Claude subscription (API logins are refused). Reads bounded `SessionDigest` summaries (never full transcripts) in batches (default 8) to suggest `junk`, up to three defined category tags, and `project:<id>` for `unrouted` sessions. Suggestions (`origin: "model"`) are never auto-applied and never overwrite manual tag edits.

---

## Actors, runtime, and lineage

- **`actor`:** `{ kind: "user" | "service" | "job", id, name?, integrationId? }`, filterable via `actorId` on the HTTP API.
- **`models` and `runtime`:** Listings aggregate per-entry `{ model, effort?, entries }` counts and carry `runtime: { provider, accessPath: "subscription" | "api" | "unknown", evidence?: "transcript" | "harness" }`.
- **`lineage`:** `{ kind: "subagent" | "fork" | "part", parentKind?: "subagent" | "fork", parentSessionId, rootSessionId?, parentEntryId?, firstEntryId?, lastEntryId?, agentType?, agentName?, description?, toolUseId?, depth? }`.

---

## Claims

Writers that record native sessions directly (such as Foundry) claim `claude-code` and `codex` sessions with leases so host collectors do not duplicate active work:

- `claims/hold` acquires or renews a lease (`ttlMs`: 1,000 to 86,400,000 ms) for up to 500 sessions; returns `409` while another claimant holds a live, unfulfilled lease. Re-holding a fulfilled claim reopens it.
- `claims/fulfil` records the claimant's `archiveId` and marks existing raw captures as `supersededBy` that archive (superseded raw captures are retained locally and never published onward).
- `claims/state` returns `none`, `live` (with `until`), `fulfilled`, or `lapsed`. Collectors skip `live` claims and `fulfilled` claims whose source file has not changed since fulfilment, and fall back to raw capture if a lease lapses or the file changes after fulfilment without a live lease.

---

## Retention, tool activity, and maintenance

- **Retention (`retentionDays`):** Off (`null`) by default. When set (1 to 36,500 days), background maintenance deletes archives whose latest capture is older than `retentionDays`, retiring their parts, leaving tombstones, and queuing destination deletes (applied when `cleanup` is enabled).
- **Compaction:** Each capture deletes the revision it replaced unless an `outbox` row still references that revision; background maintenance compacts remaining superseded revisions one per statement. Reading a compacted revision returns `410`.
- **Tool activity (`captureToolCallsAndResults`):** On (`true`) by default. When turned off, ingest strips `tool-call` and `tool-result` entries from all incoming snapshots (`coverage.completeness` becomes `partial`) while preserving human answers and decisions embedded inside tool results (Claude Code `AskUserQuestion`, rejected tool uses with feedback, `ExitPlanMode` approvals, Codex `request_user_input`), subagent spawn anchors (`Agent`, `Task`, `spawn_agent`), and links found only in dropped tool output (recorded in `references`, up to 100). Turning it off queues a background sweep that strips existing stored sessions into new revisions; `head` distinguishes the writer's `digest` from `storedDigest`.
- **Run sessions (`captureRunSessions`):** On (`true`) by default. When turned off, ingest drops explicitly stamped run sessions (returning `{ dropped: "run:..." }` with the writer's digest so collectors and sync do not retry) while keeping `run:inferred` and manually rescued sessions. Turning it off queues a resumable background deletion sweep (`runSessionSweepPending` in `maintenance status`).
- **Background maintenance and space reclaim:** Runs at server start and hourly (retention -> compaction -> run-session sweep -> tool-activity sweep -> missing trigram index rebuild), stopping after the current statement on shutdown and resuming on the next start. `archive maintenance reclaim` drops `chunks_text_idx`, runs `VACUUM (FULL, ANALYZE)` on `revisions` and `chunks`, and rebuilds the trigram index concurrently. If disk is too full to compact, run `DROP INDEX CONCURRENTLY chunks_text_idx` manually; search still works and maintenance rebuilds the index once compaction completes.

---

## HTTP API

`GET /health` requires no authentication and returns `{ "status": "ok", "service": "archive", "protocol": 1 }` (the health response format version; the data API version returned by `POST /api/v1/archive/info` is `protocol: 2`).

All data endpoints are `POST /api/v1/archive/<action>` with `Authorization: Bearer <token>` (minimum 32 characters), JSON request bodies (`Content-Encoding: identity` or `gzip`, up to 65 MB decompressed), `Cache-Control: no-store` responses, and JSON `{ "data": ... }` payloads (errors return `{ "error": "..." }` with status `400`, `401`, `403`, `404`, `405`, `409`, `410`, `413`, `415`, or `500`).

### Core storage and search

| Action | Request body | Response `data` |
| --- | --- | --- |
| `info` | `{}` | `{ sourceId, protocol: 2, keepsInstructions? }` |
| `ingest` | `{ snapshot, previousDigest, cwd?, restore?, evidenceOnly?, nativeTranscriptDigest? }` | `{ id, digest, revision, changed, dropped? }` |
| `head` | `{ archiveId }` | `{ id, digest, storedDigest, revision, projectId, supersededBy, evidenceKey, instructionsKey, deleted? }` (`revision: 0` and `deleted: true` on tombstones; `404` if absent) |
| `read` | `{ archiveId, revision? }` | `{ id, revision, digest, snapshot, chunks }` (`410` if compacted, `404` if absent) |
| `read` | `{ archiveId, revision?, entries: { from, count } }` | `{ id, revision, digest, session, entries, totalEntries }`: that range of the entries and the snapshot's other fields, without chunks. The refusals are the same. An Archive from before this refuses `entries` with `400` |
| `instructions/keep` `(--keep-instructions)` | `{ archiveId, files: [{ type, path, text, givenAt }] }` | `{ kept }` (`false` without the session). Replaces its list |
| `instructions/read` `(--keep-instructions)` | `{ archiveId }` | `{ files: [{ type, path, hash, givenAt, text }] }` (`404` if absent) |
| `list` | `{ ...filters, limit?, beforeId? }` (`limit` 1..100, default 20) | `{ archives, nextCursor }` |
| `search` | `{ ...filters, query?, budget?, limit?, beforeId? }` (`budget` 16..32768, default 2048) | `{ archives, tokenCount, nextCursor }` |
| `tag` | `{ archiveId, add?, remove? }` | `{ id, tags }` |
| `delete` | `{ archiveId }` | `{ archiveId, deleted: true }` (`404` if absent) |
| `projects/set` | `{ projects: [{ projectId, roots, worktrees?, formerRoots?, repositories }] }` | `{ key }` |
| `projects/read` | `{}` | `{ key, projects? }` (`key: null` until set) |

Filter fields accepted by `list` and `search`: `projectId`, `source`, `tag`, `actorId`, `reference` (`{ integration, ref }`), `model`, `effort`, `provider`, `accessPath`, `exempt` (`exclude | include | only`), `parts` (`exclude | include | only`), `suggestedTag`.

### Settings, maintenance, tags, claims, and suggestions

| Action | Request body | Response `data` |
| --- | --- | --- |
| `settings/read` | `{}` | `ArchiveSettings` (`integrations`, `retentionDays`, `captureToolCallsAndResults`, `captureRunSessions`) |
| `settings/update` | Partial `ArchiveSettings` | Updated `ArchiveSettings` |
| `maintenance/status` | `{}` | `{ databaseBytes, supersededRevisions, revisionsAwaitingDelivery, toolActivitySweepPending, toolActivitySweepFailures, runSessionSweepPending, reclaim, tables }` |
| `maintenance/reclaim` | `{}` | `{ started, beforeBytes }` (`409` while maintenance/reclaim is active or pending) |
| `tags/list` | `{ actorId? }` | `{ tags }` (definitions with archive usage counts) |
| `tags/define` | `{ tag, actorId?, description? }` | `TagDefinition` |
| `tags/remove` | `{ tag, actorId? }` | `{ removed: boolean }` |
| `claims/hold` | `{ claimant, ttlMs, sessions: [{ source, sessionId }] }` | `{ expiresAt }` (`409` on active conflicting lease) |
| `claims/fulfil` | `{ claimant, source, sessionId, archiveId }` | `{ fulfilledBy, superseded }` (`404` or `409`) |
| `claims/state` | `{ source, sessionId, modifiedAt? }` | `{ state: "none" | "live" | "fulfilled" | "lapsed", until? }` |
| `suggestions/queue` | `{ key, limit?, beforeId?, refresh? }` | `{ items, projects, nextCursor }` |
| `suggestions/record` | `{ results }` | `{ recorded, stale, refused, dropped }` |

### Routing, organizations, and destinations

Actions marked `(config)` require `ArchiveServerConfig` (`destinationsFile` and `kingdomDirectory`), which `archive serve` supplies automatically.

| Action | Request body | Response `data` |
| --- | --- | --- |
| `routing/due` | `{ limit?, now?, unplanned?, withoutParents?, planKey? }` | `{ due }` |
| `routing/plans` | `{ all?, limit? }` | `{ plans }` |
| `routing/review` | `{ archiveId }` | `{ reviewed: boolean }` |
| `routing/reset` | `{ archiveId }` | `{ reset: boolean }` |
| `routing/input` `(config)` | `{ archiveId, key? }` | `RoutingInput` (delta entries, evidence, plan so far, related sessions, organizations) |
| `routing/record` `(config)` | `{ archiveId, digest, through, key, by, proposal?, failure?, dryRun?, preview?, assumeParentReach?, personalScope?, checked? }` | `RecordPlanResult` (`status`, `version`, `issues`, `notes`, `parts`, `retired`) |
| `organizations/list` `(config)` | `{}` | `{ organizations }` |
| `organizations/set` `(config)` | `{ id, projects, kingdomProjects?, roster? }` | `{ organizations }` |
| `organizations/remove` `(config)` | `{ id }` | `{ removed: boolean }` |
| `destinations/list` `(config)` | `{ organizationId? }` | `{ destinations }` (with `delivered` and `pending` counts) |
| `destinations/libraries` `(config)` | `{}` | `{ paired, libraries }` (`integrationId`, `resourceId`, `name`) |
| `destinations/connect` `(config)` | `{ organizationId, integrationId, resourceId, personalUserId? }` | `DescribedDestination` (`403` if Signet lacks `sessions.write`) |
| `destinations/remove` `(config)` | `{ organizationId, integrationId, resourceId, personalUserId? }` | `{ removed: boolean }` |
| `destinations/routes` `(config)` | `{}` | `RoutingPreview` |
| `destinations/sync` `(config)` | `{ dryRun? }` | `SyncResult[]` |

---

## Package exports

`@inixiative/archive` publishes 17 TypeScript subpath exports:

| Subpath | Main exports |
| --- | --- |
| `@inixiative/archive` | `archiveSnapshotSchema`, `archiveEntrySchema`, `archiveActorSchema`, `archiveReferenceSchema`, `archiveRuntimeSchema`, `archiveLineageSchema`, `UNROUTED`, `archiveKey`, `snapshotDigest`, `transcriptDigest`, `digest`, `tokenCount`, `chunkArchive`, `selectChunks` |
| `@inixiative/archive/remote` | `ArchiveClient`, `ArchiveRequestError`, `DEFAULT_URL`, `localArchive`, `refusalDetail` |
| `@inixiative/archive/server` | `createArchiveHandler`, `startArchiveServer`, `ArchiveServerConfig` |
| `@inixiative/archive/store` | `ArchiveStore`, `ArchiveConflict`, `ClaimHeld`, `RevisionCompacted`, `MaintenancePending` |
| `@inixiative/archive/cli` | `runCli`, `migrate` |
| `@inixiative/archive/config` | `routingSchema`, `organizationSchema`, `archiveDestinationSchema`, `kingdomDestinationSchema`, `readRouting`, `connectDestination`, `removeDestination`, `setOrganization`, `removeOrganization`, `setPublish`, `setCleanup`, `setPersonalSpans`, `sessionOrganizations`, `sessionDestinations`, `readTokenFile`, `destinationUrl` |
| `@inixiative/archive/client` | `archiveRequest`, `kingdomArchiveOperation`, `publishArchive`, `deleteRemote`, `routingPreview`, `syncArchives`, `searchRemotes` |
| `@inixiative/archive/collector` | `collectSessions`, `collectSessionsForPeers`, `collectSessionsForGroups`, `routeSession`, `collectionRoots`, `historyFiles`, `transcriptFiles`, `sessionMetadata`, `folderGlob`, `excludeGlob`, `folderMatches`, `folderAllowed`, `defaultExclusions` |
| `@inixiative/archive/agents` | `agentsConfigSchema`, `collectorAgentSchema`, `defaultHome`, `defaultHistoryDirectory`, `readAgents`, `writeAgents`, `upsertCollector`, `collectionGroups`, `machineProjects`, `machineProjectMap`, `agentUnits`, `renderPlist`, `renderSystemdUnit`, `planAgents`, `installAgents`, `uninstallAgents`, `agentStatus` |
| `@inixiative/archive/import` | `TRANSCRIPT_SOURCES`, `isTranscriptSource`, `importTranscript`, `importTranscriptLines`, `EmptyTranscript`, `typedPrompt`, `t3Relay`, `claudeSessionId`, `quotedOrigins` |
| `@inixiative/archive/import-file` | `importTranscriptFile`, `transcriptAgentId`, `museAncestors` |
| `@inixiative/archive/preview` | `previewImports` |
| `@inixiative/archive/chatgpt` | `importChatGPTThread` |
| `@inixiative/archive/tags` | `archiveIntegrationSchema`, `defaultIntegrations`, `referencesIn`, `archiveReferences`, `repositorySlug`, `provenanceReferences`, `atlasTags` |
| `@inixiative/archive/exemption` | `RUN_TAGS`, `RUN_KINDS`, `RUN_ENV`, `RUN_MARKER`, `RUN_INFERRED`, `exemptRun`, `stampedRun`, `stampRunDirectory`, `markedRun`, `foundryAgentRun`, `droppableRun`, `cwdRunTag`, `cwdRunTags` |
| `@inixiative/archive/suggest` | `JUNK_TAG`, `SUGGEST_PROMPT`, `sessionDigest`, `suggestContext`, `renderSession`, `runSuggestions` |
| `@inixiative/archive/schemas` | `archiveSettingsSchema`, `defaultSettings`, `tagSchema`, `tagDefinitionSchema`, `ArchiveFilter`, `CLAIM_SOURCES` |
