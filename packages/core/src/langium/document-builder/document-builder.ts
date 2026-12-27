/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import {
   type Clock,
   Deferred,
   type Stopwatch,
   type LogThreshold,
   type MaybeObservableValue,
   ObservableValue,
   type Tracer,
   describeErrorWithStack,
   isPromiseLike
} from '@hydranium/protocol';
import {
   type DocumentBuilder,
   type AstNode,
   type BuildOptions,
   DefaultDocumentBuilder,
   type DocumentPhaseListener,
   DocumentState,
   type LangiumDocument,
   MultiMap,
   OperationCancelled,
   URI,
   UriUtils,
   interruptAndCheck,
   isOperationCancelled
} from '@hydranium/langium';
// `Diagnostic` as a VALUE: `renderDiagnostics` needs its `getMessageString`
// namespace helper to read the `string | MarkupContent` union without
// restating it.
import { CancellationToken, CancellationTokenSource, Diagnostic, Disposable } from 'vscode-languageserver-protocol';
import type { HydraniumTextDocuments } from '../../documents/hydranium-text-documents.js';
import { type ModelLedger } from '../../documents/model-ledger.js';
import { type VersionSyncService } from '../../documents/version-sync-service.js';
import { type LogNameOptions } from '../diagnostics/logger.js';
import { IntegrityService } from '../integrity/integrity-service.js';
import type { MessageRenderer } from '../../messages/renderer.js';
import { CST_REHYDRATION_RESET_STATE, type CstResidencyService, isCstShed } from '../residency/cst-residency-service.js';
import { type HydraniumServiceRegistry } from '../service-registry.js';
import { type ServerSharedServicesMinimal } from '../shared-services.js';
import { type DocumentUriPolicy } from '../workspace/document-uri-policy.js';
import { type HydraniumWorkspaceLock } from '../workspace/hydranium-workspace-lock.js';
import { BuildSession, type BuildSessionContext } from './build-session.js';
import { type LabeledPhaseListener, labelPhaseListener } from './labeled-phase-listener.js';
import { refuseWaitInRead, runInReadLockScope } from '../workspace/read-lock-scope.js';

/** Document states a phase-reached line is emitted for by default — every built phase. */
export const DEFAULT_LOGGED_PHASES: DocumentState[] = [
   DocumentState.Parsed,
   DocumentState.IndexedContent,
   DocumentState.ComputedScopes,
   DocumentState.Linked,
   DocumentState.IndexedReferences,
   DocumentState.Validated
];

/**
 * The build reasons the framework stages through
 * {@link HydraniumDocumentBuilder.markNextReason}: the LSP events the update
 * handler dispatches on, `didRelease` for the builds the
 * `DocumentReleaseHandler` runs once the text store has released a document,
 * and `memberRelink` for the follow-up builds a project manager queues to
 * relink a changed project's members. Exposed so a subclass layering reasons
 * of its own keeps the names the framework emits.
 */
export const HYDRANIUM_BUILD_REASONS = Object.freeze({
   didOpen: 'didOpen',
   didChangeContent: 'didChangeContent',
   didChangeWatchedFiles: 'didChangeWatchedFiles',
   didRelease: 'didRelease',
   memberRelink: 'memberRelink'
} as const);

/**
 * Consecutive re-queued builds that leave a waited-on document at the same state
 * before {@link DefaultHydraniumDocumentBuilder.awaitDocumentState} stops re-queuing it.
 * A backstop against spinning builds for a document the builder will never carry
 * to the requested state, not a tuning knob — the first re-queue resolves the
 * case this exists for.
 */
const MAX_STALLED_REQUEUES = 3;

/** Constructor options for {@link HydraniumDocumentBuilder}. */
export interface DocumentBuilderOptions extends LogNameOptions {
   /**
    * Level at which framework-side log lines are emitted, or `'off'` to
    * suppress every framework log line entirely. Default: `'debug'`. Read once
    * at construction to gate phase-listener registration, so it is a plain
    * value — a live change could not register or dispose listeners.
    */
   readonly logLevel?: LogThreshold;
   /**
    * Document states for which a phase-reached line is emitted. Default: every
    * built phase. Read once at construction (it drives listener registration),
    * so it is a plain value.
    */
   readonly loggedPhases?: DocumentState[];
   /**
    * `notifyDocumentPhase` total ms at or above which a per-listener breakdown
    * is logged. Default: `25`. Read per phase, so it accepts a
    * {@link MaybeObservableValue} — pass a constant or bind it to a user setting.
    */
   readonly slowPhaseMs?: MaybeObservableValue<number>;
   /**
    * Per-listener ms at or above which a listener appears in the breakdown.
    * Default: `5`. Read per phase; accepts a {@link MaybeObservableValue}.
    */
   readonly slowListenerMs?: MaybeObservableValue<number>;
   /**
    * `notifyBuildPhase` total ms at or above which the listener-count line is
    * logged. Default: `25`. Read per phase; accepts a {@link MaybeObservableValue}.
    */
   readonly slowBuildMs?: MaybeObservableValue<number>;
   /**
    * Build duration at or above which a build's phase-reached and slow-listener
    * lines are emitted; they are held for the duration of the build and dropped
    * when it finishes faster. Default `0` — no buffering, every line emitted as
    * it is produced, which is the only setting that keeps lines interleaved with
    * the rest of the log in real time.
    *
    * Set it to make a fast rebuild log nothing but its one build line. The
    * decision needs the build's TOTAL duration, so it cannot be made by any
    * per-line hook. Read once per build; accepts a {@link MaybeObservableValue}.
    */
   readonly phaseDetailMs?: MaybeObservableValue<number>;
   /**
    * Refresh cross-document `ComputedScopes` derivations when a referencing
    * document is cascade-rebuilt (see
    * {@link HydraniumDocumentBuilder.resetToState}). An `AstExtension` at
    * `ComputedScopes` that reads a cross-document reference and caches a
    * projection of the target keeps a STALE projection otherwise. Default
    * `false` (Langium's standard reset — no extra work). Adopters whose
    * `ComputedScopes` extensions derive from other documents set `true`, at the
    * cost of one extra `collectLocalSymbols` per cascade-affected document.
    */
   readonly refreshCrossDocumentComputedScopes?: boolean;
}

/** Options for a {@link HydraniumDocumentBuilder.waitUntil} wait on one document. */
export interface WaitUntilOptions {
   /**
    * Reject once the builder gives up carrying the document to the target
    * state. Without it, such a wait stays pending until its token is cancelled.
    */
   readonly rejectWhenStuck?: boolean;
}

/** What {@link HydraniumDocumentBuilder.onBuildEnded} tells a listener. */
export interface BuildEndedEvent {
   /**
    * `true` once a build ran every phase, validating or not; `false` once the
    * lock has drained after builds that threw, cancelled or failed, which
    * share one event.
    */
   readonly completed: boolean;
   /** The completed build, distinct even when overlapping builds use `None`. */
   readonly build?: RunningBuild;
   /**
    * The token the completed build gave its build-phase listeners. Builds
    * started with `None` share it. Use `build` for identity. Unset when
    * `completed` is `false`.
    */
   readonly cancelToken?: CancellationToken;
   /**
    * The tokens the builds that threw since the last such event gave their
    * build-phase listeners. Unset when `completed` is `true`.
    */
   readonly cancelTokens?: readonly CancellationToken[];
}

/**
 * A running `buildDocuments` call, with the documents it builds, the token
 * it builds with and, while its `Linked` phase runs, the ones it links and the
 * ones its build-phase listeners get.
 */
export interface RunningBuild {
   /**
    * `build` when an explicit {@link HydraniumDocumentBuilder.build} started
    * it, such as workspace initialization, else `update`. A build-phase
    * listener reads it through {@link HydraniumDocumentBuilder.buildForBatch}.
    */
   readonly kind: 'build' | 'update';
   readonly documents: LangiumDocument[];
   /** The {@link documents}, for lookups in a batch as large as the workspace. */
   readonly documentSet: Set<LangiumDocument>;
   readonly options: BuildOptions;
   readonly cancelToken: CancellationToken;
   linking?: LangiumDocument[];
   linked?: LangiumDocument[];
   /** The {@link linked} documents, for lookups. */
   linkedSet?: Set<LangiumDocument>;
}

/** Registered through {@link HydraniumDocumentBuilder.onBuildEnded}. */
export type BuildEndedListener = (event: BuildEndedEvent) => void;

/** Registered through {@link HydraniumDocumentBuilder.onDocumentPhaseDelivered}. */
export type DocumentPhaseDeliveredListener = (document: LangiumDocument, version: number) => void;

/** A wait {@link DefaultHydraniumDocumentBuilder.awaitBuilderState} holds until the builder reaches its state. */
export interface BuilderStateWait {
   readonly state: DocumentState;
   /** Settles the wait and stops holding it. */
   readonly resolve: () => void;
}

/**
 * One locked build {@link HydraniumDocumentBuilder.scheduleUpdate} queued,
 * which later requests merge into while it waits and join while it runs.
 */
export interface ScheduledUpdate {
   /** URIs to build, by URI string. Merged requests change it while the write is queued; fixed once it runs. */
   readonly changed: Map<string, URI>;
   /** URIs to delete, by URI string, under the same rule as {@link changed}. */
   readonly deleted: Map<string, URI>;
   /** The latest build reason any merged request gave; staged through {@link HydraniumDocumentBuilder.markNextReason} when the write runs. */
   reason?: string;
   /** The lock's {@link HydraniumWorkspaceLock.writeCancellations} right after this write was queued. */
   readonly cancellations: number;
   /**
    * Set when the write starts to run, so its presence marks a running build:
    * the text version of each changed URI the text store holds at that point.
    */
   takenVersions?: Map<string, number>;
   /** Set with {@link takenVersions}: the clients holding each changed URI in the text store at that point. */
   takenClients?: Map<string, readonly string[]>;
   /** The lock's promise for this write: settles when the build completes or is cancelled. */
   readonly promise: Promise<void>;
}

/**
 * Whether `store` reports the clients holding a document. Checked by shape,
 * because importing the store's class here closes an import cycle.
 */
function tracksClients(store: object | undefined): store is Pick<HydraniumTextDocuments, 'clientsOf'> {
   return store !== undefined && 'clientsOf' in store && typeof store.clientsOf === 'function';
}

function sameClients(taken: readonly string[] | undefined, current: readonly string[]): boolean {
   return taken !== undefined && taken.length === current.length && taken.every((client, i) => client === current[i]);
}

/**
 * Build coordination used by every server head. Replacements must preserve
 * document-phase delivery, version-aware waits and locked updates; phase
 * notification mechanics belong to the implementation.
 */
export interface HydraniumDocumentBuilder extends DocumentBuilder {
   /**
    * Stage a diagnostic reason for the next update; undefined clears a staged
    * reason.
    */
   markNextReason(reason: string | undefined): void;
   /**
    * Notify only after every listener of the document phase has run without
    * cancellation skipping one. Include the text version those listeners
    * observed, even if a listener subsequently changed it.
    */
   onDocumentPhaseDelivered(state: DocumentState, listener: DocumentPhaseDeliveredListener): Disposable;
   /**
    * Notify after a completed build, or after the lock drains following failed
    * builds. Failures before one drain may share a notification. Listeners run
    * synchronously and must not await another build.
    */
   onBuildEnded(listener: BuildEndedListener): Disposable;
   /**
    * Whether an explicit build is synchronously invoking onUpdate listeners.
    * Read before the listener’s first await to distinguish that path from
    * update. A build-phase listener reads {@link RunningBuild.kind} instead.
    */
   isInsideBuildUpdate(): boolean;
   /**
    * Resolves without rejection once every active build has ended; undefined
    * between builds. Overlapping builds remain represented until the last ends.
    */
   readonly activeBuild: Promise<void> | undefined;
   /** Describe the document and active build state for timeout diagnostics. */
   formatBuildStatus(uri: URI): string;
   /**
    * The final phase reached by rebuilds under the current validation policy.
    * Must not name a phase those rebuilds never reach, or callers waiting for
    * settled writes cannot finish.
    */
   finalBuildState(): DocumentState;
   /**
    * Whether the build carrying this document validates it. Before a running
    * build’s first phase, answer for the last build that carried it.
    */
   shouldValidateDocument(document: LangiumDocument): boolean;
   /**
    * Wait for the workspace, or the document at uri, to reach the phase.
    * Requeue a document that no build carries; rejectWhenStuck allows document
    * waits to reject when repeated builds cannot advance it.
    */
   waitUntil(state: DocumentState, cancelToken?: CancellationToken): Promise<void>;
   /**
    * Wait for the workspace, or the document at uri, to reach the phase.
    * Requeue a document that no build carries; rejectWhenStuck allows document
    * waits to reject when repeated builds cannot advance it.
    */
   waitUntil(state: DocumentState, uri?: URI, cancelToken?: CancellationToken, options?: WaitUntilOptions): Promise<URI>;
   /**
    * Schedule changed and deleted URIs under the workspace write lock. The
    * promise settles when the carrying build ends, including cancellation.
    * Coincident requests may share a build; when merged, the latest change or
    * deletion of a URI and latest supplied reason win.
    */
   scheduleUpdate(changed: URI[], deleted: URI[], reason?: string): Promise<void>;
   /**
    * Return the owning build while its phase batch is being delivered,
    * including across listener awaits; otherwise undefined. Its
    * {@link RunningBuild.kind} tells an explicit build from an update.
    */
   buildForBatch(documents: readonly LangiumDocument[]): RunningBuild | undefined;
   /**
    * Refresh a dependent after cause changed during a Linked phase listener.
    * Reuse the cause’s running build and its later indexing and validation.
    * Return whether the document reached Linked; return false when no running
    * build can carry it or it remains unlinked.
    */
   relinkInRunningBuild(document: LangiumDocument, cause: LangiumDocument, cancelToken: CancellationToken): Promise<boolean>;
   /**
    * Reparse from the current shared text, else disk, into the same document at
    * Parsed. The caller holds the write lock and updates the authoritative text
    * first.
    */
   reparse(document: LangiumDocument, cancelToken?: CancellationToken): Promise<void>;
   /**
    * Reparse and link in place through Linked, rerunning per-document
    * derivations. The caller is inside the Linked build phase, which carries
    * later phases, and must also relink dependents whose nodes became stale.
    */
   reparseAndRelink(document: LangiumDocument, cancelToken?: CancellationToken): Promise<void>;
}

/**
 * Extends Langium's {@link DefaultDocumentBuilder} with:
 *
 * - **Bug-fixes** (always on): an {@link awaitDocumentState} that waits where
 *   the default rejects (re-queuing, under the workspace lock, a document no
 *   build will carry), an {@link awaitBuilderState} that resolves once a
 *   phase ends, whether armed during its notification or on a phase no
 *   document reached, a {@link prepareBuild} that keeps a cancelled
 *   non-validating build from suppressing validation, and a
 *   {@link shouldRelink} that never judges a document unaffected on an index
 *   that does not describe it.
 * - **Shared locked builds** ({@link scheduleUpdate}): build requests that
 *   coincide share one locked build instead of cancelling each other.
 * - **URI handling** (always on): directory-aware flattening and cascade
 *   deletes in {@link update}, plus the CST-rehydration and cross-document
 *   refresh resets in {@link resetToState}.
 * - **In-place rebuild helpers** — {@link reparse} and
 *   {@link reparseAndRelink} — for a build-phase listener that mutated a
 *   document's AST and must reconcile it within the same build.
 * - **Diagnostic dedupe** at `Validated` ({@link dedupeDiagnostics}), followed
 *   by the **one server-side message render** every head inherits
 *   ({@link renderDiagnostics}).
 * - **Build sessions** ({@link BuildSession}): each `update` / `build` call is
 *   one correlated unit carrying an id, a trigger label, a start time and
 *   cancellation lineage, so every line of a rebuild reads as belonging to it
 *   and a preempted build is distinguishable from the winner.
 * - **Logging instrumentation** (default on, opt-out via `logLevel: 'off'`):
 *   a per-build line, phase-reached lines, slow-listener breakdowns on
 *   `notifyDocumentPhase`, and slow-build-phase totals on `notifyBuildPhase`.
 *
 * Adopters extend this class — the configuration knobs cover what most
 * adopters need; the `format*Line` methods, `formatUri`, and
 * `collectDeletedURIs` are protected so subclasses can customise wording or
 * domain-aware cascades without re-implementing surrounding logic. An adopter
 * with build-scoped state of its own subclasses {@link BuildSession} and
 * overrides {@link createBuildSession}, which puts that state under the same
 * preemption-correct teardown rather than a reimplementation of it.
 */
export class DefaultHydraniumDocumentBuilder extends DefaultDocumentBuilder implements HydraniumDocumentBuilder {
   protected readonly tracer: Tracer;
   /** Plain — read once at construction to gate phase-listener registration. */
   protected readonly logLevel: LogThreshold;
   /** Plain — read once at construction; drives which phases get a listener. */
   protected readonly loggedPhases: DocumentState[];
   /** Live slow-phase-total threshold; read `.value` per phase. */
   protected readonly slowPhaseMs: ObservableValue<number>;
   /** Live per-listener threshold; read `.value` per phase. */
   protected readonly slowListenerMs: ObservableValue<number>;
   /** Live slow-build-phase-total threshold; read `.value` per phase. */
   protected readonly slowBuildMs: ObservableValue<number>;
   /** Live phase-detail buffering threshold; read `.value` once per build, onto the session. */
   protected readonly phaseDetailMs: ObservableValue<number>;
   protected readonly uriPolicy: DocumentUriPolicy;
   protected readonly clock: Clock;
   protected readonly messageRenderer: MessageRenderer;
   /** The lock {@link scheduleUpdate} builds under. */
   protected readonly workspaceLock: HydraniumWorkspaceLock;
   /** The latest write {@link scheduleUpdate} queued, until it ends; see {@link ScheduledUpdate}. */
   protected scheduledUpdate?: ScheduledUpdate;
   /** Narrower handle on the same registry as the inherited `serviceRegistry`, for {@link HydraniumServiceRegistry.registrations}. */
   protected readonly languageRegistry: HydraniumServiceRegistry;
   protected languageFileExtensions: string[] = [];
   /** {@link HydraniumServiceRegistry.registrations} {@link languageFileExtensions} was built at; `-1` until first built. */
   protected cachedRegistrations = -1;
   /** Running since the last phase was reached, or since the active build started. */
   protected sinceLastPhase?: Stopwatch;
   /** Resolved from {@link DocumentBuilderOptions.refreshCrossDocumentComputedScopes}. */
   protected readonly refreshCrossDocumentComputedScopes: boolean;
   /** LSP event name (e.g. `'didChangeWatchedFiles'`) staged for the next `update()` call. */
   protected pendingUpdateReason?: string;
   /**
    * The build currently in progress, or `undefined` between builds.
    *
    * A subclass carrying its own build-scoped state returns a {@link BuildSession}
    * subclass from {@link createBuildSession} and narrows this with a typeguard
    * where it reads that state — rather than redeclaring the field, whose
    * initialiser would run after `super()` and clear a session opened during
    * construction.
    */
   protected activeSession?: BuildSession;
   /** Set while an explicit {@link build} calls the `onUpdate` listeners, see {@link isInsideBuildUpdate}. */
   protected insideBuildUpdate = false;
   /** The arrays an explicit {@link build} hands to {@link buildDocuments}, which marks their builds `build`. */
   protected readonly explicitBuildBatches = new WeakSet<readonly LangiumDocument[]>();
   /** How many builds have started and not ended. */
   protected runningBuilds = 0;
   /** Resolved once {@link runningBuilds} drops back to zero. Set while it is above. */
   protected runningBuildsEnded?: Deferred<void>;
   /** Each running {@link buildDocuments} call. Read by {@link relinkInRunningBuild}, which adds to all three arrays. */
   protected readonly runningBuildDocuments = new Set<RunningBuild>();
   /** Phase arrays retain their owner across awaits, including passes before integrity. */
   protected readonly buildsByBatch = new WeakMap<readonly LangiumDocument[], RunningBuild>();
   /**
    * `traceId` of the last build that ended in cancellation, for the successor's
    * "cancels #N" tag. Held here rather than on a session because the session
    * that carries it is already gone by the time its successor is opened.
    */
   protected lastCancelledTraceId?: number;
   /** Registered through {@link onDocumentPhaseDelivered}, by phase. */
   protected readonly documentPhaseDeliveredListeners = new MultiMap<DocumentState, DocumentPhaseDeliveredListener>();
   /** Registered through {@link onBuildEnded}. */
   protected readonly buildEndedListeners = new Set<BuildEndedListener>();
   /** Held by {@link awaitBuilderState} until {@link runCancelable} sees their state reached. */
   protected readonly builderStateWaits = new Set<BuilderStateWait>();
   /** Set while the lock read {@link checkWaitsOnceDrained} queued has not run. */
   protected drainCheckQueued = false;
   /** The tokens of the builds that threw, until {@link checkWaitsOnceDrained} tells them. */
   protected readonly thrownBuildTokens = new Set<CancellationToken>();
   /** A thunk: a version-sync service whose constructor reads the builder would otherwise be a cycle. */
   protected readonly versionSyncService: () => VersionSyncService;
   /** A thunk: a residency service whose constructor reads the builder would otherwise be a cycle. */
   protected readonly cstResidency: () => CstResidencyService;
   protected readonly modelLedger: ModelLedger;

   constructor(services: ServerSharedServicesMinimal, options: DocumentBuilderOptions = {}) {
      super(services);
      this.languageRegistry = services.ServiceRegistry;
      this.uriPolicy = services.workspace.DocumentUriPolicy;
      this.clock = services.Clock;
      this.messageRenderer = services.MessageRenderer;
      this.workspaceLock = services.workspace.WorkspaceLock;
      this.versionSyncService = () => services.workspace.VersionSyncService;
      this.cstResidency = () => services.workspace.CstResidencyService;
      this.modelLedger = services.workspace.ModelLedger;
      this.tracer = services.Tracer.for(options.logName ?? 'DocumentBuilder').trace('instantiated');
      this.logLevel = options.logLevel ?? 'debug';
      this.loggedPhases = options.loggedPhases ?? DEFAULT_LOGGED_PHASES;
      this.slowPhaseMs = ObservableValue.from(options.slowPhaseMs ?? 25);
      this.slowListenerMs = ObservableValue.from(options.slowListenerMs ?? 5);
      this.slowBuildMs = ObservableValue.from(options.slowBuildMs ?? 25);
      this.phaseDetailMs = ObservableValue.from(options.phaseDetailMs ?? 0);
      this.refreshCrossDocumentComputedScopes = options.refreshCrossDocumentComputedScopes ?? false;
      if (this.logLevel !== 'off') {
         this.registerPhaseListeners();
      }
   }

   // ============================================================
   // Public API — observability primitives
   // ============================================================

   /**
    * Stage an LSP event name for the next `update()` call. Adopters call before
    * the update fires; `HydraniumDocumentUpdateHandler` does it for the LSP
    * events, and the release handler for the builds that follow a release.
    *
    * The framework stages the value and never reads it back. The consumer is a
    * subclass overriding the build logging, which takes
    * {@link pendingUpdateReason}, clears it, and tags its build line with the
    * event that caused the build. So a grep of this repo alone shows a write
    * with no read — that is the seam working, not a dead field.
    */
   markNextReason(reason: string | undefined): void {
      this.pendingUpdateReason = reason;
   }

   /**
    * Call `listener` with a document once every {@link onDocumentPhase}
    * listener of `state` ran for it and none was skipped by cancellation, and
    * with the text version the phase listeners were called at. A write during
    * them moves the document's own version on, past what they saw.
    *
    * Only here is it known what the phase listeners delivered. Langium sets the
    * document's state before it notifies, and a cancel between two listeners
    * skips the rest, leaving the document at the phase with those listeners
    * never run and nothing to run them later. A build-phase listener comes too
    * late: a cancel after this document but before the batch ends skips it,
    * although every listener of this document ran.
    */
   onDocumentPhaseDelivered(state: DocumentState, listener: DocumentPhaseDeliveredListener): Disposable {
      this.documentPhaseDeliveredListeners.add(state, listener);
      return Disposable.create(() => this.documentPhaseDeliveredListeners.delete(state, listener));
   }

   /**
    * Call `listener` when a build ends: once it has run every phase, which
    * Langium's `onBuildPhase` cannot tell for a build that validates nothing,
    * and once the lock has drained after builds that threw. Builds that throw
    * before that drain share one call, so this does not count builds.
    *
    * A listener runs synchronously, inside the build or inside the lock read
    * that waits for the drain, so it must not wait on a build. One that
    * throws is logged and skipped; the build and the other listeners go on.
    * An async one is not awaited, and its rejection is logged.
    */
   onBuildEnded(listener: BuildEndedListener): Disposable {
      this.buildEndedListeners.add(listener);
      return Disposable.create(() => this.buildEndedListeners.delete(listener));
   }

   /** Tell every {@link buildEndedListeners} entry, each in isolation. */
   protected notifyBuildEnded(event: BuildEndedEvent): void {
      const report = (error: unknown): void => {
         this.tracer.error(`A build-ended listener failed: ${describeErrorWithStack(error)}`);
      };
      for (const listener of [...this.buildEndedListeners]) {
         try {
            const result: unknown = listener(event);
            // An async listener rejects after this returns.
            if (isPromiseLike(result)) {
               Promise.resolve(result).catch(report);
            }
         } catch (error: unknown) {
            report(error);
         }
      }
   }

   /**
    * Whether an explicit {@link build}, rather than {@link update}, is calling
    * the `onUpdate` listeners. Langium calls them from both. A listener reads
    * this before its first await, since it is set only while `build` runs
    * synchronously, which reaches the listeners. That makes it exact while
    * builds overlap. Langium calls these listeners before the calling build's
    * {@link RunningBuild} exists, so its {@link RunningBuild.kind} cannot
    * answer here. A build-phase listener reads that instead.
    */
   isInsideBuildUpdate(): boolean {
      return this.insideBuildUpdate;
   }

   /**
    * Resolves once no build is in progress, however each ended, and never
    * rejects. It is `undefined` between builds. During a queued lock read no
    * locked build runs, so a build seen there runs outside the lock. Builds
    * that overlap count until the last of them ends.
    */
   get activeBuild(): Promise<void> | undefined {
      return this.runningBuildsEnded?.promise;
   }

   /**
    * Diagnostic snapshot for use in timeout/error messages around document
    * state.
    *
    * Public rather than `protected`, against the default for a `format*`
    * helper: the GLSP head reads it off the shared services tree to build its
    * own diagnostics, and a cross-package caller cannot reach a `protected`
    * member. Narrowing it would move that formatting into the caller and
    * duplicate what this already knows.
    */
   formatBuildStatus(uri: URI): string {
      // Canonicalize at the door (like every other document-lookup): a caller may
      // hold a divergent spelling (e.g. a GLSP state's symlink `_sourceUri`) while
      // the document is keyed by its real path.
      const doc = this.langiumDocuments.getDocument(UriUtils.toUri(this.uriPolicy.canonicalUri(uri)));
      const docState = doc ? DocumentState[doc.state] : 'unknown (document not loaded)';
      const lastPhase = this.sinceLastPhase ? `${Math.round(this.sinceLastPhase.elapsedMs)}ms ago` : 'no phase observed';
      return `current state: '${docState}', last phase: ${lastPhase}, active build: ${this.formatSession(this.activeSession)}`;
   }

   /**
    * The last phase a rebuild reaches under {@link updateBuildOptions}:
    * `Validated`, or {@link IntegrityService.SettledState} when rebuilds do
    * not validate, since no build then reaches `Validated` and a wait for it
    * would never end. A document a `shouldValidate` override skips stops
    * short of it; waiting on it is this builder's to resolve. An override that
    * returns a phase rebuilds never reach makes every wait for it hang, the
    * session writes that answer at it included.
    */
   finalBuildState(): DocumentState {
      return this.updateBuildOptions.validation ? DocumentState.Validated : IntegrityService.SettledState;
   }

   /**
    * Whether the build that carries `document` validates it, as Langium's
    * protected `shouldValidate` decides. One it does not validate ends that
    * build at `IndexedReferences`. Answers for the running build once its
    * first phase has started, and before that for the build that last
    * carried `document`.
    */
   shouldValidateDocument(document: LangiumDocument): boolean {
      return this.shouldValidate(document);
   }

   /** Render a session for a status line. `undefined` — no build in progress — reads as `none`. */
   protected formatSession(session: BuildSession | undefined): string {
      if (!session) {
         return 'none';
      }
      const id = session.traceId !== undefined ? `#${session.traceId}` : 'untimed';
      return `${id} (${session.trigger}, ${Math.round(session.sinceStart.elapsedMs)}ms in)`;
   }

   // ============================================================
   // Bug-fixes (always on)
   // ============================================================

   /**
    * Resolve once the document at `uri` reaches `state`, or without `uri`, once
    * the workspace does. A wait on `uri` re-queues a document no build is
    * carrying, as {@link awaitDocumentState} describes.
    */
   override waitUntil(state: DocumentState, cancelToken?: CancellationToken): Promise<void>;
   override waitUntil(state: DocumentState, uri?: URI, cancelToken?: CancellationToken, options?: WaitUntilOptions): Promise<URI>;
   override waitUntil(
      state: DocumentState,
      uriOrToken?: URI | CancellationToken,
      cancelToken?: CancellationToken,
      options: WaitUntilOptions = {}
   ): Promise<URI | void> {
      return URI.isUri(uriOrToken)
         ? this.awaitDocumentState(state, uriOrToken, cancelToken ?? CancellationToken.None, options)
         : super.waitUntil(state, uriOrToken);
   }

   /**
    * Two edge cases the default Langium implementation rejects on:
    * - Document below target state with no build active (newly-created file):
    *   wait for the next build instead of rejecting with "workspace state
    *   already Validated".
    * - Document at target state but build active and state may regress: wait
    *   for phase notification instead of resolving immediately on stale state.
    *
    * When the document is already at target state and no regression is in
    * progress, resolves immediately — avoids deadlocks where callers inside
    * `onDocumentPhase` callbacks would block the active build otherwise.
    *
    * Replacing Langium's rejection with a wait makes the wait's liveness this
    * class's responsibility: a listener can only fire if some build is still
    * going to reach `state`. So the wait re-queues the document whenever
    * {@link isOrphaned} holds: once when it is armed, and again after every
    * build that completes (see {@link buildDocuments}). The second check is
    * the one a wait armed during a build needs, since only the build's end
    * shows whether it left the document behind; Langium's `onBuildPhase` for
    * `Validated` cannot serve, as it stays silent for a build that validates
    * nothing, such as the workspace's initial one. A build that throws is
    * checked once the lock drains instead (see {@link checkWaitsOnceDrained}):
    * whatever cancelled it may build nothing. Re-queuing stops after
    * {@link MAX_STALLED_REQUEUES} builds that fail to advance the document, so a
    * document the builder will never carry to `state` degrades to a pending wait
    * plus a warning rather than an endless build loop. With `rejectWhenStuck`,
    * the wait rejects instead, both then and once
    * `VersionSyncService.requestRecoveryBuild` gives up a re-queued build.
    *
    * A wait for `Validated` on a document that a validating build skips
    * resolves once that build has indexed its references, without diagnostics:
    * see {@link skipsValidation}. Waiting on would never end, and re-queuing
    * would skip it again.
    *
    * A re-queued build takes the {@link HydraniumWorkspaceLock} (see
    * {@link requeueOrphaned}), so a caller that awaits this wait while it holds
    * the lock, inside a read or write action, deadlocks on a document that needs
    * a re-queue: the build waits for that action to end. Await it outside the
    * lock.
    */
   protected override awaitDocumentState(
      state: DocumentState,
      uri: URI,
      cancelToken: CancellationToken,
      { rejectWhenStuck = false }: WaitUntilOptions = {}
   ): Promise<URI> {
      const document = this.langiumDocuments.getDocument(uri);
      if (!document) {
         return super.awaitDocumentState(state, uri, cancelToken);
      }
      if (document.state >= state || (state === DocumentState.Validated && this.skipsValidation(document))) {
         return Promise.resolve(uri);
      }
      const waitFor = `A wait for ${this.formatUri(uri)} to reach '${DocumentState[state]}'`;
      // A refused wait drops its listeners. A recovery build it queued runs on.
      let abandon: () => void = () => undefined;
      return refuseWaitInRead(
         waitFor,
         new Promise<URI>((resolve, reject) => {
            // Re-queues since the document last advanced. A re-queue is only ever
            // worth repeating if the previous one made progress: repeating it for a
            // document the builder will never carry to `state` — an adopter
            // narrowing `shouldValidate`, say — would spin builds forever, since
            // each build's own completion is what re-triggers the branch below.
            // Bounded rather than one-shot because a re-queue legitimately fails to
            // land while a busy workspace keeps cancelling builds.
            let stalledRequeues = 0;
            let lastRequeueState: DocumentState | undefined;
            let settled = false;
            let cancelled = false;
            const giveUp = (reason: string, cause?: unknown): void => {
               cleanup();
               reject(
                  new Error(
                     `Gave up building ${this.formatUri(uri)} to '${DocumentState[state]}' ` +
                        `(at '${DocumentState[document.state]}'): ${reason}`,
                     { cause }
                  )
               );
            };
            const requeue = (reason: string): void => {
               if (document.state === lastRequeueState) {
                  if (++stalledRequeues > MAX_STALLED_REQUEUES) {
                     const stalled = `${stalledRequeues} builds did not advance it`;
                     if (rejectWhenStuck) {
                        giveUp(stalled);
                        return;
                     }
                     this.tracer
                        .withUri(uri.toString())
                        .warn(
                           `Giving up re-queuing ${this.formatUri(uri)}: stuck at '${DocumentState[document.state]}', needs ` +
                              `'${DocumentState[state]}' after ${stalled}. The wait now depends on its cancellation token.`
                        );
                     return;
                  }
               } else {
                  stalledRequeues = 0;
                  lastRequeueState = document.state;
               }
               // Outside the caller's read, since the wait listens for the build rather than awaiting this request.
               runInReadLockScope(() => this.requeueOrphaned(document, state, reason), undefined).catch((error: unknown) => {
                  const line = `A recovery build of ${this.formatUri(uri)} failed. ${describeErrorWithStack(error)}`;
                  if (rejectWhenStuck && !settled) {
                     giveUp('its recovery build failed', error);
                  } else if (settled && !cancelled) {
                     // The wait ended with an outcome its caller reports, and the retry warned.
                     this.tracer.withUri(uri.toString()).debug(line);
                  } else {
                     // The waiter has gone, or waits on its cancellation token alone, so nothing else reports this.
                     this.tracer.withUri(uri.toString()).error(line);
                  }
               });
            };
            const phaseDisposable = this.onDocumentPhase(
               state,
               labelPhaseListener((doc: LangiumDocument): void => {
                  if (UriUtils.equals(doc.uri, uri)) {
                     cleanup();
                     resolve(doc.uri);
                  }
               }, 'awaitDocumentState')
            );
            // The phase after which a validating build either validates the
            // document or has skipped it.
            const skipDisposable =
               state === DocumentState.Validated
                  ? this.onDocumentPhase(
                       DocumentState.IndexedReferences,
                       labelPhaseListener((doc: LangiumDocument): void => {
                          if (UriUtils.equals(doc.uri, uri) && this.skipsValidation(doc)) {
                             cleanup();
                             resolve(doc.uri);
                          }
                       }, 'awaitDocumentState.skipsValidation')
                    )
                  : Disposable.create(() => undefined);
            const buildEnded = ({ completed }: BuildEndedEvent): void => {
               if (document.state >= state || (state === DocumentState.Validated && this.skipsValidation(document))) {
                  cleanup();
                  resolve(uri);
               } else if (completed ? this.isOrphaned(document, state) : this.activeSession === undefined) {
                  // No build is left to carry the document to `state`. Either
                  // check fails only while an unlocked build still runs. That
                  // build carries the document or ends here too.
                  requeue(completed ? 'build ended short of the target' : 'build ended early');
               }
            };
            const buildDisposable = this.onBuildEnded(buildEnded);
            const cancelDisposable = cancelToken.onCancellationRequested(() => {
               cancelled = true;
               cleanup();
               reject(OperationCancelled);
            });
            const cleanup = (): void => {
               settled = true;
               phaseDisposable.dispose();
               skipDisposable.dispose();
               buildDisposable.dispose();
               cancelDisposable.dispose();
            };
            // Refused, the waiter has gone, as for a cancellation.
            abandon = () => {
               cancelled = true;
               cleanup();
            };
            // Orphaned BEFORE the wait was armed: the build that would have
            // advanced this document has already finished, so none of these
            // listeners fires until some other build runs. Re-queue now — the listeners are
            // registered, so the resulting build resolves this wait.
            // With `rejectWhenStuck`, also a document a failed build left behind:
            // no build ends to re-queue it, so the wait would never give up.
            if (this.isOrphaned(document, state) || (rejectWhenStuck && this.activeSession === undefined)) {
               requeue('quiescent builder');
            }
         }),
         this.workspaceLock,
         () => abandon()
      );
   }

   /**
    * Whether the build that carries or last carried `document` has indexed its
    * references, asks for validation, and still skips it, which is an override
    * of `shouldValidate` excluding it. A build that does not ask for
    * validation, such as the workspace's initial one, is not a skip: the next
    * validating build validates the document. Nor is a document below
    * `IndexedReferences`: the build writes its options before the first phase,
    * so the document would pass for skipped before it is even parsed.
    */
   protected skipsValidation(document: LangiumDocument): boolean {
      return (
         document.state >= DocumentState.IndexedReferences &&
         Boolean(this.getBuildOptions(document).validation) &&
         !this.shouldValidate(document)
      );
   }

   /**
    * Whether no build will advance `document` to `state`, so a wait on it can
    * only be resolved by starting one.
    *
    * `currentState` is the target phase the builder last *completed*, and both
    * `build` and `update` reset it to `Changed` before stepping the phases — so
    * `currentState >= state` means the workspace has already passed `state`
    * without carrying this document along, rather than being on its way there.
    * That is precisely the condition Langium's `awaitDocumentState` rejects on;
    * this class waits instead, and therefore has to schedule the build itself.
    *
    * The common cause is benign: workspace initialization builds with Langium's
    * default `initialBuildOptions`, whose `validation` is unset, which
    * leaves every document at `IndexedReferences` while the builder's own
    * `currentState` still advances to `Validated` (the validation phase runs
    * over an empty document list). Any first read that wants diagnostics — a
    * one-shot data-head read, a CLI query, `ModelService.validated` — lands
    * here. A read that arrives while that build still runs finds `currentState`
    * below `state`, so this holds for it only once the build has ended, which
    * is why {@link awaitDocumentState} asks again then.
    */
   protected isOrphaned(document: LangiumDocument, state: DocumentState): boolean {
      return document.state < state && this.currentState >= state;
   }

   /**
    * Resolve once `currentState` reaches `state`, which {@link runCancelable}
    * checks after every phase.
    *
    * Langium's waits for `onBuildPhase(state)`, which never fires for a wait
    * armed while that phase notifies its listeners: the notification calls a
    * copy of the listener list taken before it yields to the event loop, and
    * `currentState` is raised only after it. Nor does it fire for a phase no
    * document reached. Either way the wait never ends, and neither does the
    * request Langium holds on it.
    */
   protected override awaitBuilderState(state: DocumentState, cancelToken: CancellationToken): Promise<void> {
      if (this.currentState >= state) {
         return Promise.resolve();
      }
      if (cancelToken.isCancellationRequested) {
         return Promise.reject(OperationCancelled);
      }
      let settle: (outcome: () => void) => void = () => undefined;
      return refuseWaitInRead(
         `A wait for the builder to reach '${DocumentState[state]}'`,
         new Promise<void>((resolve, reject) => {
            settle = outcome => {
               this.builderStateWaits.delete(wait);
               cancelled.dispose();
               outcome();
            };
            const wait: BuilderStateWait = { state, resolve: () => settle(resolve) };
            const cancelled = cancelToken.onCancellationRequested(() => settle(() => reject(OperationCancelled)));
            this.builderStateWaits.add(wait);
         }),
         this.workspaceLock,
         () => settle(() => undefined)
      );
   }

   /**
    * The running build that `cancelToken` names when `state` is `Linked`.
    * Undefined when builds sharing `None` overlap, as either could be the one
    * linking.
    */
   protected linkingBuild(cancelToken: CancellationToken, state: DocumentState): RunningBuild | undefined {
      if (state !== DocumentState.Linked) {
         return undefined;
      }
      const builds = [...this.runningBuildDocuments].filter(running => running.cancelToken === cancelToken);
      return builds.length === 1 ? builds[0] : undefined;
   }

   /**
    * Mirrors DefaultDocumentBuilder.runCancelable to attach each notification
    * batch to its owner before listeners await. Keep its phase progression
    * and cancellation checks in step with upstream. Forward `build` when
    * overriding this method with a copied or filtered batch.
    */
   protected override async runCancelable(
      documents: LangiumDocument[],
      targetState: DocumentState,
      cancelToken: CancellationToken,
      callback: (document: LangiumDocument) => unknown,
      build?: RunningBuild
   ): Promise<void> {
      const owner = build ?? this.buildForBatch(documents);
      const linking = this.linkingBuild(cancelToken, targetState);
      if (linking !== undefined) {
         linking.linking = documents;
      }
      try {
         for (const document of documents) {
            if (document.state < targetState) {
               await interruptAndCheck(cancelToken);
               await callback(document);
               document.state = targetState;
               await this.notifyDocumentPhase(document, targetState, cancelToken);
            }
         }
         const targetStateDocs = documents.filter(document => document.state === targetState);
         if (owner !== undefined) {
            this.buildsByBatch.set(targetStateDocs, owner);
         }
         try {
            await this.notifyBuildPhase(targetStateDocs, targetState, cancelToken, owner);
         } finally {
            if (owner !== undefined) {
               this.buildsByBatch.delete(targetStateDocs);
            }
         }
         this.currentState = targetState;
      } finally {
         if (linking !== undefined) {
            linking.linking = undefined;
            linking.linked = undefined;
            linking.linkedSet = undefined;
         }
      }
      for (const wait of this.builderStateWaits) {
         if (this.currentState >= wait.state) {
            wait.resolve();
         }
      }
   }

   /**
    * Schedule a build for a document no in-flight build will advance, through
    * `VersionSyncService.requestRecoveryBuild`: from a {@link HydraniumWorkspaceLock} read, so
    * the build neither runs beside a locked one nor cancels the build a
    * re-queue is fired from, and skipped if a write that ran meanwhile carried
    * the document to `state`. The waiter resolves off the resulting phase
    * notification; the promise only tells it whether the build was given up.
    */
   protected requeueOrphaned(document: LangiumDocument, state: DocumentState, reason: string): Promise<void> {
      const tracer = this.tracer.withUri(document.uri.toString());
      tracer.debug(`Re-queuing orphaned document (at '${DocumentState[document.state]}', needs '${DocumentState[state]}'): ${reason}`);
      return this.versionSyncService().requestRecoveryBuild(document.uri, {
         // Skipped on purpose: a waiting caller is answered sooner, at the cost
         // of a possible duplicate build once the debounce fires.
         ignoreDeferred: true,
         stillNeeded: () => document.state < state
      });
   }

   // ============================================================
   // Scheduled updates — one locked build for requests that coincide
   // ============================================================

   /**
    * Build `changed` and `deleted` under the {@link HydraniumWorkspaceLock}, as
    * `workspaceLock.write(token => update(changed, deleted, token))` would,
    * except where the build this method queued last already carries the
    * request. The promise settles when the build that carries the request
    * ends, completed or cancelled, as the lock's own promise does.
    *
    * Without it, requests that coincide cancel each other: each lock write
    * cancels the one before it, after Langium's `update` has already reset the
    * documents, scanned the workspace for relinking and called every
    * `onUpdate` listener.
    *
    * - **Queued, not yet running:** the request merges into it, so nothing is
    *   cancelled. The later of a change and a deletion of one URI wins, so
    *   each URI reaches `update` in one list only: a file deleted and written
    *   again before the build starts is a change.
    * - **Running:** the request joins it only when {@link canJoinRunningUpdate}
    *   holds, which keeps an edit made while it runs cancelling it.
    * - **Otherwise,** or when anything else has cancelled that write since it
    *   was queued, a new write, which cancels the running build as any lock
    *   write does.
    *
    * `reason` is staged through {@link markNextReason} when the write runs. The
    * latest reason of a merged request wins, as it does in the update
    * handler's own debounced burst; a joining request's reason is dropped, since
    * the build it joins has already started. A request without one leaves a
    * reason staged by the caller in place.
    *
    * A caller that must run code of its own inside the write action takes the
    * lock itself, and forgoes the sharing. The lock's cancellation counter
    * prevents a request from joining a write that can no longer complete.
    */
   scheduleUpdate(changed: URI[], deleted: URI[], reason?: string): Promise<void> {
      const uris = [...changed, ...deleted];
      const documents = uris.length === 1 ? this.formatUri(uris[0]) : `${uris.length} documents`;
      return refuseWaitInRead(`A build of ${documents}`, this.requestUpdate(changed, deleted, reason), this.workspaceLock);
   }

   /** {@link scheduleUpdate} without the read check. */
   protected requestUpdate(changed: URI[], deleted: URI[], reason?: string): Promise<void> {
      const lock = this.workspaceLock;
      const scheduled = this.scheduledUpdate;
      if (scheduled && scheduled.cancellations === lock.writeCancellations) {
         if (!scheduled.takenVersions) {
            for (const uri of changed) {
               scheduled.changed.set(uri.toString(), uri);
               scheduled.deleted.delete(uri.toString());
            }
            for (const uri of deleted) {
               scheduled.deleted.set(uri.toString(), uri);
               scheduled.changed.delete(uri.toString());
            }
            scheduled.reason = reason ?? scheduled.reason;
            return scheduled.promise;
         }
         if (this.canJoinRunningUpdate(scheduled, changed, deleted)) {
            return scheduled.promise;
         }
      }
      // The action runs on a later tick, by which time `request` is assigned.
      const promise = lock.write(token => this.runScheduledUpdate(request, token));
      const request: ScheduledUpdate = {
         changed: new Map(changed.map(uri => [uri.toString(), uri])),
         deleted: new Map(deleted.map(uri => [uri.toString(), uri])),
         reason,
         cancellations: lock.writeCancellations,
         promise
      };
      this.scheduledUpdate = request;
      return promise;
   }

   /**
    * Whether a request for `changed` and `deleted` is carried by the running
    * `scheduled` build, whose write nothing has cancelled: the request deletes
    * nothing, and each changed URI is one the build took, held by the text
    * store at the version it had when the build started.
    *
    * Each condition keeps a request from joining a build that would miss its
    * change. Text that moved since the start may be newer than what the build
    * parsed; a URI the text store does not hold is read from its file, which
    * may have changed after the build read it; and a deletion may concern a
    * document the build has already built. A joined request is also absent
    * from the running `update`'s `onUpdate` call, which reported the store as
    * it was when the build started; at an unchanged version that is the store
    * the request sees.
    *
    * The clients holding each URI must be unchanged too. Phase listeners that
    * ask who holds a document, such as the push to an editor, may already have
    * run for it, so a client that attached since would get no build that sees it.
    */
   protected canJoinRunningUpdate(scheduled: ScheduledUpdate, changed: URI[], deleted: URI[]): boolean {
      const taken = scheduled.takenVersions;
      const takenClients = scheduled.takenClients;
      if (!taken || deleted.length > 0) {
         return false;
      }
      return changed.every(
         uri =>
            taken.has(uri.toString()) &&
            taken.get(uri.toString()) === this.textDocuments?.get(uri)?.version &&
            sameClients(takenClients?.get(uri.toString()), this.clientsHolding(uri))
      );
   }

   /** The clients holding `uri` in the text store, or none when the store does not track them. */
   protected clientsHolding(uri: URI): readonly string[] {
      const store = this.textDocuments;
      return tracksClients(store) ? store.clientsOf(uri.toString()) : [];
   }

   /**
    * The write action of a {@link scheduleUpdate}: freeze the request, record
    * what it takes, stage its reason and run `update`. Releases
    * {@link scheduledUpdate} inside the lock, whatever throws, so a request
    * arriving after the build ends starts a write of its own rather than
    * joining a build that is over.
    */
   protected async runScheduledUpdate(request: ScheduledUpdate, token: CancellationToken): Promise<void> {
      try {
         const taken = new Map<string, number>();
         const takenClients = new Map<string, readonly string[]>();
         for (const [key, uri] of request.changed) {
            const version = this.textDocuments?.get(uri)?.version;
            if (version !== undefined) {
               taken.set(key, version);
            }
            takenClients.set(key, this.clientsHolding(uri));
         }
         request.takenClients = takenClients;
         request.takenVersions = taken;
         if (request.reason !== undefined) {
            this.markNextReason(request.reason);
         }
         await this.update([...request.changed.values()], [...request.deleted.values()], token);
      } finally {
         if (this.scheduledUpdate === request) {
            this.scheduledUpdate = undefined;
         }
      }
   }

   /**
    * Tell the {@link buildEndedListeners} once every phase has run, which is
    * the one point where a build that skipped a waited-on document can be seen
    * to have ended. Langium's `onBuildPhase` for `Validated` is not: it stays
    * silent when no document reached that phase, which is every build that
    * validates nothing, the workspace's initial one among them.
    *
    * A build that throws, whether cancelled or failed, tells none of them
    * here: `currentState` is then below `Validated`, so {@link isOrphaned}
    * could hold for no wait. {@link checkWaitsOnceDrained} tells them instead.
    *
    * The build's {@link RunningBuild.kind} is `build` only for the array an
    * explicit {@link build} hands down. An override that copies or filters
    * `documents` before calling `super` turns an explicit build into `update`.
    */
   protected override async buildDocuments(
      documents: LangiumDocument[],
      options: BuildOptions,
      cancelToken: CancellationToken
   ): Promise<void> {
      await this.rehydrateShedDocuments(documents, cancelToken);
      this.unlinkPrelinkedReferences(documents);
      // A token of its own, so `runCancelable` tells this build from one that
      // overlaps it. Not for `None`, which Langium's builds never yield for.
      const source = cancelToken === CancellationToken.None ? undefined : new CancellationTokenSource();
      // Read before any cancel: a source cancelled before `token` is read throws on its second cancel.
      const token = source?.token ?? CancellationToken.None;
      // Never disposed, so a listener that keeps the token past the build still sees a later cancel.
      // One listener per build on the caller's token, which lives as long as that token does.
      if (source !== undefined) {
         cancelToken.onCancellationRequested(() => source.cancel());
      }
      // A token cancelled already tells its listeners only on a later tick.
      if (cancelToken.isCancellationRequested) {
         source?.cancel();
      }
      const kind = this.explicitBuildBatches.has(documents) ? 'build' : 'update';
      const running: RunningBuild = { kind, documents, documentSet: new Set(documents), options, cancelToken: token };
      // One already linking under the same `None` can no longer be told from this one, so a build after both relinks for it.
      this.runningBuildDocuments.forEach(other => {
         if (other.cancelToken === token) {
            other.linking = undefined;
         }
      });
      this.runningBuildDocuments.add(running);
      this.buildsByBatch.set(documents, running);
      try {
         await this.buildPhases(running);
      } catch (err: unknown) {
         this.thrownBuildTokens.add(token);
         throw err;
      } finally {
         this.buildsByBatch.delete(documents);
         this.runningBuildDocuments.delete(running);
      }
      this.notifyBuildEnded({ completed: true, build: running, cancelToken: token });
   }

   /** The owner while a build-phase batch is being delivered, including across listener awaits. */
   buildForBatch(documents: readonly LangiumDocument[]): RunningBuild | undefined {
      return this.buildsByBatch.get(documents);
   }

   /**
    * Mirrors DefaultDocumentBuilder.buildDocuments to associate its filtered
    * arrays with one build. Keep its phase order and hooks in step with
    * upstream, since inferring ownership from `None` mixes overlaps.
    */
   protected async buildPhases(build: RunningBuild): Promise<void> {
      const { documents, options, cancelToken } = build;
      this.prepareBuild(documents, options);
      await this.runCancelable(
         documents,
         DocumentState.Parsed,
         cancelToken,
         document => this.langiumDocumentFactory.update(document, cancelToken),
         build
      );
      await this.runCancelable(
         documents,
         DocumentState.IndexedContent,
         cancelToken,
         document => this.indexManager.updateContent(document, cancelToken),
         build
      );
      await this.runCancelable(
         documents,
         DocumentState.ComputedScopes,
         cancelToken,
         async document => {
            const computation = this.serviceRegistry.getServices(document.uri).references.ScopeComputation;
            document.localSymbols = await computation.collectLocalSymbols(document, cancelToken);
         },
         build
      );
      const toBeLinked = documents.filter(document => this.shouldLink(document));
      this.buildsByBatch.set(toBeLinked, build);
      try {
         await this.runCancelable(
            toBeLinked,
            DocumentState.Linked,
            cancelToken,
            document => this.serviceRegistry.getServices(document.uri).references.Linker.link(document, cancelToken),
            build
         );
         await this.runCancelable(
            toBeLinked,
            DocumentState.IndexedReferences,
            cancelToken,
            document => this.indexManager.updateReferences(document, cancelToken),
            build
         );
      } finally {
         this.buildsByBatch.delete(toBeLinked);
      }
      const toBeValidated = documents.filter(document => {
         if (this.shouldValidate(document)) {
            return true;
         }
         this.markAsCompleted(document);
         return false;
      });
      this.buildsByBatch.set(toBeValidated, build);
      try {
         await this.runCancelable(
            toBeValidated,
            DocumentState.Validated,
            cancelToken,
            async document => {
               await this.validate(document, cancelToken);
               this.markAsCompleted(document);
            },
            build
         );
      } finally {
         this.buildsByBatch.delete(toBeValidated);
      }
   }

   /**
    * Relink `document` within the build whose `Linked` phase holds `cause` and
    * gave its build-phase listeners `cancelToken`, as that build links its own
    * documents, and return whether it did. False when no such build is linking
    * `cause`, and outside a build nothing requests one.
    * False too when another running build still carries `document`, whose
    * references an unlink or a reset would drop from that build's linking or
    * indexing, and a build of `cause` after them relinks it. A
    * `document` whose CST was shed and cannot be grafted, or that has none to
    * graft, is re-read and indexed first, and the build-phase listeners of each
    * phase it passes get it, as in a build. Its nodes are new then, so the
    * caller relinks its dependents too, and a build after this one builds it
    * as changed. A relink that throws leaves `document` reset and requests no
    * build, so the caller requests one once, as `IntegrityService` does for
    * `cause`. A `document` below `Linked` is unlinked instead, so its next read
    * or build resolves into the repair. A validated `document` its build
    * options leave unlinked, which resolves its references lazily, joins the
    * build unlinked and is validated again, and false is returned, as its own
    * builds run no `Linked` work on it.
    *
    * For a `Linked` build-phase listener that changed `cause` after the phase
    * linked the documents that reference it. A document the build links
    * is relinked in place. Any other document joins the build, which indexes
    * and validates it with its own documents, under the options it had, or
    * with the build's validation when it has validated nothing.
    * Langium reuses the arrays it links and validates, so the document is
    * added to both, and to the batch the listeners after this one get. Either
    * way it is validated in every category it ran and every one the build
    * requests for it.
    *
    * Links without a cancellation token, so the link runs no macrotask. Between
    * the reset and the link a shed document, or one without a CST to graft,
    * reads its text, and a request in that window resolves its references
    * lazily.
    */
   async relinkInRunningBuild(document: LangiumDocument, cause: LangiumDocument, cancelToken: CancellationToken): Promise<boolean> {
      // Its links are a subset of its documents, and a lazy `cause` re-read in the build joined only the documents.
      const build = [...this.runningBuildDocuments].find(
         running => running.cancelToken === cancelToken && running.linking !== undefined && running.documentSet.has(cause)
      );
      if ([...this.runningBuildDocuments].some(running => running !== build && running.documentSet.has(document))) {
         // Unlinked or reset now, it would miss the links or the indexing of the other build still carrying it, so a build after both relinks it.
         this.versionSyncService().rebuildWhileCurrent(cause);
         return false;
      }
      if (document.state < DocumentState.Linked) {
         // Unlinked, it resolves again on its next read, or its next build links it.
         this.serviceRegistry.getServices(document.uri).references.Linker.unlink(document);
         return false;
      }
      const linking = build?.linking;
      if (build === undefined || linking === undefined) {
         // Builds that share `None` link unrecorded, so a build after them relinks the dependents.
         if ([...this.runningBuildDocuments].some(running => running.documentSet.has(cause))) {
            this.versionSyncService().rebuildWhileCurrent(cause);
         }
         return false;
      }
      const options = this.relinkBuildOptions(document, build);
      this.resetToState(document, DocumentState.ComputedScopes);
      await this.rehydrateShedDocuments([document], CancellationToken.None);
      this.prepareBuild([document], options);
      // Re-read now when lowered, so its exports stay indexed until the build `rehydrateShedDocuments` requested.
      // Its build-phase listeners run too, as in a build, so its `Parsed` rules repair the new nodes.
      await this.advanceToComputedScopes(document, CancellationToken.None, build);
      if (!this.shouldLink(document)) {
         // Validated lazily, as its own builds do, which run no `Linked` work on it.
         if (!build.documentSet.has(document)) {
            build.documents.push(document);
            build.documentSet.add(document);
         }
         return false;
      }
      await this.serviceRegistry.getServices(document.uri).references.Linker.link(document, CancellationToken.None);
      document.state = DocumentState.Linked;
      await this.notifyDocumentPhase(document, DocumentState.Linked, CancellationToken.None);
      // The build links each of its documents that links eagerly, so one outside them is outside its links too.
      if (!build.documentSet.has(document)) {
         linking.push(document);
         build.documents.push(document);
         build.documentSet.add(document);
      }
      if (build.linked !== undefined && build.linkedSet?.has(document) !== true) {
         build.linked.push(document);
         build.linkedSet?.add(document);
      }
      return true;
   }

   /**
    * The options {@link relinkInRunningBuild} builds `document` with in
    * `build`: its own, so a build that validates nothing still validates a
    * document that was, or the build's validation when it has validated
    * nothing. Either way every category it ran runs again, as the reset drops
    * its results.
    */
   protected relinkBuildOptions(document: LangiumDocument, build: RunningBuild): BuildOptions {
      const state = this.buildState.get(document.uri.toString());
      const ran = state?.result?.validationChecks;
      const own = state?.options ?? build.options;
      const stored = !own.validation && (ran ?? []).length === 0 ? { ...own, validation: build.options.validation } : own;
      const validation = typeof stored.validation === 'object' ? stored.validation : {};
      const requested = typeof stored.validation === 'object' ? stored.validation.categories : stored.validation ? undefined : [];
      // The build stores only the categories it adds, and none without validation, so both run.
      return ran !== undefined && requested !== undefined
         ? { ...stored, validation: { ...validation, categories: [...new Set([...ran, ...requested])] } }
         : stored;
   }

   /**
    * Bring `document` up to `ComputedScopes` from where a reset left it:
    * re-read and index it when below `IndexedContent`, then compute its local
    * scopes when below `ComputedScopes`. Fires each phase's document-phase
    * listeners and, given the `build` that carries `document`, its build-phase
    * listeners, which can look that build up.
    */
   protected async advanceToComputedScopes(document: LangiumDocument, cancelToken: CancellationToken, build?: RunningBuild): Promise<void> {
      if (document.state < DocumentState.IndexedContent) {
         await this.reparse(document, cancelToken);
         await this.notifyDocumentPhase(document, DocumentState.Parsed, cancelToken);
         if (build !== undefined) {
            await this.notifyBuildPhase([document], DocumentState.Parsed, cancelToken, build);
         }
         await this.indexManager.updateContent(document, cancelToken);
         document.state = DocumentState.IndexedContent;
         await this.notifyDocumentPhase(document, DocumentState.IndexedContent, cancelToken);
         if (build !== undefined) {
            await this.notifyBuildPhase([document], DocumentState.IndexedContent, cancelToken, build);
         }
      }
      if (document.state < DocumentState.ComputedScopes) {
         const services = this.serviceRegistry.getServices(document.uri);
         document.localSymbols = await services.references.ScopeComputation.collectLocalSymbols(document, cancelToken);
         document.state = DocumentState.ComputedScopes;
         await this.notifyDocumentPhase(document, DocumentState.ComputedScopes, cancelToken);
         if (build !== undefined) {
            await this.notifyBuildPhase([document], DocumentState.ComputedScopes, cancelToken, build);
         }
      }
   }

   /**
    * Graft the CST back onto every shed document the build advances, keeping
    * its AST nodes so dependents outside the build stay linked to them.
    * Indexing a document's references without its CST drops them from the
    * reference index, so it would no longer be relinked when its targets
    * change. Runs before Langium prepares the build, one document at a time
    * with a cancellation check between, as the parse phase does. A refused or
    * diverged graft resets the document to `Changed`, so this build re-parses
    * it, and asks for a build after this one, whose relink selection reaches
    * its dependents as those of a changed document. A document without a CST
    * or a text to graft one from is reset the same way when it can be re-read.
    */
   protected async rehydrateShedDocuments(documents: LangiumDocument[], cancelToken: CancellationToken): Promise<void> {
      for (const document of documents) {
         if (document.state < DocumentState.Validated && isCstShed(document, this.modelLedger)) {
            await interruptAndCheck(cancelToken);
            this.tracer.debug(`rehydrating CST of ${this.formatUri(document.uri)} (re-entered build while shed)`);
            this.cstResidency().rehydrate(document);
            if (isCstShed(document, this.modelLedger)) {
               this.resetToState(document, CST_REHYDRATION_RESET_STATE);
               this.versionSyncService().rebuildWhileCurrent(document);
            }
         } else if (document.state < DocumentState.Validated && this.hasNoCstToGraft(document) && (await this.hasReadableText(document))) {
            await interruptAndCheck(cancelToken);
            this.tracer.debug(`re-reading ${this.formatUri(document.uri)} (re-entered build without a CST to graft)`);
            this.resetToState(document, CST_REHYDRATION_RESET_STATE);
            this.versionSyncService().rebuildWhileCurrent(document);
         }
      }
   }

   /**
    * Whether `document` has an AST but no CST and no text to graft one from,
    * as a `fromModel` document without a serializer has. Such a document is
    * re-read when {@link hasReadableText}, so its references are indexed.
    * Synchronous, so a build awaits nothing for a document with a CST.
    */
   protected hasNoCstToGraft(document: LangiumDocument): boolean {
      const root = document.parseResult?.value;
      return (
         document.state >= DocumentState.Parsed &&
         root !== undefined &&
         root.$cstNode === undefined &&
         this.modelLedger.textOf(root) === undefined
      );
   }

   /** Whether the store or a file holds the text of `document`. Without either, reading it would fail. */
   protected async hasReadableText(document: LangiumDocument): Promise<boolean> {
      return this.textDocuments?.get(document.uri) !== undefined || (await this.fileSystemProvider.exists(document.uri));
   }

   /**
    * Unlink every document of the build that is below `Linked` but lists
    * references, so the link phase resolves and indexes them. Such a document
    * is mostly a code-built one, which holds the targets its code set until
    * its first build. Any other document had references resolved before its
    * link phase, by a cancelled build or a lazy read, and they are resolved
    * again.
    */
   protected unlinkPrelinkedReferences(documents: LangiumDocument[]): void {
      for (const document of documents) {
         if (document.state < DocumentState.Linked && document.references.length > 0) {
            this.languageRegistry.getServices(document.uri).references.Linker.unlink(document);
         }
      }
   }

   /**
    * After a build that threw, tell the {@link buildEndedListeners}, with
    * `completed` false, from a {@link HydraniumWorkspaceLock} read: it runs once no write
    * runs or is queued, so no locked build is left that could still carry a
    * waited-on document. A cancelled build is usually followed by its
    * canceller's, but a write that builds nothing, such as a release build
    * that finds its document reopened, leaves a wait armed during the build
    * with nothing to resolve it, and so does a build that fails. One read
    * serves every build that throws before it runs.
    */
   protected checkWaitsOnceDrained(): void {
      if (this.drainCheckQueued) {
         return;
      }
      this.drainCheckQueued = true;
      // Nothing awaits it, so it runs outside the caller's read, and its listeners outside its own.
      runInReadLockScope(
         () =>
            void this.workspaceLock.read(() => {
               this.drainCheckQueued = false;
               const cancelTokens = [...this.thrownBuildTokens];
               this.thrownBuildTokens.clear();
               runInReadLockScope(() => this.notifyBuildEnded({ completed: false, cancelTokens }), undefined);
            }),
         undefined
      );
   }

   /**
    * Don't let a cancelled non-validating build suppress validation forever.
    *
    * Langium's `prepareBuild` deliberately RETAINS the previous build options
    * for a document whose previous build did not complete, so a cancelled
    * build resumes with the options it started under. That is right in
    * general and wrong for exactly one case: the initial workspace build runs
    * with `initialBuildOptions` (`{}` — validation OFF), so if it is cancelled
    * partway, every document it had not yet finished keeps `validation: false`.
    * The next build inherits that, `shouldValidate` returns false, and
    * `buildDocuments` marks those documents COMPLETED without ever validating
    * them — no diagnostics computed, none published, and nothing in the log.
    *
    * A write arriving during workspace startup is enough to trigger it, since
    * `WorkspaceLock.write` cancels the in-flight initial build. Measured: the
    * cross-grammar dependents of an edited document silently never publish.
    *
    * So when the incoming build asks for validation and a retained, incomplete
    * state does not, upgrade that state's validation option. Resuming
    * behaviour is otherwise untouched — the retained state, its phase and its
    * prior result all still stand.
    */
   protected override prepareBuild(documents: LangiumDocument[], options: BuildOptions): void {
      super.prepareBuild(documents, options);
      if (!options.validation) {
         return;
      }
      for (const document of documents) {
         const key = document.uri.toString();
         const state = this.buildState.get(key);
         if (state && !state.completed && !state.options.validation) {
            this.buildState.set(key, { ...state, options: { ...state.options, validation: options.validation } });
            this.tracer.withUri(key).debug('Upgraded a retained incomplete build state to validate (was carrying validation:false)');
         }
      }
   }

   /**
    * Never judge a document unaffected on an index that does not describe it.
    *
    * Langium's `shouldRelink` asks `IndexManager.isAffected`, which reads the
    * REFERENCE index — populated at `DocumentState.IndexedReferences`. A
    * document that has not reached that phase has no entries there, so
    * `isAffected` returns false for every change: not "unaffected", merely
    * unknown. It is then left at `Linked`, and because `runCancelable` only
    * processes documents whose state is BELOW its target, the next build does
    * not re-link it either — it advances to `Validated` carrying links resolved
    * against the OLD content, and validates clean.
    *
    * An interrupted initial build is enough to produce that state: the workspace
    * build is a `WorkspaceLock.write` action, so any write arriving during
    * startup cancels it, typically between `Linked` and `IndexedReferences`.
    * Measured: the edited document's cross-grammar dependents keep stale,
    * successfully-resolved references and report no diagnostics at all.
    *
    * Treating an un-indexed document as affected is the conservative reading and
    * costs nothing in steady state — documents sit at `Validated` there, so this
    * branch is only taken for documents an interrupted build left behind.
    */
   protected override shouldRelink(document: LangiumDocument, changedUris: Set<string>): boolean {
      if (document.state < DocumentState.IndexedReferences) {
         return true;
      }
      return super.shouldRelink(document, changedUris);
   }

   // ============================================================
   // URI handling — directory flattening + cascade deletes (always on)
   // ============================================================

   override update(changed: URI[], deleted: URI[], cancelToken?: CancellationToken): Promise<void> {
      this.ensureLanguageFileExtensions();
      const changedURIs = changed.flatMap(uri => this.flattenAndAdaptURI(uri));
      const deletedURIs = deleted.flatMap(uri => this.collectDeletedURIs(uri));
      return this.runInSession(
         {
            kind: 'update',
            trigger: this.buildTriggerLabel(changedURIs, deletedURIs),
            triggerCountsDocs: changedURIs.length + deletedURIs.length !== 1,
            changed: changedURIs,
            deleted: deletedURIs
         },
         this.rebuildLabel(changedURIs, deletedURIs),
         () => super.update(changedURIs, deletedURIs, cancelToken)
      );
   }

   /**
    * The workspace-initialization entry point, bracketed by a session like
    * {@link update}. Langium's `update` reaches `buildDocuments` directly rather
    * than through here, so the two never nest.
    */
   override build<T extends AstNode>(
      documents: Array<LangiumDocument<T>>,
      options?: BuildOptions,
      cancelToken?: CancellationToken
   ): Promise<void> {
      const uris = documents.map(document => document.uri);
      // A copy, so a document `relinkInRunningBuild` adds stays out of the caller's array.
      const batch = [...documents];
      this.explicitBuildBatches.add(batch);
      const outer = this.insideBuildUpdate;
      this.insideBuildUpdate = true;
      try {
         return this.runInSession(
            { kind: 'build', trigger: `${documents.length} docs`, triggerCountsDocs: true, changed: uris, deleted: [] },
            `Build documents (${documents.length} docs)`,
            () => super.build(batch, options, cancelToken)
         );
      } finally {
         this.insideBuildUpdate = outer;
      }
   }

   /**
    * Refresh cross-document `ComputedScopes` derivations on cascade, when
    * {@link refreshCrossDocumentComputedScopes} is set (default off).
    *
    * An `AstExtension` registered at `ComputedScopes` whose `compute` resolves
    * a cross-document reference and reads the target's data depends on another
    * document's content. Langium resets a
    * cascade-affected (referencing) document TO `ComputedScopes` and rebuilds it
    * from `Linked` — so the `ComputedScopes` phase is never re-emitted for it and
    * those derivations keep a stale projection of the referenced document. The
    * symptom: a document whose computed projection of the referenced document
    * — the projection that feeds its scope during `Linked` — does not pick up a
    * member added there until the referencing document is re-parsed.
    *
    * When enabled, reset such documents one phase lower, to `IndexedContent`, so `ComputedScopes`
    * (and its AST-extension pass) re-executes before the document's own link.
    * `IndexedContent` — not `Parsed` — is the minimal reset: the document is left
    * AT `IndexedContent`, so the build's `IndexedContent` pass skips it (no
    * redundant own-symbol re-index) while the `ComputedScopes` pass re-runs
    * `collectLocalSymbols` + the extension refresh. `ComputedScopes` is passed here
    * only for the relink set (changed documents reset to `Changed`,
    * supersession resets to `IndexedReferences`), so this is scoped to exactly the
    * cascade-affected documents. Cost: one extra `collectLocalSymbols` per affected
    * document per cascade.
    */
   override resetToState(document: LangiumDocument, state: DocumentState): void {
      const targetState =
         this.refreshCrossDocumentComputedScopes && state === DocumentState.ComputedScopes ? DocumentState.IndexedContent : state;
      super.resetToState(document, targetState);
   }

   /**
    * Re-parse a single document in place from its *current text* (the synced
    * store, else disk), advancing it to `Parsed`. A thin wrapper over Langium's
    * document factory so a caller already holding the write lock — e.g. the
    * integrity service, which updated the document text after mutating its AST —
    * can re-derive a fresh, consistent CST/AST without a full `update()` cycle.
    *
    * Reads the canonical source the build itself parses (not a passed-in
    * string), so the CST cannot drift from the synced text; callers must update
    * the text before calling.
    */
   async reparse(document: LangiumDocument, cancelToken: CancellationToken = CancellationToken.None): Promise<void> {
      await this.langiumDocumentFactory.update(document, cancelToken);
   }

   /**
    * Re-run the parse → index-content → local-scopes → link phases (0–3) for a
    * single already-built document, in place — re-firing the per-document phase
    * notifications (`onDocumentPhase`, e.g. AST-extension refresh) but NOT the
    * batch `onBuildPhase` notifications.
    *
    * For a build-phase listener (e.g. the integrity service) that mutated a
    * document's AST *after* it was linked — and updated its text to match — and
    * must reconcile the document within the SAME build. A bare AST mutation
    * leaves the CST stale, which makes Langium's re-parse gate
    * (`DefaultLangiumDocumentFactory.update`, keyed on the CST's `fullText`)
    * skip the re-parse on a later build and strand the mutated AST (a corrected
    * edge never returns on reopen). Re-running the document through
    * {@link buildDocuments} would re-fire `onBuildPhase` and re-enter the
    * listener (recursion), so this mirrors {@link runCancelable}'s per-document
    * progression (op → set state → `notifyDocumentPhase`) for phases 0–3 while
    * deliberately omitting `notifyBuildPhase`.
    *
    * Re-firing `onDocumentPhase` matters: per-document derivations such as
    * AST-extension computed properties are wired there, and the freshly
    * re-parsed AST would otherwise lack them. The caller
    * runs inside the `Linked` build phase; the build carries the document
    * through IndexedReferences + Validation (and their `onDocumentPhase`) next.
    *
    * Only this document is relinked. The documents that reference it still
    * hold nodes a re-parse replaced, or names a mutation changed, so the
    * caller relinks them through {@link relinkInRunningBuild}.
    */
   async reparseAndRelink(document: LangiumDocument, cancelToken: CancellationToken = CancellationToken.None): Promise<void> {
      // From `Changed`, so phases 0–2 all run again. The factory sets `Parsed` itself.
      document.state = DocumentState.Changed;
      await this.advanceToComputedScopes(document, cancelToken);
      // Phase 3 — Linking.
      await this.serviceRegistry.getServices(document.uri).references.Linker.link(document, cancelToken);
      document.state = DocumentState.Linked;
      await this.notifyDocumentPhase(document, DocumentState.Linked, cancelToken);
   }

   /**
    * Cached on first access — language registration completes after
    * construction — and refreshed on every registration since.
    *
    * The refresh matters because the cache is otherwise held for the process
    * lifetime: a language registered after the first directory expansion would
    * be silently excluded from it, so files of that language would never build
    * on a watched-directory change.
    *
    * Keyed on the registry's monotonic `registrations` counter, not on
    * `all.length`: `register` writes into a map keyed by language id, so
    * REPLACING a registered id leaves the length unchanged and a
    * count-keyed cache would keep the replaced language's extensions. One
    * integer comparison per call, and the "registration must be finished
    * before the first expansion" precondition is gone rather than narrowed.
    */
   protected ensureLanguageFileExtensions(): void {
      const registrations = this.languageRegistry.registrations;
      if (this.cachedRegistrations !== registrations) {
         this.languageFileExtensions = this.languageRegistry.all.flatMap(service => service.LanguageMetaData.fileExtensions);
         this.cachedRegistrations = registrations;
      }
   }

   /**
    * Expand a changed URI to the registered-language files it covers, keyed
    * canonically. A file resolves to itself (when its extension is registered);
    * a directory expands to every registered language file beneath it.
    *
    * The expansion goes through the `FileSystemProvider` so it is
    * platform-agnostic and discovers on-disk files that are *not yet loaded as
    * documents*: the Node provider walks the real filesystem (a freshly added
    * directory or never-opened file still builds), while a browser / empty
    * provider yields nothing. `uriPolicy.loadUri` first maps the URI to its
    * load identity, and a symlink resolves to its real path so the built
    * documents key the same way every other layer does.
    *
    * A URI with no on-disk content is dropped rather than read, unless the text
    * store or the document registry holds it, under its canonical URI, the key
    * both hold it by. A document created and not yet saved has text but no
    * file, and a policy that checks the disk reports it absent. A registered
    * document whose file has gone is kept too: its rebuild then fails on the
    * read, which is how the release handler learns to remove it rather
    * than leave it holding its last client's text.
    */
   protected flattenAndAdaptURI(uri: URI): URI[] {
      const resolved = this.uriPolicy.loadUri(uri);
      if (resolved) {
         return this.collectLanguageFiles(resolved);
      }
      const canonical = UriUtils.toUri(this.uriPolicy.canonicalUri(uri));
      const held = this.textDocuments?.get(canonical) !== undefined || this.langiumDocuments.hasDocument(canonical);
      return held ? this.collectLanguageFiles(canonical) : [];
   }

   /** Recurse `uri` through the `FileSystemProvider`, gathering registered
    *  language files. A directory's entries carry their own `isDirectory`, so
    *  the walk stats each node once (via `readDirectorySync`). */
   protected collectLanguageFiles(uri: URI): URI[] {
      if (!this.isDirectory(uri)) {
         return this.isLanguageFile(uri) ? [uri] : [];
      }
      return this.fileSystemProvider.readDirectorySync(uri).flatMap(entry => {
         if (entry.isDirectory) {
            return this.collectLanguageFiles(entry.uri);
         }
         return this.isLanguageFile(entry.uri) ? [entry.uri] : [];
      });
   }

   /** A path the provider cannot stat as a directory (missing / unreadable / a
    *  plain file) is treated as a non-directory; `collectLanguageFiles` then
    *  filters it by extension. */
   protected isDirectory(uri: URI): boolean {
      try {
         return this.fileSystemProvider.statSync(uri).isDirectory;
      } catch {
         return false;
      }
   }

   /** True when `uri`'s extension matches one of the registered language extensions. */
   protected isLanguageFile(uri: URI): boolean {
      return this.languageFileExtensions.includes(UriUtils.extname(uri));
   }

   /**
    * Collect URIs to delete when `uri` is deleted. Default: if `uri` is a
    * file, return `[uri]`; if it's a directory, return all documents under
    * that path. Override for domain-aware cascades (e.g. when deleting a
    * project descriptor should cascade to all its members).
    */
   protected collectDeletedURIs(uri: URI): URI[] {
      if (UriUtils.extname(uri)) {
         return [uri];
      }
      return [
         ...this.langiumDocuments.all
            .filter(doc => UriUtils.contains(uri, doc.uri))
            .map(doc => doc.uri)
            .toArray(),
         uri
      ];
   }

   // ============================================================
   // Build sessions — one rebuild as a correlated unit
   // ============================================================

   /**
    * Open a session, run `body` inside it, and close it — the bracket every
    * line of a rebuild is emitted within.
    *
    * The session is installed **synchronously**, before the timed body runs, so
    * that state a subclass computed in {@link createBuildSession} is already
    * readable by the time Langium's `update` consults `shouldRelink`.
    *
    * Teardown is preemption-correct, which is the reason this is framework code
    * rather than a recipe. A build outside the workspace lock overlaps another:
    * the later one installs itself as {@link activeSession} while the earlier
    * one is still running, and the earlier one's `finally` runs LAST. Clearing
    * unconditionally there would discard the later build's state mid-build.
    * Only the session that is still current clears — and the check is
    * reference equality on the session object,
    * not on {@link BuildSession.traceId}, which is `undefined` for every build
    * whenever the timing level is suppressed and would compare equal to itself
    * across two different builds.
    *
    * Builds outside the lock are not hypothetical even without an adopter: the
    * model service under `allowReentrantBuilds` starts one. Two locked builds
    * never overlap, since the lock starts a write only once the write it
    * cancelled has unwound.
    */
   protected runInSession(context: BuildSessionContext, label: string, body: () => Promise<void>): Promise<void> {
      // Read before installing the new session: the id being superseded belongs
      // to the OUTGOING build, or — when the previous one already finished
      // cancelled — to the id it parked for its successor.
      const supersededId = this.activeSession?.traceId ?? this.lastCancelledTraceId;
      this.lastCancelledTraceId = undefined;
      const reason = this.pendingUpdateReason;
      this.pendingUpdateReason = undefined;
      const tags: string[] = [];
      if (reason) {
         tags.push(`event: ${reason}`);
      }
      if (supersededId !== undefined) {
         tags.push(`cancels #${supersededId}`);
      }

      const session = this.createBuildSession(context);
      this.activeSession = session;
      // A phase's "since previous phase" must measure from the build's start,
      // not from whenever the last build's final phase happened to land.
      this.sinceLastPhase = session.sinceStart;
      return this.tracer.time(
         label,
         async () => {
            // Counted in the body, which the tracer calls synchronously, so a
            // tracer that throws first leaves no build counted forever.
            if (this.runningBuilds++ === 0) {
               this.runningBuildsEnded = new Deferred<void>();
            }
            try {
               await body();
            } catch (err: unknown) {
               if (isOperationCancelled(err)) {
                  session.cancelled = true;
               }
               this.checkWaitsOnceDrained();
               throw err;
            } finally {
               try {
                  this.endSession(session);
               } finally {
                  if (--this.runningBuilds === 0) {
                     this.runningBuildsEnded?.resolve();
                     this.runningBuildsEnded = undefined;
                  }
               }
            }
         },
         this.logLevel,
         {
            logAfterMs: 0,
            forceMemoryAboveMs: session.buffers ? session.detailThresholdMs : undefined,
            captureId: id => {
               session.traceId = id;
            },
            tags
         }
      );
   }

   /**
    * Construct the session for one build. Override to return a
    * {@link BuildSession} subclass carrying adopter build-scoped state — it is
    * called before the build body, so anything derived here is readable
    * throughout it.
    */
   protected createBuildSession(context: BuildSessionContext): BuildSession {
      return new BuildSession(this.clock.stopwatch(), context.trigger, context.triggerCountsDocs, this.phaseDetailMs.value);
   }

   /**
    * Close `session`: flush what it buffered, then release it if it is still the
    * current one (see {@link runInSession} on why that check is conditional).
    * The flush is unconditional — a preempted build's lines still describe work
    * that happened.
    */
   protected endSession(session: BuildSession): void {
      this.flushSession(session);
      if (this.activeSession === session) {
         this.activeSession = undefined;
         if (session.cancelled) {
            this.lastCancelledTraceId = session.traceId;
         }
      }
   }

   /**
    * Emit the lines `session` held back, if it ran long enough to be worth the
    * detail; drop them otherwise. Emits through {@link emit} rather than
    * {@link log}, which would route them straight back into the buffer.
    */
   protected flushSession(session: BuildSession): void {
      if (session.sinceStart.elapsedMs >= session.detailThresholdMs) {
         for (const line of session.bufferedLines) {
            this.emit(line);
         }
      }
      session.bufferedLines.length = 0;
   }

   /** Label for the build's own log line. Override to customise wording. */
   protected rebuildLabel(changed: URI[], deleted: URI[]): string {
      if (changed.length === 0 && deleted.length === 0) {
         return 'Rebuild documents (nothing to do)';
      }
      if (changed.length === 1 && deleted.length === 0) {
         return `Rebuild document: ${this.formatUri(changed[0])}`;
      }
      if (changed.length === 0 && deleted.length === 1) {
         return `Rebuild after delete: ${this.formatUri(deleted[0])}`;
      }
      return `Rebuild documents (${changed.length} changed, ${deleted.length} deleted)`;
   }

   /** Short description of what triggered the build, repeated on every phase line. Override to customise wording. */
   protected buildTriggerLabel(changed: URI[], deleted: URI[]): string {
      if (changed.length === 0 && deleted.length === 0) {
         return 'nothing';
      }
      if (changed.length === 1 && deleted.length === 0) {
         return this.formatUri(changed[0]);
      }
      if (changed.length === 0 && deleted.length === 1) {
         return `deleted ${this.formatUri(deleted[0])}`;
      }
      return `${changed.length} changed, ${deleted.length} deleted`;
   }

   // ============================================================
   // Logging — phase-reached listeners
   // ============================================================

   protected registerPhaseListeners(): void {
      for (const state of this.loggedPhases) {
         this.onBuildPhase(state, documents => this.onPhaseReached(state, documents));
      }
   }

   /** Called once per phase-reached event. Override to add custom side-effects beyond logging. */
   protected onPhaseReached(state: DocumentState, documents: LangiumDocument[]): void {
      const elapsedMs = Math.round(this.sinceLastPhase?.elapsedMs ?? 0);
      this.sinceLastPhase = this.clock.stopwatch();
      // Counted before the line is formatted, so the formatter stays a pure
      // function of state a caller can also set up in a test.
      if (this.activeSession) {
         this.activeSession.phasesLogged++;
      }
      this.log(this.phaseReachedLine(state, documents, elapsedMs));
   }

   /**
    * Format the phase-reached log line. Override to customise wording.
    *
    * Within a session the line names what triggered the build, so a phase read
    * in isolation still says which rebuild it belongs to. `elapsedMs` is ignored
    * for the FIRST phase of a session: it measures from the previous build's
    * last phase, an idle gap that says nothing about this build.
    */
   protected phaseReachedLine(state: DocumentState, documents: LangiumDocument[], elapsedMs: number): string {
      const session = this.activeSession;
      let docInfo: string;
      if (session) {
         docInfo = session.triggerCountsDocs ? `building ${session.trigger}` : `building ${session.trigger}, ${documents.length} docs`;
      } else {
         docInfo = documents.length === 1 ? this.formatUri(documents[0].uri) : `${documents.length} docs`;
      }
      const elapsedInfo =
         session && session.phasesLogged <= 1
            ? `${Math.round(session.sinceStart.elapsedMs)}ms since build start`
            : `${elapsedMs}ms since previous phase`;
      return `Reached phase '${DocumentState[state]}' [${docInfo}, ${elapsedInfo}]`;
   }

   // ============================================================
   // notifyDocumentPhase — the delivery hook and the slow-listener breakdown
   // ============================================================

   override async notifyDocumentPhase(document: LangiumDocument, state: DocumentState, cancelToken: CancellationToken): Promise<void> {
      // Before the listeners, one of which is Langium's diagnostics publisher.
      // Running first is NOT the same as running atomically with them: the loop
      // below awaits, Langium's validate PUSHES onto the live array rather than
      // replacing it, and the publisher reads that array when it is invoked. A
      // build settling inside that window therefore appends after this call has
      // already deduped, and the appended duplicate is published by the listener
      // of the build that deduped. Only the write lock closes the window.
      //
      // Dedupe before rendering: rendering is deterministic, so it cannot
      // change which entries are structurally equal, and fewer survive to render.
      if (state === DocumentState.Validated) {
         this.dedupeDiagnostics(document);
         this.renderDiagnostics(document);
      }
      const listeners = this.documentPhaseListeners.get(state).slice();
      const version = document.textDocument.version;
      const perListenerMs: number[] = [];
      let cancelledListeners = 0;
      const { elapsedMs: totalMs } = await this.clock.measure(async () => {
         for (const listener of listeners) {
            const { elapsedMs } = await this.clock.measure(async () => {
               try {
                  await interruptAndCheck(cancelToken);
                  await listener(document, cancelToken);
               } catch (err) {
                  if (!isOperationCancelled(err)) {
                     throw err;
                  }
                  cancelledListeners++;
               }
            });
            perListenerMs.push(elapsedMs);
         }
      });
      if (cancelledListeners === 0) {
         for (const delivered of this.documentPhaseDeliveredListeners.get(state).slice()) {
            delivered(document, version);
         }
      }
      if (this.logLevel === 'off' || listeners.length === 0) {
         return;
      }
      if (cancelledListeners > 0) {
         this.tracer
            .withUri(document.uri.toString())
            .debug(this.cancelledDocumentPhaseLine(document, state, cancelledListeners, listeners.length));
      }
      if (totalMs >= this.slowPhaseMs.value) {
         this.log(this.slowDocumentPhaseLine(document, state, listeners, perListenerMs, totalMs));
      }
   }

   /**
    * Format the skipped-listener line.
    *
    * Worth `info` rather than `debug` because of what the skip costs: Langium's
    * `runCancelable` assigns `document.state = targetState` BEFORE calling
    * `notifyDocumentPhase`, so a token that cancels here leaves the document AT
    * the phase with its listeners never run — and the next build's
    * `document.state < targetState` guard then skips it, so nothing re-notifies.
    * At `DocumentState.Validated` the skipped listener is Langium's diagnostics
    * publisher, so the client silently never receives those diagnostics.
    */
   protected cancelledDocumentPhaseLine(document: LangiumDocument, state: DocumentState, cancelled: number, total: number): string {
      return (
         `notifyDocumentPhase '${DocumentState[state]}' [${this.formatUri(document.uri)}]: ` +
         `${cancelled} of ${total} listeners skipped by cancellation — the document is AT this phase but they did not run`
      );
   }

   /** Format the slow-listener breakdown line. Override to customise wording. */
   protected slowDocumentPhaseLine(
      document: LangiumDocument,
      state: DocumentState,
      listeners: DocumentPhaseListener[],
      perListenerMs: number[],
      totalMs: number
   ): string {
      const slow = perListenerMs
         .map((ms, i) => ({ ms, i }))
         .filter(x => x.ms >= this.slowListenerMs.value)
         .sort((a, b) => b.ms - a.ms)
         .map(x => `${this.formatListener(listeners[x.i], x.i)}:${x.ms.toFixed(0)}ms`);
      const breakdown = slow.length > 0 ? ` — slow listeners: [${slow.join(', ')}]` : '';
      return `notifyDocumentPhase '${DocumentState[state]}' [${this.formatUri(document.uri)}]: ${listeners.length} listeners in ${totalMs.toFixed(0)}ms${breakdown}`;
   }

   // ============================================================
   // Logging — slow build-phase total on notifyBuildPhase
   // ============================================================

   /**
    * Forward `build` when copying or filtering the batch, so its listeners retain their owner.
    * A batch already owned by another delivery is copied to isolate their lifetimes.
    */
   override async notifyBuildPhase(
      documents: LangiumDocument[],
      state: DocumentState,
      cancelToken: CancellationToken,
      build?: RunningBuild
   ): Promise<void> {
      const previous = this.buildForBatch(documents);
      if (build !== undefined && build !== previous) {
         if (previous !== undefined) {
            documents = [...documents];
         }
         this.buildsByBatch.set(documents, build);
      }
      try {
         const linking = this.linkingBuild(cancelToken, state);
         if (linking !== undefined) {
            linking.linked = documents;
            linking.linkedSet = new Set(documents);
         }
         if (this.logLevel === 'off') {
            return await super.notifyBuildPhase(documents, state, cancelToken);
         }
         const listeners = this.buildPhaseListeners.get(state);
         if (documents.length === 0 || listeners.length === 0) {
            return await super.notifyBuildPhase(documents, state, cancelToken);
         }
         const { elapsedMs: totalMs } = await this.clock.measure(() => super.notifyBuildPhase(documents, state, cancelToken));
         if (totalMs >= this.slowBuildMs.value) {
            this.log(this.slowBuildPhaseLine(state, listeners.length, documents, totalMs));
         }
      } finally {
         if (build !== undefined && build !== previous) {
            this.buildsByBatch.delete(documents);
         }
      }
   }

   /** Format the slow build-phase line. Override to customise wording. */
   protected slowBuildPhaseLine(state: DocumentState, listenerCount: number, documents: LangiumDocument[], totalMs: number): string {
      return `notifyBuildPhase '${DocumentState[state]}': ${listenerCount} listeners, ${documents.length} docs in ${totalMs.toFixed(0)}ms`;
   }

   // ============================================================
   // Shared formatting hooks
   // ============================================================

   /** Format a URI for inclusion in log lines. Default: `uri.toString()`. Override for workspace-relative paths. */
   protected formatUri(uri: URI): string {
      return uri.toString();
   }

   /** Get a human-readable identifier for a phase listener. Falls back to `function.name` or `#index`. */
   protected formatListener(listener: DocumentPhaseListener, index: number): string {
      const labeled = listener as DocumentPhaseListener & LabeledPhaseListener;
      return labeled.displayName ?? (listener.name && listener.name !== 'anonymous' ? listener.name : `#${index}`);
   }

   /**
    * Collapse byte-identical duplicate diagnostics on `document`, in place.
    *
    * Two unserialised validation passes over one document report everything
    * twice: Langium's validate appends to `document.diagnostics` when they are
    * already set — deliberately, so a category-partitioned pass keeps the earlier
    * category's findings — and a repeated FULL pass therefore doubles the list.
    * The write lock prevents that at the source; this is the net for builds
    * that skip it, as `ModelServiceOptions.allowReentrantBuilds` lets one do.
    *
    * Clearing the list before a pass is NOT an alternative: the append happens at
    * pass completion, so two interleaved passes both clear, both finish, and the
    * second still appends onto the first.
    *
    * **Equality is structural over the WHOLE diagnostic**, not a chosen subset of
    * fields. That matters: `Diagnostic` carries `data` (which drives quick fixes),
    * `relatedInformation`, `tags` and `source` besides the obvious range/message,
    * so keying on a subset could collapse two findings that differ only in a
    * code action. Duplicates produced by re-running the same checks over the same
    * AST are identical in every field, so full structural equality removes
    * exactly those. The one behavioural difference from a single pass: if a
    * single pass ever emitted two byte-identical diagnostics, the count drops to
    * one — indistinguishable to any consumer, since nothing can tell the two
    * apart.
    *
    * Cost is kept off the common path. Each diagnostic contributes one short
    * range key; a diagnostic is serialised ONLY when something else already
    * occupies its range, so a document whose diagnostics are all at distinct
    * ranges — every document, whenever builds are serialised — is walked without
    * serialising anything.
    */
   protected dedupeDiagnostics(document: LangiumDocument): void {
      const diagnostics = document.diagnostics;
      if (!diagnostics || diagnostics.length < 2) {
         return;
      }
      const byRange = new Map<string, Diagnostic[]>();
      const unique: Diagnostic[] = [];
      for (const diagnostic of diagnostics) {
         const { start, end } = diagnostic.range;
         const range = `${start.line}:${start.character}-${end.line}:${end.character}`;
         const bucket = byRange.get(range);
         if (!bucket) {
            // First at this range: no candidate to compare against, so no
            // serialisation. This is the whole list when nothing is duplicated,
            // which is the default configuration's every call.
            byRange.set(range, [diagnostic]);
            unique.push(diagnostic);
            continue;
         }
         // Same range as something already kept — now it is worth comparing, and
         // the comparison is over the WHOLE diagnostic so two findings differing
         // only in `data` (a quick-fix payload) or `relatedInformation` survive.
         const serialised = JSON.stringify(diagnostic);
         if (bucket.some(kept => JSON.stringify(kept) === serialised)) {
            continue;
         }
         bucket.push(diagnostic);
         unique.push(diagnostic);
      }
      if (unique.length !== diagnostics.length) {
         this.tracer.debug(`collapsed ${diagnostics.length - unique.length} duplicate diagnostic(s) on ${this.formatUri(document.uri)}`);
         document.diagnostics = unique;
      }
   }

   /**
    * Render every diagnostic on `document` through the bound message renderer,
    * in ONE pass over the finished list.
    *
    * All three heads read `document.diagnostics` — the LSP publish,
    * `TransferEncoder.toTransferDiagnostic` and the GLSP validation path — so
    * one pass here is what keeps the render from happening per head. It is also
    * the only placement that covers lexer and parser errors, which Langium
    * pushes onto the document without routing them through `toDiagnostic`.
    *
    * Running here rather than from a `Validated` phase listener needs no
    * ordering assumption: Langium publishes from `addDiagnosticsHandler`, a free
    * function it registers as such a listener, which can only be outrun.
    *
    * **It inherits {@link dedupeDiagnostics}'s window, and therefore the same
    * precondition.** A build settling inside the listener window appends
    * diagnostics this pass never saw, and the publisher of the build that
    * rendered sends them — unrendered. The write lock closes it, so "every
    * diagnostic is rendered" holds while
    * `ModelServiceOptions.allowReentrantBuilds` is `false`, its default.
    * Turning it on accepts unrendered diagnostics on exactly the terms it
    * already accepts duplicates.
    *
    * Entries are REPLACED rather than mutated: `sendDiagnostics` passes the
    * array by reference and serialises later, so an in-place message mutation
    * reaches the wire even when it runs after the publisher — which would make
    * a test for the ordering pass in either state.
    */
   protected renderDiagnostics(document: LangiumDocument): void {
      const diagnostics = document.diagnostics;
      if (!diagnostics || diagnostics.length === 0) {
         return;
      }
      let changed = false;
      // No try/catch: `renderDiagnostic` carries a no-throw contract, because an
      // error escaping this phase strands the document at `Validated` with
      // Langium's publisher never invoked.
      const rendered = diagnostics.map(diagnostic => {
         const text = this.messageRenderer.renderDiagnostic(diagnostic);
         // Against the message's STRING FORM, not the field. `renderDiagnostic`
         // answers a `string` by contract, while `Diagnostic.message` is
         // `string | MarkupContent` since LSP 3.18 — so comparing the answer
         // against the field never matches for a markup message, and a pass
         // that replaced on mismatch flattened every un-identified markup
         // diagnostic to its own plain text. That is silent data loss on the
         // path whose whole job is to leave such entries alone.
         if (text === Diagnostic.getMessageString(diagnostic)) {
            return diagnostic;
         }
         changed = true;
         return { ...diagnostic, message: text };
      });
      if (changed) {
         document.diagnostics = rendered;
      }
   }

   // ============================================================
   // Internal helpers
   // ============================================================

   /**
    * Dispatch a log line at the configured log level; a no-op when `logLevel ===
    * 'off'`.
    *
    * Held on the active session when it buffers, so the "was this build worth a
    * per-phase breakdown" decision — which needs the build's total duration, and
    * so cannot be taken by anything that runs while the lines are produced — is
    * deferred to {@link flushSession}.
    */
   protected log(message: string): void {
      const session = this.activeSession;
      if (session?.buffers) {
         session.bufferedLines.push(message);
         return;
      }
      this.emit(message);
   }

   /** Write a line out, bypassing session buffering. The single sink every framework log line reaches. */
   protected emit(message: string): void {
      this.tracer.logAt(this.logLevel, message);
   }
}
