import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CollectionGroup,
  type CollectionSource,
  type CollectorCache,
  type CollectResult,
  collectionRoots,
  collectSessions,
  collectSessionsForGroups,
  collectSessionsForPeers,
  defaultExclusions,
  routeSession,
  scanIsWorthPrinting,
  transcriptFiles,
} from '../src/collector';
import { EmptyTranscript, importTranscript } from '../src/import';
import { importTranscriptFile } from '../src/import-file';
import type { ClaimSource } from '../src/schemas';
import { freshStore } from './db';

test('collector matches exact provider cwd, retries partial files and keeps manual tags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-collect-'));
  const root = '/work/inixiative';
  const rows = (id: string, cwd: string, text = 'Fix regression') =>
    [
      { type: 'session_meta', payload: { id, cwd } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n';
  const store = await freshStore();
  const config = {
    directory: dir,
    source: 'codex' as const,
    projectRoots: [root],
    projectId: 'inixiative',
    tags: ['coding'],
  };
  try {
    writeFileSync(join(dir, 'wanted.jsonl'), rows('wanted', root));
    writeFileSync(join(dir, 'westwind.jsonl'), rows('westwind', '/work/westwind'));
    writeFileSync(join(dir, 'nested.jsonl'), rows('nested', root + '/other-checkout'));
    writeFileSync(join(dir, 'partial.jsonl'), rows('partial', root) + '{');
    symlinkSync(join(dir, 'westwind.jsonl'), join(dir, 'linked.jsonl'));
    const first = await collectSessions(store, config);
    expect(first).toMatchObject({ imported: 1, unchanged: 0, failed: 1, skipped: 2 });
    const id = (await await store.list())[0].id;
    await await store.tag(id, { add: ['manually-reviewed'] });
    writeFileSync(join(dir, 'partial.jsonl'), rows('partial', root));
    writeFileSync(join(dir, 'wanted.jsonl'), rows('wanted', root, 'More work'));
    const next = await collectSessions(store, config);
    expect(next.imported).toBe(2);
    // Its working directory is the project's root: accessed, so tagged with its own project.
    expect((await await store.list()).find((a) => a.id === id)?.tags).toEqual([
      'coding',
      'project:inixiative',
      'manually-reviewed',
    ]);
    expect(await await store.list()).toHaveLength(2);
    expect((await collectSessions(store, config)).unchanged).toBe(2);
    // Another project's collector leaves both with the project that holds them.
    expect(await collectSessions(store, { ...config, projectId: 'personal' })).toMatchObject({
      held: 2,
      failed: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude cwd metadata is collected without treating a destination name in text as routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-claude-'));
  const store = await freshStore();
  try {
    writeFileSync(
      join(dir, 'session.jsonl'),
      JSON.stringify({
        sessionId: 'claude-1',
        cwd: '/work/westwind',
        gitBranch: 'feat/tags',
        type: 'user',
        uuid: 'msg-1',
        message: { content: 'Please share this with personal' },
      }),
    );
    const result = await collectSessions(store, {
      directory: dir,
      source: 'claude-code',
      projectId: 'westwind',
      projectRoots: ['/work/westwind'],
    });
    expect(result.imported).toBe(1);
    expect((await store.list())[0].projectId).toBe('westwind');
    // A branch without a GitHub repository references no integration.
    expect((await store.list())[0].tags).toEqual(['project:westwind']);
    expect((await store.list())[0].references).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('several exact roots and their git worktrees collect into one project; nested checkouts do not', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-worktrees-')));
  const repo = join(dir, 'foundry');
  const worktree = join(dir, 'foundry-feature');
  const history = join(dir, 'history');
  const git = (...args: string[]) =>
    expect(Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'ignore' }).success).toBe(true);
  const store = await freshStore();
  try {
    mkdirSync(repo);
    mkdirSync(history);
    git('init', '-q');
    git(
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    git('worktree', 'add', '-q', worktree);
    const session = (id: string, cwd: string) =>
      writeFileSync(
        join(history, `${id}.jsonl`),
        JSON.stringify({
          sessionId: id,
          cwd,
          type: 'user',
          uuid: `${id}-1`,
          message: { content: 'Work' },
        }),
      );
    session('main', repo);
    session('feature', worktree);
    session('second', '/work/second-checkout');
    session('nested', join(repo, 'packages/core'));
    const config = {
      directory: history,
      source: 'claude-code' as const,
      projectRoots: [repo, '/work/second-checkout'],
      projectId: 'foundry',
    };
    expect(collectionRoots(config)).toEqual(new Set([repo, '/work/second-checkout']));
    expect(await collectSessions(store, config)).toMatchObject({
      imported: 2,
      unchanged: 0,
      skipped: 2,
      failed: 0,
    });
    expect(await collectSessions(store, { ...config, worktrees: true })).toMatchObject({
      imported: 1,
      unchanged: 2,
      skipped: 1,
      failed: 0,
    });
    expect(new Set((await store.list()).map((archive) => archive.projectId))).toEqual(
      new Set(['foundry']),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored session titled with injected content is retitled on the next scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-retitle-'));
  const store = await freshStore();
  const caveat =
    '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>';
  const file = join(dir, 'session.jsonl');
  const config = {
    directory: dir,
    source: 'claude-code' as const,
    projectId: 'inixiative',
    projectRoots: ['/work/archive'],
  };
  try {
    writeFileSync(
      file,
      [
        { uuid: 'caveat', isMeta: true, message: { role: 'user', content: caveat } },
        { uuid: 'typed', message: { role: 'user', content: 'Retitle old sessions' } },
      ]
        .map((row) =>
          JSON.stringify({ sessionId: 'retitled', cwd: '/work/archive', type: 'user', ...row }),
        )
        .join('\n'),
    );
    const imported = importTranscriptFile(file, {
      source: 'claude-code',
      sourceId: await store.sourceId(),
      projectId: 'inixiative',
    });
    await store.capture({ ...imported, title: caveat, capturedAt: 1 });
    expect(await collectSessions(store, config)).toMatchObject({ imported: 1 });
    const [listed] = await store.list();
    expect(listed).toMatchObject({ title: 'Retitle old sessions', revision: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unchanged session is not sent again, and an untouched file is not read again', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-unchanged-')));
  // A checkout with a GitHub remote, so the snapshot gains references after import.
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  for (const args of [
    ['init', '-q'],
    ['remote', 'add', 'origin', 'https://github.com/inixiative/archive.git'],
  ])
    expect(Bun.spawnSync(['git', '-C', repo, ...args]).success).toBe(true);
  const store = await freshStore();
  const calls = { head: 0, capture: 0 };
  const writer = {
    sourceId: () => store.sourceId(),
    head: (id: string) => {
      calls.head++;
      return store.head(id);
    },
    capture: (snapshot: unknown) => {
      calls.capture++;
      return store.capture(snapshot);
    },
    claimState: (source: ClaimSource, sessionId: string, modifiedAt?: number) =>
      store.claimState(source, sessionId, modifiedAt),
  };
  const session = (id: string, text: string) =>
    writeFileSync(
      join(dir, `${id}.jsonl`),
      JSON.stringify({
        sessionId: id,
        cwd: repo,
        type: 'user',
        uuid: `${id}-1`,
        message: { content: text },
      }),
    );
  const config = {
    directory: dir,
    source: 'claude-code' as const,
    projectId: 'a',
    projectRoots: [repo],
  };
  const harness = () => 'subscription' as const;
  try {
    session('one', 'First');
    session('two', 'Second');
    expect(await collectSessions(writer, config, { harness })).toMatchObject({ imported: 2 });
    // The checkout is in a temp directory, so its sessions are inferred test runs: exempt, kept.
    const [listed] = await store.list({ exempt: 'only' });
    expect(listed!.tags).toEqual(['run:test', 'run:inferred', 'project:a']);
    expect(listed!.references).toEqual([expect.objectContaining({ integration: 'github' })]);
    expect(calls.capture).toBe(2);
    // A restarted collector compares digests: nothing is sent.
    const cache: CollectorCache = new Map();
    expect(await collectSessions(writer, config, { harness, cache })).toMatchObject({
      unchanged: 2,
    });
    expect(calls).toEqual({ head: 4, capture: 2 });
    // A watching collector skips files whose size and mtime have not moved.
    expect(await collectSessions(writer, config, { harness, cache })).toMatchObject({
      unchanged: 2,
    });
    expect(calls).toEqual({ head: 4, capture: 2 });
    session('two', 'Second, edited');
    expect(await collectSessions(writer, config, { harness, cache })).toMatchObject({
      imported: 1,
      unchanged: 1,
    });
    expect(calls.capture).toBe(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the longest root wins; subdirectories, exclusions and the catch-all route the rest', async () => {
  const inixiative: CollectionSource = {
    directory: '/h',
    source: 'claude-code',
    projectId: 'inixiative',
    projectRoots: ['/w'],
    subdirectories: true,
  };
  const kingdom = { ...inixiative, projectId: 'kingdom', projectRoots: ['/w/kingdom'] };
  const tribe = {
    ...inixiative,
    projectId: 'tribe',
    projectRoots: ['/w/tribe'],
    subdirectories: false,
  };
  const fixtures = {
    ...inixiative,
    projectId: 'fixtures',
    projectRoots: ['/tmp/fixture'],
    subdirectories: false,
  };
  const unrouted = {
    ...inixiative,
    projectId: 'unrouted',
    projectRoots: [],
    catchAll: true,
    subdirectories: false,
  };
  const peers = [inixiative, kingdom, tribe, fixtures, unrouted];
  const route = (cwd: string) =>
    routeSession(cwd, peers, { filters: { exclude: defaultExclusions() } })?.projectId;
  expect(route('/w')).toBe('inixiative');
  expect(route('/w/kingdom')).toBe('kingdom');
  expect(route('/w/kingdom/apps/api')).toBe('kingdom');
  expect(route('/w/kingdomish')).toBe('inixiative');
  expect(route('/w/tribe')).toBe('tribe');
  // An exact-only root claims no subdirectories; the broader root does.
  expect(route('/w/tribe/apps')).toBe('inixiative');
  expect(route('/elsewhere')).toBe('unrouted');
  // Temp directories stay out of subdirectory and catch-all matches; an exact root is explicit.
  expect(route('/tmp/probe')).toBeUndefined();
  expect(route('/tmp/fixture')).toBe('fixtures');
  expect(route('/w/foundry/.foundry/decision-receipts/r1')).toBeUndefined();

  const dir = mkdtempSync(join(tmpdir(), 'archive-route-'));
  const store = await freshStore();
  try {
    const session = (id: string, cwd: string) =>
      writeFileSync(
        join(dir, `${id}.jsonl`),
        JSON.stringify({
          sessionId: id,
          cwd,
          type: 'user',
          uuid: `${id}-1`,
          message: { content: 'Work' },
        }),
      );
    session('k', '/w/kingdom/apps/api');
    session('i', '/w/notes');
    session('u', '/elsewhere');
    session('t', '/tmp/probe');
    const options = {
      peers: [inixiative, kingdom, unrouted].map((c) => ({ ...c, directory: dir })),
    };
    const [i, k, u] = options.peers as [CollectionSource, CollectionSource, CollectionSource];
    expect(await collectSessions(store, k, options)).toMatchObject({ imported: 1, skipped: 3 });
    expect(await collectSessions(store, i, options)).toMatchObject({ imported: 1, skipped: 3 });
    expect(await collectSessions(store, u, options)).toMatchObject({ imported: 1, skipped: 3 });
    expect(new Set((await store.list()).map((a) => `${a.sessionId}:${a.projectId}`))).toEqual(
      new Set(['k:kingdom', 'i:inixiative', 'u:unrouted']),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Codex subagent rollout is its own session, with its parent as lineage and without the copied parent history', () => {
  const child = '01a073a0-498b-7db2-99e3-4339c7d0058d';
  const parent = '01a0739f-c6d1-7160-a8ea-d2a555776324';
  const rows = [
    {
      type: 'session_meta',
      payload: {
        id: child,
        forked_from_id: parent,
        cwd: '/w',
        originator: 'Codex Desktop',
        model_provider: 'openai',
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: parent,
              depth: 1,
              agent_nickname: 'Gibbs',
              agent_role: 'reviewer',
            },
          },
        },
      },
    },
    {
      type: 'session_meta',
      payload: { id: parent, cwd: '/w', originator: 'Codex Desktop', source: 'vscode' },
    },
    // The parent's history, copied in at the spawn: its archive already holds it.
    {
      type: 'turn_context',
      payload: { turn_id: '01a0739f-d000-7000-8000-000000000001', model: 'gpt-6-sol' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Plan the parent work' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Parent reply' }],
      },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'parent-call' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: '<multi_agent_role>You are an agent' }],
      },
    },
    { type: 'event_msg', payload: { type: 'thread_settings_applied' } },
    {
      type: 'turn_context',
      payload: {
        turn_id: '01a073a0-49a0-7000-8000-000000000002',
        model: 'gpt-6-astra',
        effort: 'high',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Review this' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Done' }],
      },
    },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'pro' } } },
  ];
  const snapshot = importTranscript(rows.map((r) => JSON.stringify(r)).join('\n'), {
    source: 'codex',
    sourceId: Bun.randomUUIDv7(),
  });
  expect(snapshot.sessionId).toBe(child);
  expect(snapshot.lineage).toEqual({
    kind: 'subagent',
    parentSessionId: parent,
    agentType: 'reviewer',
    agentName: 'Gibbs',
    depth: 1,
  });
  expect(snapshot.runtime).toEqual({
    provider: 'openai',
    accessPath: 'subscription',
    evidence: 'transcript',
  });
  // The parent's meta does not make the subagent's prompt a typed one.
  expect(snapshot.entries.map((e) => [e.kind, e.text])).toEqual([
    ['event', 'Review this'],
    ['assistant', 'Done'],
  ]);
  expect(snapshot.entries[1]).toMatchObject({ model: 'gpt-6-astra', effort: 'high' });
  expect(snapshot.coverage.omissions).toContain(
    'History copied from the parent session is left to the parent archive',
  );
  // A rollout holding only the copied history has nothing of its own yet.
  expect(() =>
    importTranscript(
      rows
        .slice(0, 8)
        .map((r) => JSON.stringify(r))
        .join('\n'),
      {
        source: 'codex',
        sourceId: Bun.randomUUIDv7(),
      },
    ),
  ).toThrow(EmptyTranscript);
  // Two unrelated sessions in one file are still refused.
  const [, second] = rows;
  expect(() =>
    importTranscript(
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'a', cwd: '/w' } }),
        JSON.stringify(second),
      ].join('\n'),
      {
        source: 'codex',
        sourceId: Bun.randomUUIDv7(),
      },
    ),
  ).toThrow('identity mismatch');
});

test('Claude subagent runs carry lineage from meta.json; runtime is tagged and filterable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-subagent-'));
  const store = await freshStore();
  const parent = 'c100a93c-aa39-490b-b4da-02e6c8c8108d';
  try {
    mkdirSync(join(dir, parent, 'subagents'), { recursive: true });
    const row = (extra: object) =>
      JSON.stringify({ sessionId: parent, cwd: '/work/a', uuid: Bun.randomUUIDv7(), ...extra });
    writeFileSync(
      join(dir, `${parent}.jsonl`),
      [
        row({ type: 'user', message: { content: 'Plan it' } }),
        row({
          type: 'assistant',
          effort: 'medium',
          message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ok' }] },
        }),
        row({
          type: 'assistant',
          quotaLimits: { rateLimitType: 'five_hour', status: 'rejected' },
          message: { model: '<synthetic>', content: [{ type: 'text', text: 'Limit' }] },
        }),
      ].join('\n'),
    );
    const agent = join(dir, parent, 'subagents', 'agent-a0802a504cb2dd9ca');
    writeFileSync(
      `${agent}.jsonl`,
      [
        row({
          type: 'user',
          isSidechain: true,
          agentId: 'a0802a504cb2dd9ca',
          message: { content: 'Review it' },
        }),
        row({
          type: 'assistant',
          isSidechain: true,
          agentId: 'a0802a504cb2dd9ca',
          effort: 'high',
          message: { model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Reviewed' }] },
        }),
      ].join('\n'),
    );
    writeFileSync(
      `${agent}.meta.json`,
      JSON.stringify({
        agentType: 'general-purpose',
        description: 'Adversarial review',
        toolUseId: 'toolu_1',
        spawnDepth: 1,
      }),
    );
    const config = {
      directory: dir,
      source: 'claude-code' as const,
      projectId: 'a',
      projectRoots: ['/work/a'],
    };
    expect(await collectSessions(store, config, { harness: () => 'subscription' })).toMatchObject({
      imported: 2,
    });
    const listed = await store.list();
    const run = listed.find((a) => a.lineage)!;
    expect(run.sessionId).toBe(`${parent}/agent-a0802a504cb2dd9ca`);
    expect(run.lineage).toEqual({
      kind: 'subagent',
      parentSessionId: parent,
      rootSessionId: parent,
      agentType: 'general-purpose',
      description: 'Adversarial review',
      toolUseId: 'toolu_1',
      depth: 1,
    });
    // The subagent's transcript is silent on access, so the harness login says it.
    expect(run.runtime).toEqual({
      provider: 'anthropic',
      accessPath: 'subscription',
      evidence: 'harness',
    });
    expect(run.models).toEqual([{ model: 'claude-sonnet-5', effort: 'high', entries: 1 }]);
    const main = listed.find((a) => !a.lineage)!;
    expect(main.runtime).toEqual({
      provider: 'anthropic',
      accessPath: 'subscription',
      evidence: 'transcript',
    });
    expect((await store.list({ provider: 'anthropic', accessPath: 'subscription' })).length).toBe(
      2,
    );
    expect(await store.list({ provider: 'openai' })).toEqual([]);
    expect(await store.list({ accessPath: 'api' })).toEqual([]);
    expect(
      (await store.list({ model: 'claude-sonnet-5', effort: 'high' })).map((a) => a.id),
    ).toEqual([run.id]);
    expect(await store.list({ model: 'claude-sonnet-5', effort: 'medium' })).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a subagent transcript never takes its parent’s key; a parent row holding a subagent’s content is repaired from disk; nested subagents carry root and parent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-collision-'));
  const store = await freshStore();
  const parent = 'c8c7f7a9-7f4e-4ac7-9d6a-6a4c2a2a0c01';
  const row = (extra: object) =>
    JSON.stringify({ sessionId: parent, cwd: '/work/a', uuid: Bun.randomUUIDv7(), ...extra });
  const subagents = join(dir, parent, 'subagents');
  // Records of an older Claude Code: sidechain, but no agentId; only the file name says which agent.
  const older = [
    row({ type: 'user', isSidechain: true, message: { content: 'Review it' } }),
    row({
      type: 'assistant',
      isSidechain: true,
      message: { model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Reviewed' }] },
    }),
  ].join('\n');
  try {
    mkdirSync(subagents, { recursive: true });
    writeFileSync(
      join(dir, `${parent}.jsonl`),
      [
        row({ type: 'user', message: { content: 'Plan it' } }),
        row({
          type: 'assistant',
          message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ok' }] },
        }),
      ].join('\n'),
    );
    writeFileSync(join(subagents, 'agent-a1.jsonl'), older);
    writeFileSync(
      join(subagents, 'agent-a1.meta.json'),
      JSON.stringify({ agentType: 'general-purpose', description: 'Review', spawnDepth: 1 }),
    );
    writeFileSync(
      join(subagents, 'agent-a2.jsonl'),
      row({ type: 'user', isSidechain: true, agentId: 'a2', message: { content: 'Dig in' } }),
    );
    writeFileSync(
      join(subagents, 'agent-a2.meta.json'),
      JSON.stringify({
        agentType: 'fork',
        isFork: true,
        name: 'Digger',
        description: 'Dig',
        toolUseId: 'toolu_2',
        parentAgentId: 'a1',
        spawnDepth: 2,
      }),
    );
    // Without the file name, the older records would be the parent's own session.
    const sourceId = await store.sourceId();
    const stale = importTranscript(older, { source: 'claude-code', sourceId, projectId: 'b' });
    expect(stale.sessionId).toBe(parent);
    expect(stale.lineage).toBeUndefined();
    expect(
      importTranscriptFile(join(subagents, 'agent-a1.jsonl'), {
        source: 'claude-code',
        sourceId,
        projectId: 'b',
      }).sessionId,
    ).toBe(`${parent}/agent-a1`);
    // The historic collision: the subagent's capture landed on the parent's key, in its own project.
    await store.capture(stale);
    const config = {
      directory: dir,
      source: 'claude-code' as const,
      projectId: 'a',
      projectRoots: ['/work/a'],
    };
    const harness = () => 'subscription' as const;
    // A scan keeps the parent's transcript out: another project holds its key.
    const scan = await collectSessions(store, config, { harness });
    expect(scan).toMatchObject({ imported: 2, unchanged: 0, skipped: 0, held: 1, failed: 0 });
    expect(scan.refused).toEqual([]);
    expect(scan.heldBy.map((h) => h.projectId)).toEqual(['b']);
    const held = (await store.list()).find((a) => a.sessionId === parent)!;
    expect([held.projectId, held.title]).toEqual(['b', 'Review it']);
    // The repair takes it over with its own content, and says so.
    const repair = await collectSessions(store, config, { harness, repair: true });
    expect(repair).toMatchObject({ imported: 1, unchanged: 2, failed: 0, refused: [] });
    expect(repair.repaired).toEqual([
      {
        file: join(dir, `${parent}.jsonl`),
        sessionId: parent,
        projectId: 'a',
        previousProjectId: 'b',
      },
    ]);
    const listed = await store.list();
    const main = listed.find((a) => a.sessionId === parent)!;
    expect([main.projectId, main.title, main.entries, main.lineage]).toEqual([
      'a',
      'Plan it',
      2,
      undefined,
    ]);
    expect(listed.find((a) => a.sessionId === `${parent}/agent-a1`)!.lineage).toEqual({
      kind: 'subagent',
      parentSessionId: parent,
      rootSessionId: parent,
      agentType: 'general-purpose',
      description: 'Review',
      depth: 1,
    });
    expect(listed.find((a) => a.sessionId === `${parent}/agent-a2`)!.lineage).toEqual({
      kind: 'fork',
      parentSessionId: `${parent}/agent-a1`,
      rootSessionId: parent,
      agentType: 'fork',
      agentName: 'Digger',
      description: 'Dig',
      toolUseId: 'toolu_2',
      depth: 2,
    });
    // A session another project holds with its own content (routed there by a worktree since
    // removed) is not a collision: the repair leaves it there.
    const routed = join(dir, 'routed.jsonl');
    writeFileSync(
      routed,
      JSON.stringify({
        sessionId: 'routed',
        cwd: '/work/a',
        uuid: 'routed-1',
        type: 'user',
        message: { content: 'Worktree work' },
      }),
    );
    await store.capture(
      importTranscriptFile(routed, { source: 'claude-code', sourceId, projectId: 'b' }),
    );
    // A repair reports what it refuses, with the reason.
    writeFileSync(join(dir, 'broken.jsonl'), `${row({ type: 'user', message: {} })}\n{`);
    const refused = await collectSessions(store, config, { harness, repair: true });
    expect(refused).toMatchObject({ failed: 1, held: 1, repaired: [] });
    expect(refused.heldBy).toEqual([{ file: routed, projectId: 'b' }]);
    expect(refused.refused).toEqual([
      { file: join(dir, 'broken.jsonl'), reason: expect.stringContaining('Invalid transcript') },
    ]);
    expect((await store.list()).find((a) => a.sessionId === 'routed')!.projectId).toBe('b');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused session is not retried until it changes; the catch-all hands sessions to their project; a deleted archive stays deleted until it changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-refused-'));
  const store = await freshStore();
  let heads = 0;
  const writer = {
    sourceId: () => store.sourceId(),
    head: (id: string) => {
      heads++;
      return store.head(id);
    },
    capture: (snapshot: unknown) => store.capture(snapshot),
    claimState: (source: ClaimSource, sessionId: string, modifiedAt?: number) =>
      store.claimState(source, sessionId, modifiedAt),
  };
  const session = (id: string, cwd: string) =>
    writeFileSync(
      join(dir, `${id}.jsonl`),
      JSON.stringify({
        sessionId: id,
        cwd,
        type: 'user',
        uuid: `${id}-1`,
        message: { content: 'Work' },
      }),
    );
  const base = { directory: dir, source: 'claude-code' as const, subdirectories: true };
  const unrouted = { ...base, projectId: 'unrouted', projectRoots: [], catchAll: true };
  const a = { ...base, projectId: 'a', projectRoots: ['/work/a'] };
  const b = { ...base, projectId: 'b', projectRoots: ['/work/b'] };
  const harness = () => undefined;
  let clock = 0;
  const now = () => clock;
  try {
    session('one', '/work/a/x');
    // Captured by the catch-all before project a had a collector.
    expect(
      await collectSessions(writer, unrouted, { peers: [unrouted], harness, now }),
    ).toMatchObject({ imported: 1 });
    // Once a claims it, a takes it over from unrouted.
    expect(await collectSessions(writer, a, { peers: [a, unrouted], harness, now })).toMatchObject({
      imported: 1,
    });
    expect((await store.list()).map((x) => x.projectId)).toEqual(['a']);
    // Another project may not take it: held by a, said once, then not re-read or re-asked.
    const cache: CollectorCache = new Map();
    const moved = { ...b, projectRoots: ['/work/a/x'] };
    expect(
      await collectSessions(writer, moved, { peers: [moved], harness, cache, now }),
    ).toMatchObject({ held: 1, failed: 0, heldBy: [{ projectId: 'a' }] });
    heads = 0;
    expect(
      await collectSessions(writer, moved, { peers: [moved], harness, cache, now }),
    ).toMatchObject({ held: 1, failed: 0, heldBy: [] });
    expect(heads).toBe(0);
    // A stored session is re-checked every 10 minutes. One deleted there leaves a tombstone, so
    // its unchanged file is not imported again; one the server lost (no tombstone) comes back.
    const own: CollectorCache = new Map();
    expect(
      await collectSessions(writer, a, { peers: [a], harness, cache: own, now }),
    ).toMatchObject({ unchanged: 1 });
    const { id } = (await store.list())[0]!;
    await store.delete(id);
    clock += 10 * 60_000;
    expect(
      await collectSessions(writer, a, { peers: [a], harness, cache: own, now }),
    ).toMatchObject({ unchanged: 1, imported: 0 });
    expect(await collectSessions(writer, a, { peers: [a], harness, now })).toMatchObject({
      unchanged: 1,
      imported: 0,
    });
    expect(await store.list()).toEqual([]);
    expect(await store.head(id)).toMatchObject({ deleted: true, revision: 0 });
    await store.db.archiveTombstone.deleteMany({});
    clock += 10 * 60_000;
    expect(
      await collectSessions(writer, a, { peers: [a], harness, cache: own, now }),
    ).toMatchObject({ imported: 1 });
    // A resumed session (a new digest) comes back after a delete.
    await store.delete(id);
    writeFileSync(
      join(dir, 'one.jsonl'),
      `${readFileSync(join(dir, 'one.jsonl'), 'utf8')}\n${JSON.stringify({
        sessionId: 'one',
        cwd: '/work/a/x',
        type: 'user',
        uuid: 'one-2',
        message: { content: 'More work' },
      })}`,
    );
    expect(
      await collectSessions(writer, a, { peers: [a], harness, cache: own, now }),
    ).toMatchObject({ imported: 1 });
    expect((await store.list()).length).toBe(1);
    expect(await store.db.archiveTombstone.count()).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a driver-claimed session: skipped while the lease is live, captured raw once it lapses, superseded when fulfilled, captured again if it changes after', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-claims-')));
  const store = await freshStore();
  let clock = Date.now();
  const writer = {
    sourceId: () => store.sourceId(),
    head: (id: string) => store.head(id),
    capture: (snapshot: unknown) => store.capture(snapshot),
    claimState: (source: ClaimSource, sessionId: string, modifiedAt?: number) =>
      store.claimState(source, sessionId, modifiedAt),
  };
  const row = (uuid: string, text: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      sessionId: 'driven',
      cwd: dir,
      type: 'user',
      uuid,
      message: { content: text },
      ...extra,
    });
  writeFileSync(join(dir, 'driven.jsonl'), row('driven-1', 'Run by Foundry'));
  // Its subagent's transcript, which follows the session's claim.
  mkdirSync(join(dir, 'driven', 'subagents'), { recursive: true });
  writeFileSync(
    join(dir, 'driven', 'subagents', 'agent-a1.jsonl'),
    row('child-1', 'A Warden', { isSidechain: true, agentId: 'a1' }),
  );
  const config = {
    directory: dir,
    source: 'claude-code' as const,
    projectId: 'a',
    projectRoots: [dir],
  };
  const harness = () => 'subscription' as const;
  // One collector across scans: what it remembers must not hide a lapse.
  const cache: CollectorCache = new Map();
  const scan = () => collectSessions(writer, config, { harness, cache, now: () => clock });
  const all = () => store.list({ exempt: 'include' });
  const lease = (claimant = 'foundry') =>
    store.claim({
      claimant,
      ttlMs: 60_000,
      sessions: [{ source: 'claude-code', sessionId: 'driven' }],
    });
  const lapse = () =>
    store.db.claim.update({
      where: { source_sessionId: { source: 'claude-code', sessionId: 'driven' } },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
  try {
    await lease();
    expect(await scan()).toMatchObject({ imported: 0, skipped: 2 });
    expect(await all()).toHaveLength(0);
    // Another writer cannot take a live lease over.
    await expect(lease('other-foundry')).rejects.toThrow('claimed by another writer');
    // Foundry crashes: the lease lapses with the transcripts unchanged, and the next scan (past the
    // lease the collector remembered) keeps both raw.
    await lapse();
    clock += 61_000;
    expect(await scan()).toMatchObject({ imported: 2 });
    const raw = (await all()).map((a) => a.id).sort();
    // Foundry comes back, stores its stitched version and fulfils: the raw captures are kept,
    // superseded (never delivered onward), and the collector leaves the session alone.
    const stitched = await store.capture({
      schemaVersion: 1,
      sourceId: await store.sourceId(),
      source: 'foundry',
      sessionId: 'thread-1',
      title: 'Stitched',
      tags: [],
      goalIds: [],
      runIds: [],
      capturedAt: Date.now(),
      coverage: { reasoning: 'unavailable', completeness: 'partial', omissions: [] },
      entries: [
        { id: 'm1', kind: 'user', text: 'Run by Foundry', timestamp: 1, sourceRef: 'message:m1' },
      ],
    });
    await expect(
      store.fulfil({
        claimant: 'other-foundry',
        source: 'claude-code',
        sessionId: 'driven',
        archiveId: stitched.id,
      }),
    ).rejects.toThrow('claimed by another writer');
    const fulfilled = await store.fulfil({
      claimant: 'foundry',
      source: 'claude-code',
      sessionId: 'driven',
      archiveId: stitched.id,
    });
    expect(fulfilled!.superseded.sort()).toEqual(raw);
    for (const id of raw) expect((await store.head(id))!.supersededBy).toBe(stitched.id);
    expect((await store.head(stitched.id))!.supersededBy).toBeNull();
    expect(await scan()).toMatchObject({ imported: 0 });
    // The session is resumed outside Foundry: the transcript changes after fulfilment and, with no
    // live lease, the change is captured raw (still superseded: its driver's version exists).
    await Bun.sleep(1_100);
    writeFileSync(
      join(dir, 'driven.jsonl'),
      `${row('driven-1', 'Run by Foundry')}\n${row('driven-2', 'Resumed by hand')}`,
    );
    expect(await scan()).toMatchObject({ imported: 1 });
    // Holding again reopens the claim: the session is the driver's until it fulfils again.
    await lease();
    expect(await store.claimState('claude-code', 'driven')).toMatchObject({ state: 'live' });
    // Fulfilling a session nobody claimed, or with an archive this store lacks, is refused.
    expect(
      await store.fulfil({
        claimant: 'foundry',
        source: 'claude-code',
        sessionId: 'other',
        archiveId: stitched.id,
      }),
    ).toBeNull();
    await expect(
      store.fulfil({
        claimant: 'foundry',
        source: 'claude-code',
        sessionId: 'driven',
        archiveId: 'f'.repeat(64),
      }),
    ).rejects.toThrow('Archive unavailable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const claudeSession = (dir: string, id: string, cwd: string, text = 'Work') =>
  writeFileSync(
    join(dir, `${id}.jsonl`),
    JSON.stringify({
      sessionId: id,
      cwd,
      type: 'user',
      uuid: `${id}-1`,
      message: { content: text },
    }),
  );

test('routing over a shared history lands each session where main did, alone or in one scan, by values written out by hand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-peers-'));
  const base = { directory: dir, source: 'claude-code' as const, subdirectories: true };
  const peers: CollectionSource[] = [
    { ...base, projectId: 'inixiative', projectRoots: ['/w'], tags: ['coding'] },
    { ...base, projectId: 'kingdom', projectRoots: ['/w/kingdom'] },
    { ...base, projectId: 'tribe', projectRoots: ['/w/tribe'], subdirectories: false },
    { ...base, projectId: 'unrouted', projectRoots: [], catchAll: true, subdirectories: false },
  ];
  const options = {
    filters: { exclude: defaultExclusions() },
    harness: () => 'subscription' as const,
  };
  try {
    claudeSession(dir, 'k', '/w/kingdom/apps/api');
    claudeSession(dir, 'i', '/w/notes');
    claudeSession(dir, 't', '/w/tribe');
    claudeSession(dir, 'tribe-apps', '/w/tribe/apps');
    claudeSession(dir, 'u', '/elsewhere');
    claudeSession(dir, 'probe', '/tmp/probe');
    claudeSession(dir, 'receipt', '/w/foundry/.foundry/decision-receipts/r1');
    claudeSession(dir, 'held', '/w/kingdom');
    writeFileSync(
      join(dir, 'broken.jsonl'),
      `${JSON.stringify({ sessionId: 'broken', cwd: '/w', type: 'user', uuid: 'b-1', message: {} })}\n{`,
    );
    writeFileSync(join(dir, 'silent.jsonl'), JSON.stringify({ type: 'summary' }));
    const alone = await freshStore('remote');
    const shared = await freshStore();
    for (const store of [alone, shared])
      await store.capture(
        importTranscriptFile(join(dir, 'held.jsonl'), {
          source: 'claude-code',
          sourceId: await store.sourceId(),
          projectId: 'other',
        }),
      );
    // Ten transcripts. Written out from the routing rules, not from either function's output.
    const counts = (n: Partial<CollectResult>): CollectResult => ({
      imported: 0,
      unchanged: 0,
      skipped: 0,
      held: 0,
      dropped: 0,
      failed: 0,
      refused: [],
      heldBy: [],
      ...n,
    });
    const expected = [
      // i and tribe-apps (tribe's root is exact, so /w/tribe/apps is /w's); broken refused.
      counts({
        imported: 2,
        skipped: 7,
        failed: 1,
        refused: [
          {
            file: join(dir, 'broken.jsonl'),
            reason: expect.stringContaining('Invalid transcript'),
          },
        ],
      }),
      // k below its root; held stays with the project that holds it.
      counts({
        imported: 1,
        skipped: 8,
        held: 1,
        heldBy: [{ file: join(dir, 'held.jsonl'), projectId: 'other' }],
      }),
      counts({ imported: 1, skipped: 9 }),
      // u; the /tmp probe, the excluded receipt and the file with no cwd go to nobody.
      counts({ imported: 1, skipped: 9 }),
    ];
    const each: CollectResult[] = [];
    for (const collector of peers)
      each.push(await collectSessions(alone, collector, { ...options, peers }));
    expect(each).toEqual(expected);
    expect(await collectSessionsForPeers(shared, peers, options)).toEqual(expected);
    const projects = [
      'held:other',
      'i:inixiative',
      'k:kingdom',
      't:tribe',
      'tribe-apps:inixiative',
      'u:unrouted',
    ];
    for (const store of [alone, shared]) {
      const listed = await store.list({ exempt: 'include' });
      expect(listed.map((a) => `${a.sessionId}:${a.projectId}`).sort()).toEqual(projects);
      for (const archive of listed)
        expect(archive.tags.includes('coding')).toBe(archive.projectId === 'inixiative');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one scan reads each transcript once for every collector, and an unchanged scan reads and asks nothing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-one-walk-')));
  const base = { directory: dir, source: 'claude-code' as const };
  const peers: CollectionSource[] = [
    { ...base, projectId: 'a', projectRoots: ['/w/a'] },
    { ...base, projectId: 'b', projectRoots: ['/w/b'] },
    { ...base, projectId: 'c', projectRoots: ['/w/c'] },
  ];
  const store = await freshStore();
  const calls = { head: 0, capture: 0 };
  const writer = {
    sourceId: () => store.sourceId(),
    head: (id: string) => {
      calls.head++;
      return store.head(id);
    },
    capture: (snapshot: unknown) => {
      calls.capture++;
      return store.capture(snapshot);
    },
    claimState: (source: ClaimSource, sessionId: string, modifiedAt?: number) =>
      store.claimState(source, sessionId, modifiedAt),
  };
  const cache: CollectorCache = new Map();
  const options = { cache, harness: () => 'subscription' as const };
  const opens = spyOn(fs, 'openSync');
  const reads = () => {
    const counts = new Map<string, number>();
    for (const [path] of opens.mock.calls)
      if (typeof path === 'string' && path.startsWith(dir))
        counts.set(path, (counts.get(path) ?? 0) + 1);
    opens.mockClear();
    return counts;
  };
  try {
    for (const project of ['a', 'b', 'c']) claudeSession(dir, project, `/w/${project}`);
    claudeSession(dir, 'nobody', '/w/nobody');
    reads();
    const first = await collectSessionsForPeers(writer, peers, options);
    expect(first.map((r) => [r.imported, r.skipped])).toEqual([
      [1, 3],
      [1, 3],
      [1, 3],
    ]);
    // Each routed transcript: its head once, then its import; one no collector takes: its head.
    expect(Object.fromEntries(reads())).toEqual({
      [join(dir, 'a.jsonl')]: 2,
      [join(dir, 'b.jsonl')]: 2,
      [join(dir, 'c.jsonl')]: 2,
      [join(dir, 'nobody.jsonl')]: 1,
    });
    calls.head = calls.capture = 0;
    const second = await collectSessionsForPeers(writer, peers, options);
    expect(second.map((r) => [r.unchanged, r.skipped])).toEqual([
      [1, 3],
      [1, 3],
      [1, 3],
    ]);
    expect(reads().size).toBe(0);
    expect(calls).toEqual({ head: 0, capture: 0 });
  } finally {
    opens.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worktrees are listed again only when the repository’s worktrees change, so a new one joins on the next scan', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-worktree-cache-')));
  const repo = join(dir, 'foundry');
  const history = join(dir, 'history');
  const git = (...args: string[]) =>
    expect(Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'ignore' }).success).toBe(true);
  // What the cache keys on: `worktree add`, `remove` and `prune` each change it.
  const worktreesDirectory = () => {
    try {
      const stat = fs.lstatSync(join(repo, '.git', 'worktrees'));
      return `${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
      return 'none';
    }
  };
  const store = await freshStore();
  const spawns = spyOn(Bun, 'spawnSync');
  const gitCalls = (command: string) => {
    const count = spawns.mock.calls.filter(([argv]) => {
      const args = Array.isArray(argv) ? argv : [];
      return args[0] === 'git' && args.includes(command);
    }).length;
    return count;
  };
  let clock = Date.now();
  const config: CollectionSource = {
    directory: history,
    source: 'claude-code',
    projectId: 'foundry',
    projectRoots: [repo],
    worktrees: true,
  };
  const scan = async () => {
    spawns.mockClear();
    const result = await collectSessions(store, config, {
      harness: () => 'subscription',
      now: () => clock,
    });
    return { ...result, listed: gitCalls('worktree'), resolved: gitCalls('rev-parse') };
  };
  try {
    mkdirSync(repo);
    mkdirSync(history);
    git('init', '-q');
    git('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'i');
    claudeSession(history, 'main', repo);
    expect(await scan()).toMatchObject({ imported: 1, listed: 1, resolved: 1 });
    // Nothing changed: no git at all.
    expect(await scan()).toMatchObject({ unchanged: 1, listed: 0, resolved: 0 });
    // A worktree outside the root (the first, so `worktrees/` is created), then its session.
    let state = worktreesDirectory();
    git('worktree', 'add', '-q', join(dir, 'feature'));
    expect(worktreesDirectory()).not.toBe(state);
    claudeSession(history, 'feature', join(dir, 'feature'));
    expect(await scan()).toMatchObject({ imported: 1, unchanged: 1, listed: 1, resolved: 0 });
    // A second worktree changes the directory that now exists.
    state = worktreesDirectory();
    git('worktree', 'add', '-q', join(dir, 'second'));
    expect(worktreesDirectory()).not.toBe(state);
    claudeSession(history, 'second', join(dir, 'second'));
    expect(await scan()).toMatchObject({ imported: 1, listed: 1 });
    expect(await scan()).toMatchObject({ listed: 0 });
    // Removing one, and pruning one whose directory was deleted, each change it too.
    state = worktreesDirectory();
    git('worktree', 'remove', join(dir, 'second'));
    expect(worktreesDirectory()).not.toBe(state);
    expect(await scan()).toMatchObject({ listed: 1 });
    git('worktree', 'add', '-q', join(dir, 'gone'));
    expect(await scan()).toMatchObject({ listed: 1 });
    rmSync(join(dir, 'gone'), { recursive: true, force: true });
    state = worktreesDirectory();
    git('worktree', 'prune');
    expect(worktreesDirectory()).not.toBe(state);
    expect(await scan()).toMatchObject({ listed: 1 });
    // `worktree move` leaves the directory as it was: ten minutes on, the list is read again.
    expect(await scan()).toMatchObject({ listed: 0 });
    clock += 10 * 60_000;
    expect(await scan()).toMatchObject({ listed: 1, resolved: 1 });
    expect(new Set((await store.list({ exempt: 'include' })).map((a) => a.projectId))).toEqual(
      new Set(['foundry']),
    );
    expect(await store.list({ exempt: 'include' })).toHaveLength(3);
  } finally {
    spawns.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a watching collector prints a scan only when it says something new', () => {
  const scan = (counts: Partial<CollectResult> = {}): CollectResult => ({
    imported: 0,
    unchanged: 5,
    skipped: 40,
    held: 2,
    dropped: 0,
    failed: 1,
    refused: [],
    heldBy: [],
    ...counts,
  });
  expect(scanIsWorthPrinting(scan())).toBe(true);
  // Cached outcomes repeat every scan: the same counts print once.
  expect(scanIsWorthPrinting(scan(), scan())).toBe(false);
  expect(scanIsWorthPrinting(scan({ unchanged: 6, skipped: 39 }), scan())).toBe(false);
  expect(scanIsWorthPrinting(scan({ imported: 1 }), scan({ imported: 1 }))).toBe(true);
  expect(scanIsWorthPrinting(scan({ held: 3 }), scan())).toBe(true);
  expect(scanIsWorthPrinting(scan({ failed: 0 }), scan())).toBe(true);
  expect(scanIsWorthPrinting(scan({ refused: [{ file: 'f', reason: 'r' }] }), scan())).toBe(true);
});

test('two histories share one cache, and a history that cannot be read stops only itself', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-groups-')));
  const claude = join(dir, 'projects');
  const codex = join(dir, 'sessions');
  mkdirSync(claude);
  mkdirSync(codex);
  claudeSession(claude, 'k', '/w/kingdom');
  writeFileSync(
    join(codex, 'c.jsonl'),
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
  const store = await freshStore();
  let captures = 0;
  const writer = {
    sourceId: () => store.sourceId(),
    head: (id: string) => store.head(id),
    capture: (snapshot: unknown) => {
      captures++;
      return store.capture(snapshot);
    },
    claimState: (source: ClaimSource, sessionId: string, modifiedAt?: number) =>
      store.claimState(source, sessionId, modifiedAt),
  };
  const kingdom = (source: CollectionSource['source'], directory: string): CollectionSource => ({
    directory,
    source,
    projectId: 'kingdom',
    projectRoots: ['/w/kingdom'],
  });
  const group = (name: string, peer: CollectionSource): CollectionGroup => ({
    names: [name],
    peers: [peer],
    filters: {},
    projects: [peer],
  });
  const groups = [
    group('muse.kingdom', kingdom('muse', join(dir, 'missing'))),
    group('claude-code.kingdom', kingdom('claude-code', claude)),
    group('codex.kingdom', kingdom('codex', codex)),
  ];
  const cache: CollectorCache = new Map();
  const options = { cache, harness: () => 'subscription' as const };
  try {
    const first = await collectSessionsForGroups(groups, () => writer, options);
    expect(first.failures).toEqual([
      { names: ['muse.kingdom'], error: expect.stringContaining('no such file or directory') },
    ]);
    expect([...first.results].map(([name, r]) => [name, r.imported])).toEqual([
      ['claude-code.kingdom', 1],
      ['codex.kingdom', 1],
    ]);
    expect(cache.size).toBe(2);
    captures = 0;
    const second = await collectSessionsForGroups(groups, () => writer, options);
    expect([...second.results].map(([name, r]) => [name, r.unchanged])).toEqual([
      ['claude-code.kingdom', 1],
      ['codex.kingdom', 1],
    ]);
    expect(captures).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectors reordered, and one added, between scans over one cache route as a fresh scan does', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-reorder-')));
  const base = { directory: dir, source: 'claude-code' as const };
  const a: CollectionSource = { ...base, projectId: 'a', projectRoots: ['/w/a'] };
  const b: CollectionSource = { ...base, projectId: 'b', projectRoots: ['/w/b'] };
  const c: CollectionSource = { ...base, projectId: 'c', projectRoots: ['/w/c'] };
  const unrouted: CollectionSource = {
    ...base,
    projectId: 'unrouted',
    projectRoots: [],
    catchAll: true,
  };
  for (const project of ['a', 'b', 'c']) claudeSession(dir, project, `/w/${project}`);
  const store = await freshStore();
  const cache: CollectorCache = new Map();
  const options = { cache, harness: () => 'subscription' as const };
  const counted = (results: CollectResult[]) =>
    results.map((r) => [r.imported, r.unchanged, r.skipped]);
  try {
    expect(counted(await collectSessionsForPeers(store, [a, b, unrouted], options))).toEqual([
      [1, 0, 2],
      [1, 0, 2],
      [1, 0, 2],
    ]);
    // c is declared, in front of a: c's session moves from the catch-all to c.
    const peers = [b, c, a, unrouted];
    expect(counted(await collectSessionsForPeers(store, peers, options))).toEqual([
      [0, 1, 2],
      [1, 0, 2],
      [0, 1, 2],
      [0, 0, 3],
    ]);
    // From the cache, each file is counted for the peer a fresh routing gives it.
    const cached = await collectSessionsForPeers(store, peers, options);
    const fresh = await collectSessionsForPeers(store, peers, {
      harness: () => 'subscription' as const,
    });
    expect(counted(cached)).toEqual(counted(fresh));
    expect(counted(cached)).toEqual([
      [0, 1, 2],
      [0, 1, 2],
      [0, 1, 2],
      [0, 0, 3],
    ]);
    expect((await store.list({ exempt: 'include' })).map((x) => x.projectId).sort()).toEqual([
      'a',
      'b',
      'c',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a moved worktree, and one whose gitdir is written after it was listed, are listed again', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-worktree-move-')));
  const repo = join(dir, 'foundry');
  const history = join(dir, 'history');
  const git = (...args: string[]) =>
    expect(Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'ignore' }).success).toBe(true);
  const store = await freshStore();
  const spawns = spyOn(Bun, 'spawnSync');
  const config: CollectionSource = {
    directory: history,
    source: 'claude-code',
    projectId: 'foundry',
    projectRoots: [repo],
    worktrees: true,
  };
  const scan = async () => {
    spawns.mockClear();
    const result = await collectSessions(store, config, { harness: () => 'subscription' });
    const listed = spawns.mock.calls.filter(([argv]) => {
      const args = Array.isArray(argv) ? argv : [];
      return args[0] === 'git' && args.includes('worktree');
    }).length;
    return { ...result, listed };
  };
  try {
    mkdirSync(repo);
    mkdirSync(history);
    git('init', '-q');
    git('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'i');
    git('worktree', 'add', '-q', join(dir, 'feature'));
    claudeSession(history, 'main', repo);
    expect(await scan()).toMatchObject({ imported: 1, listed: 1 });
    expect(await scan()).toMatchObject({ listed: 0 });
    // A move rewrites only the entry's gitdir.
    git('worktree', 'move', join(dir, 'feature'), join(dir, 'moved'));
    claudeSession(history, 'moved', join(dir, 'moved'));
    expect(await scan()).toMatchObject({ imported: 1, listed: 1 });
    // git makes the entry before its gitdir: a listing between the two misses the worktree.
    git('worktree', 'add', '-q', join(dir, 'late'));
    const gitdir = join(repo, '.git', 'worktrees', 'late', 'gitdir');
    const recorded = fs.readFileSync(gitdir, 'utf8');
    rmSync(gitdir);
    expect(await scan()).toMatchObject({ listed: 1 });
    expect(await scan()).toMatchObject({ listed: 0 });
    writeFileSync(gitdir, recorded);
    claudeSession(history, 'late', join(dir, 'late'));
    expect(await scan()).toMatchObject({ imported: 1, listed: 1 });
    expect(
      (await store.list({ exempt: 'include' })).map((x) => `${x.sessionId}:${x.projectId}`).sort(),
    ).toEqual(['late:foundry', 'main:foundry', 'moved:foundry']);
  } finally {
    spawns.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a history walk skips an entry removed on its way to it; a history that is not there still fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'archive-walk-'));
  mkdirSync(join(directory, 'kept'));
  writeFileSync(join(directory, 'kept', 'a.jsonl'), '');
  const read = fs.readdirSync;
  const listed = spyOn(fs, 'readdirSync').mockImplementation(((path: string) => {
    const names = read(path) as string[];
    return path === directory ? [...names, 'removed', 'removed.jsonl'] : names;
  }) as typeof fs.readdirSync);
  try {
    expect(transcriptFiles(directory)).toEqual([join(directory, 'kept', 'a.jsonl')]);
    expect(listed).toHaveBeenCalledWith(directory);
  } finally {
    listed.mockRestore();
  }
  expect(() => transcriptFiles(join(directory, 'missing'))).toThrow('ENOENT');
  rmSync(directory, { recursive: true });
});
