import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  authorizingServerOrigin,
  heldSignetCredential,
  installationPaths,
  pairInstallation,
  SignetClient,
  SignetHolders,
  SignetHttpError,
  signetProof,
} from '@inixiative/signet';
import type { RegisteredResource, RequestedOwner } from '@inixiative/signet/contracts';
import { z } from 'zod';
import { type ArchiveDestination, PERSONAL } from './config';
import type { KingdomRoute } from './remote';

type KingdomDestination = Extract<ArchiveDestination, { kind: 'kingdom' }>;
type Library = { integrationId: string; resourceId: string; name: string };

/** The Signet does not grant sessions.write on the library. */
export class KingdomGrantMissing extends Error {
  constructor() {
    super("This Archive's Signet does not grant sessions.write on that library");
  }
}

/** Libraries this Archive's Signet may write to, as Kingdom describes them. */
export async function writableLibraries(credentialFile: string) {
  const description = await (await SignetClient.fromFile(credentialFile)).describe();
  return (
    description.operations
      .find((operation) => operation.key === 'sessions.write')
      ?.resources.map((resource) => ({
        integrationId: resource.integrationId,
        resourceId: resource.id,
        name: resource.name,
      })) ?? []
  );
}

/**
 * What a pair asks Kingdom for: `sessions.write` and `sessions.delete` on the libraries named (a UUID is a resource id,
 * anything else a library name), else on the libraries this Archive's Kingdom destinations already
 * name, else on the owner's Archive libraries; and the owner, when an organization is named.
 */
export function pairingRequest(input: {
  kingdom: string;
  organization?: string;
  libraries?: string[];
  destinations: ArchiveDestination[];
}): { owner?: RequestedOwner; resources: RegisteredResource[] } {
  // Exactly these: deleting is how a re-plan takes back a part it no longer routes there, and
  // `full` is the grantor's to give, not the asker's to ask for.
  const operations = { picks: ['sessions.write', 'sessions.delete'] };
  const byId = (integrationResourceId: string) => ({
    resourceModel: 'IntegrationResource' as const,
    integrationResourceId,
    operations,
  });
  const named = (input.libraries ?? []).map((library) =>
    z.uuid().safeParse(library).success
      ? byId(library)
      : { resourceKind: 'archiveLibrary', resourceName: library, operations },
  );
  const configured = [
    ...new Set(
      input.destinations.flatMap((destination) =>
        destination.kind === 'kingdom' &&
        authorizingServerOrigin(destination.url) === authorizingServerOrigin(input.kingdom)
          ? [destination.resourceId]
          : [],
      ),
    ),
  ].map(byId);
  const resources = named.length
    ? named
    : configured.length
      ? configured
      : [{ resourceKind: 'archiveLibrary', operations }];
  return {
    ...(input.organization
      ? { owner: { ownerModel: 'Organization' as const, organization: input.organization } }
      : {}),
    resources,
  };
}

type Pairing = {
  kingdom: string;
  name: string;
  sourceId: string;
  directory: string;
  request: { owner?: RequestedOwner; resources: RegisteredResource[] };
  setupCode?: string;
  onReview: (review: { reviewCode: string; review: string; expiresAt: string }) => void;
  confirmOwner: (owner: { ownerName: string | null; owner: unknown }) => Promise<boolean>;
  onError?: (error: unknown) => void;
  socketOptions?: { pollMs?: number; retryBaseMs?: number; authTimeoutMs?: number };
};

/**
 * Links an open Archive registration (`reviewCode`) to an active Setup page session (`setupCode`)
 * using this Archive's DPoP key so Kingdom opens the approval modal directly on the Setup page.
 */
export async function bindArchiveSetupSession(input: {
  kingdom: string;
  keyFile: string;
  setupCode: string;
  reviewCode: string;
}) {
  const origin = authorizingServerOrigin(input.kingdom);
  const signal = AbortSignal.timeout(15_000);
  const proof = await signetProof(origin, 'bindSetupSession', input.keyFile, undefined, { signal });
  const response = await fetch(`${origin}/api/v1/access/bindSetupSession`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', dpop: proof },
    body: JSON.stringify({ setupCode: input.setupCode, reviewCode: input.reviewCode }),
    signal,
  });
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new SignetHttpError(response.status, `Could not bind setup session (${response.status})`);
  }
}

/**
 * Pairs this Archive with Kingdom as an Installation: a person claims the review code, the Archive
 * confirms the owner locally, then collects the Signet for its local Archive integration.
 */
export async function pairWithKingdom(input: Pairing) {
  const origin = authorizingServerOrigin(input.kingdom);
  const paired = await pairInstallation({
    url: input.kingdom,
    root: input.directory,
    kind: 'archive',
    name: input.name,
    sourceId: input.sourceId,
    terms: {
      name: input.name,
      lifecycle: 'ongoing',
      ...input.request,
      expiresAt: null,
      maxRequests: null,
    },
    onReview: (review) => {
      if (input.setupCode) {
        const { keyFile } = installationPaths(input.directory, origin);
        void bindArchiveSetupSession({
          kingdom: origin,
          keyFile,
          setupCode: input.setupCode,
          reviewCode: review.reviewCode,
        }).catch((error) => input.onError?.(error));
      }
      input.onReview(review);
    },
    confirmOwner: input.confirmOwner,
    onError: input.onError,
    socketOptions: input.socketOptions,
  });
  return {
    paired: true,
    owner: paired.ownerName,
    integrationId: paired.integrationId,
    credentialFile: paired.credentialFile,
    libraries: await writableLibraries(paired.credentialFile),
    next: 'archive connect --kind kingdom --url KINGDOM --credential-file FILE --integration-id ID --resource-id ID --organization-id ID',
  };
}

/**
 * Finds an already-held Signet for `kingdom` whose live description still grants `sessions.write`
 * to one of the requested library IDs/names, avoiding redundant re-pairing during setup.
 */
export async function existingPairedCredential(
  directory: string,
  kingdom: string,
  requestedLibraries: readonly string[],
): Promise<{ owner: string | null; credentialFile: string; libraries: Library[] } | null> {
  const origin = authorizingServerOrigin(kingdom);
  const wanted = requestedLibraries.map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (wanted.length === 0) return null;
  const holders = new SignetHolders();
  for (const credentialFile of heldSignets(directory)) {
    try {
      const credential = await heldSignetCredential(credentialFile);
      if (!credential || authorizingServerOrigin(credential.url) !== origin) continue;
      const view = await holders.get(
        { url: origin, signetId: credential.signetId, credentialFile },
        10_000,
      );
      if (view.status !== 'described' || !view.description) continue;
      const libraries =
        view.description.operations
          .find((operation) => operation.key === 'sessions.write')
          ?.resources.map((resource) => ({
            integrationId: resource.integrationId,
            resourceId: resource.id,
            name: resource.name,
          })) ?? [];
      const matches = libraries.some(
        (library) =>
          wanted.includes(library.resourceId.toLowerCase()) ||
          wanted.includes(library.name.toLowerCase()),
      );
      if (!matches) continue;
      return {
        owner: view.holder?.owner?.name ?? null,
        credentialFile,
        libraries,
      };
    } catch {
      // Ignore expired, revoked, or unreadable credentials and continue scanning.
    }
  }
  return null;
}

class PersonalOwnerMismatch extends Error {}
export async function verifyPersonalOwner(destination: KingdomDestination) {
  if (destination.organizationId !== PERSONAL) return;
  const owner = (await heldSignetCredential(destination.credentialFile))?.owner;
  if (
    !destination.personalUserId ||
    owner?.ownerModel !== 'User' ||
    owner.userId !== destination.personalUserId
  )
    throw new PersonalOwnerMismatch('Pair the local Archive under the same personal user');
}

export async function verifyKingdomDestination(destination: KingdomDestination) {
  await verifyPersonalOwner(destination);
  const libraries = await writableLibraries(destination.credentialFile);
  if (
    !libraries.some(
      (library) =>
        library.integrationId === destination.integrationId &&
        library.resourceId === destination.resourceId,
    )
  )
    throw new KingdomGrantMissing();
}

/** Credential files of the Signets `pair` collected into the directory, one per owner. */
export function heldSignets(directory: string) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((kingdom) =>
      readdirSync(join(directory, kingdom.name))
        .filter((name) => /^signet-[^/]+\.json$/.test(name))
        .map((name) => join(directory, kingdom.name, name)),
    )
    .sort();
}

/** Every library the held Signets may write to; `paired` is false until `pair` collected one. */
export async function pairedLibraries(directory: string) {
  const credentialFiles = heldSignets(directory);
  const libraries = new Map<string, Library>();
  for (const credentialFile of credentialFiles)
    for (const library of await writableLibraries(credentialFile))
      libraries.set(JSON.stringify([library.integrationId, library.resourceId]), library);
  return { paired: credentialFiles.length > 0, libraries: [...libraries.values()] };
}

/** The Kingdom destination for a library, through whichever held Signet grants writing to it. */
export async function pairedDestination(
  directory: string,
  route: KingdomRoute,
): Promise<KingdomDestination> {
  for (const credentialFile of heldSignets(directory)) {
    const destination: KingdomDestination = {
      kind: 'kingdom',
      ...route,
      url: (await SignetClient.fromFile(credentialFile)).url,
      credentialFile,
    };
    try {
      await verifyKingdomDestination(destination);
      return destination;
    } catch (error) {
      if (!(error instanceof KingdomGrantMissing || error instanceof PersonalOwnerMismatch))
        throw error;
    }
  }
  throw new KingdomGrantMissing();
}
