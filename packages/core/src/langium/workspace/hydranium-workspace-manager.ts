/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { Deferred, type Logger, type Tracer, describeError, describeErrorWithStack } from '@hydranium/protocol';
import {
   type WorkspaceManager,
   DefaultWorkspaceManager,
   DocumentState,
   interruptAndCheck,
   isOperationCancelled,
   type LangiumDocument,
   type Stream,
   UriUtils,
   type URI
} from '@hydranium/langium';
import { type CancellationToken, CancellationTokenSource, type InitializeParams } from 'vscode-languageserver';
import type { WorkspaceFolder } from 'vscode-languageserver-types';
import { type LogNameOptions, resolveLogFilePlaceholder, toLogFileWorkspaceToken } from '../diagnostics/logger.js';
import type { ServerLocale } from '../../locale/server-locale.js';
import type { ProjectChangeEvent } from '../project/project-change-event.js';
import type { ProjectManager } from '../project/project-manager.js';
import type { ServerSharedServicesMinimal } from '../shared-services.js';
import type { WritableFileSystemProvider } from './file-system-provider.js';
import { type DocumentUriPolicy, findRealpathDivergence } from './document-uri-policy.js';
import { type AdditionalDocumentContribution, collectAdditionalDocuments } from './additional-document-contribution.js';
import { onProcessEvent } from '../../util/environment.js';
import { ReadLockWaitError } from './read-lock-scope.js';
import { isConnectionGoneError } from '../../util/connection-liveness.js';

/**
 * Module-level guard so repeated workspace-manager construction (e.g.
 * test environments creating multiple instances across files) doesn't
 * pile up listeners on the `process` singleton.
 */
let operationCancelledSuppressionInstalled = false;

/**
 * The logger the installed listener routes through, re-pointed by every
 * install rather than captured by the first. A process hosts more than one
 * services tree — a test worker builds many, and a CLI subcommand spawns one
 * beside a running head — and a handler holding the first tree's logger sends
 * every later tree's genuine rejections to a logger nobody is reading.
 */
let operationCancelledSuppressionLogger: Logger | undefined;

/**
 * Never cancelled: `interruptAndCheck` yields only for a token other than
 * `CancellationToken.None`, and the load must not stop part-way, since Langium
 * checks for cancellation once every document exists.
 */
const LOAD_YIELD_TOKEN = new CancellationTokenSource().token;

/**
 * Decide what to do with a process-level unhandled promise rejection.
 *
 * Langium's internal `Symbol(OperationCancelled)` marker — emitted when a
 * `documentBuilder.build` is preempted by a concurrent write lock or
 * cancellation token — is benign and is swallowed silently (without it the
 * server logs spurious "Unhandled rejection" entries for cancellations that
 * are not errors).
 *
 * A `ReadLockWaitError` nobody awaited is logged at debug. It refuses work a
 * request started without awaiting it, which runs once the request ends.
 *
 * Every OTHER reason is re-surfaced through {@link Logger.error}. This matters
 * because Node disables its default crash/warn for ALL unhandled rejections as
 * soon as any `unhandledRejection` listener is registered — so a handler that
 * swallowed everything would make genuine unhandled rejections (real bugs)
 * vanish silently. Logging keeps them visible while preserving the server's
 * resilience (it does not re-crash the process).
 *
 * Pure and listener-free so it is unit-testable without touching the `process`
 * singleton; {@link installOperationCancelledSuppression} wires it up.
 */
export function handleProcessUnhandledRejection(reason: unknown, logger: Logger): void {
   if (typeof reason === 'symbol' && String(reason) === 'Symbol(OperationCancelled)') {
      return;
   }
   if (reason instanceof ReadLockWaitError) {
      logger.debug('A refused wait nobody awaited: ' + reason.message);
      return;
   }
   logger.error('Unhandled promise rejection: ' + describeErrorWithStack(reason));
}

/**
 * Install a process-level `unhandledRejection` listener that routes every
 * rejection through {@link handleProcessUnhandledRejection} — swallowing
 * Langium's `OperationCancelled` marker and logging everything else via the
 * supplied {@link Logger}.
 *
 * Idempotent — safe to call from every {@link HydraniumWorkspaceManager}
 * constructor. The `process` listener is installed at most once, because one
 * per tree would pile up on a singleton, but each call RE-POINTS the logger it
 * routes through: the listener reads it at rejection time rather than closing
 * over the first caller's, so the most recently built tree is the one that
 * hears about a genuine rejection.
 *
 * Applies to every Langium-based server that experiences concurrent builds.
 */
export function installOperationCancelledSuppression(logger: Logger): void {
   operationCancelledSuppressionLogger = logger;
   if (operationCancelledSuppressionInstalled) {
      return;
   }
   operationCancelledSuppressionInstalled = true;
   // Node-only: a browser worker has no `process` / `unhandledRejection` — the
   // accessor makes this a no-op there.
   onProcessEvent('unhandledRejection', reason => {
      if (operationCancelledSuppressionLogger) {
         handleProcessUnhandledRejection(reason, operationCancelledSuppressionLogger);
      }
   });
}

/** Options for {@link HydraniumWorkspaceManager}. */
export interface HydraniumWorkspaceManagerOptions extends LogNameOptions {
   /**
    * Whether startup warns about seeded documents the bound
    * `FileSystemProvider` cannot serve (see
    * {@link DefaultHydraniumWorkspaceManager.warnIfDocumentsUnserved}). Defaults to
    * `true`; turn it off for a host that drops such documents at their last
    * close on purpose.
    */
   warnUnservedDocuments?: boolean;
}

/**
 * Workspace startup and URI presentation shared by the server heads. Project
 * discovery must precede indexing so documents are assigned to their projects
 * during the first build.
 */
export interface HydraniumWorkspaceManager extends WorkspaceManager {
   /**
    * Settles when workspace initialization has finished; consumers await it
    * before handling document opens.
    */
   readonly workspaceInitialized: Promise<unknown>;
   /**
    * Format relative to the supplied workspace URI, or the first workspace
    * folder. Return the URI string when no workspace folder is known.
    */
   wsRelativePath(uri: URI | string, workspace?: string): string;
}

/**
 * Framework {@link DefaultWorkspaceManager} subclass that integrates the
 * project tier with Langium's workspace startup.
 *
 * ## Phase 0 — project discovery
 *
 * Overrides {@link performStartup} to await
 * {@link ProjectManager.discoverProjects} **before** Langium's standard
 * startup phases (additional documents → file traversal → workspace
 * documents). By the time `documentBuilder.build` runs, the project
 * registry is fully populated and every parsed document can resolve its
 * owning project via `projectManager.getProject(uri)`.
 *
 * Single-project consumers using `SingleProjectManager` pay no cost —
 * the override is a no-op resolve.
 *
 * Discovery has a side effect the startup sequence has to compensate for:
 * it reads each descriptor through `LangiumDocuments.getOrCreateDocument`,
 * so those documents already exist when Langium's traversal runs — and
 * Langium's traversal deliberately drops URIs that already have a document
 * ("ensure that the documents don't already exist"), so it never returns
 * them. {@link performStartup} adds them back; see the method comment for
 * what breaks without it.
 *
 * ## Cascade rebuild
 *
 * Subscribes to {@link ProjectManager.onProjectsChanged} in the
 * constructor. When a project changes post-startup, through its descriptor
 * or a document `AbstractProjectManager.projectsAffectedBy` maps to it, the
 * project manager emits the affected document URIs (its own members plus
 * any transitive dependents per the `getAffectedProjects` hook). This
 * manager re-runs `DocumentBuilder.resetToState(doc, DocumentState.Changed)`
 * on each affected document so the build of the update that changed the
 * project re-links them with the new visibility scope. A project manager
 * that defers the relink emits them from a follow-up build of its own
 * instead.
 *
 * Descriptor URIs that triggered the cycle are intentionally excluded
 * from the affected set by `AbstractProjectManager.onBuildUpdate` —
 * re-adding them would loop.
 */
export class DefaultHydraniumWorkspaceManager extends DefaultWorkspaceManager implements HydraniumWorkspaceManager {
   protected readonly projectManager: ProjectManager;
   protected readonly tracer: Tracer;

   /**
    * Deferred backing {@link workspaceInitialized}. The framework default
    * resolves it from {@link initializeWorkspace} once Langium's standard
    * workspace setup completes. Adopters that need to gate first-`didOpen`
    * on additional async work (project-scope discovery, schema fetch, etc.)
    * override {@link initializeWorkspace} and resolve / reject this Deferred
    * after their work completes.
    */
   protected readonly workspaceInitializedDeferred = new Deferred<unknown>();

   /**
    * Resolves when the workspace is ready to handle the first `didOpen`
    * event. `HydraniumTextDocuments.listen` awaits this promise inside its
    * `didOpen` handler so the gate is hit at first use, not at DI. The
    * framework resolves it from {@link initializeWorkspace}; adopters with
    * extra async init override `initializeWorkspace` to thread their work
    * before the resolve.
    */
   readonly workspaceInitialized: Promise<unknown> = this.workspaceInitializedDeferred.promise;

   protected readonly uriPolicy: DocumentUriPolicy;
   /** Handed the client's locale at init; read by whoever renders in it. */
   protected readonly serverLocale: ServerLocale;
   protected readonly writableFileSystemProvider: WritableFileSystemProvider;
   protected readonly additionalDocuments: Record<string, AdditionalDocumentContribution>;
   /** Registry consulted by {@link warnIfUnroutable} to check a seeded document routes. */
   protected readonly languageRegistry: ServerSharedServicesMinimal['ServiceRegistry'];
   /** Whether startup runs {@link warnIfDocumentsUnserved}. */
   protected readonly warnUnservedDocuments: boolean;
   /** URIs of the documents the running startup's file traversal loaded; see {@link loadWorkspaceDocuments}. */
   protected readonly traversedUris = new Set<string>();
   /** How many documents {@link loadWorkspaceDocuments} reads and parses before it may yield; below 1 counts as 1. */
   protected readonly loadChunkSize: number = 10;

   constructor(services: ServerSharedServicesMinimal, options: HydraniumWorkspaceManagerOptions = {}) {
      super(services);
      this.projectManager = services.workspace.ProjectManager;
      this.projectManager.onProjectsChanged(event => this.onProjectsChanged(event));
      this.uriPolicy = services.workspace.DocumentUriPolicy;
      this.serverLocale = services.ServerLocale;
      this.writableFileSystemProvider = services.workspace.FileSystemProvider;
      this.additionalDocuments = services.additionalDocuments;
      this.languageRegistry = services.ServiceRegistry;
      this.warnUnservedDocuments = options.warnUnservedDocuments ?? true;
      this.tracer = services.Tracer.for(options.logName ?? 'WorkspaceManager').trace('instantiated');
      installOperationCancelledSuppression(this.tracer);
   }

   /**
    * Contribution form of Langium's `loadAdditionalDocuments`. Runs the base
    * behaviour first (a no-op unless a further subclass adds documents), then
    * lets every {@link AdditionalDocumentContribution} in the shared
    * `additionalDocuments` group build in-memory documents via the bound
    * `LangiumDocumentFactory` and seed them through Langium's `collector`
    * — so each is added to the workspace and indexed like a file-backed
    * document. Adopters contribute a stdlib / built-in set here instead of
    * overriding this method.
    */
   protected override async loadAdditionalDocuments(
      folders: WorkspaceFolder[],
      collector: (document: LangiumDocument) => void
   ): Promise<void> {
      await super.loadAdditionalDocuments(folders, collector);
      const contributions = Object.keys(this.additionalDocuments);
      if (contributions.length === 0) {
         return;
      }
      // Observable like the discovery / build-phase spans: one timed line
      // reporting how many contributions ran and how many documents they
      // seeded. `tags` is read at the done-emit, so the document count pushed
      // inside the callback appears in the log line.
      const tags: string[] = [`${contributions.length} contributions`];
      const seeded: LangiumDocument[] = [];
      await this.tracer.time(
         'Load additional documents',
         async () => {
            await collectAdditionalDocuments(this.additionalDocuments, folders, document => {
               seeded.push(document);
               this.warnIfUnroutable(document);
               collector(document);
            });
            tags.push(`${seeded.length} documents`);
         },
         'info',
         { logAfterMs: 0, tags }
      );
   }

   /**
    * Warn when a seeded additional document's URI matches no registered
    * language.
    *
    * Every per-language service is resolved per URI, so the workspace cannot
    * load such a document: adding it throws, and the startup build fails
    * with an error naming only the extension, not the document. This
    * line names the document and the fix first.
    *
    * The usual cause is a `fromModel` or `fromStringInLanguage` document
    * under a `virtualUri` with no file extension: `virtualUri(contributor)`
    * yields `virtual:<contributor>`, and routing has nothing to match on —
    * there is no extension, and a virtual document is never open in
    * `TextDocuments`, so the declared-languageId rung cannot serve it either.
    * A `fromString` document under such a URI never gets here: its parse
    * throws first. The convention is to end the URI with a registered
    * extension by passing it as the last segment,
    * `virtualUri(contributor, 'name.<ext>')`.
    */
   protected warnIfUnroutable(document: LangiumDocument): void {
      if (this.languageRegistry.hasServices(document.uri)) {
         return;
      }
      const extensions = this.languageRegistry.all.flatMap(language => language.LanguageMetaData.fileExtensions);
      this.tracer.warn(
         `Additional document '${document.uri.toString()}' matches no registered language, so the workspace ` +
            `cannot load it and the startup build fails. End its URI with a registered file extension (${extensions.join(', ')}); ` +
            'for a virtual document that means passing it as the last segment, `virtualUri(contributor, "name.<ext>")`.'
      );
   }

   protected override async performStartup(folders: WorkspaceFolder[]): Promise<LangiumDocument[]> {
      // Supply the `{workspace}` placeholder as early as possible — before any
      // build logging — so per-workspace log capture names its file correctly
      // and the buffered startup lines flush; the CPU profile reads it too.
      this.resolveWorkspaceLogTarget(folders);
      // Snapshot the document set around discovery so the descriptor documents
      // it creates can be identified afterwards. Plain iteration rather than
      // stream operators, so the two passes work against any conforming
      // `LangiumDocuments`; both run once per workspace initialization, next to
      // a discovery walk of the whole tree.
      const beforeDiscovery = new Set<string>();
      for (const document of this.langiumDocuments.all) {
         beforeDiscovery.add(document.uri.toString());
      }
      // Phase 0: project discovery. By the time Langium's standard startup
      // runs below, `getProject(uri)` returns a definitive answer for every URI
      // that belongs to a discovered project.
      await this.projectManager.discoverProjects(folders);
      const discovered: LangiumDocument[] = [];
      for (const document of this.langiumDocuments.all) {
         if (!beforeDiscovery.has(document.uri.toString())) {
            discovered.push(document);
         }
      }
      this.traversedUris.clear();
      let documents: LangiumDocument[];
      try {
         documents = await super.performStartup(folders);
         if (this.warnUnservedDocuments) {
            await this.warnIfDocumentsUnserved(documents.filter(document => !this.traversedUris.has(document.uri.toString())));
         }
      } finally {
         this.traversedUris.clear();
      }
      this.probePathDivergence(folders);
      return this.withDiscoveredDescriptors(documents, discovered);
   }

   /**
    * Load the documents the file traversal found through
    * {@link loadTraversedDocument}, {@link loadChunkSize} at a time, yielding
    * between chunks once Langium's interruption period has passed. Langium's
    * own load starts every read at once and parses each as it returns: over a
    * synchronous provider nothing else runs until the last file has parsed, and
    * over the Node provider incoming messages wait through long runs of parses.
    * The cost: at most a chunk of reads is in flight, and each chunk waits for
    * its slowest read, so slow storage takes a round per chunk, not one burst.
    *
    * Each loaded document is recorded, so startup can tell them from the
    * documents `loadAdditionalDocuments` seeded, through the
    * `additionalDocuments` group or an override of its own.
    *
    * The traversal found each of its documents through the provider, so asking
    * it again whether they exist costs one call per workspace file and cannot
    * come out false. Telling them apart by scheme does not work either: the
    * registry's host answers every scheme no other provider claims, a seeded
    * scheme nobody serves included. An override that loads documents without
    * delegating here leaves them unrecorded, so startup asks the provider
    * about each of them.
    */
   protected override async loadWorkspaceDocuments(uris: Stream<URI>, collector: (document: LangiumDocument) => void): Promise<void> {
      const pending = uris.toArray();
      const chunkSize = Math.max(1, this.loadChunkSize);
      for (let i = 0; i < pending.length; i += chunkSize) {
         if (i > 0) {
            await interruptAndCheck(LOAD_YIELD_TOKEN);
         }
         await Promise.all(
            pending.slice(i, i + chunkSize).map(async uri => {
               const document = await this.loadTraversedDocument(uri);
               if (document) {
                  this.traversedUris.add(document.uri.toString());
                  collector(document);
               }
            })
         );
      }
   }

   /**
    * Load one document the file traversal found, or answer `undefined` to
    * leave it out of the workspace.
    *
    * A file that fails to load and that the provider's `existsSettled`, or
    * `exists` for a provider without it, reports gone is left out with a debug
    * line, since it went between the scan and the read. A file still there is
    * loaded once more, since a replacing rename can hide its name for a moment.
    * If that load fails too, whether the read, the parse or a factory override
    * threw, the file is left out with a warning, as Langium leaves it out, so
    * one file does not fail the startup. Cancellation still does. A check that
    * throws counts the file as there, since it cannot say the file went. The
    * skip is the startup's only: other callers of `getOrCreateDocument` still
    * get the error.
    */
   protected async loadTraversedDocument(uri: URI): Promise<LangiumDocument | undefined> {
      try {
         return await this.langiumDocuments.getOrCreateDocument(uri);
      } catch (error: unknown) {
         if (isOperationCancelled(error)) {
            throw error;
         }
         const fileSystem = this.writableFileSystemProvider;
         if (!(await (fileSystem.existsSettled?.(uri) ?? fileSystem.exists(uri)).catch(() => true))) {
            this.tracer.debug(`Skipped ${uri.toString()}: it was removed between the workspace scan and its load`);
            return undefined;
         }
      }
      try {
         return await this.langiumDocuments.getOrCreateDocument(uri);
      } catch (error: unknown) {
         if (isOperationCancelled(error)) {
            throw error;
         }
         this.tracer.warn(`Skipped ${uri.toString()}: it failed to load: ${describeErrorWithStack(error)}`);
         return undefined;
      }
   }

   /**
    * Warn once when the bound `FileSystemProvider` cannot serve a seeded
    * document, naming each such document's scheme.
    *
    * The last close keeps a document only if the provider says it `exists`, so
    * each such document leaves the workspace the first time an editor closes
    * it, and whatever resolved against it breaks. The framework's registry
    * serves `virtual:` through the `fileSystemProviders` group and every other
    * scheme through its host, which knows nothing of a scheme an adopter
    * invented for its seeded documents, and nothing else reports the loss. A
    * provider that throws counts as not serving the document, since a startup
    * that failed on a diagnostic would be worse than the loss.
    *
    * Runs over every document startup collected outside the file traversal,
    * which is what `loadAdditionalDocuments` seeded, through the
    * `additionalDocuments` group or an override of that method, once startup
    * has added them to the workspace, unless `warnUnservedDocuments` is
    * `false`.
    */
   protected async warnIfDocumentsUnserved(documents: readonly LangiumDocument[]): Promise<void> {
      const unserved: URI[] = [];
      for (const document of documents) {
         let served = false;
         try {
            served = await this.writableFileSystemProvider.exists(document.uri);
         } catch {
            // Counted as unserved, below.
         }
         if (!served) {
            unserved.push(document.uri);
         }
      }
      if (unserved.length === 0) {
         return;
      }
      const schemes = [...new Set(unserved.map(uri => uri.scheme))];
      const named = unserved.slice(0, 3).map(uri => uri.toString());
      this.tracer.warn(
         `${unserved.length} seeded document(s) under ${schemes.map(scheme => `${scheme}:`).join(', ')} cannot be served by the bound workspace.FileSystemProvider ` +
            `(${named.join(', ')}${unserved.length > 3 ? ', …' : ''}), so each leaves the workspace at its ` +
            `last close. Register a provider under the key ${schemes.map(scheme => `'${scheme}'`).join(', ')} in the shared ` +
            'fileSystemProviders group, or serve the scheme from the host provider; set warnUnservedDocuments: false ' +
            'to accept the loss.'
      );
   }

   /**
    * Add back the documents project discovery created that Langium's file
    * traversal then filtered out.
    *
    * `AbstractProjectManager.discoverProjects` has to parse each descriptor to
    * read it, which it does through `LangiumDocuments.getOrCreateDocument`.
    * Langium's `performStartup` traversal skips any URI that already has a
    * document, so every descriptor is missing from the list it returns — and
    * `initializeWorkspace` builds exactly that list.
    *
    * The consequence is not a slow first build but a WRONG one. Descriptor
    * documents stay at `Parsed` with nothing in the global index, while the
    * documents that did make the list run all the way through `Linked` against
    * that empty index. Every cross-document reference into a descriptor fails,
    * and the failure sticks: a later build skips documents already at
    * `Validated`, so nothing re-links them until the user edits the file.
    *
    * Invisible to an adopter whose descriptors ARE its model files (every file
    * is a descriptor, the returned list is empty, `build([])` is a no-op).
    * Fatal for one whose descriptors are a subset — a folder-scoped project
    * model, or a second grammar whose files are never descriptors.
    *
    * Only documents created by discovery are re-added: pre-existing ones are
    * either additional/library documents (already collected by
    * `loadAdditionalDocuments`) or leftovers from an earlier initialization,
    * and neither belongs in this build list.
    */
   protected withDiscoveredDescriptors(documents: LangiumDocument[], discovered: readonly LangiumDocument[]): LangiumDocument[] {
      if (discovered.length === 0) {
         return documents;
      }
      const collected = new Set(documents.map(document => document.uri.toString()));
      const missing = discovered.filter(document => !collected.has(document.uri.toString()));
      if (missing.length === 0) {
         return documents;
      }
      this.tracer.debug(`Re-adding ${missing.length} project-descriptor document(s) to the initial build.`);
      return [...missing, ...documents];
   }

   /**
    * One-shot startup diagnostic. Warns when a workspace root resolves through a
    * symlink / `..` / case variant, so the URI a client opens (`S`) diverges
    * from the canonical document identity (`R`) the build keys by — the
    * condition the {@link DocumentUriPolicy} seam exists to reconcile.
    * Probing the roots is sufficient and cheap: a divergent ancestor means every
    * file beneath it diverges, and the loaded documents' URIs are already
    * canonical (their original spelling is gone). Emits NOTHING for a plain
    * on-disk workspace, or a filesystem without `realpath` — so a non-empty line
    * is the empirical signal that a deployment actually exercises the divergence
    * machinery.
    */
   protected probePathDivergence(folders: WorkspaceFolder[]): void {
      if (!this.uriPolicy) {
         return;
      }
      for (const folder of folders) {
         const real = findRealpathDivergence(folder.uri, this.writableFileSystemProvider);
         if (!real) {
            continue;
         }
         const policyName = this.uriPolicy.constructor.name;
         const collapsed = this.uriPolicy.canonicalUri(folder.uri) === this.uriPolicy.canonicalUri(real);
         this.tracer.warn(
            `Workspace root '${folder.uri}' resolves through a symlink/'..'/case variant to '${real.toString()}', ` +
               `so client URIs under it diverge from canonical document identity. ` +
               (collapsed
                  ? `The bound ${policyName} collapses both spellings to one identity, so subscriptions stay consistent.`
                  : `The bound ${policyName} does NOT collapse them — the link and its target would become distinct documents.`)
         );
      }
   }

   /**
    * Supply the `{workspace}` placeholder from the first workspace folder, which
    * the log file-tee and the CPU profile's file name both read, whether or not
    * a log target is configured. No-op when no folder is known. See
    * {@link toLogFileWorkspaceToken} for the token
    * derivation — a log-capturing test harness uses the same function so the
    * server's file name and the harness's correlation key agree.
    */
   protected resolveWorkspaceLogTarget(folders: WorkspaceFolder[]): void {
      const first = folders[0];
      if (first) {
         resolveLogFilePlaceholder('workspace', toLogFileWorkspaceToken(first.uri));
      }
   }

   /**
    * Forward the locale the client declared, then Langium's own read of the
    * params. `DefaultWorkspaceManager.initialize` reads `workspaceFolders`
    * alone, so `params.locale` would otherwise be discarded — and this is the
    * only place it arrives, which the headless init seams route through too.
    *
    * **The ABSENT case is reported from here rather than from `ServerLocale`,
    * because this is the only end that can see it.** `accept` is not called
    * when no locale was declared — nor should it be, since `''` is a claim
    * about a language rather than the absence of one — so a log written there
    * covers one of the two outcomes and leaves the other looking like a server
    * that never reached init. Both lines are at `info` for the reason `accept`
    * gives: the framework ships no catalogue, so an undeclared locale and an
    * untranslated code produce the same English and the log is what separates
    * them.
    */
   override initialize(params: InitializeParams): void {
      if (params.locale) {
         this.serverLocale.accept(params.locale);
      } else {
         this.tracer.info("no locale declared at init — rendering messages in the framework's English");
      }
      super.initialize(params);
   }

   /**
    * Override of Langium's workspace setup to resolve / reject
    * {@link workspaceInitializedDeferred} once setup completes. Adopters with
    * extra async work override this method, do their work in a sub-helper,
    * and either delegate to `super.initializeWorkspace(...)` (preserving the
    * default resolve) or call `this.workspaceInitializedDeferred.resolve(...)`
    * themselves after the additional work finishes.
    *
    * A failed setup is logged here, since every framework waiter on
    * {@link workspaceInitialized} discards the rejection; an override that
    * rejects the deferred itself logs its own failure. A failed startup still
    * resolves `ready`, as Langium's does, since document updates wait for it
    * and would otherwise wait until a restart; an override that skips `super`
    * and catches a failed startup resolves `_ready` too.
    */
   override async initializeWorkspace(folders: WorkspaceFolder[], cancelToken?: CancellationToken): Promise<void> {
      try {
         await super.initializeWorkspace(folders, cancelToken);
         this.workspaceInitializedDeferred.resolve(undefined);
      } catch (error: unknown) {
         if (isOperationCancelled(error) || isConnectionGoneError(error)) {
            this.tracer.debug(`Initial workspace build did not complete: ${describeError(error)}`);
         } else {
            this.tracer.error(`Initial workspace build failed: ${describeErrorWithStack(error)}`);
         }
         this.workspaceInitializedDeferred.reject(error);
         // Langium resolves `ready` once loading ends, but project discovery
         // runs before that; a no-op once startup has resolved it.
         this._ready.resolve();
         throw error;
      }
   }

   /**
    * Default cascade-rebuild handler. Iterates {@link ProjectChangeEvent.affectedDocuments}
    * and resets each to {@link DocumentState.Changed} so the build of the update
    * that changed the project re-runs the pipeline (parse → link → validate)
    * under the new project visibility scope. Under the project manager's
    * `deferMemberRelink`, its follow-up build emits the members instead. It
    * also builds the members an explicit build resets but does not carry.
    *
    * Subclasses can override for additional behaviour (e.g. logging,
    * telemetry, custom rebuild policies); call `super` to preserve the
    * default cascade.
    */
   protected onProjectsChanged(event: ProjectChangeEvent): void {
      for (const uri of event.affectedDocuments) {
         const document = this.langiumDocuments.getDocument(uri);
         if (document) {
            this.documentBuilder.resetToState(document, DocumentState.Changed);
         }
      }
   }

   /**
    * Format a URI as a workspace-relative path suitable for log messages.
    * Returns the path relative to `workspace` when provided (defaults to the
    * first workspace folder's URI); falls back to the URI string when no
    * workspace folder is known. Adopters with a multi-workspace model or a
    * different display convention override on their workspace-manager
    * subclass.
    */
   wsRelativePath(uri: URI | string, workspace?: string): string;
   wsRelativePath(uri: URI | string, workspace = this.workspaceFolders?.[0]?.uri): string {
      return workspace ? UriUtils.relative(workspace, uri) : typeof uri === 'string' ? uri : uri.path.toString();
   }
}
