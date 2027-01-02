import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySignetProof } from '@inixiative/signet';
import { requestRegistrationSchema } from '@inixiative/signet/contracts';
import { type AgentsConfig, readAgents, writeAgents } from '../src/agents';
import { runCli } from '../src/cli';
import {
  connectDestination,
  destinationsFile,
  PERSONAL,
  readRouting,
  setOrganization,
  setPublish,
} from '../src/config';
import type { ArchiveLibrary } from '../src/remote';
import { formatPairingReview, openBrowserUrl, SetupError, setupArchive } from '../src/setup';

interface FakeKingdomOptions {
  ownerName?: string;
  libraries?: ArchiveLibrary[];
}

function fakeKingdom(options: FakeKingdomOptions = {}) {
  const nonces = new Set<string>();
  const state = {
    polls: 0,
    collected: 0,
    actions: [] as string[],
    requests: [] as unknown[],
    setupBinds: [] as { setupCode: string; reviewCode: string }[],
  };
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
      if (action === 'bindSetupSession') {
        const body = (await request.json()) as { setupCode: string; reviewCode: string };
        state.setupBinds.push(body);
        return data({ bound: true });
      }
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
        url: 'http://127.0.0.1:4799',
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
      server: { url: 'http://127.0.0.1:4799' },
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
      updater: {},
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

    // Idempotent re-run when local Archive is already running, with openBrowser: false and unsupported platform.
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
        platform: 'win32',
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

test('setupArchive fails fast before Docker or pairing in non-TTY without --yes', async () => {
  if (process.stdin.isTTY) return;
  const kingdom = fakeKingdom();
  const { root, home, projectRoot } = makeTempWorkspace();
  let dockerChecked = false;
  try {
    await expect(
      setupArchive(
        {
          kingdom: kingdom.url,
          home,
          projectId: 'my-app',
          projectRoot,
        },
        {
          checkDocker: () => {
            dockerChecked = true;
            return true;
          },
          sourceId: async () => Bun.randomUUIDv7(),
          socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
        },
      ),
    ).rejects.toThrow('rerun with --yes');

    expect(dockerChecked).toBe(false);
    expect(kingdom.state.actions).toEqual([]);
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

test('declining capture consent leaves organizations, destinations, publish, and agents untouched even when publish is already on', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const kingdomProjectId = Bun.randomUUIDv7();
  const configFile = destinationsFile(home);
  setOrganization(configFile, { id: 'existing', projects: ['existing-app'] });
  setPublish(configFile, 'on');
  const routingBefore = readRouting(configFile);
  let installAgentsCalled = false;
  try {
    const result = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        projectId: 'unconsented-app',
        projectRoot,
        kingdomProjectId,
        openBrowser: false,
      },
      {
        checkDocker: () => true,
        checkClaude: () => true,
        sourceId: async () => Bun.randomUUIDv7(),
        onReview: () => {},
        confirmOwner: async () => true,
        confirmCapture: async () => false,
        historyDirectory: (source) => join(historyRoot, 'missing', source),
        installAgents: () => {
          installAgentsCalled = true;
          return { platform: 'darwin', dir: root, loaded: [], unchanged: [], removed: [] };
        },
        platform: 'darwin',
        socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
      },
    );

    expect(result.published).toBe(false);
    expect(result.destination).toBeNull();
    expect(result.collectors).toEqual([]);
    expect(result.agentsInstalled).toBe(false);
    expect(installAgentsCalled).toBe(false);
    expect(readRouting(configFile)).toEqual(routingBefore);
    expect(existsSync(join(home, 'agents.json'))).toBe(false);
  } finally {
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('publish wiring preserves global on, preserves another organization scope, and handles changed kingdomProjectId without crashing', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const historyDirectory = (source: string) => join(historyRoot, 'missing', source);
  const commonDeps = {
    checkDocker: () => true,
    checkClaude: () => true,
    sourceId: async () => Bun.randomUUIDv7(),
    onReview: () => {},
    historyDirectory,
    socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
  };

  try {
    // 1. Existing global `publish: 'on'` stays `'on'` instead of being narrowed.
    const homeOn = join(home, 'global-on');
    mkdirSync(homeOn, { recursive: true, mode: 0o700 });
    setPublish(destinationsFile(homeOn), 'on');
    const firstId = Bun.randomUUIDv7();
    const onResult = await setupArchive(
      {
        kingdom: kingdom.url,
        home: homeOn,
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId: firstId,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(onResult.published).toBe(true);
    expect(onResult.publish).toBe('on');
    expect(readRouting(destinationsFile(homeOn)).publish).toBe('on');

    // 2. Existing scoped publish bound to another organization stays untouched with a warning.
    const homeOtherScope = join(home, 'other-scope');
    mkdirSync(homeOtherScope, { recursive: true, mode: 0o700 });
    const otherConfig = destinationsFile(homeOtherScope);
    const otherIntegrationId = Bun.randomUUIDv7();
    const otherResourceId = Bun.randomUUIDv7();
    const otherProjectUuid = Bun.randomUUIDv7();
    setOrganization(otherConfig, {
      id: 'other-org',
      projects: ['other-app'],
      kingdomProjects: { 'other-app': otherProjectUuid },
    });
    connectDestination(otherConfig, {
      kind: 'kingdom',
      organizationId: 'other-org',
      url: kingdom.url,
      credentialFile: '/tmp/other-signet.json',
      integrationId: otherIntegrationId,
      resourceId: otherResourceId,
    });
    const otherScope = {
      organizationId: 'other-org',
      integrationId: otherIntegrationId,
      resourceId: otherResourceId,
      projectIds: [otherProjectUuid],
    };
    setPublish(otherConfig, otherScope);
    const otherScopeResult = await setupArchive(
      {
        kingdom: kingdom.url,
        home: homeOtherScope,
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId: Bun.randomUUIDv7(),
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(otherScopeResult.published).toBe(false);
    expect(otherScopeResult.publish).toEqual(otherScope);
    expect(readRouting(otherConfig).publish).toEqual(otherScope);
    expect(
      otherScopeResult.warnings.some(
        (warning) => warning.includes('other-org') && warning.includes('archive publish on'),
      ),
    ).toBe(true);

    // 3. Re-running setup for the same project with a changed kingdomProjectId drops the stale UUID cleanly.
    const homeChanged = join(home, 'changed-project');
    mkdirSync(homeChanged, { recursive: true, mode: 0o700 });
    const initialUuid = Bun.randomUUIDv7();
    const replacementUuid = Bun.randomUUIDv7();
    await setupArchive(
      {
        kingdom: kingdom.url,
        home: homeChanged,
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId: initialUuid,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    const changed = await setupArchive(
      {
        kingdom: kingdom.url,
        home: homeChanged,
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId: replacementUuid,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(changed.published).toBe(true);
    expect(changed.publish).toEqual({
      organizationId: 'acme-corp',
      integrationId: kingdom.defaultLibrary.integrationId,
      resourceId: kingdom.defaultLibrary.resourceId,
      projectIds: [replacementUuid],
    });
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

test('library selection validates explicit --library even with 1 returned library and disambiguates multiple', async () => {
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

  const emptyKingdom = fakeKingdom({ libraries: [] });
  const singleKingdom = fakeKingdom({ libraries: [libA] });
  const multiKingdom = fakeKingdom({ libraries: [libA, libB] });
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const commonDeps = {
    checkDocker: () => true,
    checkClaude: () => true,
    sourceId: async () => Bun.randomUUIDv7(),
    onReview: () => {},
    historyDirectory: (source: string) => join(historyRoot, 'missing', source),
    socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
  };

  try {
    // 0 approved libraries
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
        commonDeps,
      ),
    ).rejects.toThrow('No Archive library write grant');

    // 1 approved library, but explicit --library does not match it
    await expect(
      setupArchive(
        {
          kingdom: singleKingdom.url,
          home: join(home, 'single-mismatch'),
          libraries: ['Nonexistent Archive'],
          projectId: 'my-app',
          projectRoot,
          openBrowser: false,
          installAgents: false,
          yes: true,
        },
        commonDeps,
      ),
    ).rejects.toThrow(`Primary Archive (${libA.resourceId})`);

    // Multiple libraries without --library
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
        commonDeps,
      ),
    ).rejects.toThrow(
      `Primary Archive (${libA.resourceId}), Secondary Archive (${libB.resourceId})`,
    );

    // Conflicting multiple --library selectors matching 2 distinct libraries
    await expect(
      setupArchive(
        {
          kingdom: multiKingdom.url,
          home: join(home, 'multi-conflict'),
          libraries: [libA.resourceId, libB.resourceId],
          projectId: 'my-app',
          projectRoot,
          openBrowser: false,
          installAgents: false,
          yes: true,
        },
        commonDeps,
      ),
    ).rejects.toThrow('did not uniquely match');

    // Matching by name selects Secondary Archive
    const pickedByName = await setupArchive(
      {
        kingdom: multiKingdom.url,
        home: join(home, 'multi-name'),
        libraries: ['Secondary Archive'],
        projectId: 'my-app',
        projectRoot,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(pickedByName.library).toEqual(libB);

    // Matching by UUID selects Secondary Archive
    const pickedById = await setupArchive(
      {
        kingdom: multiKingdom.url,
        home: join(home, 'multi-id'),
        libraries: [libB.resourceId],
        projectId: 'my-app',
        projectRoot,
        openBrowser: false,
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(pickedById.library).toEqual(libB);
  } finally {
    emptyKingdom.server.stop(true);
    singleKingdom.server.stop(true);
    multiKingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('pairingRequest only reuses destinations for the target organization and never leaks other org or personal libraries', async () => {
  const orgB = fakeKingdom({ ownerName: 'Beta' });
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const configFile = destinationsFile(home);
  const orgALibraryId = Bun.randomUUIDv7();
  const personalLibraryId = Bun.randomUUIDv7();
  connectDestination(configFile, {
    kind: 'kingdom',
    organizationId: 'alpha',
    url: orgB.url,
    credentialFile: '/tmp/alpha-signet.json',
    integrationId: Bun.randomUUIDv7(),
    resourceId: orgALibraryId,
  });
  connectDestination(configFile, {
    kind: 'kingdom',
    organizationId: PERSONAL,
    personalUserId: Bun.randomUUIDv7(),
    url: orgB.url,
    credentialFile: '/tmp/personal-signet.json',
    integrationId: Bun.randomUUIDv7(),
    resourceId: personalLibraryId,
  });
  try {
    await setupArchive(
      {
        kingdom: orgB.url,
        home,
        organization: 'beta',
        projectId: 'beta-app',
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

    expect(orgB.state.requests[0]).toMatchObject({
      owner: { ownerModel: 'Organization', organization: 'beta' },
      resources: [
        {
          resourceKind: 'archiveLibrary',
          operations: { picks: ['sessions.write', 'sessions.delete'] },
        },
      ],
    });
    expect(JSON.stringify(orgB.state.requests[0])).not.toContain(orgALibraryId);
    expect(JSON.stringify(orgB.state.requests[0])).not.toContain(personalLibraryId);

    // Re-running for alpha DOES target alpha's existing library (and still not personal's).
    await setupArchive(
      {
        kingdom: orgB.url,
        home,
        organization: 'alpha',
        projectId: 'alpha-app',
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
    expect(orgB.state.requests[1]).toMatchObject({
      resources: [
        {
          resourceModel: 'IntegrationResource',
          integrationResourceId: orgALibraryId,
          operations: { picks: ['sessions.write', 'sessions.delete'] },
        },
      ],
    });
  } finally {
    orgB.server.stop(true);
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

test('openBrowserUrl opens HTTPS or loopback HTTP only, rejects credentials and non-loopback HTTP, and never throws', () => {
  const calls: string[][] = [];
  const spawn = ((argv: string[]) => {
    calls.push(argv);
    return { unref() {} };
  }) as unknown as typeof Bun.spawn;
  const which = ((cmd: string) => `/usr/bin/${cmd}`) as typeof Bun.which;

  expect(
    openBrowserUrl('https://kingdom.example/review', { platform: 'darwin', spawn, which }),
  ).toBe(true);
  expect(calls[0]).toEqual(['/usr/bin/open', 'https://kingdom.example/review']);

  expect(openBrowserUrl('http://127.0.0.1:4000/review', { platform: 'linux', spawn, which })).toBe(
    true,
  );
  expect(calls[1]).toEqual(['/usr/bin/xdg-open', 'http://127.0.0.1:4000/review']);

  expect(openBrowserUrl('http://evil.example/review', { platform: 'darwin', spawn, which })).toBe(
    false,
  );
  expect(
    openBrowserUrl('https://user:pass@kingdom.example/review', {
      platform: 'darwin',
      spawn,
      which,
    }),
  ).toBe(false);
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
  expect(calls).toHaveLength(2);
});

test('CLI setup command validates required flags, sources, and URLs with SetupError', async () => {
  await expect(runCli(['setup', '--url', 'https://archive.example'])).rejects.toThrow(
    'setup requires --kingdom KINGDOM_API_URL',
  );
  await expect(
    runCli(['setup', '--kingdom', 'https://kingdom.example', '--source', ',,,', '--yes']),
  ).rejects.toThrow('Invalid --source');
  const invalidUrl = await setupArchive({
    kingdom: 'http://insecure.example',
    yes: true,
  }).catch((error) => error);
  expect(invalidUrl).toBeInstanceOf(SetupError);
  expect(invalidUrl.message).toContain('Invalid Kingdom URL');
});

test('setupCode binds the reviewCode via DPoP without opening a browser tab, and re-running with --library reuses the held Signet', async () => {
  const kingdom = fakeKingdom();
  const { root, home, projectRoot, historyRoot } = makeTempWorkspace();
  const openedUrls: string[] = [];
  const commonDeps = {
    checkDocker: () => true,
    checkClaude: () => true,
    sourceId: async () => Bun.randomUUIDv7(),
    onReview: () => {},
    openUrl: (url: string) => {
      openedUrls.push(url);
      return true;
    },
    historyDirectory: (source: string) => join(historyRoot, 'missing', source),
    socketOptions: { pollMs: 10, retryBaseMs: 10_000 },
  };
  try {
    const first = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        projectId: 'my-app',
        projectRoot,
        kingdomProjectId: Bun.randomUUIDv7(),
        libraries: [kingdom.defaultLibrary.resourceId],
        setupCode: 'ABCD-2345',
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(first.published).toBe(true);
    expect(openedUrls).toEqual([]);
    expect(kingdom.state.setupBinds).toEqual([
      { setupCode: 'ABCD-2345', reviewCode: 'ABCDEF123456' },
    ]);
    expect(kingdom.state.requests).toHaveLength(1);

    // Second run for the same library reuses the existing held Signet without re-pairing.
    const second = await setupArchive(
      {
        kingdom: kingdom.url,
        home,
        projectId: 'my-other-app',
        projectRoot,
        kingdomProjectId: Bun.randomUUIDv7(),
        libraries: [kingdom.defaultLibrary.resourceId],
        setupCode: 'EFGH-6789',
        installAgents: false,
        yes: true,
      },
      commonDeps,
    );
    expect(second.published).toBe(true);
    expect(second.credentialFile).toBe(first.credentialFile);
    expect(kingdom.state.requests).toHaveLength(1);
    expect(kingdom.state.setupBinds).toHaveLength(1);
  } finally {
    kingdom.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
