import { expect, test } from 'bun:test';
import { agentUnits } from '../src/agents';
import type { Routing } from '../src/config';
import { type ArchiveEntry, archiveSnapshotSchema } from '../src/index';
import {
  FAILED_CALL_TRIES,
  type ProposedPlan,
  type RoutingArchive,
  routeKey,
  runBackfill,
  runRouting,
  type StoredPlan,
  sensitivityKey,
} from '../src/route';
import type { SuggestModel } from '../src/suggest';
import { freshStore } from './db';

const routing: Routing = {
  organizations: [{ id: 'inixiative', projects: ['template'] }],
  destinations: [],
  publish: 'off',
  cleanup: 'leaked',
  cleanupFor: {},
  personalSpans: 'hold',
};
const map = { projects: [{ projectId: 'template', roots: ['/w/template'], repositories: [] }] };
const session = (sessionId: string, n: number, extra: Record<string, unknown> = {}) =>
  archiveSnapshotSchema.parse({
    schemaVersion: 1,
    sourceId: '1ae3ac76-faa8-4498-8072-425ab35f453c',
    source: 'claude-code',
    sessionId,
    title: sessionId,
    projectId: 'template',
    tags: [],
    capturedAt: n,
    coverage: { reasoning: 'unavailable', completeness: 'recorded', omissions: [] },
    entries: Array.from(
      { length: n },
      (_, i): ArchiveEntry => ({
        id: `${sessionId}-${i}`,
        // The second entry stands for the call that spawns this session's subagents.
        ...(i === 1 ? { callId: `spawn-${sessionId}` } : {}),
        kind: i % 2 ? 'assistant' : 'user',
        text: `turn ${i}`,
        timestamp: i,
        sourceRef: `l${i}`,
      }),
    ),
    ...extra,
  });
/** Plans everything shown as one inixiative part (the start directory is evidence). */
/** The sensitivity pass's answer when it finds nothing. */
const CLEAN_CHECK = '{"hold": false, "redactions": []}';
const model: SuggestModel = {
  model: 'claude-sonnet-5-5',
  async decide({ key, input }) {
    if (key === 'archive-sensitivity') return { content: CLEAN_CHECK };
    const range = input.match(/## New entries \(E(\d+)–E(\d+)/)!;
    return {
      content: JSON.stringify({
        parts: [
          {
            from: Number(range[1]),
            to: Number(range[2]),
            organizations: ['inixiative'],
            continues: true,
          },
        ],
        rationale: 'template work',
      }),
    };
  },
};

test('an empty capture waits outside the routing limit until its first entry arrives', async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const empty = await store.capture(session('empty', 0), { cwd: '/w/template' });
  const tools = session('tool-only', 1);
  tools.entries[0]!.kind = 'tool-result';
  await store.capture(tools, { cwd: '/w/template' });
  const next = await store.capture(session('next', 2), { cwd: '/w/template' });
  for (const unplanned of [false, true]) {
    expect(await store.routingDue({ limit: 1, unplanned })).toMatchObject([{ archiveId: next.id }]);
  }
  await store.capture(session('empty', 1), { cwd: '/w/template' });
  expect(await store.routingDue({ limit: 1 })).toMatchObject([{ archiveId: empty.id }]);
  tools.entries[0]!.text = 'The user answered: "Keep it?"="Yes"';
  await store.capture(tools, { cwd: '/w/template' });
  expect(await store.routingDue({ limit: 10 })).toHaveLength(3);
});

test('due sessions: unplanned now; with new entries once paused or an hour (staggered) after their plan; subagents after their parent; never runs or parts', async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routing, b.key),
    recordPlan: (b) => store.recordPlan(b, routing),
    routingDue: (b) => store.routingDue(b),
  };
  const due = async (options: Parameters<typeof store.routingDue>[0]) =>
    (await store.routingDue(options)).map(({ archiveId, reason }) => ({ archiveId, reason }));
  const t0 = 1_800_000_000_000;
  const { id } = await store.capture(session('a', 2), { cwd: '/w/template' });
  const { id: child } = await store.capture(
    session('a/agent-x', 2, {
      lineage: { kind: 'subagent', parentSessionId: 'a', rootSessionId: 'a', toolUseId: 'spawn-a' },
    }),
    { cwd: '/w/template' },
  );
  await store.capture(session('probe', 2, { tags: ['run:test'] }), { cwd: '/w/template' });
  // The subagent waits for its parent; the run is never planned.
  expect(await due({ now: t0, limit: 10 })).toEqual([{ archiveId: id, reason: 'unplanned' }]);
  const first = await runRouting(archive, model, { limit: 10 });
  expect(first).toMatchObject({ due: 1, valid: 1 });
  expect(await due({ now: Date.now(), limit: 10 })).toEqual([
    { archiveId: child, reason: 'unplanned' },
  ]);
  await runRouting(archive, model);
  // The subagent's plan makes its parent due once (entries quoting it may move), re-applied with
  // no model call; then nothing is due, parts included.
  expect((await due({ now: Date.now(), limit: 10 })).map((d) => d.reason)).toEqual(['related']);
  await runRouting(archive, model);
  expect(await due({ now: Date.now() + 10 * 3_600_000, limit: 10 })).toEqual([]);
  // New entries: due once paused, or once the hour (plus its stagger) has passed.
  const grown = session('a', 4);
  grown.capturedAt = Date.now();
  await store.capture(grown, { cwd: '/w/template' });
  const plannedAt = (await store.db.routingPlan.findUniqueOrThrow({ where: { archiveId: id } })).at;
  expect(await due({ now: grown.capturedAt + 60_000, limit: 10 })).toEqual([]);
  expect(await due({ now: grown.capturedAt + 31 * 60_000, limit: 10 })).toEqual([
    { archiveId: id, reason: 'new entries, paused' },
  ]);
  expect(await due({ now: plannedAt + 71 * 60_000, pausedMs: 10 * 3_600_000, limit: 10 })).toEqual([
    { archiveId: id, reason: 'new entries' },
  ]);
  // A person's route: decision makes it due at once.
  await store.tag(child, { add: ['route:personal'] });
  expect((await due({ now: Date.now(), limit: 10 })).map((d) => d.reason)).toContain('decision');
  const report = await runRouting(archive, model, { limit: 10 });
  expect(report.sessions.find((s) => s.archiveId === child)?.status).toBe('valid');
  // The decision narrowed the subagent to personal: it publishes nothing.
  const parts = await store.list({ exempt: 'include', parts: 'only' });
  expect(parts.map((p) => p.lineage?.parentSessionId)).toEqual(['a']);
});

test('the router is a unit beside the collectors when declared, with the Claude CLI named in full', () => {
  const config = { collectors: [], router: { concurrency: 3 } };
  const [unit] = agentUnits(config, {
    home: '/h',
    execPath: '/bun',
    cliPath: '/cli.ts',
    claudeBin: '/opt/claude',
  });
  expect(unit?.label).toBe('com.inixiative.archive.route');
  expect(unit?.args).toEqual([
    '/bun',
    '/cli.ts',
    'route',
    '--watch',
    '--claude-bin',
    '/opt/claude',
    '--concurrency',
    '3',
    // A wake plans at most this many sessions, so a large due set spreads across wakes.
    '--limit',
    '30',
    '--home',
    '/h',
  ]);
  const [capped] = agentUnits(
    { collectors: [], router: { limit: 50 } },
    { home: '/h', execPath: '/bun', cliPath: '/cli.ts', claudeBin: '/opt/claude' },
  );
  expect(
    capped?.args.slice(capped.args.indexOf('--limit'), capped.args.indexOf('--limit') + 2),
  ).toEqual(['--limit', '50']);
  expect(agentUnits({ collectors: [] }, { home: '/h' })).toEqual([]);
});

test('a backfill dry run plans every session, subagents against their parent’s dry-run plan, stores nothing, and reports what changes against what destinations hold', async () => {
  const store = await freshStore();
  const routed: Routing = {
    organizations: [
      { id: 'inixiative', projects: ['template'] },
      { id: 'westwind', projects: ['warehouse'] },
    ],
    destinations: [
      {
        kind: 'archive',
        organizationId: 'westwind',
        url: 'https://westwind.example/',
        tokenEnv: 'WESTWIND_TOKEN',
      },
    ],
    publish: 'off',
    cleanup: 'leaked',
    cleanupFor: {},
    personalSpans: 'hold',
  };
  await store.setProjectMap({
    projects: [
      { projectId: 'template', roots: ['/w/template'], repositories: [] },
      { projectId: 'warehouse', roots: ['/z'], repositories: [] },
    ],
  });
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routed, b.key),
    recordPlan: (b) => store.recordPlan(b, routed),
    routingDue: (b) => store.routingDue(b),
  };
  // The leak: a template session Westwind holds whole.
  const { id: leaked, digest } = await store.capture(session('leaked', 2), { cwd: '/w/template' });
  await store.delivered(
    leaked,
    JSON.stringify(['https://westwind.example', '/', 'standalone']),
    digest,
  );
  const { id: root } = await store.capture(session('root', 2), { cwd: '/z' });
  const { id: child } = await store.capture(
    session('root/agent-x', 2, {
      lineage: {
        kind: 'subagent',
        parentSessionId: 'root',
        rootSessionId: 'root',
        toolUseId: 'spawn-root',
      },
    }),
    { cwd: '/z' },
  );
  const answers: Record<string, string[]> = {
    leaked: ['personal'],
    root: ['westwind'],
    'root/agent-x': ['westwind'],
  };
  const planner: SuggestModel = {
    model: 'claude-sonnet-5-5',
    async decide({ key, input }) {
      if (key === 'archive-sensitivity') return { content: CLEAN_CHECK };
      const title = input.match(/^title: (.+)$/m)![1]!;
      return {
        content: JSON.stringify({ parts: [{ from: 0, to: 1, organizations: answers[title] }] }),
      };
    },
  };
  const dry = await runBackfill(archive, planner, { dryRun: true });
  expect(dry).toMatchObject({ dryRun: true, due: 3, valid: 3, held: 0 });
  expect(dry.rows.find((r) => r.archiveId === leaked)).toMatchObject({
    holds: ['westwind'],
    deletes: ['westwind'],
    adds: [],
  });
  expect(dry.rows.find((r) => r.archiveId === child)).toMatchObject({
    status: 'valid',
    adds: ['westwind'],
  });
  expect(dry.moves).toEqual({ 'westwind → personal': 1, 'nowhere → westwind': 2 });
  expect(await store.db.routingPlan.count()).toBe(0);
  expect(await store.list({ exempt: 'include', parts: 'only' })).toEqual([]);
  // Applied, parents first, pass after pass.
  const applied = await runBackfill(archive, planner);
  expect(applied).toMatchObject({ dryRun: false, valid: 3 });
  expect((await store.list({ exempt: 'include', parts: 'only' })).map((p) => p.routedTo)).toEqual([
    ['westwind'],
    ['westwind'],
  ]);
  expect(root).toBeDefined();
});

test('S4: a change to the organizations or the project map makes plans due to re-validate their parts', async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routing, b.key),
    recordPlan: (b) => store.recordPlan(b, routing),
    routingDue: (b) => store.routingDue(b),
  };
  const { id } = await store.capture(session('ctx', 2), { cwd: '/w/template' });
  await runRouting(archive, model);
  const key = await store.routingContextKey(routing);
  expect(await store.routingDue({ limit: 10, contextKey: key })).toEqual([]);
  const moved = await store.routingContextKey({
    ...routing,
    organizations: [{ id: 'inixiative', projects: [] }],
  });
  expect(await store.routingDue({ limit: 10, contextKey: moved })).toEqual([
    { archiveId: id, reason: 'context', depth: 0 },
  ]);
});

test('a long session plans one window a pass and stays due; a new worktree does not change the project map’s key', async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routing, b.key),
    recordPlan: (b) => store.recordPlan(b, routing),
    routingDue: (b) => store.routingDue(b),
  };
  const long = session('long', 2);
  long.entries[0]!.text = 'first window words '.repeat(11_000);
  long.entries[1]!.text = 'second window words '.repeat(11_000);
  const { id } = await store.capture(long, { cwd: '/w/template' });
  // A planner call and the sensitivity pass's call for its one work part.
  const first = await runRouting(archive, model);
  expect(first).toMatchObject({ calls: 2, valid: 1 });
  expect(await store.routingDue({ limit: 10 })).toEqual([
    { archiveId: id, reason: 'partial', depth: 0 },
  ]);
  expect(await runRouting(archive, model)).toMatchObject({ calls: 2, valid: 1 });
  expect(await store.routingDue({ limit: 10 })).toEqual([]);
  const [part] = await store.list({ exempt: 'include', parts: 'only' });
  expect(part?.entries).toBe(2);
  // Worktrees resolve, but don't move the key evidence and plans recorded.
  const before = await store.projectMapKey();
  await store.setProjectMap({
    projects: [{ ...map.projects[0]!, worktrees: ['/w/template/.worktrees/new'] }],
  });
  expect(await store.projectMapKey()).toBe(before);
});

test('a new planner charter or model makes every plan due', async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routing, b.key),
    recordPlan: (b) => store.recordPlan(b, routing),
    routingDue: (b) => store.routingDue(b),
  };
  const { id } = await store.capture(session('charter', 2), { cwd: '/w/template' });
  await runRouting(archive, model);
  expect(await store.routingDue({ limit: 10, planKey: routeKey(model.model) })).toEqual([]);
  expect(await store.routingDue({ limit: 10, planKey: routeKey('claude-sonnet-6') })).toEqual([
    { archiveId: id, reason: 'charter', depth: 0 },
  ]);
});

test('a new charter re-plans with the model from the first entry, over passes, keeping sticky redactions; the old plan publishes until it is done', async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  // Redacting, so the coworker remark publishes redacted rather than holding its part.
  const redacting: Routing = { ...routing, personalSpans: 'redact' };
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, redacting, b.key),
    recordPlan: (b) => store.recordPlan(b, redacting),
    routingDue: (b) => store.routingDue(b),
  };
  const long = session('retuned', 2);
  long.entries[0]!.text = `${'first window words '.repeat(11_000)} Priya is useless`;
  long.entries[1]!.text = 'second window words '.repeat(11_000);
  const { id } = await store.capture(long, { cwd: '/w/template' });
  // Under the old charter: two windows, the first redacting a coworker remark.
  const seen: string[] = [];
  const planner = (name: string): SuggestModel => ({
    model: name,
    async decide({ key, input }) {
      if (key === 'archive-sensitivity') return { content: CLEAN_CHECK };
      seen.push(`${name} ${input.match(/## New entries \(E(\d+)/)![1]}`);
      const range = input.match(/## New entries \(E(\d+)–E(\d+)/)!;
      const from = Number(range[1]);
      return {
        content: JSON.stringify({
          parts: [
            { from, to: Number(range[2]), organizations: ['inixiative'], continues: from > 0 },
          ],
          redactions:
            from === 0 && name === 'old'
              ? [{ entry: 0, text: 'Priya is useless', reason: 'coworker' }]
              : [],
        }),
      };
    },
  });
  await runRouting(archive, planner('old'));
  await runRouting(archive, planner('old'));
  expect(await store.routingDue({ limit: 10, planKey: routeKey('old') })).toEqual([]);
  // A new charter: due, re-planned from E0 with the new model, one window a pass.
  expect((await runRouting(archive, planner('new'))).calls).toBe(2);
  // Mid-rebuild, the old plan still publishes.
  const [mid] = await store.list({ exempt: 'include', parts: 'only' });
  expect(mid?.entries).toBe(2);
  expect((await store.db.routingPlan.findUniqueOrThrow({ where: { archiveId: id } })).key).toBe(
    routeKey('old'),
  );
  await runRouting(archive, planner('new'));
  expect(seen).toEqual(['old 0', 'old 1', 'new 0', 'new 1']);
  const plan = await store.db.routingPlan.findUniqueOrThrow({ where: { archiveId: id } });
  expect(plan.key).toBe(routeKey('new'));
  expect(await store.routingDue({ limit: 10, planKey: routeKey('new') })).toEqual([]);
  const [part] = await store.list({ exempt: 'include', parts: 'only' });
  const text = (await store.read(part!.id))!.snapshot.entries.map((e) => e.text).join('');
  expect(text).not.toContain('Priya is useless');
});

/** A store on a clock a test moves, and a planner that answers or throws as it is told. */
const retrySetup = async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const clock = { now: 1_800_000_000_000 };
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routing, b.key, b.checked),
    recordPlan: (b) => store.recordPlan(b, routing, clock.now),
    routingDue: (b) => store.routingDue({ ...b, now: clock.now }),
  };
  const due = async () =>
    (await store.routingDue({ limit: 10, now: clock.now, planKey: routeKey(model.model) })).map(
      (d) => d.reason,
    );
  /** Past the hour and any session's stagger. */
  const nextHour = () => {
    clock.now += 71 * 60_000;
  };
  const failing: SuggestModel = {
    ...model,
    decide: () => Promise.reject(new Error('Turn timed out')),
  };
  const row = (archiveId: string) =>
    store.db.routingPlan.findUniqueOrThrow({ where: { archiveId } });
  const parts = () => store.list({ exempt: 'include', parts: 'only' });
  return { store, archive, clock, due, nextHour, failing, row, parts };
};

test('a session whose planner call failed is tried again an hour later, and sends nothing until a call answers', async () => {
  const { store, archive, clock, due, nextHour, failing, row, parts } = await retrySetup();
  const { id } = await store.capture(session('flaky', 2), { cwd: '/w/template' });
  expect(await runRouting(archive, failing)).toMatchObject({ held: 1 });
  clock.now += 59 * 60_000;
  expect(await due()).toEqual([]);
  nextHour();
  expect(await due()).toEqual(['retry']);
  expect(await runRouting(archive, failing)).toMatchObject({ held: 1 });
  expect(await parts()).toEqual([]);
  nextHour();
  expect(await runRouting(archive, model)).toMatchObject({ due: 1, valid: 1 });
  expect(await row(id)).toMatchObject({ status: 'valid', attempt: null });
  expect(await parts()).toHaveLength(1);
  nextHour();
  expect(await due()).toEqual([]);
});

test('after its last try a session stays held until something changes; a failure from before tries were counted is the first', async () => {
  const { store, archive, due, nextHour, failing, row, parts } = await retrySetup();
  const { id } = await store.capture(session('down', 2), { cwd: '/w/template' });
  await runRouting(archive, failing);
  await store.db.routingPlan.update({
    where: { archiveId: id },
    data: { attempt: { failure: 'model: Claude subscription usage limit reached; no fallback' } },
  });
  for (let tries = 1; tries < FAILED_CALL_TRIES; tries++) {
    nextHour();
    expect(await due()).toEqual(['retry']);
    await runRouting(archive, failing);
  }
  nextHour();
  expect(await due()).toEqual([]);
  expect((await row(id)).status).toBe('held');
  expect(await parts()).toEqual([]);
  // New entries start the count again.
  await store.capture({ ...session('down', 4), capturedAt: 4 }, { cwd: '/w/template' });
  await runRouting(archive, failing);
  nextHour();
  expect(await due()).toEqual(['retry']);
});

test('a plan held for what the planner or the privacy check said is never retried', async () => {
  const { store, archive, due, nextHour } = await retrySetup();
  const says = (planner: string, check = CLEAN_CHECK): SuggestModel => ({
    ...model,
    decide: async ({ key }) => ({ content: key === 'archive-sensitivity' ? check : planner }),
  });
  const parts = (organization: string) =>
    JSON.stringify({ parts: [{ from: 0, to: 1, organizations: [organization] }] });
  for (const [name, answer] of [
    ['refused', says(parts('unknown'))],
    ['unparseable', says('model: no')],
    ['private', says(parts('inixiative'), '{"hold": true, "redactions": []}')],
  ] as const) {
    await store.capture(session(name, 2), { cwd: '/w/template' });
    await runRouting(archive, answer);
  }
  await store.capture(session('no-evidence', 2), { cwd: '/elsewhere' });
  await runRouting(archive, model);
  expect(await store.db.routingPlan.count()).toBe(4);
  nextHour();
  expect(await due()).toEqual([]);
});

/** A session planned whole by `model`, and a new model that re-plans it one window a pass. */
const replanSetup = async (windows: number) => {
  const setup = await retrySetup();
  const { store, archive, failing } = setup;
  const long = session('long', windows);
  for (const entry of long.entries) entry.text = 'one full window '.repeat(13_000);
  const { id } = await store.capture(long, { cwd: '/w/template' });
  await runRouting(archive, model, { windowsPerPass: windows });
  const seen: string[] = [];
  const next: SuggestModel = {
    model: 'claude-sonnet-6',
    decide: async (request) => {
      if (request.key === 'archive-route')
        seen.push(request.input.match(/## New entries \((E\d+)/)![1]!);
      return model.decide(request);
    },
  };
  return { ...setup, id, long, seen, next, down: { ...failing, model: next.model } };
};

test('a call that fails midway through a re-plan leaves it to go on, not the old plan as current', async () => {
  const { archive, nextHour, row, id, seen, next, down } = await replanSetup(2);
  await runRouting(archive, next);
  await runRouting(archive, down);
  // The re-plan is still owed, but not at every wake.
  expect(await runRouting(archive, next)).toMatchObject({ due: 0 });
  nextHour();
  expect(await runRouting(archive, next)).toMatchObject({ due: 1, valid: 1 });
  expect(seen).toEqual(['E0', 'E1']);
  expect(await row(id)).toMatchObject({
    status: 'valid',
    rebuild: null,
    key: routeKey(next.model),
  });
});

test('a re-plan stops after its last try in a row, and a newer charter starts it again', async () => {
  const { archive, nextHour, row, id, next, down } = await replanSetup(6);
  // Failures with an answered window between them are not in a row.
  for (let window = 0; window < 5; window++) {
    await runRouting(archive, down);
    nextHour();
    expect(await runRouting(archive, next)).toMatchObject({ due: 1, valid: 1 });
  }
  for (let tries = 0; tries < FAILED_CALL_TRIES; tries++) {
    expect(await runRouting(archive, down)).toMatchObject({ due: 1, held: 1 });
    nextHour();
  }
  expect(await runRouting(archive, next)).toMatchObject({ due: 0 });
  expect(await row(id)).toMatchObject({ status: 'held', key: routeKey(model.model) });
  expect(await runRouting(archive, { ...next, model: 'claude-sonnet-7' })).toMatchObject({
    due: 1,
    valid: 1,
  });
});

test('a person’s decision after a failed call applies at once, without a call', async () => {
  const { store, archive, row, parts, id, next, down } = await replanSetup(3);
  await runRouting(archive, down);
  expect(await parts()).toHaveLength(1);
  await store.tag(id, { add: ['route:personal'] });
  expect(await runRouting(archive, next)).toMatchObject({ due: 1, valid: 1, calls: 0 });
  expect(await row(id)).toMatchObject({ status: 'valid', overrides: ['route:personal'] });
  expect(await parts()).toEqual([]);
});

test('a decision whose call failed is still owed, and applies at the next try, before the re-plan goes on', async () => {
  const { store, archive, nextHour, row, parts, id, long, seen, next, down } = await replanSetup(3);
  await runRouting(archive, next);
  // With a new entry to plan, applying the decision takes a call.
  const added = { ...long.entries[2]!, id: 'long-3', text: 'one more', sourceRef: 'l3' };
  await store.capture(
    { ...long, capturedAt: 4, entries: [...long.entries, added] },
    { cwd: '/w/template' },
  );
  await store.tag(id, { add: ['route:personal'] });
  // It outlasts the tries: what already stands goes on standing until it is applied.
  for (let failures = 0; failures <= FAILED_CALL_TRIES; failures++) {
    expect(await runRouting(archive, down)).toMatchObject({ due: 1, held: 1 });
    expect(await row(id)).toMatchObject({ status: 'held', overrides: [] });
    expect(await runRouting(archive, down)).toMatchObject({ due: 0 });
    nextHour();
  }
  expect(await runRouting(archive, next)).toMatchObject({ due: 1, valid: 1 });
  expect(await row(id)).toMatchObject({ status: 'valid', overrides: ['route:personal'] });
  expect(await parts()).toEqual([]);
  for (let window = 1; window < 3; window++) await runRouting(archive, next);
  expect(seen).toEqual(['E0', 'E3', 'E1', 'E2']);
});

test('a re-plan refused after a failed call stops as any other does, until new entries come', async () => {
  const { store, archive, nextHour, long, seen, next, down } = await replanSetup(3);
  await runRouting(archive, down);
  nextHour();
  await runRouting(archive, next);
  const refused = JSON.stringify({ parts: [{ from: 1, to: 1, organizations: ['unknown'] }] });
  await runRouting(archive, { ...next, decide: async () => ({ content: refused }) });
  nextHour();
  expect(await runRouting(archive, next)).toMatchObject({ due: 0 });
  const added = { ...long.entries[2]!, id: 'long-3', text: 'one more', sourceRef: 'l3' };
  await store.capture(
    { ...long, capturedAt: 4, entries: [...long.entries, added] },
    { cwd: '/w/template' },
  );
  expect(await runRouting(archive, next)).toMatchObject({ due: 1, valid: 1 });
  // The old plan was checked for another model, so its work is re-planned whole, not from E3.
  expect(seen).toEqual(['E0', 'E0']);
});

/** A store and planner whose answers a test sets, for plans made with and without the pass. */
const uncheckedSetup = async () => {
  const store = await freshStore();
  await store.setProjectMap(map);
  const archive: RoutingArchive = {
    routingInput: (b) => store.routingInput(b.archiveId, routing, b.key, b.checked),
    recordPlan: (b) => store.recordPlan(b, routing),
    routingDue: (b) => store.routingDue(b),
  };
  const due = async (pass = true) =>
    (
      await store.routingDue({
        limit: 10,
        planKey: routeKey(model.model),
        ...(pass ? { checked: sensitivityKey(model.model) } : {}),
      })
    ).map((d) => d.reason);
  const row = (archiveId: string) =>
    store.db.routingPlan.findUniqueOrThrow({ where: { archiveId } });
  const plan = async (archiveId: string) => (await row(archiveId)).plan as StoredPlan;
  const answering = (proposal: Partial<ProposedPlan>): SuggestModel => ({
    ...model,
    decide: async ({ key }) => ({
      content: key === 'archive-sensitivity' ? CLEAN_CHECK : JSON.stringify(proposal),
    }),
  });
  return { store, archive, due, row, plan, answering };
};

test('work the sensitivity pass never checked is due, and re-planned from the first entry until it is', async () => {
  const { store, archive, due, plan } = await uncheckedSetup();
  const { id } = await store.capture(session('unchecked', 2), { cwd: '/w/template' });
  await runRouting(archive, model, { sensitivity: false });
  const [part] = await store.list({ exempt: 'include', parts: 'only' });
  expect(await store.sensitivityChecked(part!.id)).toBe(false);
  // A run without the pass can't check it, so it isn't due there.
  expect(await due(false)).toEqual([]);
  expect(await due()).toEqual(['unchecked']);
  // New entries alone would leave the first ones unchecked: the whole session is planned again.
  await store.capture({ ...session('unchecked', 4), capturedAt: 4 }, { cwd: '/w/template' });
  const seen: string[] = [];
  const watched: SuggestModel = {
    ...model,
    decide: async (request) => {
      if (request.key === 'archive-route')
        seen.push(request.input.match(/## New entries \((E\d+–E\d+)/)![1]!);
      return model.decide(request);
    },
  };
  expect(await runRouting(archive, watched)).toMatchObject({ due: 1, valid: 1 });
  expect(seen).toEqual(['E0–E3']);
  expect((await plan(id)).checked).toBe(sensitivityKey(model.model));
  expect(await store.sensitivityChecked(part!.id)).toBe(true);
  expect(await due()).toEqual([]);
});

test('a run without the pass leaves a part-built re-plan of unchecked work to go on', async () => {
  const { store, archive, due, plan } = await uncheckedSetup();
  const long = session('part-built', 2);
  long.entries[0]!.text = 'first window words '.repeat(11_000);
  long.entries[1]!.text = 'second window words '.repeat(11_000);
  const { id } = await store.capture(long, { cwd: '/w/template' });
  await runRouting(archive, model, { sensitivity: false, windowsPerPass: 2 });
  // The first window is re-planned and checked, then a run without the pass comes between.
  await runRouting(archive, model);
  expect(await runRouting(archive, model, { sensitivity: false })).toMatchObject({ calls: 0 });
  await runRouting(archive, model);
  expect((await plan(id)).checked).toBe(sensitivityKey(model.model));
  expect(await due()).toEqual([]);
});

test('an unchecked plan with nothing to publish is left alone', async () => {
  const { store, archive, due } = await uncheckedSetup();
  const { id } = await store.capture(session('kept', 2), { cwd: '/w/template' });
  await runRouting(archive, model, { sensitivity: false });
  await store.tag(id, { add: ['route:personal'] });
  await runRouting(archive, model, { sensitivity: false });
  expect(await due()).toEqual([]);
});

test('re-planning unchecked work keeps or widens every hold, and never drops one', async () => {
  const { store, archive, due, row, plan, answering } = await uncheckedSetup();
  const { id } = await store.capture(session('holds', 6), { cwd: '/w/template' });
  const work = (from: number, to: number) => ({ from, to, organizations: ['inixiative'] });
  // E0 sensitive, E1 held for review (its redaction doesn't match), E2–E5 work.
  const first = answering({
    parts: [{ from: 0, to: 0, organizations: [], sensitive: true }, work(1, 1), work(2, 5)],
    prune: [{ entry: 3 }],
    redactions: [
      { entry: 1, text: 'not in the entry', reason: 'secret' },
      { entry: 4, text: 'turn 4', reason: 'secret' },
    ],
  });
  await runRouting(archive, first, { sensitivity: false });
  const before = await plan(id);
  expect(before).toMatchObject({ sensitive: ['holds-0'], heldForReview: ['holds-1'] });

  // A re-plan that routes over a hold is refused: the old plan stands, and a person decides.
  expect(await runRouting(archive, answering({ parts: [work(0, 5)] }))).toMatchObject({ held: 1 });
  expect(await plan(id)).toEqual(before);
  expect(await due()).toEqual([]);
  expect((await store.routingPlans({ limit: 10 })).map((p) => p.archiveId)).toContain(id);

  // New entries bring it back. This time the planner works around the holds, and holds E5 too.
  await store.capture({ ...session('holds', 7), capturedAt: 7 }, { cwd: '/w/template' });
  const around = answering({
    parts: [
      { from: 0, to: 1, organizations: [] },
      work(2, 4),
      { from: 5, to: 5, organizations: [], sensitive: true },
      work(6, 6),
    ],
  });
  expect(await runRouting(archive, around)).toMatchObject({ valid: 1 });
  const after = await plan(id);
  expect(after.checked).toBe(sensitivityKey(model.model));
  expect(after.sensitive).toEqual(['holds-0', 'holds-5']);
  expect(after.heldForReview).toEqual(before.heldForReview);
  expect(after.redactions).toEqual(before.redactions);
  expect(after.prune).toEqual(before.prune);
  expect((await row(id)).status).toBe('valid');
  const parts = await store.list({ exempt: 'include', parts: 'only' });
  const texts = (await Promise.all(parts.map((p) => store.read(p.id)))).flatMap((p) =>
    p!.snapshot.entries.map((e) => e.text),
  );
  expect(texts.sort()).toEqual(['[redacted: secret]', 'turn 2', 'turn 6'].sort());
  expect(await due()).toEqual([]);
});

test('a call that fails midway through re-planning unchecked work leaves it to go on, still unsent', async () => {
  const { store, archive, clock, nextHour, failing, row, parts } = await retrySetup();
  const long = session('unchecked-midway', 2);
  long.entries[0]!.text = 'first window words '.repeat(11_000);
  long.entries[1]!.text = 'second window words '.repeat(11_000);
  const { id } = await store.capture(long, { cwd: '/w/template' });
  await runRouting(archive, model, { sensitivity: false, windowsPerPass: 2 });
  await runRouting(archive, model);
  await runRouting(archive, failing);
  const [part] = await parts();
  expect(await store.sensitivityChecked(part!.id)).toBe(false);
  clock.now += 60_000;
  expect(await runRouting(archive, model)).toMatchObject({ due: 0 });
  nextHour();
  expect(await runRouting(archive, model)).toMatchObject({ due: 1, valid: 1, calls: 2 });
  expect(await row(id)).toMatchObject({ status: 'valid', rebuild: null });
  expect(await store.sensitivityChecked((await parts())[0]!.id)).toBe(true);
});
