import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySignetProof } from '@inixiative/signet';
import { requestRegistrationSchema } from '@inixiative/signet/contracts';
import { type AgentsConfig, readAgents, writeAgents } from '../src/agents';
import { runCli } from '../src/cli';
import { destinationsFile, readRouting, setOrganization } from '../src/config';
import type { ArchiveLibrary } from '../src/remote';
import {
  formatPairingReview,
  openBrowserUrl,
  selectArchiveLibrary,
  setupArchive,
} from '../src/setup';

interface FakeKingdomOptions {
  ownerName?: string;
  libraries?: ArchiveLibrary[];
}

function fakeKingdom(options: FakeKingdomOptions = {}) {
  const nonces = new Set<string>();
  const state = { polls: 0, collected: 0, actions: [] as string[], requests: [] as unknown[] };
  let inquiryId = Bun.randomUUIDv7();
  const signetId = Bun.randomUUIDv7();
  const integrationId = Bun.randomUUIDv7();
  const defaultLibrary: ArchiveLibrary = {
    integrationId: Bun.randomUUIDv7(),
    resourceId: Bun.randomUUIDv7(),
    name: 'Acme Archive',
  };
  const libraries = options.libraries ?? [defaultLibrary];
  const ownerName = options.ownerName ?? 'Acme Corp';
  const owner = {
    ownerModel: 'Organization',
    userId: null,
    organizationId: Bun.randomUUIDv7(),
    spaceId: null,
  };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (request.headers.get('upgrade') === 'websocket')
        return new Response(null, { status: 426 });
      const action = new URL(request.url).pathname.split('/').pop() ?? '';
      const data = (value: unknown) => Response.json({ data: value });
      if (action === 'nonce') {
        const nonce = randomBytes(32).toString('base64url');
        nonces.add(nonce);
        return data({ nonce, expiresAt: new Date().toISOString() });
      }
      const token = request.headers.get('authorization')?.slice(5);
      const proof = await verifySignetProof({
        proof: request.headers.get('dpop') ?? '',
        url: `http://127.0.0.1:${server.port}/api/v1/access/${action}`,
        method: 'POST',
        now: new Date(),
        token,
      });
      if (!nonces.delete(proof.nonce)) return Response.json({}, { status: 401 });
      state.actions.push(action);
      if (action === 'registerInstallation') return data({ installationId: Bun.randomUUIDv7() });
      if (action === 'requestRegistration') {
        state.requests.push(requestRegistrationSchema.parse(await request.json()).terms);
        state.polls = 0;
        inquiryId = Bun.randomUUIDv7();
        return data({
          reviewCode: 'ABCDEF123456',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          reviewUrl: 'https://kingdom.example/dashboard?reviewSignet=ABCDEF123456',
        });
      }
      if (action === 'installationInquiries') {
        state.polls++;
        const approved = state.polls > 1;
        return data({
          pending: approved
            ? null
            : {
                reviewCode: 'ABCDEF123456',
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
              },
          declinedAt: null,
          inquiries: approved
            ? [
                {
                  id: inquiryId,
                  type: 'registerIntegration',
                  status: 'approved',
                  createdAt: new Date().toISOString(),
                  expiresAt: null,
                  owner,
                  ownerName,
                  integrationId,
                  signetId,
                  deliverBefore: new Date(Date.now() + 86_400_000).toISOString(),
                },
              ]
            : [],
          hostedSignetRequests: [],
        });
      }
      if (action === 'installationSignets') return data({ signets: [], hostedSignets: [] });
      if (action === 'collectSignet') {
        state.collected++;
        return data({
          enrollmentId: Bun.randomUUIDv7(),
          lifecycle: 'ongoing',
          taskId: null,
          accessToken: `kingdom_${'a'.repeat(43)}`,
          renewalCredential: `signet_renew_${'b'.repeat(43)}`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          renewalExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          idleExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          tokenType: 'DPoP',
          signetId,
          owner,
        });
      }
      if (action === 'describe')
        return data({
          signetId,
          name: 'Laptop Archive',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          lifecycle: 'ongoing',
          taskId: null,
          currentRevision: 1,
          remainingRequests: null,
          operations: [
            {
              key: 'sessions.write',
              name: 'Write sessions',
              resources: libraries.map((library) => ({
                id: library.resourceId,
                name: library.name,
                kind: 'archiveLibrary',
                integrationId: library.integrationId,
                provider: 'archive',
              })),
            },
          ],
          holder: {
            integration: { id: integrationId, name: 'Laptop Archive', provider: 'archive' },
            owner: {
              ownerModel: 'Organization',
              name: ownerName,
              organization: { id: owner.organizationId, name: ownerName, slug: 'acme-corp' },
              space: null,
              user: null,
            },
            issuedBy: { id: Bun.randomUUIDv7(), name: 'Ada', email: 'ada@acme.example' },
            webUrl: 'https://kingdom.example',
            manageUrl: `https://kingdom.example/dashboard?integration=${integrationId}`,
          },
        });
      return Response.json({}, { status: 404 });
    },
  });
  return { server, state, url: `http://127.0.0.1:${server.port}`, libraries, defaultLibrary };
}

function makeTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'archive-setup-'));
  chmodSync(root, 0o700);
  const home = join(root, 'home');
  const projectRoot = join(root, 'repo-app');
  const historyRoot = join(root, 'histories');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(historyRoot, { recursive: true });
  return { root, home, projectRoot, historyRoot };
}

test('setupArchive runs end-to-end happy path and is idempotent on re-run', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const claudeDir = join(historyRoot, 'claude');
  const codexDir = join(historyRoot, 'codex');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  const historyDirectory = (source: string) =>
    source === 'claude-code'
      ? claudeDir
      : source === 'codex'
        ? codexDir
        : join(historyRoot, source);

  const kingdomProjectId = Bun.randomUUIDv7();
  const otherKingdomProjectId = Bun.randomUUIDv7();
  const archiveSourceId = Bun.randomUUIDv7();
  let sourceIdCalls = 0;
  let ensureUpCalls = 0;
  const openedUrls: string[] = [];
  const consentPrompts: string[] = [];
  const installedConfigs: AgentsConfig[] = [];

  try {
    const first = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        organization: 'acme',
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId,
      },
      {
        checkDocker: () => true,
        checkClaude: () => true,
        ensureUp: () => {
          ensureUpCalls++;
        },
        sourceId: async () => {
          sourceIdCalls++;
          if (sourceIdCalls === 1) throw new Error('Connection refused');
          return archiveSourceId;
        },
        openUrl: (url) => {
          openedUrls.push(url);
          return true;
        },
        onReview: () => {},
        confirmOwner: async ({ ownerName }) => ownerName === 'Acme Corp',
        confirmCapture: async (prompt) => {
          consentPrompts.push(prompt.message);
          return true;
        },
        historyDirectory,
        installAgents: (config) => {
          installedConfigs.push(config);
          return { platform: 'darwin', dir: root, loaded: [], unchanged: [], removed: [] };
        },
        platform: 'darwin',
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );

    expect(ensureUpCalls).toBe(1);
    expect(first.startedLocalArchive).toBe(true);
    expect(first.sourceId).toBe(archiveSourceId);
    expect(first.organizationId).toBe('acme-corp');
    expect(first.published).toBe(true);
    expect(first.agentsInstalled).toBe(true);
    expect(first.routerEnabled).toBe(true);
    expect(first.collectors).toEqual(['my-app-claude-code', 'my-app-codex']);
    expect(first.warnings).toEqual([]);
    expect(openedUrls).toEqual(['https://kingdom.example/dashboard?reviewSignet=ABCDEF123456']);
    expect(consentPrompts).toEqual([
      `Send my-app sessions from ${projectRoot} to Acme Corp? Personal parts stay on this computer. Past sessions are not sent.`,
    ]);

    const routing = readRouting(destinationsFile(home));
    expect(routing.organizations).toEqual([
      {
        id: 'acme-corp',
        projects: ['my-app'],
        kingdomProjects: { 'my-app': kingdomProjectId },
      },
    ]);
    expect(routing.destinations).toHaveLength(1);
    expect(routing.destinations[0]).toMatchObject({
      kind: 'kingdom',
      organizationId: 'acme-corp',
      url: `${kingdom.url}/`,
      integrationId: kingdom.defaultLibrary.integrationId,
      resourceId: kingdom.defaultLibrary.resourceId,
    });
    expect(routing.publish).toEqual({
      organizationId: 'acme-corp',
      integrationId: kingdom.defaultLibrary.integrationId,
      resourceId: kingdom.defaultLibrary.resourceId,
      projectIds: [kingdomProjectId],
    });

    const agents = readAgents(join(home, 'agents.json'));
    expect(agents).toEqual({
      collectors: [
        {
          name: 'my-app-claude-code',
          source: 'claude-code',
          directory: claudeDir,
          projectId: 'my-app',
          projectRoots: [projectRoot],
          worktrees: true,
        },
        {
          name: 'my-app-codex',
          source: 'codex',
          directory: codexDir,
          projectId: 'my-app',
          projectRoots: [projectRoot],
          worktrees: true,
        },
      ],
      router: {},
    });
    expect(installedConfigs).toHaveLength(1);

    // Pre-seed another linked project and custom router config to confirm re-run preserves both.
    setOrganization(destinationsFile(home), {
      id: 'acme-corp',
      projects: ['my-app', 'other-app'],
      kingdomProjects: { 'my-app': kingdomProjectId, 'other-app': otherKingdomProjectId },
    });
    if (!agents) throw new Error('Expected agents.json to be written');
    writeAgents(join(home, 'agents.json'), {
      ...agents,
      router: { concurrency: 4, limit: 50 },
    });

    // Idempotent re-run when local Archive is already running, with openBrowser: false and non-darwin.
    const second = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        organization: 'acme',
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId,
        openBrowser: false,
        yes: true,
      },
      {
        checkDocker: () => true,
        checkClaude: () => false,
        ensureUp: () => {
          ensureUpCalls++;
        },
        sourceId: async () => archiveSourceId,
        openUrl: (url) => {
          openedUrls.push(url);
          return true;
        },
        onReview: () => {},
        historyDirectory,
        installAgents: (config) => {
          installedConfigs.push(config);
          return { platform: 'darwin', dir: root, loaded: [], unchanged: [], removed: [] };
        },
        platform: 'linux',
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );

    expect(ensureUpCalls).toBe(1);
    expect(second.startedLocalArchive).toBe(false);
    expect(second.agentsInstalled).toBe(false);
    expect(openedUrls).toHaveLength(1);
    expect(installedConfigs).toHaveLength(1);
    expect(second.warnings.some((warning) => warning.includes('Claude CLI'))).toBe(true);

    const routingAfter = readRouting(destinationsFile(home));
    expect(routingAfter.organizations).toEqual([
      {
        id: 'acme-corp',
        projects: ['my-app', 'other-app'],
        kingdomProjects: { 'my-app': kingdomProjectId, 'other-app': otherKingdomProjectId },
      },
    ]);
    expect(routingAfter.destinations).toHaveLength(1);
    expect(routingAfter.publish).toEqual({
      organizationId: 'acme-corp',
      integrationId: kingdom.defaultLibrary.integrationId,
      resourceId: kingdom.defaultLibrary.resourceId,
      projectIds: [kingdomProjectId],
    });

    const agentsAfter = readAgents(join(home, 'agents.json'));
    expect(agentsAfter?.collectors).toHaveLength(2);
    expect(agentsAfter?.router).toEqual({ concurrency: 4, limit: 50 });
  } finally {
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('setupArchive fails fast before pairing when Docker is not running', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot } = makeTempWorkspace();
  let ensureUpCalled = false;
  try {
    await expect(
      setupArchive(
        {
          kingdom: kingdom.url,
          home,
          projectId: 'my-app',
          projectRoot,
          yes: true,
        },
        {
          checkDocker: () => false,
          ensureUp: () => {
            ensureUpCalled = true;
          },
          sourceId: async () => Bun.randomUUIDv7(),
          socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
        },
      ),
    ).rejects.toThrow('Docker is not running. Start Docker Desktop and try again.');

    expect(ensureUpCalled).toBe(false);
    expect(kingdom.state.actions).toEqual([]);
  } finally {
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('declining capture consent still saves pairing and destination while keeping publish off', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const kingdomProjectId = Bun.randomUUIDv7();
  try {
    const result = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId,
        openBrowser: false,
        installAgents: false,
      },
      {
        checkDocker: () => true,
        checkClaude: () => true,
        sourceId: async () => Bun.randomUUIDv7(),
        onReview: () => {},
        confirmOwner: async () => true,
        confirmCapture: async () => false,
        historyDirectory: (source) => join(historyRoot, 'missing', source),
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );

    expect(result.published).toBe(false);
    expect(result.publish).toBe('off');
    expect(result.collectors).toEqual(['my-app-claude-code']);
    const routing = readRouting(destinationsFile(home));
    expect(routing.destinations).toHaveLength(1);
    expect(routing.organizations).toEqual([
      {
        id: 'acme-corp',
        projects: ['my-app'],
        kingdomProjects: { 'my-app': kingdomProjectId },
      },
    ]);
    expect(routing.publish).toBe('off');
  } finally {
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('confirming capture without kingdomProjectId leaves publish unchanged with a clear warning', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  try {
    const result = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        projectId: 'my-app',
        projectRoot,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      {
        checkDocker: () => true,
        checkClaude: () => true,
        sourceId: async () => Bun.randomUUIDv7(),
        onReview: () => {},
        historyDirectory: (source) => join(historyRoot, 'missing', source),
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );

    expect(result.published).toBe(false);
    expect(result.publish).toBe('off');
    expect(result.warnings.some((warning) => warning.includes('--kingdom-project-id'))).toBe(true);
  } finally {
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('library selection errors cleanly for 0 libraries and disambiguates multiple libraries', async () => {
  const libA: ArchiveLibrary = {
    integrationId: Bun.randomUUIDv7(),
    resourceId: Bun.randomUUIDv7(),
    name: 'Primary Archive',
  };
  const libB: ArchiveLibrary = {
    integrationId: Bun.randomUUIDv7(),
    resourceId: Bun.randomUUIDv7(),
    name: 'Secondary Archive',
  };

  expect(() => selectArchiveLibrary([])).toThrow('No Archive library write grant');
  expect(selectArchiveLibrary([libA])).toEqual(libA);
  expect(() => selectArchiveLibrary([libA, libB])).toThrow(
    `Primary Archive (${libA.resourceId}), Secondary Archive (${libB.resourceId})`,
  );
  expect(selectArchiveLibrary([libA, libB], [libB.resourceId])).toEqual(libB);
  expect(selectArchiveLibrary([libA, libB], ['Secondary Archive'])).toEqual(libB);

  const emptyKingdom = fakeKingdom({ libraries: [] });
  const multiKingdom = fakeKingdom({ libraries: [libA, libB] });
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  try {
    await expect(
      setupArchive(
        {
          kingdom: emptyKingdom.url,
          home: join(home, 'empty'),
          projectId: 'my-app',
          projectRoot,
          openBrowser: false,
          installAgents: false,
          yes: true,
        },
        {
          checkDocker: () => true,
          checkClaude: () => true,
          sourceId: async () => Bun.randomUUIDv7(),
          onReview: () => {},
          socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
        },
      ),
    ).rejects.toThrow('No Archive library write grant');

    await expect(
      setupArchive(
        {
          kingdom: multiKingdom.url,
          home: join(home, 'multi-fail'),
          projectId: 'my-app',
          projectRoot,
          openBrowser: false,
          installAgents: false,
          yes: true,
        },
        {
          checkDocker: () => true,
          checkClaude: () => true,
          sourceId: async () => Bun.randomUUIDv7(),
          onReview: () => {},
          socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
        },
      ),
    ).rejects.toThrow(libB.resourceId);

    const picked = await setupArchive(
      {
        kingdom: multiKingdom.url,
        home: join(home, 'multi-ok'),
        libraries: ['Secondary Archive'],
        projectId: 'my-app',
        projectRoot,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      {
        checkDocker: () => true,
        checkClaude: () => true,
        sourceId: async () => Bun.randomUUIDv7(),
        onReview: () => {},
        historyDirectory: (source) => join(historyRoot, 'missing', source),
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );
    expect(picked.library).toEqual(libB);
  } finally {
    emptyKingdom.server.stop(true);
    multiKingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('pairing review formats cleanly for humans with no raw JSON dump', async () => {
  const formatted = formatPairingReview({
    review: 'https://kingdom.example/dashboard?reviewSignet=ABCDEF123456',
    reviewCode: 'ABCDEF123456',
  });
  expect(formatted).toBe(
    'Open this link in your browser to approve this computer:\n' +
      '  https://kingdom.example/dashboard?reviewSignet=ABCDEF123456\n' +
      'Code: ABCDEF123456',
  );
  expect(formatted).not.toContain('{');
  expect(formatted).not.toContain('"reviewCode"');

  // Verify default onReview in setupArchive writes the human-readable block to stderr.
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const stderrLines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    stderrLines.push(args.map(String).join(' '));
  };
  try {
    await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        projectId: 'my-app',
        projectRoot,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      {
        checkDocker: () => true,
        checkClaude: () => true,
        sourceId: async () => Bun.randomUUIDv7(),
        historyDirectory: (source) => join(historyRoot, 'missing', source),
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );
    expect(stderrLines).toEqual([
      'Open this link in your browser to approve this computer:\n' +
        '  https://kingdom.example/dashboard?reviewSignet=ABCDEF123456\n' +
        'Code: ABCDEF123456',
    ]);
  } finally {
    console.error = originalError;
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('openBrowserUrl opens HTTP(S) URLs best-effort and never throws', () => {
  const calls: string[][] = [];
  const spawn = ((argv: string[]) => {
    calls.push(argv);
    return { unref() {} };
  }) as unknown as typeof Bun.spawn;
  const which = ((cmd: string) => `/usr/bin/${cmd}`) as typeof Bun.which;

  expect(
    openBrowserUrl('https://kingdom.example/review', { platform: 'darwin', spawn, which }),
  ).toBe(true);
  expect(calls).toEqual([['/usr/bin/open', 'https://kingdom.example/review']]);

  expect(
    openBrowserUrl('https://kingdom.example/review', { platform: 'linux', spawn, which }),
  ).toBe(true);
  expect(calls[1]).toEqual(['/usr/bin/xdg-open', 'https://kingdom.example/review']);

  expect(openBrowserUrl('file:///etc/passwd', { platform: 'darwin', spawn, which })).toBe(false);
  expect(
    openBrowserUrl('https://kingdom.example/review', {
      platform: 'darwin',
      which,
      spawn: (() => {
        throw new Error('boom');
      }) as unknown as typeof Bun.spawn,
    }),
  ).toBe(false);
});

test('CLI setup command requires --kingdom and is no longer an alias of connect', async () => {
  await expect(runCli(['setup', '--url', 'https://archive.example'])).rejects.toThrow(
    'setup requires --kingdom KINGDOM_API_URL',
  );
});
