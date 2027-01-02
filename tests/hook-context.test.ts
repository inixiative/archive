import { expect, test } from 'bun:test';
import { importTranscript } from '../src/import';
import { partSnapshot } from '../src/parts';

test('imports Claude Code Chorus hook_additional_context rows as :hook events and ignores SessionStart/gloss noise', () => {
  const sourceId = Bun.randomUUIDv7();
  const lines = [
    JSON.stringify({
      type: 'attachment',
      uuid: 'u-start',
      sessionId: 'sess-hook',
      timestamp: '2027-01-01T10:00:00.000Z',
      attachment: {
        type: 'hook_additional_context',
        hookEvent: 'SessionStart',
        hookName: 'SessionStart',
        content: ['You are in learning mode...'],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      sessionId: 'sess-hook',
      timestamp: '2027-01-01T10:00:01.000Z',
      message: { role: 'user', content: 'Add a new database migration' },
    }),
    JSON.stringify({
      type: 'attachment',
      uuid: 'u-chorus-1',
      parentUuid: 'u-1',
      sessionId: 'sess-hook',
      timestamp: '2027-01-01T10:00:02.000Z',
      attachment: {
        type: 'hook_additional_context',
        hookEvent: 'UserPromptSubmit',
        hookName: 'UserPromptSubmit',
        content: [
          '[Chorus Wardens]\n- [database-client]: Look over here: scoped db (docs/db.md) — always use scoped client',
        ],
      },
    }),
    JSON.stringify({
      type: 'attachment',
      uuid: 'u-gloss',
      parentUuid: 'u-1',
      sessionId: 'sess-hook',
      timestamp: '2027-01-01T10:00:03.000Z',
      attachment: {
        type: 'hook_additional_context',
        hookEvent: 'PostToolUse',
        hookName: 'PostToolUse:Read',
        toolUseID: 'toolu_1',
        content: ['gloss for packages/db/src/client.ts: margin commentary'],
      },
    }),
    JSON.stringify({
      type: 'attachment',
      uuid: 'u-guard-1',
      parentUuid: 'u-1',
      sessionId: 'sess-hook',
      timestamp: '2027-01-01T10:00:04.000Z',
      attachment: {
        type: 'hook_additional_context',
        hookEvent: 'PostToolUse',
        hookName: 'PostToolUse:Edit',
        toolUseID: 'toolu_2',
        content: ['[Chorus Guard]\n- [database-client] (src/query.ts): Avoid raw SQL queries'],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      sessionId: 'sess-hook',
      timestamp: '2027-01-01T10:00:05.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Using scoped db client.' }] },
    }),
  ].join('\n');

  const snapshot = importTranscript(lines, { source: 'claude-code', sourceId });
  const hooks = snapshot.entries.filter((e) => e.id.endsWith(':hook'));
  expect(hooks).toHaveLength(2);
  expect(hooks[0]).toMatchObject({ id: 'u-chorus-1:hook', kind: 'event' });
  expect(JSON.parse(hooks[0]?.text ?? '{}')).toEqual({
    hookEvent: 'UserPromptSubmit',
    hookName: 'UserPromptSubmit',
    content: [
      '[Chorus Wardens]\n- [database-client]: Look over here: scoped db (docs/db.md) — always use scoped client',
    ],
  });
  expect(hooks[1]).toMatchObject({ id: 'u-guard-1:hook', kind: 'event' });
  expect(JSON.parse(hooks[1]?.text ?? '{}')).toMatchObject({
    hookEvent: 'PostToolUse',
    toolUseID: 'toolu_2',
  });

  // Ensure :hook entries survive part publishing without stealing the part title.
  const part = partSnapshot(
    snapshot,
    {
      firstEntryId: hooks[0]?.id ?? '',
      lastEntryId: snapshot.entries.at(-1)?.id ?? '',
      entryIds: [hooks[0]?.id ?? '', snapshot.entries.at(-1)?.id ?? ''],
      projects: new Set(),
    },
    [],
  );
  expect(part.entries.some((e) => e.id === 'u-chorus-1:hook')).toBe(true);
  expect(part.title).toBe('Session part');
});
