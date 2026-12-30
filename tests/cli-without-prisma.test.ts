import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const load = (module: string) => {
  const { exitCode, stderr } = Bun.spawnSync([
    process.execPath,
    '--preload',
    path('./helpers/no-prisma.ts'),
    '-e',
    `await import(${JSON.stringify(path(module))})`,
  ]);
  return { exitCode, stderr: stderr.toString() };
};

test('the CLI and the delivery client load where no database client was generated', () => {
  expect(load('../src/cli.ts')).toEqual({ exitCode: 0, stderr: '' });
  expect(load('../src/setup.ts')).toEqual({ exitCode: 0, stderr: '' });
  expect(load('../src/client.ts')).toEqual({ exitCode: 0, stderr: '' });
  // The server does need it, which shows the stand-in is in place.
  expect(load('../src/server.ts').stderr).toContain('@prisma/client was imported');
});
