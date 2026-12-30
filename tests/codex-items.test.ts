import { expect, test } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { projectTags, sessionEvidence } from '../src/evidence';
import { importTranscript } from '../src/import';
import { transcriptDigest } from '../src/index';
import { toolCallAccess } from '../src/tags';
import { freshStore } from './db';

const sourceId = '1ae3ac76-faa8-4498-8072-425ab35f453c';
const org = '/work/org';
const projects = ['org', 'template', 'kingdom', 'archive'].map((projectId) => ({
  projectId,
  roots: [projectId === 'org' ? org : `${org}/${projectId}`],
}));

const cell = (id: string, code: string) => ({
  type: 'response_item',
  payload: { type: 'custom_tool_call', name: 'exec', call_id: id, input: code },
});
// The cell's code is loaded, so it spells out no command.
const loaded = cell('cell-1', 'await eval(load("step"))(tools);');
const completed = (item: object) => ({
  type: 'event_msg',
  payload: { type: 'item_completed', thread_id: 'codex-1', turn_id: 't1', item },
});
const command = (id: string, script: string, cwd = org) =>
  completed({
    type: 'CommandExecution',
    id,
    command: ['/bin/zsh', '-lc', script],
    cwd: pathToFileURL(cwd).href,
    status: 'completed',
    aggregated_output: 'OUTPUT',
  });
const change = (id: string, changes: object) =>
  completed({ type: 'FileChange', id, changes, status: 'completed', stdout: '', stderr: '' });
const update = { type: 'update', unified_diff: 'DIFF', move_path: null };

const session = (...rows: object[]) =>
  importTranscript(
    [
      { type: 'session_meta', payload: { id: 'codex-1', cwd: org } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Go' }] },
      },
      ...rows,
    ]
      .map((row) => JSON.stringify(row))
      .join('\n'),
    { source: 'codex', sourceId, projectId: 'org' },
  );
const tags = (...rows: object[]) => projectTags(session(...rows), projects, org).sort();

test('a loaded exec cell tags nothing by itself; the commands it ran tag their sub-repos', () => {
  expect(tags(loaded)).toEqual([]);
  expect(tags(loaded, command('i1', 'git status', `${org}/template`))).toEqual([
    'project:template',
  ]);
  expect(tags(loaded, command('i1', 'cat kingdom/package.json | head'))).toEqual([
    'project:kingdom',
  ]);
  expect(tags(loaded, command('i1', 'cd kingdom && cat "src/a b.ts"'))).toEqual([
    'project:kingdom',
  ]);
  expect(tags(loaded, command('i1', 'git -C archive log -1'))).toEqual(['project:archive']);
  // A variable, an option or a context count is no directory.
  expect(tags(loaded, command('i1', 'cd "$DIR"; cd -; grep -C 3 x'))).toEqual([]);
  // The workspace root itself, and prose inside a command, still tag nothing.
  expect(tags(loaded, command('i1', 'ls'), command('i2', `echo "see ${org}/archive/x"`))).toEqual(
    [],
  );
});

test('file changes tag every sub-repo they touch, as writes, a move at both ends', () => {
  const snapshot = session(
    loaded,
    change('i1', {
      [`${org}/template/a.ts`]: update,
      [`${org}/kingdom/new.ts`]: { type: 'add', content: 'CONTENT' },
    }),
    change('i2', {
      [`${org}/template/b.ts`]: { ...update, move_path: `${org}/archive/b.ts` },
    }),
  );
  expect(projectTags(snapshot, projects, org).sort()).toEqual([
    'project:archive',
    'project:kingdom',
    'project:template',
  ]);
  const { anchors } = sessionEvidence(
    snapshot,
    new Set([snapshot.entries[0]!.id]),
    { projects: projects.map((project) => ({ ...project, repositories: [] })) },
    org,
  );
  expect(anchors[0]?.writes).toEqual({ template: 2, kingdom: 1, archive: 1 });
});

test('one session over two sub-repos gets both tags; output, diffs and other items stay out', () => {
  const snapshot = session(
    loaded,
    command('i1', 'bun test', `${org}/template/my app`),
    command('i2', 'git log -1', `${org}/template`),
    change('i3', { [`${org}/kingdom/a.ts`]: update }),
    completed({ type: 'AgentMessage', id: 'i4', content: [{ type: 'Text', text: 'Hi' }] }),
  );
  expect(projectTags(snapshot, projects, org).sort()).toEqual([
    'project:kingdom',
    'project:template',
  ]);
  const calls = snapshot.entries.filter((entry) => entry.kind === 'tool-call').slice(1);
  expect(calls.map(({ callId, text }) => [callId, JSON.parse(text)])).toEqual([
    [
      'i1',
      {
        name: 'exec_command',
        arguments: { command: ['/bin/zsh', '-lc', 'bun test'], workdir: `${org}/template/my app` },
      },
    ],
    [
      'i2',
      {
        name: 'exec_command',
        arguments: { command: ['/bin/zsh', '-lc', 'git log -1'], workdir: `${org}/template` },
      },
    ],
    [
      'i3',
      {
        name: 'apply_patch',
        arguments: `*** Begin Patch\n*** Update File: ${org}/kingdom/a.ts\n*** End Patch`,
      },
    ],
  ]);
});

test('a shell given its script as an argument list runs that script; other lists stay one command', () => {
  const access = (command: string[]) =>
    toolCallAccess(JSON.stringify({ name: 'shell', arguments: { command } }), org);
  expect(access(['bash', '-lc', 'cd template && touch a.ts']).writes).toEqual([
    `${org}/template/a.ts`,
  ]);
  expect(access(['git', '-c', 'x=y', '-C', 'template', 'commit']).writes).toEqual([
    `${org}/template`,
  ]);
});

test('a session deleted before its items were imported stays deleted; a resumed one comes back', async () => {
  const before = session(loaded);
  const after = session(loaded, command('i1', 'ls template/apps'));
  expect(transcriptDigest(after)).toBe(transcriptDigest(before));
  const store = await freshStore();
  const { id } = await store.capture(before);
  await store.delete(id);
  expect(await store.capture(after)).toMatchObject({ changed: false, revision: 0 });
  const resumed = session(loaded, command('i1', 'ls template/apps'), cell('cell-2', 'more()'));
  expect(await store.capture(resumed)).toMatchObject({ changed: true });
});
