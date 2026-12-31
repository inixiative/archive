import { expect, test } from 'bun:test';
import {
  type ArchiveEntry,
  archiveKey,
  archiveLineageSchema,
  archiveSnapshotSchema,
} from '../src/index';
import { partSessionId, partSnapshot } from '../src/parts';
import { freshStore } from './db';

const sourceId = '1ae3ac76-faa8-4498-8072-425ab35f453c';
const session = (sessionId: string, entries: Pick<ArchiveEntry, 'kind' | 'text'>[], extra = {}) =>
  archiveSnapshotSchema.parse({
    schemaVersion: 1,
    sourceId,
    source: 'claude-code',
    sessionId,
    title: 'Investor advice, then template work',
    projectId: 'template',
    tags: ['project:template', 'project:warehouse', 'atlas:x'],
    references: [{ integration: 'github', ref: 'inixiative/template' }],
    capturedAt: 1,
    coverage: { reasoning: 'unavailable', completeness: 'recorded', omissions: [] },
    entries: entries.map((entry, i) => ({
      ...entry,
      id: `e${i}`,
      timestamp: i,
      sourceRef: `l${i}`,
    })),
    ...extra,
  });
const sample = () =>
  session('s1', [
    { kind: 'user', text: 'My advisor says raise now' },
    { kind: 'assistant', text: 'Noted' },
    { kind: 'user', text: 'Port the error envelope; Dana deleted my work' },
    { kind: 'assistant', text: 'Sorry Dana deleted your work. Ported.' },
    { kind: 'user', text: 'thanks' },
  ]);

test('a part publishes its kept entries with every redaction applied, its own title, and only its organizations’ projects', () => {
  const part = partSnapshot(
    sample(),
    {
      firstEntryId: 'e2',
      lastEntryId: 'e4',
      entryIds: ['e2', 'e3'],
      projects: new Set(['template']),
    },
    [
      { entryId: 'e2', text: 'Dana deleted my work', reason: 'coworker' },
      { entryId: 'e3', text: 'Dana deleted your work', reason: 'coworker' },
    ],
  );
  expect(part.sessionId).toBe('s1#part-e2');
  expect(part.entries.map((e) => [e.id, e.text])).toEqual([
    ['e2', 'Port the error envelope; [redacted: coworker]'],
    ['e3', 'Sorry [redacted: coworker]. Ported.'],
  ]);
  expect(part.title).toBe('Port the error envelope; [redacted: coworker]');
  expect(part.tags).toEqual(['project:template']);
  expect(part.references).toBeUndefined();
  expect(part.projectId).toBe('template');
  expect(part.lineage).toEqual({
    kind: 'part',
    parentSessionId: 's1',
    rootSessionId: 's1',
    firstEntryId: 'e2',
    lastEntryId: 'e4',
  });
  expect(part.coverage.omissions.at(-1)).toBe(
    'A part of its session: 2 of 3 entries in its range; 1 pruned; 2 redacted; tool activity is never kept',
  );
  // Echoes of a redacted span in other kept entries go too.
  const echoed = partSnapshot(
    sample(),
    { firstEntryId: 'e2', lastEntryId: 'e3', entryIds: ['e2', 'e3'], projects: new Set() },
    [{ entryId: 'e2', text: 'Dana', reason: 'coworker' }],
  );
  expect(echoed.entries.map((e) => e.text).join(' ')).not.toContain('Dana');
  expect(echoed.projectId).toBeUndefined();
  expect(partSessionId('x'.repeat(250), 'e1').length).toBeLessThanOrEqual(256);
});

test('parts are local rows: out of listings, suggestions and retention; superseded and deleted with their session; a re-plan retires what it drops', async () => {
  const store = await freshStore();
  const { id } = await store.capture(sample());
  const build = (first: string, last: string, ids: string[]) =>
    partSnapshot(
      sample(),
      { firstEntryId: first, lastEntryId: last, entryIds: ids, projects: new Set(['template']) },
      [],
    );
  const applied = await store.applyParts(id, [
    { snapshot: build('e2', 'e3', ['e2', 'e3']), organizations: ['inixiative'] },
    { snapshot: build('e4', 'e4', ['e4']), organizations: ['inixiative', 'westwind'] },
  ]);
  expect(applied.kept).toHaveLength(2);
  expect((await store.list({ exempt: 'include' })).map((a) => a.id)).toEqual([id]);
  const parts = await store.list({ exempt: 'include', parts: 'only' });
  expect(parts.map((p) => [p.sessionId, p.partOf, p.routedTo]).sort()).toEqual([
    ['s1#part-e2', id, ['inixiative']],
    ['s1#part-e4', id, ['inixiative', 'westwind']],
  ]);
  const queue = await store.suggestionQueue({ key: 'k', limit: 10 });
  expect(queue?.items.map((i) => i.archiveId)).toEqual([id]);
  // A part a destination holds stays, routed nowhere, until sync deletes it there.
  const held = applied.kept[1]!;
  await store.delivered(held, 'dest', 'digest');
  const replanned = await store.applyParts(id, [
    { snapshot: build('e2', 'e3', ['e2', 'e3']), organizations: ['inixiative'] },
  ]);
  expect(replanned).toEqual({ kept: [applied.kept[0]!], retired: [held] });
  expect((await store.listing(held))?.routedTo).toEqual([]);
  await store.forgetDelivery(held, 'dest');
  expect(await store.listing(held)).toBeUndefined();
  // Superseded with its session.
  await store.db.archive.update({ where: { id }, data: { supersededBy: 'driver' } });
  await store.applyParts(id, [
    { snapshot: build('e2', 'e3', ['e2', 'e3']), organizations: ['inixiative'] },
  ]);
  expect((await store.head(applied.kept[0]!))?.supersededBy).toBe('driver');
  // Retention passes parts over; deleting the session takes its parts.
  await store.updateSettings({ retentionDays: 1 });
  expect(await store.prune(10 * 86_400_000)).toEqual([id]);
  expect(await store.list({ exempt: 'include', parts: 'include' })).toEqual([]);
});

test('a re-add the writer means (restore) lifts a destination’s tombstone; without it the tombstone holds', async () => {
  const destination = await freshStore('remote');
  const part = partSnapshot(
    sample(),
    { firstEntryId: 'e0', lastEntryId: 'e1', entryIds: ['e0', 'e1'], projects: new Set() },
    [],
  );
  const first = await destination.capture(part, { previousDigest: null });
  expect(first.changed).toBe(true);
  await destination.delete(archiveKey(part));
  expect((await destination.capture(part, { previousDigest: null })).revision).toBe(0);
  expect(await destination.read(archiveKey(part))).toBeUndefined();
  const restored = await destination.capture(part, { previousDigest: null, restore: true });
  expect(restored.changed).toBe(true);
  expect((await destination.read(archiveKey(part)))?.snapshot.sessionId).toBe('s1#part-e0');
});

test('L4: overlapping redactions are one span over the original text; nothing between them survives', () => {
  const s = session('overlap', [
    { kind: 'user', text: 'I am interviewing at another company; Dana is useless. Ship it.' },
  ]);
  const part = partSnapshot(
    s,
    { firstEntryId: 'e0', lastEntryId: 'e0', entryIds: ['e0'], projects: new Set() },
    [
      { entryId: 'e0', text: 'interviewing at another company', reason: 'career' },
      { entryId: 'e0', text: 'company; Dana is useless', reason: 'coworker' },
    ],
  );
  expect(part.entries[0]!.text).toBe('I am [redacted: career, coworker]. Ship it.');
});

test('S6: a part carries only its organizations’ project tags and no whole-session metadata', () => {
  const part = partSnapshot(
    {
      ...sample(),
      goalIds: ['g1'],
      runIds: ['r1'],
      tags: ['project:template', 'project:kingdom', 'atlas:oracle:internals', 'secret-plan'],
    },
    { firstEntryId: 'e2', lastEntryId: 'e2', entryIds: ['e2'], projects: new Set(['template']) },
    [],
  );
  expect(part.tags).toEqual(['project:template']);
  expect(part.goalIds).toEqual([]);
  expect(part.runIds).toEqual([]);
});

test('(3) echoes are redacted: case and whitespace variants, shared runs of four words, and a roster name’s clause', () => {
  const s = session('echo', [
    { kind: 'user', text: 'ugh, dana deleted a bunch of my work again. Ship the fix.' },
    {
      kind: 'assistant',
      text: 'Sorry Dana deleted a bunch of your work; restored it. Ship the fix.',
    },
    { kind: 'assistant', text: 'UGH,  DANA deleted a bunch of my\nwork again' },
    { kind: 'assistant', text: 'Priya reviewed the PR.' },
  ]);
  const part = partSnapshot(
    s,
    {
      firstEntryId: 'e0',
      lastEntryId: 'e3',
      entryIds: ['e0', 'e1', 'e2', 'e3'],
      projects: new Set(),
      roster: ['Dana', 'Priya'],
    },
    [{ entryId: 'e0', text: 'dana deleted a bunch of my work again', reason: 'coworker' }],
  );
  const texts = part.entries.map((e) => e.text);
  for (const text of texts.slice(0, 3)) expect(text.toLowerCase()).not.toContain('dana');
  expect(texts[0]).toContain('Ship the fix.');
  expect(texts[1]).toContain('Ship the fix.');
  // A roster name the redactions never touched stays.
  expect(texts[3]).toBe('Priya reviewed the PR.');
});

test('P2: the roster clause fires only for coworker redactions, and matches the name in any case', () => {
  const s = session('grant', [
    { kind: 'user', text: 'I applied for a grant at westwind' },
    {
      kind: 'assistant',
      text: 'Issue the Signet grant to the Foundry. Revoke the grant on deletion.',
    },
    { kind: 'assistant', text: 'Grant broke the build again; fixed it.' },
  ]);
  const part = partSnapshot(
    s,
    {
      firstEntryId: 'e0',
      lastEntryId: 'e2',
      entryIds: ['e0', 'e1', 'e2'],
      projects: new Set(),
      roster: ['Grant'],
    },
    [{ entryId: 'e0', text: 'I applied for a grant at westwind', reason: 'career' }],
  );
  expect(part.entries[1]!.text).toBe(
    'Issue the Signet grant to the Foundry. Revoke the grant on deletion.',
  );
  expect(part.entries[2]!.text).toBe('Grant broke the build again; fixed it.');
  const coworker = partSnapshot(
    s,
    {
      firstEntryId: 'e0',
      lastEntryId: 'e2',
      entryIds: ['e0', 'e1', 'e2'],
      projects: new Set(),
      roster: ['Grant'],
    },
    [{ entryId: 'e2', text: 'Grant broke the build again', reason: 'coworker' }],
  );
  // A coworker redaction takes every clause naming them, in any case: work text that shares the
  // name is narrowed too, which errs toward personal.
  expect(coworker.entries[1]!.text.toLowerCase()).not.toContain('grant');
  expect(coworker.entries[2]!.text).not.toContain('Grant');
});

test('partSnapshot preserves parentKind across Claude, Codex, and Antigravity subagents vs forks and multi-part roots', async () => {
  const cut = (source: ReturnType<typeof session>, firstEntryId = 'e0', lastEntryId = 'e1') =>
    partSnapshot(
      source,
      {
        firstEntryId,
        lastEntryId,
        entryIds: [firstEntryId, lastEntryId],
        projects: new Set(['template']),
      },
      [],
    );
  const twoEntries: Pick<ArchiveEntry, 'kind' | 'text'>[] = [
    { kind: 'event', text: 'Run task' },
    { kind: 'assistant', text: 'Done' },
  ];

  // Claude Code subagent with agentType keeps both parentKind and agentType (without unredacted description/agentName).
  const claudeSubagentWithType = cut(
    session('root-c/agent-a1', twoEntries, {
      source: 'claude-code',
      lineage: {
        kind: 'subagent',
        parentSessionId: 'root-c',
        rootSessionId: 'root-c',
        agentType: 'Explore',
        agentName: 'scout',
        description: 'private task summary',
        toolUseId: 'toolu_1',
        depth: 1,
      },
    }),
  );
  expect(claudeSubagentWithType.lineage).toEqual({
    kind: 'part',
    parentKind: 'subagent',
    parentSessionId: 'root-c/agent-a1',
    rootSessionId: 'root-c',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
    agentType: 'Explore',
    toolUseId: 'toolu_1',
  });

  // Claude Code fork in subagents/agent-* keeps parentKind: 'fork' even though parentSessionId contains /agent-.
  const claudeFork = cut(
    session('root-c/agent-f1', twoEntries, {
      source: 'claude-code',
      lineage: {
        kind: 'fork',
        parentSessionId: 'root-c',
        rootSessionId: 'root-c',
      },
    }),
  );
  expect(claudeFork.lineage).toEqual({
    kind: 'part',
    parentKind: 'fork',
    parentSessionId: 'root-c/agent-f1',
    rootSessionId: 'root-c',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
  });

  // Codex subagent without agent_role/agentType is distinguishable from a Codex fork by parentKind.
  const codexSubagent = cut(
    session('01950000-0000-7000-8000-000000000002', twoEntries, {
      source: 'codex',
      lineage: {
        kind: 'subagent',
        parentSessionId: '01950000-0000-7000-8000-000000000001',
      },
    }),
  );
  const codexFork = cut(
    session('01950000-0000-7000-8000-000000000003', twoEntries, {
      source: 'codex',
      lineage: {
        kind: 'fork',
        parentSessionId: '01950000-0000-7000-8000-000000000001',
      },
    }),
  );
  expect(codexSubagent.lineage).toEqual({
    kind: 'part',
    parentKind: 'subagent',
    parentSessionId: '01950000-0000-7000-8000-000000000002',
    rootSessionId: '01950000-0000-7000-8000-000000000001',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
  });
  expect(codexFork.lineage).toEqual({
    kind: 'part',
    parentKind: 'fork',
    parentSessionId: '01950000-0000-7000-8000-000000000003',
    rootSessionId: '01950000-0000-7000-8000-000000000001',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
  });

  // Antigravity subagent (nested with rootSessionId, and direct child without rootSessionId) has no agentType.
  const antigravityNested = cut(
    session('22222222-2222-4222-8222-222222222222', twoEntries, {
      source: 'antigravity',
      lineage: {
        kind: 'subagent',
        parentSessionId: '11111111-1111-4111-8111-111111111111',
        parentEntryId: 'spawn-22222222-2222-4222-8222-222222222222',
        rootSessionId: '00000000-0000-4000-8000-000000000000',
      },
    }),
  );
  const antigravityDirect = cut(
    session('33333333-3333-4333-8333-333333333333', twoEntries, {
      source: 'antigravity',
      lineage: {
        kind: 'subagent',
        parentSessionId: '00000000-0000-4000-8000-000000000000',
        parentEntryId: 'spawn-33333333-3333-4333-8333-333333333333',
      },
    }),
  );
  expect(antigravityNested.lineage).toEqual({
    kind: 'part',
    parentKind: 'subagent',
    parentSessionId: '22222222-2222-4222-8222-222222222222',
    rootSessionId: '00000000-0000-4000-8000-000000000000',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
  });
  expect(antigravityDirect.lineage).toEqual({
    kind: 'part',
    parentKind: 'subagent',
    parentSessionId: '33333333-3333-4333-8333-333333333333',
    rootSessionId: '00000000-0000-4000-8000-000000000000',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
  });

  // Multi-part root sessions omit parentKind on every part.
  const root = session('root-multi', [
    { kind: 'user', text: 'First task' },
    { kind: 'assistant', text: 'Done 1' },
    { kind: 'user', text: 'Second task' },
    { kind: 'assistant', text: 'Done 2' },
  ]);
  const rootPart1 = cut(root, 'e0', 'e1');
  const rootPart2 = cut(root, 'e2', 'e3');
  expect(rootPart1.lineage).toEqual({
    kind: 'part',
    parentSessionId: 'root-multi',
    rootSessionId: 'root-multi',
    firstEntryId: 'e0',
    lastEntryId: 'e1',
  });
  expect(rootPart2.lineage).toEqual({
    kind: 'part',
    parentSessionId: 'root-multi',
    rootSessionId: 'root-multi',
    firstEntryId: 'e2',
    lastEntryId: 'e3',
  });
  expect('parentKind' in (rootPart1.lineage ?? {})).toBe(false);

  // Re-cutting a part carries forward parentKind for subagent parts and omits it for root parts.
  expect(cut(codexSubagent).lineage?.parentKind).toBe('subagent');
  expect(cut(rootPart1).lineage?.parentKind).toBeUndefined();

  // Schema rejects invalid parentKind values.
  expect(
    archiveLineageSchema.safeParse({
      kind: 'part',
      parentKind: 'part',
      parentSessionId: 's1',
    }).success,
  ).toBe(false);
  expect(
    archiveLineageSchema.safeParse({
      kind: 'part',
      parentKind: 'root',
      parentSessionId: 's1',
    }).success,
  ).toBe(false);

  // Store persistence preserves lineage.parentKind in both listings and read snapshots.
  const store = await freshStore();
  const codexSource = session('01950000-0000-7000-8000-000000000002', twoEntries, {
    source: 'codex',
    lineage: {
      kind: 'subagent',
      parentSessionId: '01950000-0000-7000-8000-000000000001',
    },
  });
  const { id } = await store.capture(codexSource);
  const { kept } = await store.applyParts(id, [
    { snapshot: codexSubagent, organizations: ['inixiative'] },
  ]);
  const [listed] = await store.list({ exempt: 'include', parts: 'only' });
  expect(listed?.lineage?.parentKind).toBe('subagent');
  const [partId] = kept;
  expect(partId).toBeDefined();
  const read = partId ? await store.read(partId) : undefined;
  expect(read?.snapshot.lineage?.parentKind).toBe('subagent');
});
