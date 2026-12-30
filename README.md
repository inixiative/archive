# @inixiative/archive

> One of the [inixiative](https://www.inixiative.com) building blocks. Stop rediscovering what you need to build. See [all the projects](https://github.com/inixiative).

**Local-first capture, Postgres storage, and token-budgeted search for AI coding agent sessions across Claude Code, Codex, Antigravity, Muse, Foundry, and ChatGPT desktop exports.**

One local HTTP server backed by Postgres (`pgvector` and `pg_trgm`) captures sessions from host history directories before harness cleanup removes them, preserves subagent lineage and runtime metadata, and publishes validated, redacted session parts to organization or personal destinations you choose. MIT licensed.

[Full technical reference](./docs/REFERENCE.md) | [Extraction provenance](./docs/PROVENANCE.md) | [License](./LICENSE)

## What Archive captures

Archive normalizes six `source` values into one `ArchiveSnapshot` schema (`schemaVersion: 1`, up to 50,000 entries and 64 MB per snapshot). Four harnesses support live host collection and file import; Foundry writes directly over HTTP; ChatGPT desktop exports import as single JSON files.

| `source` | Format on disk | Default history directory | Capture path |
| --- | --- | --- | --- |
| `claude-code` | Session and subagent JSONL + `agent-*.meta.json` | `~/.claude/projects` | `collect`, `agents`, `import`, `preview` |
| `codex` | Rollout JSONL (including `archived_sessions`) | `~/.codex/sessions` | `collect`, `agents`, `import`, `preview` |
| `antigravity` | Read-only SQLite databases (`*.db`) | `~/.gemini/antigravity/conversations` | `collect`, `agents`, `import`, `preview` |
| `muse` | Session and subagent `session.jsonl` streams | `~/.local/share/muse/sessions` | `collect`, `agents`, `import`, `preview` |
| `foundry` | Native thread snapshots via `@inixiative/archive/remote` | Written directly over HTTP | `ArchiveClient.capture()` |
| `chatgpt` | Desktop conversation reader JSON (`thread`, `page`, `turns`) | Explicit `--file` path | `import --source chatgpt` |

For Antigravity CLI, add a separate collector pointing at `~/.gemini/antigravity-cli/conversations`. For T3 Code’s Antigravity provider, point one at `~/.t3/userdata/providers/antigravity`. Archive searches the provider instances under that directory and reads the local T3 state database to distinguish human requests from agent relays. Only a unique match in the same session counts as a human turn. T3 sessions written to the standard Claude Code and Codex histories use their existing collectors.

Muse sessions always stay personal and never route to organizations.

## Quick start

Archive requires [Bun](https://bun.sh) (`>= 1.4.4`) and Docker Compose for the bundled local Postgres stack.

```sh
bun add --global @inixiative/archive
archive up
```

`archive up` initializes `~/.local/share/archive/server.token` (mode `0600`, 64 hex characters) if absent, then starts the bundled `compose.yaml` (Docker Compose project `archive`) using the published `ghcr.io/inixiative/archive` image tagged with the CLI's own version (`0.38.2`). HTTP binds to loopback `127.0.0.1:4700` and Postgres (`pgvector/pgvector:pg17`) binds to `127.0.0.1:6132`. Stop the local stack with `archive down`.

Only the server connects to Postgres. Data commands (`import`, `collect`, `repair`, `list`, `search`, `export`, `instructions`, `tag`, `tags`, `settings`, `maintenance`, `route`, `routes`, `sync`, `suggest`, and `pair` for the local `sourceId`) talk to it over HTTP at `--url` (default `http://127.0.0.1:4700`) with the bearer token from `--token-file` (default `~/.local/share/archive/server.token`) or `ARCHIVE_TOKEN`. Local configuration and lifecycle commands (`init`, `up`, `down`, `pull`, `update`, `preview`, `agents`, `organizations`, `connect`, `publish`, `cleanup`, `personal-spans`) act directly on host files or Docker Compose, and `search --remote` queries configured destinations directly.

Preview a harness history directory before importing, capture sessions into a project, and query them:

```sh
# Inspect what a directory contains without writing to the server
archive preview --directory ~/.codex/sessions --source codex

# Import one transcript file explicitly
archive import \
  --file ~/.codex/sessions/2026/12/session.jsonl \
  --source codex \
  --project-id acme-api \
  --tag migration

# Watch a directory for sessions whose recorded cwd matches a checkout or its git worktrees
archive collect \
  --directory ~/.codex/sessions \
  --source codex \
  --project-root ~/code/acme-api \
  --project-id acme-api \
  --worktrees \
  --watch

# List, search with trigram + token-budgeted chunks, export, and tag
archive list --project-id acme-api --source codex
archive search --query 'migration' --project-id acme-api
archive export --id <archiveId>
archive tag --id <archiveId> --tag reviewed --untag draft
```

`<archiveId>` is the 64-character hex `id` returned by `archive list` (`archiveId` in `archive search` results). Filter flags shared by `archive list` and `archive search`: `--project-id`, `--source`, `--tag` (one tag per query), `--suggested`, `--exempt` (`exclude`, `include`, or `only`), `--provider`, `--model`, `--effort`, and `--access-path` (`subscription`, `api`, or `unknown`). The HTTP API also accepts `actorId`, `reference` (`{ integration, ref }`), and `parts` (`exclude`, `include`, or `only`).

## Always-on host collection

`archive agents` stores collector declarations in `~/.local/share/archive/agents.json` and installs supervised background services on the host (launchd agents on macOS, systemd user units on Linux).

```sh
archive agents add-collector \
  --name claude-code.acme-api \
  --source claude-code \
  --project-id acme-api \
  --project-root ~/code/acme-api \
  --worktrees

archive agents add-collector \
  --name codex.acme-api \
  --source codex \
  --project-id acme-api \
  --project-root ~/code/acme-api \
  --worktrees

archive agents add-collector \
  --name antigravity.acme-api \
  --source antigravity \
  --project-id acme-api \
  --project-root ~/code/acme-api

# Opt in to T3 Code's separate Antigravity history for the same project
archive agents add-collector \
  --name antigravity-t3.acme-api \
  --source antigravity \
  --directory ~/.t3/userdata/providers/antigravity \
  --project-id acme-api \
  --project-root ~/code/acme-api

# Capture sessions from unmapped directories locally as projectId "unrouted"
archive agents add-collector --name claude-code.unrouted --source claude-code --catch-all

# Exclude scratch folders across every collector (decision-receipts are always excluded)
archive agents folders --exclude '**/scratch' --exclude '~/tmp'

archive agents install
archive agents status
```

- **One process for all collectors:** `archive agents install` creates one `com.inixiative.archive.collect` unit running `archive collect --watch`. On every 30-second scan it re-reads `agents.json`, walks each history directory once, and routes each session by longest matching root (so edits to roots and folder filters take effect without reinstalling).
- **Exact working-directory matching:** Collectors match the exact `cwd` recorded by the harness. Pass `--worktrees` to include active git worktrees of each root, `--subdirectories` to claim directories below a root unless a more specific root owns them, and `--former-root` to keep historical checkout paths in routing evidence without collecting from them.
- **Unrouted catch-all:** `--catch-all` captures unclaimed sessions for that source under the reserved `projectId` `unrouted`. No organization can own `unrouted`, so catch-all captures stay local unless a validated routing plan assigns specific parts to an organization.
- **Recovery and upgrades:** Run `archive repair [--agent NAME]` to re-evaluate transcripts still on disk against current collector rules, or `archive agents updater` to install the hourly auto-updater (`archive update --watch`) for global Bun installs. See [Host agents and collection rules](./docs/REFERENCE.md#host-agents-and-collection-rules) for full glob normalization, caching, and unit management.

## Storage model and snapshot schema

Each Archive deployment is a single ownership boundary backed by Postgres (`prisma/schema.prisma`) with `vector` and `pg_trgm` extensions enabled:

- **Content-addressed keys and current-revision compaction:** A session's `archiveId` is the SHA-256 hash of `[sourceId, source, sessionId]` (`archiveKey`). Every change creates an immutable revision and lossless `cl100k_base` chunks (default 512 tokens per chunk, GIN trigram indexed on `chunks.text`), then compacts the superseded revision once no `outbox` delivery still references it. Reading a compacted revision returns HTTP `410`.
- **Tombstones stop re-import loops:** Deleting a session (`POST /api/v1/archive/delete`, `ArchiveClient.delete()`, or the `retentionDays` setting) writes a row in `archive_tombstones` holding both the writer's digest and the transcript-only digest (`transcriptDigest`). An unchanged transcript still on disk stays deleted across future collector scans, while a resumed session with new entries is captured again.
- **Lineage, runtime, and tags:** Subagent and forked transcripts are stored as separate sessions linked by `lineage` (`kind`: `subagent`, `fork`, or `part`, with `parentSessionId`, `rootSessionId`, and `parentEntryId` / `toolUseId`). Sessions record per-entry `model` and `effort`, `runtime` (`provider`, `accessPath`, `evidence`), conceptual `tags`, `project:<id>` touched-file tags, and integration `references` (GitHub PRs/issues/commits and Linear issues natively, plus literal URL prefixes in settings).

A validated `ArchiveSnapshot` (passed to `ArchiveClient.capture(snapshot)` or sent as `snapshot` inside the `POST /api/v1/archive/ingest` body `{ "snapshot": ..., "previousDigest": null }`) looks like this:

```json
{
  "schemaVersion": 1,
  "sourceId": "01950000-0000-7000-8000-000000000010",
  "source": "claude-code",
  "sessionId": "session-acme-42",
  "title": "Fix Postgres migration lock in acme-api",
  "projectId": "acme-api",
  "runtime": { "provider": "anthropic", "accessPath": "subscription", "evidence": "transcript" },
  "references": [{ "integration": "github", "ref": "acme/acme-api" }],
  "tags": ["migration", "project:acme-api"],
  "capturedAt": 1766320000000,
  "coverage": { "reasoning": "unavailable", "completeness": "recorded", "omissions": [] },
  "entries": [
    {
      "id": "entry-1",
      "kind": "user",
      "text": "Investigate why migration 20261201 blocks on acme-api",
      "timestamp": 1766319900000,
      "sourceRef": "session-acme-42.jsonl:1"
    },
    {
      "id": "entry-2",
      "kind": "assistant",
      "text": "The index creation runs without CONCURRENTLY. Updating the migration now.",
      "timestamp": 1766319950000,
      "sourceRef": "session-acme-42.jsonl:2",
      "model": "claude-sonnet-5-5",
      "effort": "medium"
    }
  ]
}
```

- `sourceId`: the local Archive's UUID (fetched from `POST /api/v1/archive/info`), scoping session identity to its source store.
- `coverage`: records whether reasoning was `unavailable` or `summaries-only`, whether `completeness` is `recorded` or `partial`, and any explicit `omissions` (for example, stripped tool activity).
- `entries`: ordered transcript items (`user`, `assistant`, `tool-call`, `tool-result`, `reasoning-summary`, `event`), each with a unique `id` and `sourceRef`.

Additional storage controls are covered in [docs/REFERENCE.md](./docs/REFERENCE.md):

- **Driver claims:** Drivers such as Foundry lease native `claude-code` and `codex` sessions (`claims/hold`, `claims/fulfil`) so host collectors skip active threads and fall back to raw capture if a lease lapses or the source file changes after fulfilment without a live lease ([Claims](./docs/REFERENCE.md#claims)).
- **Tool activity stripping and run-session exemptions:** Toggle `captureToolCallsAndResults` or `captureRunSessions` (`run:test`, `run:oracle`, `run:foundry`) and reclaim Postgres disk space via `archive settings` and `archive maintenance` ([Retention, tool activity, and maintenance](./docs/REFERENCE.md#retention-tool-activity-and-maintenance)).
- **Category tagger:** Define archive-wide category tags (`archive tags define`) and suggest tags on bounded session digests (`archive suggest`) using the local Claude subscription ([Tags, references, and the tagger](./docs/REFERENCE.md#tags-references-and-the-tagger)).

## Organization routing and hosted sync

Local captures never leave your machine until you declare organizations, connect a destination, plan sessions, and flip `publish` on.

Archive separates **whole local sessions** from **published parts**. A routing planner (`archive route`, Claude Sonnet 5.5 at low effort on your personal Claude login, no tools) reads each session stripped of tool activity alongside ingest-time file-write and read evidence, splits it into contiguous entry ranges (`parts`), prunes unrelated turns, and redacts personal spans (`coworker`, `career`, `personal-life`, `investor`, `secret`, `other`). Deterministic code validates every plan before anything publishes: organizations must come from the configured set, work parts require ingest-time file or repository evidence, a session start in one of that organization's projects, or an explicit `route:<org>` tag, and unvalidated or held plans publish nothing.

### Direct BYO remote Archive

```sh
# 1. Declare which projects an organization owns
archive organizations set --id acme --project acme-api --project acme-web

# 2. Connect a standalone remote Archive (HTTPS or loopback HTTP; mode 0600 token file or --token-env)
archive connect \
  --url https://archive.acme.example \
  --organization-id acme \
  --token-file ~/.local/share/archive/config/credentials/acme.token

# 3. Backfill and inspect routing plans before enabling outbound publishing
archive route --backfill --dry-run
archive route plans
archive route review --id <archiveId>

# 4. Enable publishing (and optionally install the background routing scheduler)
archive publish on
archive agents router --concurrency 2 --limit 30
archive agents install

# 5. Trigger one sync pass or search across all connected remote destinations
archive sync
archive search --remote --query 'migration'
```

`connect` verifies protocol access without uploading data and writes `~/.local/share/archive/config/destinations.json`, storing only `tokenFile` or `tokenEnv` (never the token value). The bundled Compose server runs `archive serve --sync`, publishing queued outbox changes every 30 seconds with exponential backoff (30 seconds to 30 minutes) on failures.

### Connecting through Kingdom

For one-command local setup with Kingdom (starting the local Docker Archive if needed, pairing with Kingdom, requesting explicit capture consent, configuring collectors and router, and enabling scoped project publishing):

```sh
archive setup --kingdom https://api.kingdom.example --organization acme --project-id my-app --project-root . --kingdom-project-id 01950000-0000-7000-8000-000000000004
```

Or run the individual steps manually to pair your local Archive with a Kingdom server using a [Signet](https://github.com/inixiative/signet) credential (`sessions.write` and `sessions.delete`):

```sh
archive pair --kingdom https://api.kingdom.example --name "Work laptop" --organization acme

archive connect \
  --kind kingdom \
  --url https://api.kingdom.example \
  --credential-file ~/.local/share/archive/config/kingdom/api.kingdom.example/signet-01950000-0000-7000-8000-000000000001.json \
  --integration-id 01950000-0000-7000-8000-000000000002 \
  --resource-id 01950000-0000-7000-8000-000000000003 \
  --organization-id acme
```

Archive sends `sessions.write` and `sessions.delete` operations (plus `documents.search` and `documents.read` for remote search and cleanup reconciliation) through the paired Signet (`@inixiative/signet` renews access tokens and attaches fresh DPoP proofs on each request). See [Routing, cleanup, and Kingdom pairing](./docs/REFERENCE.md#routing-cleanup-and-kingdom-pairing) for scoped project publishing (`publish projects`), personal private libraries (`--personal-user-id`), sensitivity checks (`personal-spans`), and remote deletion policies (`cleanup off|leaked|all`).

## TypeScript SDK and embedding

`@inixiative/archive` exports 17 subpaths (listed in [Package exports](./docs/REFERENCE.md#package-exports)) for building clients, custom collectors, or embedded Archive servers.

### Querying the local server (`@inixiative/archive/remote`)

```ts
import { localArchive } from '@inixiative/archive/remote';

// Reads ARCHIVE_URL (default http://127.0.0.1:4700) and ARCHIVE_TOKEN or ~/.local/share/archive/server.token
const client = localArchive();
if (!client) throw new Error('Run `archive up` or `archive init` first');

const hits = await client.search({
  query: 'migration lock',
  projectId: 'acme-api',
  budget: 2048,
  limit: 10,
});

for (const hit of hits.archives) {
  console.log(hit.archiveId, hit.title, hit.chunks.length, hit.tokenCount);
}

const latest = hits.archives[0] ? await client.read(hits.archives[0].archiveId) : undefined;
```

`localArchive()` returns `undefined` until a token file or `ARCHIVE_TOKEN` exists. To target a specific URL and token directly, construct `new ArchiveClient({ url, token })`.

### Running the server in your own process (`@inixiative/archive/server`)

```ts
import { migrate } from '@inixiative/archive/cli';
import { startArchiveServer } from '@inixiative/archive/server';

const databaseUrl = process.env.DATABASE_URL!;
const token = process.env.ARCHIVE_SERVER_TOKEN!; // minimum 32 characters

migrate(databaseUrl); // applies Prisma migrations (startArchiveServer does not migrate)

const instance = await startArchiveServer({
  databaseUrl,
  token,
  port: 4700,
  hostname: '127.0.0.1',
});

// Stop the HTTP server, finish any in-flight maintenance statement, and close Postgres
await instance.close();
```

To mount the Archive routes inside an existing HTTP server, create a `new ArchiveStore(databaseUrl)` (`@inixiative/archive/store`) and pass it to `createArchiveHandler(store, token)` (`@inixiative/archive/server`) for the 26 core endpoints, or `createArchiveHandler(store, token, { destinationsFile, kingdomDirectory })` to also enable the 11 config-backed routing, organization, and destination endpoints. With `keepInstructions: true` it also keeps [instruction files](./docs/REFERENCE.md#instruction-files), for a machine's own Archive only (2 endpoints). All 39 `POST /api/v1/archive/<action>` endpoints (plus unauthenticated `GET /health`) are documented in [HTTP API](./docs/REFERENCE.md#http-api).

## Self-hosting

Every deployment runs the multi-arch (`amd64` and `arm64`) OCI image `ghcr.io/inixiative/archive` (tagged by version, `latest`, and commit SHA) against Postgres 15+ with `pgvector` and `pg_trgm`:

- **Required environment variables:** `DATABASE_URL` and a unique `ARCHIVE_SERVER_TOKEN` (at least 32 characters). Put HTTPS in front of the container (`PORT` defaults to `4700`; `GET /health` returns `{ status: "ok", service: "archive", protocol: 1 }` with no session data).
- **Render:** [`render.yaml`](./render.yaml) provisions a Postgres 17 database, the `ghcr.io/inixiative/archive:latest` web service, and a generated `ARCHIVE_SERVER_TOKEN`.
- **Railway:** Add a pgvector Postgres service and deploy `ghcr.io/inixiative/archive` with `DATABASE_URL` and `ARCHIVE_SERVER_TOKEN` ([`railway.json`](./railway.json) builds from [`Dockerfile`](./Dockerfile) when deploying directly from the repo).
- **Build locally from source:** `ARCHIVE_VERSION=local docker compose -f compose.yaml -f compose.build.yaml up -d --build`.

## Scope and limits

- **Public records only:** Archive extracts visible text, events, and tool records (when enabled). Private reasoning blocks and unsupported binary attachments are excluded; each snapshot records explicit `coverage` omissions.
- **No automatic secret scrubber on raw capture:** Raw local captures keep public transcript content verbatim. Redaction runs during routing planning before parts publish to an organization. [Instruction files](./docs/REFERENCE.md#instruction-files) (`CLAUDE.md`) are the exception: scrubbed before they are stored, and kept on this machine only.
- **One-way sync:** Sync publishes local parts to configured destinations; it does not pull or mirror remote sessions back into the local database. Remote deletion runs only when `cleanup` is set to `leaked` or `all` (`off` by default).
- **Search budgets and remote queries:** `search` enforces `budget` (16 to 32,768 `cl100k_base` tokens, default 2,048) across the returned response. `archive search --remote` queries every configured destination and labels each response by destination.
- **Removed destinations retain prior copies:** Removing a destination stops future sync; previously delivered copies remain at that destination under its own ownership boundary until deleted there.

## Footprint and development

**Footprint (`v0.38.0`):** 12,520 lines (515 KB) of production TypeScript across 25 files in `src/`; 11,864 lines (467 KB) across `tests/` (233 tests, 1,661 assertions across 26 test files running against real Postgres).

Each test run starts a throwaway Postgres in Docker, in memory and on a free port, and removes it when it ends; it never touches the server that holds your Archive. Set `ARCHIVE_TEST_DATABASE_URL` to use a server of your own (CI does):

```sh
bun run check   # typecheck (tsc --noEmit) + lint (biome check .) + tests (bun test tests)
```

Schema changes belong in [`prisma/schema.prisma`](./prisma/schema.prisma) with a corresponding migration (`bunx prisma migrate dev --name <change>`). Set `ARCHIVE_DEBUG=1` to print full error details when a CLI command fails.

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

MIT ([`LICENSE`](./LICENSE)).
