/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@hydranium/protocol/testing';
import { asMutable, type CanonicalUri, Deferred, Disposable, Logger, type LogThreshold, SystemClock } from '@hydranium/protocol';
import {
   type BuildOptions,
   type CstNode,
   DocumentState,
   type DocumentPhaseListener,
   type FileSystemNode,
   type FileSystemProvider,
   type LangiumDocument,
   OperationCancelled,
   stream,
   URI
} from '@hydranium/langium';
import { CancellationToken, CancellationTokenSource, Diagnostic, DiagnosticSeverity } from 'vscode-languageserver-protocol/node';
import { DefaultMessageRenderer, type MessageRenderer } from '../../../src/messages/renderer.js';
import { DefaultVersionSyncService } from '../../../src/documents/version-sync-service.js';
import type { ServerSharedServices } from '../../../src/langium/module.js';
import { type ServerSharedServicesMinimal } from '../../../src/langium/shared-services.js';
import { type DocumentUriPolicy } from '../../../src/langium/workspace/document-uri-policy.js';
import { DefaultHydraniumWorkspaceLock } from '../../../src/langium/workspace/hydranium-workspace-lock.js';
import { type ReadLockMark, ReadLockWaitError, runInReadLockScope } from '../../../src/langium/workspace/read-lock-scope.js';
import { BuildSession, type BuildSessionContext } from '../../../src/langium/document-builder/build-session.js';
import {
   type BuildEndedEvent,
   DEFAULT_LOGGED_PHASES,
   type DocumentBuilderOptions,
   DefaultHydraniumDocumentBuilder,
   type HydraniumDocumentBuilder,
   type RunningBuild
} from '../../../src/langium/document-builder/document-builder.js';
import {
   type CapturedLine,
   makeCapturingLogger,
   makeFakeAstNode,
   makeFakeDocument,
   makeNoopLanguageServices,
   makeNoopLogger,
   makeNoopSharedServices,
   makeNoopTracer,
   makeStubServiceRegistry
} from '../../../src/testing/index.js';

/**
 * Test subclass exposing the framework's protected instrumentation surface as
 * public wrappers/getters so call sites read naturally without
 * casts. `onBuildPhase` stays abstract here — the factory subclasses it once
 * more with a closure-captured recording array (a class field can't be used:
 * subclass field initialisers run *after* super() returns, by which time
 * super() has already invoked `registerPhaseListeners()`).
 */
abstract class CapturingBuilder extends DefaultHydraniumDocumentBuilder {
   constructor(logger: Logger, options: DocumentBuilderOptions = {}) {
      super(makeStubServices(logger), options);
   }

   abstract override onBuildPhase(state: DocumentState): { dispose: () => void };

   callPhaseReachedLine(state: DocumentState, docs: LangiumDocument[], elapsedMs: number): string {
      return this.phaseReachedLine(state, docs, elapsedMs);
   }
   callRunInSession(context: BuildSessionContext, label: string, body: () => Promise<void>): Promise<void> {
      return this.runInSession(context, label, body);
   }
   callOnPhaseReached(state: DocumentState, docs: LangiumDocument[]): void {
      this.onPhaseReached(state, docs);
   }
   callRebuildLabel(changed: URI[], deleted: URI[]): string {
      return this.rebuildLabel(changed, deleted);
   }
   callBuildTriggerLabel(changed: URI[], deleted: URI[]): string {
      return this.buildTriggerLabel(changed, deleted);
   }
   /** The build in progress, so a test can assert on session identity across an overlap. */
   get currentSession(): BuildSession | undefined {
      return this.activeSession;
   }
   callSlowBuildPhaseLine(state: DocumentState, listenerCount: number, docs: LangiumDocument[], totalMs: number): string {
      return this.slowBuildPhaseLine(state, listenerCount, docs, totalMs);
   }
   callFormatUri(uri: URI): string {
      return this.formatUri(uri);
   }
   callDescribeListener(listener: { name?: string; displayName?: string }, index: number): string {
      return this.formatListener(listener as DocumentPhaseListener, index);
   }
   callPrepareBuild(documents: LangiumDocument[], options: BuildOptions): void {
      this.prepareBuild(documents, options);
   }
   callShouldValidate(document: LangiumDocument): boolean {
      return this.shouldValidate(document);
   }
   /** The build options currently retained for a document — what a resumed build continues under. */
   retainedBuildOptions(document: LangiumDocument): BuildOptions {
      return this.getBuildOptions(document);
   }
   /** Mark a document's build state incomplete, as a cancelled build leaves it. */
   markBuildIncomplete(document: LangiumDocument): void {
      const state = this.buildState.get(document.uri.toString());
      if (state) {
         state.completed = false;
      }
   }

   // Protected configuration fields, surfaced for the option-resolution tests.
   get resolvedLogLevel(): LogThreshold {
      return this.logLevel;
   }
   get resolvedLoggedPhases(): DocumentState[] {
      return this.loggedPhases;
   }
   get resolvedSlowPhaseMs(): number {
      return this.slowPhaseMs.value;
   }
   get resolvedSlowListenerMs(): number {
      return this.slowListenerMs.value;
   }
   get resolvedSlowBuildMs(): number {
      return this.slowBuildMs.value;
   }
   get resolvedPhaseDetailMs(): number {
      return this.phaseDetailMs.value;
   }
}

function makeTestBuilder(
   logger: Logger,
   options: DocumentBuilderOptions = {}
): { builder: CapturingBuilder; registeredPhases: DocumentState[] } {
   const registeredPhases: DocumentState[] = [];
   class RecordingBuilder extends CapturingBuilder {
      override onBuildPhase(state: DocumentState): { dispose: () => void } {
         registeredPhases.push(state);
         return Disposable.EMPTY;
      }
   }
   const builder = new RecordingBuilder(logger, options);
   return { builder, registeredPhases };
}

/**
 * Minimal stub services tree — bypasses the full Langium DI graph. Tests verify
 * the framework's added behaviour (option resolution, listener registration,
 * format methods, virtual hooks) without instantiating a real
 * `DocumentBuilder` constructor that wants `LangiumDocuments`, `IndexManager`,
 * `TextDocuments`, etc.
 */
function makeStubServices(
   logger: Logger,
   // Overridable for the render pass, whose default answer is a pass-through —
   // so a test that needs the REPLACING branch has to install a renderer that
   // changes the text.
   messageRenderer?: (services: ServerSharedServicesMinimal) => MessageRenderer
): ServerSharedServicesMinimal {
   // The builder defaults Tracer (a DefaultTracer over `logger`). The empty
   // registry and document set let an update run. Every other slot resolves to
   // undefined, which the builder tests never read.
   return makeNoopSharedServices({
      Logger: logger,
      MessageRenderer: messageRenderer,
      ServiceRegistry: makeStubServiceRegistry([]),
      workspace: {
         LangiumDocuments: { getDocument: () => undefined, all: stream([]) },
         // Identity policy so `formatBuildStatus` resolves; the canonicalization
         // test below replaces it with a link-aware one.
         DocumentUriPolicy: {
            canonicalUri: (uri: URI | string) => (typeof uri === 'string' ? uri : uri.toString()),
            loadUri: (uri: URI | string) => (typeof uri === 'string' ? URI.parse(uri) : uri)
         },
         // A build that throws checks its waits from a read of the lock.
         WorkspaceLock: new DefaultHydraniumWorkspaceLock({ Clock: new SystemClock(), Tracer: makeNoopTracer() })
      }
   });
}

describe('DefaultHydraniumDocumentBuilder', () => {
   /**
    * The workspace-startup validation drop, at the layer that decides it.
    *
    * Langium's initial workspace build runs with `initialBuildOptions` (`{}` —
    * validation off) and `prepareBuild` RETAINS a previous build's options for
    * any document whose build did not complete. A write arriving during startup
    * cancels that build (`WorkspaceLock.write` cancels the in-flight write), so
    * the documents it had not finished keep `validation: false`; the write's own
    * build then inherits it, `shouldValidate` says no, and `buildDocuments`
    * marks them completed having never validated them. Measured end-to-end as
    * cross-grammar dependents that silently never publish diagnostics.
    *
    * This asserts the decision itself rather than the cascade, because
    * `shouldValidate` is the single point where the drop becomes irreversible.
    */
   describe('retained build options from a cancelled build', () => {
      function documentAt(uri: string): LangiumDocument {
         return { uri: URI.parse(uri), state: DocumentState.IndexedReferences } as unknown as LangiumDocument;
      }

      it('validates a document whose incomplete state was left by a non-validating build', () => {
         const { builder } = makeTestBuilder(makeNoopLogger(), { logLevel: 'off' });
         const document = documentAt('file:///a.x');

         // The initial workspace build: validation off, then cancelled partway.
         builder.callPrepareBuild([document], {});
         builder.markBuildIncomplete(document);
         expect(builder.callShouldValidate(document)).toBe(false);

         // The write's build asks for validation. The retained state must not
         // veto it — otherwise this document is completed, never validated.
         builder.callPrepareBuild([document], { validation: true });
         expect(builder.callShouldValidate(document)).toBe(true);
      });

      it('leaves a retained state that already validates exactly as it is', () => {
         const { builder } = makeTestBuilder(makeNoopLogger(), { logLevel: 'off' });
         const document = documentAt('file:///x.other');

         // A cancelled build that WAS validating, narrowed to one category. The
         // categories are the part worth protecting: they record which checks
         // already ran, so overwriting them re-runs work the cancelled build
         // had finished.
         builder.callPrepareBuild([document], { validation: { categories: ['built-in'] } });
         builder.markBuildIncomplete(document);
         // The next build asks for plain `validation: true`. The upgrade is for
         // a retained state that does NOT validate; firing it here would
         // replace the narrowed options with a bare `true`.
         builder.callPrepareBuild([document], { validation: true });

         expect(builder.callShouldValidate(document)).toBe(true);
         expect(builder.retainedBuildOptions(document).validation).toEqual({ categories: ['built-in'] });
      });
   });

   describe('option resolution', () => {
      it('uses framework defaults when no options supplied', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         expect(builder.resolvedLogLevel).toBe('debug');
         expect(builder.resolvedLoggedPhases).toEqual(DEFAULT_LOGGED_PHASES);
         expect(builder.resolvedSlowPhaseMs).toBe(25);
         expect(builder.resolvedSlowListenerMs).toBe(5);
         expect(builder.resolvedSlowBuildMs).toBe(25);
      });

      it('overrides individual options, leaving the rest at defaults', () => {
         const { builder } = makeTestBuilder(makeNoopLogger(), { logLevel: 'info', slowPhaseMs: 100 });
         expect(builder.resolvedLogLevel).toBe('info');
         expect(builder.resolvedSlowPhaseMs).toBe(100);
         expect(builder.resolvedLoggedPhases).toEqual(DEFAULT_LOGGED_PHASES);
         expect(builder.resolvedSlowListenerMs).toBe(5);
         expect(builder.resolvedSlowBuildMs).toBe(25);
      });
   });

   describe('phase listener registration', () => {
      it('registers a listener per logged phase by default', () => {
         const { registeredPhases } = makeTestBuilder(makeNoopLogger());
         expect(registeredPhases).toEqual(DEFAULT_LOGGED_PHASES);
      });

      it("registers no listeners when logLevel === 'off'", () => {
         const { registeredPhases } = makeTestBuilder(makeNoopLogger(), { logLevel: 'off' });
         expect(registeredPhases).toEqual([]);
      });

      it('respects a custom loggedPhases list', () => {
         const { registeredPhases } = makeTestBuilder(makeNoopLogger(), { loggedPhases: [DocumentState.Validated] });
         expect(registeredPhases).toEqual([DocumentState.Validated]);
      });
   });

   describe('format methods', () => {
      it('phaseReachedLine includes phase, doc info, and elapsed ms', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         const doc = { uri: URI.parse('memory://x') } as LangiumDocument;
         const line = builder.callPhaseReachedLine(DocumentState.Linked, [doc], 12);
         expect(line).toContain(`'Linked'`);
         expect(line).toContain('memory://x');
         expect(line).toContain('12ms');
      });

      it('phaseReachedLine collapses multi-document runs to count', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         const docs = [{ uri: URI.parse('memory://a') }, { uri: URI.parse('memory://b') }] as LangiumDocument[];
         const line = builder.callPhaseReachedLine(DocumentState.Parsed, docs, 5);
         expect(line).toContain('2 docs');
         expect(line).not.toContain('memory://a');
      });

      it('slowBuildPhaseLine includes listener count, doc count, and total ms', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         const docs = [{ uri: URI.parse('memory://x') }] as LangiumDocument[];
         const line = builder.callSlowBuildPhaseLine(DocumentState.IndexedReferences, 3, docs, 67);
         expect(line).toContain(`'IndexedReferences'`);
         expect(line).toContain('3 listeners');
         expect(line).toContain('1 docs');
         expect(line).toContain('67ms');
      });

      it('formatUri default uses uri.toString()', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         expect(builder.callFormatUri(URI.parse('memory://foo/bar'))).toBe('memory://foo/bar');
      });

      it('formatListener prefers displayName, falls back to function.name, then index', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         expect(builder.callDescribeListener({ displayName: 'Custom' }, 0)).toBe('Custom');
         expect(builder.callDescribeListener({ name: 'foo' }, 0)).toBe('foo');
         expect(builder.callDescribeListener({}, 7)).toBe('#7');
         expect(builder.callDescribeListener({ name: 'anonymous' }, 3)).toBe('#3');
      });

      it('formatBuildStatus canonicalizes the URI so a divergent spelling resolves the document', () => {
         // The document is keyed by its real path R; a caller (e.g. a GLSP state
         // holding the symlink _sourceUri S) asks for status by S. formatBuildStatus
         // must canonicalize so it reports the loaded document's state, not "not
         // loaded" — the same canonicalize-at-the-door contract every other
         // document-lookup door upholds.
         const REAL = 'file:///real/x.a';
         const LINK = 'file:///link/x.a';
         const toText = (uri: URI | string): string => (typeof uri === 'string' ? uri : uri.toString());
         const linkAware: DocumentUriPolicy = {
            canonicalUri: uri => (toText(uri) === LINK ? REAL : toText(uri)) as CanonicalUri,
            loadUri: uri => URI.parse(toText(uri) === LINK ? REAL : toText(uri))
         };
         const services = makeStubServices(makeNoopLogger());
         services.workspace.DocumentUriPolicy = linkAware;
         services.workspace.LangiumDocuments.getDocument = (uri: URI) =>
            uri.toString() === REAL ? ({ state: DocumentState.Validated } as LangiumDocument) : undefined;
         const builder = new DefaultHydraniumDocumentBuilder(services, { logLevel: 'off' });
         const status = builder.formatBuildStatus(URI.parse(LINK));
         expect(status).toContain('Validated');
         expect(status).not.toContain('not loaded');
      });
   });

   /**
    * The build session — one rebuild as a correlated unit.
    *
    * Every test here drives `runInSession` directly rather than `update`: the
    * stub services tree has no `LangiumDocuments` to build against, and the
    * bracket is the thing under test, not what Langium does inside it.
    */
   describe('build sessions', () => {
      const doc = { uri: URI.parse('memory://x') } as LangiumDocument;
      let previousLevel: LogThreshold;

      beforeEach(() => {
         // `Tracer.time` short-circuits on a suppressed level and then emits
         // nothing AND never calls `captureId` — so a session test at the
         // default threshold would assert against an empty log.
         previousLevel = Logger.getLevel();
         Logger.setLevel('debug');
      });
      afterEach(() => Logger.setLevel(previousLevel));

      function sessionContext(overrides: Partial<BuildSessionContext> = {}): BuildSessionContext {
         return { kind: 'update', trigger: 'a.x', triggerCountsDocs: false, changed: [], deleted: [], ...overrides };
      }
      function phaseLines(lines: Array<{ message: string }>): string[] {
         return lines.filter(line => line.message.includes('Reached phase')).map(line => line.message);
      }

      it('tags the build line with the staged LSP event, and stages it for one build only', async () => {
         const { logger, lines } = makeCapturingLogger();
         const { builder } = makeTestBuilder(logger);
         builder.markNextReason('didChangeWatchedFiles');
         await builder.callRunInSession(sessionContext(), 'Rebuild document: a.x', async () => {});
         expect(lines.some(line => line.message.includes('event: didChangeWatchedFiles'))).toBe(true);
         lines.length = 0;
         await builder.callRunInSession(sessionContext(), 'Rebuild document: a.x', async () => {});
         expect(lines.some(line => line.message.includes('event:'))).toBe(false);
      });

      it('emits a phase line as it is produced when buffering is off (the default)', async () => {
         const { logger, lines } = makeCapturingLogger();
         const { builder } = makeTestBuilder(logger);
         expect(builder.resolvedPhaseDetailMs).toBe(0);
         await builder.callRunInSession(sessionContext(), 'Rebuild document: a.x', async () => {
            builder.callOnPhaseReached(DocumentState.Parsed, [doc]);
            // Asserted INSIDE the build: after it, a flush would look identical.
            expect(phaseLines(lines)).toHaveLength(1);
         });
         expect(phaseLines(lines)).toHaveLength(1);
      });

      it('drops the phase lines of a build that finished under the detail threshold', async () => {
         const { logger, lines } = makeCapturingLogger();
         // Unreachably high, so "fast" is a property of the threshold rather
         // than of how long the test happens to take.
         const { builder } = makeTestBuilder(logger, { phaseDetailMs: 100_000 });
         await builder.callRunInSession(sessionContext(), 'Rebuild document: a.x', async () => {
            builder.callOnPhaseReached(DocumentState.Parsed, [doc]);
            expect(phaseLines(lines)).toHaveLength(0);
         });
         expect(phaseLines(lines)).toHaveLength(0);
      });

      it('flushes the held phase lines once the build exceeds the detail threshold', async () => {
         const { logger, lines } = makeCapturingLogger();
         const { builder } = makeTestBuilder(logger, { phaseDetailMs: 1 });
         await builder.callRunInSession(sessionContext(), 'Rebuild document: a.x', async () => {
            builder.callOnPhaseReached(DocumentState.Parsed, [doc]);
            expect(phaseLines(lines)).toHaveLength(0);
            await new Promise(resolve => setTimeout(resolve, 20));
         });
         expect(phaseLines(lines)).toHaveLength(1);
      });

      it('names the trigger on every phase line and measures the first one from build start', async () => {
         const { logger, lines } = makeCapturingLogger();
         const { builder } = makeTestBuilder(logger);
         await builder.callRunInSession(sessionContext({ trigger: 'model/a.x' }), 'Rebuild document: model/a.x', async () => {
            builder.callOnPhaseReached(DocumentState.Parsed, [doc]);
            builder.callOnPhaseReached(DocumentState.Linked, [doc]);
         });
         const [first, second] = phaseLines(lines);
         expect(first).toContain('building model/a.x');
         expect(first).toContain('since build start');
         expect(second).toContain('building model/a.x');
         expect(second).toContain('since previous phase');
      });

      it('tags the successor of a cancelled build with the id it supersedes', async () => {
         const { logger, lines } = makeCapturingLogger();
         const { builder } = makeTestBuilder(logger);
         await expect(
            builder.callRunInSession(sessionContext(), 'Rebuild A', async () => {
               throw OperationCancelled;
            })
         ).rejects.toBe(OperationCancelled);
         lines.length = 0;
         await builder.callRunInSession(sessionContext(), 'Rebuild B', async () => {});
         expect(lines.some(line => line.message.includes('Rebuild B') && /cancels #\d+/.test(line.message))).toBe(true);
         // Consumed once — the build after that supersedes nothing.
         lines.length = 0;
         await builder.callRunInSession(sessionContext(), 'Rebuild C', async () => {});
         expect(lines.some(line => line.message.includes('cancels #'))).toBe(false);
      });

      /**
       * The teardown guard, which is the whole reason the session is framework
       * code rather than a recipe. Langium's write mutex lets a later build
       * preempt an earlier one, so the two overlap and the PREDECESSOR unwinds
       * while the successor is still running. A `finally` that released the
       * shared session unconditionally would strip the running build of its
       * trigger, its start time and any adopter state riding on it.
       */
      it('a preempted build does not release the session of the one that superseded it', async () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         let releaseFirst = (): void => {};
         let releaseSecond = (): void => {};
         const firstBody = new Promise<void>(resolve => (releaseFirst = resolve));
         const secondBody = new Promise<void>(resolve => (releaseSecond = resolve));

         const first = builder.callRunInSession(sessionContext({ trigger: 'first' }), 'Rebuild first', () => firstBody);
         const firstSession = builder.currentSession;
         const second = builder.callRunInSession(sessionContext({ trigger: 'second' }), 'Rebuild second', () => secondBody);
         const secondSession = builder.currentSession;
         expect(firstSession).toBeDefined();
         expect(secondSession).not.toBe(firstSession);

         releaseFirst();
         await first;
         expect(builder.currentSession).toBe(secondSession);

         releaseSecond();
         await second;
         expect(builder.currentSession).toBeUndefined();
      });

      it('honours a createBuildSession override, so adopter build-scoped state rides the same teardown', async () => {
         class AffectedSession extends BuildSession {
            readonly affected = new Set<string>();
         }
         class WideningBuilder extends CapturingBuilder {
            override onBuildPhase(): { dispose: () => void } {
               return Disposable.EMPTY;
            }
            protected override createBuildSession(context: BuildSessionContext): BuildSession {
               const session = new AffectedSession(this.clock.stopwatch(), context.trigger, context.triggerCountsDocs, 0);
               for (const uri of context.changed) {
                  session.affected.add(uri.toString());
               }
               return session;
            }
         }
         const builder = new WideningBuilder(makeNoopLogger());
         const changed = [URI.parse('memory://a'), URI.parse('memory://b')];
         await builder.callRunInSession(sessionContext({ changed }), 'Rebuild', async () => {
            const session = builder.currentSession;
            expect(session).toBeInstanceOf(AffectedSession);
            expect((session as AffectedSession).affected).toEqual(new Set(['memory://a', 'memory://b']));
         });
         expect(builder.currentSession).toBeUndefined();
      });

      it('formatBuildStatus names the build in progress, and reports none between builds', async () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         const uri = URI.parse('memory://x');
         expect(builder.formatBuildStatus(uri)).toContain('active build: none');
         await builder.callRunInSession(sessionContext({ trigger: 'model/a.x' }), 'Rebuild', async () => {
            expect(builder.formatBuildStatus(uri)).toContain('model/a.x');
         });
         expect(builder.formatBuildStatus(uri)).toContain('active build: none');
      });

      it('labels the single-document, delete-only and batch builds distinctly', () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         const one = URI.parse('memory://a');
         const two = URI.parse('memory://b');
         expect(builder.callRebuildLabel([], [])).toContain('nothing to do');
         expect(builder.callRebuildLabel([one], [])).toBe('Rebuild document: memory://a');
         expect(builder.callRebuildLabel([], [one])).toBe('Rebuild after delete: memory://a');
         expect(builder.callRebuildLabel([one, two], [])).toBe('Rebuild documents (2 changed, 0 deleted)');
         expect(builder.callBuildTriggerLabel([], [])).toBe('nothing');
         expect(builder.callBuildTriggerLabel([one], [])).toBe('memory://a');
         expect(builder.callBuildTriggerLabel([], [one])).toBe('deleted memory://a');
         expect(builder.callBuildTriggerLabel([one, two], [one])).toBe('2 changed, 1 deleted');
      });
   });

   describe('ensureLanguageFileExtensions caching registered extensions', () => {
      // The walk filters on this list, so a stale entry means files of a
      // late-registered language never build on a watched-directory change.
      class CacheBuilder extends DefaultHydraniumDocumentBuilder {
         extensions(): string[] {
            this.ensureLanguageFileExtensions();
            return this.languageFileExtensions;
         }
      }

      function makeCacheBuilder(registry: unknown): CacheBuilder {
         const services = makeNoopSharedServices({
            Logger: makeNoopLogger(),
            ServiceRegistry: registry,
            workspace: { DocumentUriPolicy: { canonicalUri: (uri: URI) => uri.toString() as CanonicalUri, loadUri: (uri: URI) => uri } }
         });
         return new CacheBuilder(services, { logLevel: 'off' });
      }

      it('picks up a language registered after the first expansion', () => {
         const registry = makeStubServiceRegistry([{ languageId: 'alpha', fileExtensions: ['.a'] }]);
         const builder = makeCacheBuilder(registry);
         expect(builder.extensions()).toEqual(['.a']);

         registry.register(makeNoopLanguageServices({ LanguageMetaData: { languageId: 'beta', fileExtensions: ['.b'] } }));
         expect(builder.extensions().sort()).toEqual(['.a', '.b']);
      });

      it('picks up a language REPLACED after the first expansion', () => {
         // `register` keys on language id, so a replacement leaves `all.length`
         // alone — the cache has to key on the registry's registration counter
         // to notice. Keyed on the count, this returned the stale `['.a']`.
         const registry = makeStubServiceRegistry([{ languageId: 'alpha', fileExtensions: ['.a'] }]);
         const builder = makeCacheBuilder(registry);
         expect(builder.extensions()).toEqual(['.a']);

         registry.register(makeNoopLanguageServices({ LanguageMetaData: { languageId: 'alpha', fileExtensions: ['.a', '.a2'] } }));
         expect(builder.extensions().sort()).toEqual(['.a', '.a2']);
      });
   });

   describe('flattenAndAdaptURI walking the FileSystemProvider', () => {
      // An in-memory tree: key = uri string, value = directory children (a leaf
      // is absent from the map). The fake provider mirrors NodeFileSystem's
      // shape — statSync throws for unknown paths, readDirectorySync returns
      // each child's own isDirectory flag (so the walk stats each node once).
      function makeFsProvider(dirs: Record<string, string[]>): FileSystemProvider {
         const node = (uri: URI): FileSystemNode => ({ uri, isDirectory: uri.toString() in dirs, isFile: !(uri.toString() in dirs) });
         return {
            statSync: (uri: URI) => {
               if (!(uri.toString() in dirs) && !Object.values(dirs).some(children => children.includes(uri.toString()))) {
                  throw new Error(`ENOENT: ${uri.toString()}`);
               }
               return node(uri);
            },
            readDirectorySync: (uri: URI) => (dirs[uri.toString()] ?? []).map(child => node(URI.parse(child)))
         } as unknown as FileSystemProvider;
      }

      // loadUri = identity (the DefaultDocumentUriPolicy contract); a dedicated
      // case overrides it to model "no on-disk content".
      const identityPolicy: DocumentUriPolicy = {
         canonicalUri: uri => (typeof uri === 'string' ? uri : uri.toString()) as CanonicalUri,
         loadUri: uri => URI.parse(typeof uri === 'string' ? uri : uri.toString())
      };

      // Test subclass exposing the walk. `flattenAndAdaptURI` and
      // `languageFileExtensions` are protected on the framework builder, so a
      // subclass reaches them directly — no cast. (`flattenAndAdaptURI` reads the
      // extensions but doesn't populate them — `update()` does — so seed them.)
      class WalkBuilder extends DefaultHydraniumDocumentBuilder {
         constructor(services: ServerSharedServicesMinimal) {
            super(services, { logLevel: 'off' });
            this.languageFileExtensions = ['.a'];
         }
         flatten(uri: string): string[] {
            return this.flattenAndAdaptURI(URI.parse(uri)).map(resolved => resolved.toString());
         }
      }

      // `inStore` and `registered` are the URIs the text store and the document
      // registry hold, by the key each is looked up with.
      function makeWalkBuilder(
         fsProvider: FileSystemProvider,
         uriPolicy: DocumentUriPolicy = identityPolicy,
         { inStore = [], registered = [] }: { inStore?: string[]; registered?: string[] } = {}
      ): WalkBuilder {
         // FileSystemProvider goes in as an override (the walk stub is read-only, so
         // it doesn't satisfy the slot's writable narrowing — the loose override slot
         // accepts it without a per-slot cast).
         const services = makeNoopSharedServices({
            Logger: makeNoopLogger(),
            workspace: {
               LangiumDocuments: {
                  getDocument: () => undefined,
                  hasDocument: (uri: URI) => registered.includes(uri.toString()),
                  all: { filter: () => ({ map: () => ({ toArray: () => [] }) }) }
               },
               TextDocuments: { get: (uri: URI | string) => (inStore.includes(uri.toString()) ? {} : undefined) },
               FileSystemProvider: fsProvider,
               DocumentUriPolicy: uriPolicy
            }
         });
         return new WalkBuilder(services);
      }

      it('expands a directory to its language files, recursing into subdirectories', () => {
         const provider = makeFsProvider({
            'file:///ws': ['file:///ws/a.a', 'file:///ws/sub', 'file:///ws/readme.txt'],
            'file:///ws/sub': ['file:///ws/sub/b.a']
         });
         expect(makeWalkBuilder(provider).flatten('file:///ws').sort()).toEqual(['file:///ws/a.a', 'file:///ws/sub/b.a']);
      });

      it('returns a single language file unchanged', () => {
         const provider = makeFsProvider({ 'file:///ws': ['file:///ws/a.a'] });
         expect(makeWalkBuilder(provider).flatten('file:///ws/a.a')).toEqual(['file:///ws/a.a']);
      });

      it('filters out a non-language file passed directly', () => {
         const provider = makeFsProvider({ 'file:///ws': ['file:///ws/readme.txt'] });
         expect(makeWalkBuilder(provider).flatten('file:///ws/readme.txt')).toEqual([]);
      });

      it('returns [] when the policy reports no loadable URI', () => {
         const provider = makeFsProvider({ 'file:///ws': ['file:///ws/a.a'] });
         const noContent: DocumentUriPolicy = {
            canonicalUri: uri => (typeof uri === 'string' ? uri : uri.toString()) as CanonicalUri,
            loadUri: () => undefined
         };
         expect(makeWalkBuilder(provider, noContent).flatten('file:///ws/a.a')).toEqual([]);
      });

      describe('a URI with no loadable content that a layer holds', () => {
         // A created document not saved yet: the policy finds no file. The
         // canonical form differs from the requested spelling, so each case
         // shows which key is looked up.
         const absent: DocumentUriPolicy = {
            canonicalUri: uri => (typeof uri === 'string' ? uri : uri.toString()).replace('/link/', '/real/') as CanonicalUri,
            loadUri: () => undefined
         };
         const provider = makeFsProvider({});

         it('builds one the text store holds, under its canonical URI', () => {
            const builder = makeWalkBuilder(provider, absent, { inStore: ['file:///real/new.a'] });
            expect(builder.flatten('file:///link/new.a')).toEqual(['file:///real/new.a']);
         });

         it('builds one the document registry holds, under its canonical URI', () => {
            const builder = makeWalkBuilder(provider, absent, { registered: ['file:///real/new.a'] });
            expect(builder.flatten('file:///link/new.a')).toEqual(['file:///real/new.a']);
         });

         it('drops one held by a key other than its canonical URI', () => {
            const builder = makeWalkBuilder(provider, absent, { inStore: ['file:///link/new.a'], registered: ['file:///link/new.a'] });
            expect(builder.flatten('file:///link/new.a')).toEqual([]);
         });

         it('drops one held in a language no grammar registers', () => {
            const builder = makeWalkBuilder(provider, absent, { inStore: ['file:///real/new.txt'] });
            expect(builder.flatten('file:///link/new.txt')).toEqual([]);
         });
      });

      it('treats a missing path as a non-directory (no throw)', () => {
         const provider = makeFsProvider({});
         expect(makeWalkBuilder(provider).flatten('file:///ws/ghost.a')).toEqual(['file:///ws/ghost.a']);
      });
   });

   describe('resetToState, and the CST graft a build runs first on shed documents', () => {
      // Stub the dependencies that the inherited `resetToState` touches so it runs
      // without the full DI graph (index removal + linker unlink are no-ops here;
      // the test only asserts the resulting target state). `indexManager` and
      // `serviceRegistry` are DI-injected on the base builder
      // (`services.workspace.IndexManager` / `services.ServiceRegistry`), so the
      // doubles go in through the services tree — the seam an adopter uses — not
      // by reassigning fields after construction.
      // `graft` stands in for the residency service: `true` reattaches a CST,
      // `false` leaves the document shed as a diverged graft does. `rebuilds`
      // collects the follow-up builds asked of the version sync service.
      // `parsedFromText` has the ledger hold a text for every root, as a shed records it.
      // `unlinked` collects the documents the linker unlinks.
      // `fileExists` answers whether a file is at every document's URI, and
      // `openInStore` whether the store holds every document open.
      function rehydrateBuilder({
         refreshCrossDocumentComputedScopes = false,
         graft = true,
         parsedFromText = true,
         fileExists = false,
         openInStore = false,
         documents = [],
         rebuilds = [],
         unlinked = [],
         onGraft = () => undefined
      }: {
         refreshCrossDocumentComputedScopes?: boolean;
         graft?: boolean;
         parsedFromText?: boolean;
         fileExists?: boolean;
         openInStore?: boolean;
         documents?: LangiumDocument[];
         rebuilds?: LangiumDocument[];
         unlinked?: LangiumDocument[];
         onGraft?: () => void;
      } = {}): HydraniumDocumentBuilder {
         const services = makeNoopSharedServices({
            Logger: makeNoopLogger(),
            ServiceRegistry: {
               getServices: () => ({
                  references: { Linker: { unlink: (document: LangiumDocument) => unlinked.push(document) } },
                  validation: { ValidationRegistry: { getAllValidationCategories: () => new Set(['fast', 'slow']) } }
               })
            },
            workspace: {
               LangiumDocuments: {
                  getDocument: (uri: URI) => documents.find(document => document.uri.toString() === uri.toString()),
                  all: documents
               },
               // A cancelled build queues a read for the waits it may have left.
               WorkspaceLock: { read: () => Promise.resolve() },
               VersionSyncService: {
                  rebuildWhileCurrent: (document: LangiumDocument) => {
                     rebuilds.push(document);
                  }
               },
               ModelLedger: { textOf: () => (parsedFromText ? 'text' : undefined) },
               FileSystemProvider: { exists: () => Promise.resolve(fileExists) },
               ...(openInStore ? { TextDocuments: { get: () => ({ version: 1 }) } } : {}),
               IndexManager: {
                  removeContent: () => undefined,
                  removeReferences: () => undefined,
                  remove: () => undefined
               },
               CstResidencyService: {
                  rehydrate: (document: LangiumDocument) => {
                     if (graft) {
                        asMutable(document.parseResult.value).$cstNode = {} as CstNode;
                     }
                     onGraft();
                  }
               }
            }
         });
         return new DefaultHydraniumDocumentBuilder(services, { logLevel: 'off', refreshCrossDocumentComputedScopes });
      }
      function doc(state: DocumentState, root: object | undefined, path = '/a.a'): LangiumDocument {
         return { uri: URI.file(path), state, parseResult: { value: root }, references: [] } as unknown as LangiumDocument;
      }

      /** The phase runner, which is protected. */
      interface LangiumPhases {
         buildPhases(build: RunningBuild): Promise<void>;
      }
      // The phases are stubbed out, so a build runs only the graft before them.
      async function buildWithoutPhases(run: () => Promise<void>): Promise<void> {
         const phases = vi.spyOn(DefaultHydraniumDocumentBuilder.prototype as unknown as LangiumPhases, 'buildPhases').mockResolvedValue();
         try {
            await run();
         } finally {
            phases.mockRestore();
         }
      }

      /** The builds in flight, which only `buildDocuments` records. */
      function runningBuilds(builder: HydraniumDocumentBuilder): Set<RunningBuild> {
         return (builder as unknown as { runningBuildDocuments: Set<RunningBuild> }).runningBuildDocuments;
      }
      function running(documents: LangiumDocument[], cancelToken: CancellationToken, linking?: LangiumDocument[]): RunningBuild {
         return { kind: 'update', documents, documentSet: new Set(documents), options: {}, cancelToken, linking };
      }

      it('relinks no document within a build that links the repaired document under another token than the repair, and builds it after', async () => {
         const rebuilds: LangiumDocument[] = [];
         const builder = rehydrateBuilder({ rebuilds });
         const repaired = doc(DocumentState.Linked, makeFakeAstNode({ $type: 'Root' }), '/a.a');
         const dependent = doc(DocumentState.Validated, makeFakeAstNode({ $type: 'Root' }), '/b.a');
         runningBuilds(builder).add(running([repaired], new CancellationTokenSource().token, [repaired]));

         await expect(builder.relinkInRunningBuild(dependent, repaired, new CancellationTokenSource().token)).resolves.toBe(false);

         expect(dependent.state).toBe(DocumentState.Validated);
         expect(rebuilds).toEqual([repaired]);
      });

      it('leaves a dependent another build is still linking to that build instead of unlinking it, and builds the repaired document after', async () => {
         const rebuilds: LangiumDocument[] = [];
         const unlinked: LangiumDocument[] = [];
         const builder = rehydrateBuilder({ rebuilds, unlinked });
         const repaired = doc(DocumentState.Linked, makeFakeAstNode({ $type: 'Root' }), '/a.a');
         const dependent = doc(DocumentState.ComputedScopes, makeFakeAstNode({ $type: 'Root' }), '/b.a');
         const token = new CancellationTokenSource().token;
         runningBuilds(builder).add(running([repaired], token, [repaired]));
         runningBuilds(builder).add(running([dependent], new CancellationTokenSource().token, [dependent]));

         await expect(builder.relinkInRunningBuild(dependent, repaired, token)).resolves.toBe(false);

         expect(unlinked).toEqual([]);
         expect(rebuilds).toEqual([repaired]);
      });

      it('a build grafts a shed document an update relinked before its phases, keeping the relink state', async () => {
         const shed = doc(DocumentState.Validated, { $type: 'Model' });
         const rebuilds: LangiumDocument[] = [];
         const builder = rehydrateBuilder({ documents: [shed], rebuilds });
         // The reset alone leaves the CST to the build.
         builder.resetToState(shed, DocumentState.ComputedScopes);
         expect(shed.parseResult.value.$cstNode).toBeUndefined();
         await buildWithoutPhases(() => builder.build([shed], {}, new CancellationTokenSource().token));
         expect(shed.parseResult.value.$cstNode).toBeDefined();
         expect(shed.state).toBe(DocumentState.ComputedScopes);
         expect(rebuilds).toEqual([]);
      });

      it("hands the phases a token of its own that still follows a cancel of the caller's token after the build", async () => {
         const builder = rehydrateBuilder();
         const tokens: CancellationToken[] = [];
         const phases = vi
            .spyOn(DefaultHydraniumDocumentBuilder.prototype as unknown as LangiumPhases, 'buildPhases')
            .mockImplementation(async build => void tokens.push(build.cancelToken));
         const source = new CancellationTokenSource();
         try {
            await builder.build([], {}, source.token);
         } finally {
            phases.mockRestore();
         }
         source.cancel();

         expect(tokens).toHaveLength(1);
         expect(tokens[0]).not.toBe(source.token);
         expect(tokens[0].isCancellationRequested).toBe(true);
      });

      it("hands the phases a cancelled token, and throws nothing later, when the caller's token is cancelled before the build", async () => {
         const builder = rehydrateBuilder();
         const tokens: CancellationToken[] = [];
         const phases = vi
            .spyOn(DefaultHydraniumDocumentBuilder.prototype as unknown as LangiumPhases, 'buildPhases')
            .mockImplementation(async build => void tokens.push(build.cancelToken));
         const uncaught: unknown[] = [];
         const capture = (err: unknown): number => uncaught.push(err);
         process.on('uncaughtException', capture);
         const source = new CancellationTokenSource();
         // Read before the cancel: a token read after it is the static one, which never tells a listener.
         const token = source.token;
         source.cancel();
         try {
            await builder.build([], {}, token);
            // A cancelled token tells a new listener on a later tick.
            await new Promise(resolve => setTimeout(resolve, 10));
         } finally {
            phases.mockRestore();
            process.off('uncaughtException', capture);
         }

         expect(uncaught).toEqual([]);
         expect(tokens).toHaveLength(1);
         expect(tokens[0].isCancellationRequested).toBe(true);
      });

      it('a build resuming a validation category grafts a shed document first', async () => {
         const builder = rehydrateBuilder();
         const shed = doc(DocumentState.Validated, { $type: 'Model' });
         // Langium sets the state of a resumed category validation itself, past `resetToState`.
         await buildWithoutPhases(() => builder.build([shed], { validation: { categories: ['slow'] } }));
         expect(shed.parseResult.value.$cstNode).toBeDefined();
         expect(shed.state).toBe(DocumentState.IndexedReferences);
      });

      it('a build with no validation category left to run leaves a shed document shed', async () => {
         const builder = rehydrateBuilder();
         const shed = doc(DocumentState.Validated, { $type: 'Model' });
         await buildWithoutPhases(() => builder.build([shed], { validation: { categories: [] } }));
         expect(shed.parseResult.value.$cstNode).toBeUndefined();
      });

      it('a diverged graft resets the document to Changed and asks for a build after this one', async () => {
         const shed = doc(DocumentState.Validated, { $type: 'Model' });
         const rebuilds: LangiumDocument[] = [];
         const builder = rehydrateBuilder({ graft: false, documents: [shed], rebuilds });
         builder.resetToState(shed, DocumentState.ComputedScopes);
         await buildWithoutPhases(() => builder.build([shed], {}));
         expect(shed.state).toBe(DocumentState.Changed);
         // The build after this one relinks the dependents, as a changed document's.
         expect(rebuilds).toEqual([shed]);
      });

      it('a build unlinks a document below Linked that lists references, as a code-built one does before its first build', async () => {
         const codeBuilt = doc(DocumentState.Parsed, { $type: 'Model' }, '/code-built.a');
         codeBuilt.references.push({ $refText: 'Target', ref: undefined });
         const parsed = doc(DocumentState.Parsed, { $type: 'Model' });
         const linked = doc(DocumentState.Linked, { $type: 'Model' }, '/linked.a');
         linked.references.push({ $refText: 'Target', ref: undefined });
         const unlinked: LangiumDocument[] = [];
         const builder = rehydrateBuilder({ documents: [codeBuilt, parsed, linked], unlinked });
         await buildWithoutPhases(() => builder.build([codeBuilt, parsed, linked], {}));
         expect(unlinked).toEqual([codeBuilt]);
      });

      it.each([
         ['leaves it as it is with no file at its URI and no open text', false, false, DocumentState.ComputedScopes, 0],
         ['resets it to be re-read with a file at its URI', true, false, DocumentState.Changed, 1],
         ['resets it to be re-read with its text open in the store and no file', false, true, DocumentState.Changed, 1]
      ])(
         'a build given a document without a CST and with no text to graft one from %s',
         async (_outcome, fileExists, openInStore, state, rebuildCount) => {
            const grafts: LangiumDocument[] = [];
            const textless = doc(DocumentState.Validated, { $type: 'Model' });
            const rebuilds: LangiumDocument[] = [];
            const builder = rehydrateBuilder({
               parsedFromText: false,
               fileExists,
               openInStore,
               documents: [textless],
               rebuilds,
               onGraft: () => grafts.push(textless)
            });
            builder.resetToState(textless, DocumentState.ComputedScopes);
            await buildWithoutPhases(() => builder.build([textless], {}));
            expect(grafts).toEqual([]);
            expect(textless.state).toBe(state);
            expect(rebuilds).toHaveLength(rebuildCount);
         }
      );

      it('a cancelled build stops grafting between shed documents', async () => {
         const first = doc(DocumentState.ComputedScopes, { $type: 'Model' });
         const second = doc(DocumentState.ComputedScopes, { $type: 'Model' }, '/b.a');
         const cancellation = new CancellationTokenSource();
         const builder = rehydrateBuilder({ documents: [first, second], onGraft: () => cancellation.cancel() });
         await buildWithoutPhases(async () => {
            await expect(builder.build([first, second], {}, cancellation.token)).rejects.toBe(OperationCancelled);
         });
         expect(first.parseResult.value.$cstNode).toBeDefined();
         expect(second.parseResult.value.$cstNode).toBeUndefined();
      });

      it('a shed document reset to Changed is left to the document factory, without a graft here', async () => {
         const builder = rehydrateBuilder();
         const shed = doc(DocumentState.Validated, { $type: 'Model' });
         builder.resetToState(shed, DocumentState.Changed);
         await buildWithoutPhases(() => builder.build([shed], {}));
         expect(shed.parseResult.value.$cstNode).toBeUndefined();
         expect(shed.state).toBe(DocumentState.Changed);
      });

      it('resident document keeps ComputedScopes by default (no cross-doc refresh)', () => {
         const builder = rehydrateBuilder();
         const resident = doc(DocumentState.Validated, { $type: 'Model', $cstNode: {} });
         builder.resetToState(resident, DocumentState.ComputedScopes);
         expect(resident.state).toBe(DocumentState.ComputedScopes);
      });

      it('resident document drops to IndexedContent when refreshCrossDocumentComputedScopes is set', () => {
         const builder = rehydrateBuilder({ refreshCrossDocumentComputedScopes: true });
         const resident = doc(DocumentState.Validated, { $type: 'Model', $cstNode: {} });
         builder.resetToState(resident, DocumentState.ComputedScopes);
         expect(resident.state).toBe(DocumentState.IndexedContent);
      });
   });

   describe('subclass overrides', () => {
      it('formatUri override is honoured by phaseReachedLine', () => {
         const logger = makeNoopLogger();
         class SubclassBuilder extends DefaultHydraniumDocumentBuilder {
            protected override formatUri(uri: URI): string {
               return `[ws]${uri.path}`;
            }
            override onBuildPhase(): { dispose: () => void } {
               return Disposable.EMPTY;
            }
            callPhaseReachedLine(state: DocumentState, docs: LangiumDocument[], elapsedMs: number): string {
               return this.phaseReachedLine(state, docs, elapsedMs);
            }
         }
         const builder = new SubclassBuilder(makeStubServices(logger));
         const doc = { uri: URI.parse('file:///foo.a') } as LangiumDocument;
         const line = builder.callPhaseReachedLine(DocumentState.Linked, [doc], 1);
         expect(line).toContain('[ws]/foo.a');
      });
   });

   describe('phase batch ownership', () => {
      class OwnerBuilder extends DefaultHydraniumDocumentBuilder {
         associate(documents: LangiumDocument[], build: RunningBuild): void {
            this.buildsByBatch.set(documents, build);
         }
         runFiltered(documents: LangiumDocument[], state: DocumentState, build: RunningBuild): Promise<void> {
            return this.runCancelable(documents.slice(0, 1), state, CancellationToken.None, () => undefined, build);
         }
      }
      it.each([
         DocumentState.Parsed,
         DocumentState.IndexedContent,
         DocumentState.ComputedScopes,
         DocumentState.Linked,
         DocumentState.IndexedReferences,
         DocumentState.Validated
      ])('keeps the explicit owner when the phase runner filters its input at %s', async state => {
         const builder = new OwnerBuilder(makeStubServices(makeNoopLogger()), { logLevel: 'off' });
         const documents = [0, 1].map(index => ({ state, uri: URI.parse(`file:///phase-${index}.a`) }) as LangiumDocument);
         const build: RunningBuild = {
            kind: 'update',
            documents,
            documentSet: new Set(documents),
            options: {},
            cancelToken: CancellationToken.None
         };
         const seen: RunningBuild[] = [];
         builder.onBuildPhase(state, batch => {
            expect(batch).toEqual([documents[0]]);
            expect(builder.buildForBatch(batch)).toBe(build);
            seen.push(build);
         });
         await builder.runFiltered(documents, state, build);
         expect(seen).toEqual([build]);
      });
      it.each(
         (['off', 'info'] as const).flatMap(level =>
            [false, true].flatMap(fails => [false, true].map(prior => [level, fails, prior] as const))
         )
      )('holds notification ownership across awaits at %s, failure=%s, prior=%s', async (level, fails, prior) => {
         const builder = new OwnerBuilder(makeStubServices(makeNoopLogger()), { logLevel: level });
         const documents = [{ state: DocumentState.Parsed, uri: URI.parse('file:///phase.a') } as LangiumDocument];
         const build: RunningBuild = {
            kind: 'update',
            documents,
            documentSet: new Set(documents),
            options: {},
            cancelToken: CancellationToken.None
         };
         const previous: RunningBuild = { ...build };
         if (prior) builder.associate(documents, previous);
         const entered = new Deferred<void>();
         const resume = new Deferred<void>();
         const failure = new Error('notification failed');
         builder.onBuildPhase(DocumentState.Parsed, async batch => {
            expect(builder.buildForBatch(batch)).toBe(build);
            entered.resolve();
            await resume.promise;
            expect(builder.buildForBatch(batch)).toBe(build);
            if (fails) throw failure;
         });
         const delivery = builder.notifyBuildPhase(documents, DocumentState.Parsed, CancellationToken.None, build);
         try {
            await Promise.race([
               entered.promise,
               delivery.then(() => {
                  throw new Error('Delivery ended before hold');
               })
            ]);
            expect(builder.buildForBatch(documents)).toBe(prior ? previous : build);
         } finally {
            resume.resolve();
            if (fails) await expect(delivery).rejects.toBe(failure);
            else await delivery;
         }
         expect(builder.buildForBatch(documents)).toBe(prior ? previous : undefined);
      });
      it.each(['first', 'second'])('keeps concurrent notification ownership when %s finishes first', async finishes => {
         const builder = new OwnerBuilder(makeStubServices(makeNoopLogger()), { logLevel: 'off' });
         const documents = [{ state: DocumentState.Parsed, uri: URI.parse('file:///phase.a') } as LangiumDocument];
         const first: RunningBuild = {
            kind: 'update',
            documents,
            documentSet: new Set(documents),
            options: {},
            cancelToken: CancellationToken.None
         };
         const second: RunningBuild = { ...first };
         const entered = new Map([
            [first, new Deferred<void>()],
            [second, new Deferred<void>()]
         ]);
         const resume = new Map([
            [first, new Deferred<void>()],
            [second, new Deferred<void>()]
         ]);
         const batches = new Map<RunningBuild, readonly LangiumDocument[]>();
         builder.onBuildPhase(DocumentState.Parsed, async batch => {
            const owner = builder.buildForBatch(batch);
            expect(owner === first || owner === second).toBe(true);
            if (owner === undefined) return;
            batches.set(owner, batch);
            entered.get(owner)!.resolve();
            await resume.get(owner)!.promise;
            expect(builder.buildForBatch(batch)).toBe(owner);
         });
         const a = builder.notifyBuildPhase(documents, DocumentState.Parsed, CancellationToken.None, first);
         await entered.get(first)!.promise;
         const b = builder.notifyBuildPhase(documents, DocumentState.Parsed, CancellationToken.None, second);
         try {
            await entered.get(second)!.promise;
            const done = finishes === 'first' ? first : second;
            const active = finishes === 'first' ? second : first;
            resume.get(done)!.resolve();
            await (done === first ? a : b);
            expect(builder.buildForBatch(batches.get(active)!)).toBe(active);
         } finally {
            resume.get(first)!.resolve();
            resume.get(second)!.resolve();
            await Promise.all([a, b]);
         }
         expect(builder.buildForBatch(documents)).toBeUndefined();
         expect(builder.buildForBatch(batches.get(second)!)).toBeUndefined();
      });
   });

   describe('onBuildEnded', () => {
      class EndingBuilder extends DefaultHydraniumDocumentBuilder {
         constructor(logger: Logger) {
            super(makeStubServices(logger), { logLevel: 'off' });
         }
         /** Run a build over no documents: every phase, and no `onBuildPhase` notification. */
         completeBuild(): Promise<void> {
            return this.buildDocuments([], {}, CancellationToken.None);
         }
         /** Stand in for a build that threw. */
         failBuild(): void {
            this.checkWaitsOnceDrained();
         }
         drained(): Promise<void> {
            return this.workspaceLock.read(() => undefined);
         }
         /** The token each phase ran with. */
         readonly phaseTokens: CancellationToken[] = [];
         /** Whether a phase throws. */
         throws = false;
         /** Run a build over no documents with `cancelToken`. */
         buildWith(cancelToken: CancellationToken): Promise<void> {
            return this.buildDocuments([], {}, cancelToken);
         }
         protected override runCancelable(
            documents: LangiumDocument[],
            targetState: DocumentState,
            cancelToken: CancellationToken,
            callback: (document: LangiumDocument) => unknown
         ): Promise<void> {
            this.phaseTokens.push(cancelToken);
            return this.throws
               ? Promise.reject(new Error('phase failed'))
               : super.runCancelable(documents, targetState, cancelToken, callback);
         }
      }

      it('tells a listener a build completed, one that validated nothing included', async () => {
         const builder = new EndingBuilder(makeNoopLogger());
         const events: boolean[] = [];
         builder.onBuildEnded(event => events.push(event.completed));

         await builder.completeBuild();
         expect(events).toEqual([true]);
      });

      it('tells a listener once the lock drains after builds that threw, once for several', async () => {
         const builder = new EndingBuilder(makeNoopLogger());
         const events: boolean[] = [];
         builder.onBuildEnded(event => events.push(event.completed));

         builder.failBuild();
         builder.failBuild();
         await builder.drained();
         expect(events).toEqual([false]);
      });

      it('names the token of each build that threw once the lock drains, and only those', async () => {
         const builder = new EndingBuilder(makeNoopLogger());
         const events: BuildEndedEvent[] = [];
         builder.onBuildEnded(event => events.push(event));

         builder.throws = true;
         await expect(builder.buildWith(new CancellationTokenSource().token)).rejects.toThrow('phase failed');
         await expect(builder.buildWith(CancellationToken.None)).rejects.toThrow('phase failed');
         builder.throws = false;
         await builder.buildWith(new CancellationTokenSource().token);
         builder.failBuild();
         await builder.drained();

         const [thrownOwn, thrownNone, completed] = builder.phaseTokens;
         expect(thrownNone).toBe(CancellationToken.None);
         expect(events.map(({ completed: done, cancelToken, cancelTokens }) => ({ done, cancelToken, cancelTokens }))).toEqual([
            { done: true, cancelToken: completed, cancelTokens: undefined },
            { done: false, cancelToken: undefined, cancelTokens: [thrownOwn, CancellationToken.None] }
         ]);
      });

      it('logs a listener that throws, and goes on with the build and the other listeners', async () => {
         const { logger, lines } = makeCapturingLogger();
         const builder = new EndingBuilder(logger);
         const events: boolean[] = [];
         builder.onBuildEnded(() => {
            throw new Error('listener bug');
         });
         builder.onBuildEnded(event => events.push(event.completed));

         await expect(builder.completeBuild()).resolves.toBeUndefined();
         expect(events).toEqual([true]);
         expect(lines.filter(line => line.level === 'error' && line.message.includes('listener bug'))).toHaveLength(1);
      });

      it('logs a listener that rejects', async () => {
         const { logger, lines } = makeCapturingLogger();
         const builder = new EndingBuilder(logger);
         builder.onBuildEnded(async () => {
            throw new Error('listener bug');
         });

         await builder.completeBuild();
         await new Promise(resolve => setTimeout(resolve, 0));
         expect(lines.filter(line => line.level === 'error').map(line => line.message)).toEqual([
            expect.stringContaining('A build-ended listener failed: Error: listener bug')
         ]);
      });
   });

   describe('awaitBuilderState', () => {
      class PhaseBuilder extends DefaultHydraniumDocumentBuilder {
         constructor() {
            super(makeStubServices(makeNoopLogger()), { logLevel: 'off' });
         }
         /** Carry one document from `Linked` through the `IndexedReferences` phase. */
         indexReferences(cancelToken = CancellationToken.None): Promise<void> {
            const document = {
               uri: URI.parse('file:///a.x'),
               state: DocumentState.Linked,
               textDocument: { version: 0 }
            } as unknown as LangiumDocument;
            return this.runCancelable([document], DocumentState.IndexedReferences, cancelToken, () => undefined);
         }
         /** Run a build over no documents: every phase, and no `onBuildPhase` notification. */
         completeBuild(): Promise<void> {
            return this.buildDocuments([], {}, CancellationToken.None);
         }
         get waits(): number {
            return this.builderStateWaits.size;
         }
      }
      // A macrotask, so a wait whose resolution is a few microtasks along counts as settled.
      const settled = (wait: Promise<void> | undefined): Promise<unknown> =>
         Promise.race([wait, new Promise(resolve => setTimeout(() => resolve('pending'), 0))]);

      it('resolves a wait armed while the phase notifies its listeners, and not one for a later phase', async () => {
         const builder = new PhaseBuilder();
         const waits: Array<Promise<void>> = [];
         builder.onBuildPhase(DocumentState.IndexedReferences, () => {
            waits.push(builder.waitUntil(DocumentState.IndexedReferences), builder.waitUntil(DocumentState.Validated));
         });

         await builder.indexReferences();
         expect(await Promise.all(waits.map(settled))).toEqual([undefined, 'pending']);
      });

      it('resolves a wait on a phase no document reached', async () => {
         const builder = new PhaseBuilder();
         const wait = builder.waitUntil(DocumentState.IndexedReferences);

         await builder.completeBuild();
         expect(await settled(wait)).toBeUndefined();
      });

      it('keeps a wait through a cancelled build and resolves it in the next', async () => {
         const builder = new PhaseBuilder();
         const wait = builder.waitUntil(DocumentState.IndexedReferences);
         const source = new CancellationTokenSource();
         source.cancel();

         await expect(builder.indexReferences(source.token)).rejects.toBe(OperationCancelled);
         expect(await settled(wait)).toBe('pending');
         await builder.indexReferences();
         expect(await settled(wait)).toBeUndefined();
      });

      it('drops a wait a read refuses', async () => {
         const builder = new PhaseBuilder();
         let refuse = (): void => undefined;
         const read: ReadLockMark = {
            running: true,
            ended: new Deferred<void>().promise,
            startGrace: onEnd => {
               refuse = onEnd;
               return { dispose: () => undefined };
            }
         };
         const source = new CancellationTokenSource();
         const wait = runInReadLockScope(() => builder.waitUntil(DocumentState.IndexedReferences, source.token), read);
         expect(builder.waits).toBe(1);

         refuse();
         await expect(wait).rejects.toBeInstanceOf(ReadLockWaitError);
         expect(builder.waits).toBe(0);
      });

      it('rejects a wait whose token is cancelled', async () => {
         const builder = new PhaseBuilder();
         const source = new CancellationTokenSource();
         const wait = builder.waitUntil(DocumentState.IndexedReferences, source.token);

         source.cancel();
         await expect(wait).rejects.toBe(OperationCancelled);
      });
   });

   describe('awaitDocumentState liveness of the replaced rejection', () => {
      // Langium rejects when the workspace has already passed the requested
      // state without carrying the document along; this class waits instead,
      // which makes keeping that wait resolvable its own responsibility. The
      // regression these guard: after a workspace init (Langium's default
      // `initialBuildOptions` leave `validation` unset) documents sit at
      // `IndexedReferences` while the builder's `currentState` still reaches
      // `Validated`, because the validation phase ran over an empty list. A
      // first read wanting diagnostics then waited on a phase notification that
      // no future build was going to emit.
      class OrphanBuilder extends DefaultHydraniumDocumentBuilder {
         readonly updateCalls: string[][] = [];
         lastUpdateToken?: CancellationToken;
         readonly lock = this.workspaceLock;
         constructor(
            document: LangiumDocument | undefined,
            workspaceState: DocumentState,
            services: ServerSharedServicesMinimal = makeServicesWithDocument(document)
         ) {
            super(services, { logLevel: 'off' });
            // A re-queue builds through the slot, as the sync service does.
            Object.assign(services.workspace, { DocumentBuilder: this });
            this.currentState = workspaceState;
         }
         override update(changed: URI[], _deleted: URI[], cancelToken?: CancellationToken): Promise<void> {
            this.updateCalls.push(changed.map(uri => uri.toString()));
            this.lastUpdateToken = cancelToken;
            return Promise.resolve();
         }
         /**
          * Let every re-queue scheduled so far reach `update`. Two reads: a
          * re-queue's read can share a batch with the first, and its write
          * runs before the second.
          */
         async drained(): Promise<void> {
            await this.lock.read(() => undefined);
            await this.lock.read(() => undefined);
         }
         callAwaitDocumentState(
            state: DocumentState,
            uri: URI,
            cancelToken = CancellationToken.None,
            rejectWhenStuck = false
         ): Promise<URI> {
            return this.awaitDocumentState(state, uri, cancelToken, { rejectWhenStuck });
         }
         /** Stand in for the build that a re-queue would have produced. */
         firePhase(document: LangiumDocument, state: DocumentState): Promise<void> {
            return this.notifyDocumentPhase(document, state, CancellationToken.None);
         }
         /** Stand in for a build that threw: its waits are checked once the lock drains. */
         failBuild(): void {
            this.checkWaitsOnceDrained();
         }
         /** Run a build over no documents: every phase, and no `onBuildPhase` notification. */
         completeBuild(): Promise<void> {
            return this.buildDocuments([], {}, CancellationToken.None);
         }
      }

      function makeServicesWithDocument(document: LangiumDocument | undefined, logger = makeNoopLogger()): ServerSharedServicesMinimal {
         const services = makeNoopSharedServices({
            Logger: logger,
            workspace: {
               LangiumDocuments: { getDocument: () => document, all: { filter: () => ({ map: () => ({ toArray: () => [] }) }) } },
               WorkspaceLock: new DefaultHydraniumWorkspaceLock({ Clock: new SystemClock(), Tracer: makeNoopTracer() })
            }
         });
         services.workspace.VersionSyncService = new DefaultVersionSyncService(services as unknown as ServerSharedServices);
         return services;
      }

      const DOC_URI = URI.parse('file:///workspace/a.a');
      const documentAt = (state: DocumentState): LangiumDocument =>
         ({ uri: DOC_URI, state, textDocument: { version: 0 } }) as LangiumDocument;

      it('re-queues a build when the workspace already passed the target state', async () => {
         const builder = new OrphanBuilder(documentAt(DocumentState.IndexedReferences), DocumentState.Validated);
         const pending = builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);

         // The build is scheduled on arming the wait, not deferred to a later
         // phase event — there is no later phase event.
         await builder.drained();
         expect(builder.updateCalls).toEqual([[DOC_URI.toString()]]);

         // And the wait is still armed, so the re-queued build's phase
         // notification resolves it rather than arriving before anyone listens.
         await builder.firePhase(documentAt(DocumentState.Validated), DocumentState.Validated);
         await expect(pending).resolves.toBeDefined();
      });

      it('does not re-queue while a build is still working toward the target state', async () => {
         // `build`/`update` reset `currentState` to `Changed` and step it per
         // phase, so a value below the target means a build is in flight and
         // will emit the notification — re-queuing would be a wasted rebuild.
         const builder = new OrphanBuilder(documentAt(DocumentState.Linked), DocumentState.ComputedScopes);
         const pending = builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         await builder.drained();
         expect(builder.updateCalls).toEqual([]);

         builder.notifyDocumentPhase(documentAt(DocumentState.Validated), DocumentState.Validated, CancellationToken.None);
         await expect(pending).resolves.toBeDefined();
      });

      it('re-queues when the build in flight ends without validating the document', async () => {
         // The initial workspace build validates nothing, and Langium sends no
         // `onBuildPhase` for its empty `Validated` phase.
         const builder = new OrphanBuilder(documentAt(DocumentState.Linked), DocumentState.ComputedScopes);
         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         await builder.drained();
         expect(builder.updateCalls).toEqual([]);

         await builder.completeBuild();
         await builder.drained();
         expect(builder.updateCalls).toEqual([[DOC_URI.toString()]]);
      });

      it('stops re-queuing once builds stop advancing the document', async () => {
         // The hazard the entry-time re-queue would otherwise open: each build's
         // own completion re-triggers the orphan branch, so a document the
         // builder never carries to the target — an adopter narrowing
         // `shouldValidate`, say — would spin builds forever. `update` here
         // stands in for exactly that: it "builds" without advancing the state.
         const stuck = documentAt(DocumentState.IndexedReferences);
         const builder = new OrphanBuilder(stuck, DocumentState.Validated);
         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         await builder.drained();
         expect(builder.updateCalls).toHaveLength(1);

         // Drained per observation, since re-queues still queued together
         // share one build and would stay under the bound without it.
         for (let i = 0; i < 10; i++) {
            await builder.completeBuild();
            await builder.drained();
         }

         // Bounded, not one-shot: a re-queue legitimately fails to land while a
         // busy workspace keeps cancelling builds, so a few retries are allowed
         // before giving up.
         expect(builder.updateCalls.length).toBeLessThanOrEqual(5);
      });

      it('keeps re-queuing while each build advances the document', async () => {
         // The counter is reset by progress, so a document crawling forward
         // one phase per (repeatedly cancelled) build is not mistaken for a
         // stuck one and abandoned short of the target.
         const crawling = documentAt(DocumentState.Parsed);
         const builder = new OrphanBuilder(crawling, DocumentState.Validated);
         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         // Drained per observation, since re-queues still queued together
         // share one build.
         await builder.drained();

         for (const state of [DocumentState.IndexedContent, DocumentState.ComputedScopes, DocumentState.Linked]) {
            crawling.state = state;
            await builder.completeBuild();
            await builder.drained();
         }

         // One per observation, none suppressed — 1 at registration + 3 more.
         expect(builder.updateCalls).toHaveLength(4);
      });

      it('keeps re-queuing through repeated cancellations while the document progresses', async () => {
         const crawling = documentAt(DocumentState.Parsed);
         const builder = new OrphanBuilder(crawling, DocumentState.Validated);
         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         await builder.drained();

         for (const state of [
            DocumentState.IndexedContent,
            DocumentState.ComputedScopes,
            DocumentState.Linked,
            DocumentState.IndexedReferences
         ]) {
            crawling.state = state;
            // A completed build that leaves it behind, then cancellations
            // that each drain, with no progress between them.
            await builder.completeBuild();
            await builder.drained();
            for (let i = 0; i < 2; i++) {
               builder.failBuild();
               await builder.drained();
            }
         }
         const before = builder.updateCalls.length;
         builder.failBuild();
         await builder.drained();
         expect(builder.updateCalls.length).toBe(before + 1);
      });

      it('logs a recovery build that fails after its stuck-rejecting wait was cancelled, since the waiter has gone', async () => {
         const { logger, lines } = makeCapturingLogger();
         const stuck = documentAt(DocumentState.ComputedScopes);
         let failRecovery!: (error: Error) => void;
         class FailingRecoveryBuilder extends OrphanBuilder {
            protected override requeueOrphaned(): Promise<void> {
               return new Promise<void>((_resolve, reject) => (failRecovery = reject));
            }
         }
         const builder = new FailingRecoveryBuilder(stuck, DocumentState.Validated, makeServicesWithDocument(stuck, logger));
         const source = new CancellationTokenSource();
         const waiting = builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI, source.token, true);

         source.cancel();
         await expect(waiting).rejects.toBe(OperationCancelled);
         failRecovery(new Error('recovery broke'));
         await waitFor(() => lines.some(line => line.level === 'error'));

         expect(lines.filter(line => line.level === 'error').map(line => line.message.split('\n')[0])).toEqual([
            `A recovery build of ${DOC_URI.toString()} failed. Error: recovery broke`
         ]);
      });

      it('logs a recovery build that fails after a read refused its wait, since the waiter has gone', async () => {
         const { logger, lines } = makeCapturingLogger();
         const stuck = documentAt(DocumentState.ComputedScopes);
         let failRecovery!: (error: Error) => void;
         class FailingRecoveryBuilder extends OrphanBuilder {
            protected override requeueOrphaned(): Promise<void> {
               return new Promise<void>((_resolve, reject) => (failRecovery = reject));
            }
         }
         const builder = new FailingRecoveryBuilder(stuck, DocumentState.Validated, makeServicesWithDocument(stuck, logger));
         let refuse = (): void => undefined;
         const read: ReadLockMark = {
            running: true,
            ended: new Deferred<void>().promise,
            startGrace: onEnd => {
               refuse = onEnd;
               return { dispose: () => undefined };
            }
         };
         const waiting = runInReadLockScope(() => builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI), read);

         refuse();
         await expect(waiting).rejects.toBeInstanceOf(ReadLockWaitError);
         failRecovery(new Error('recovery broke'));
         await waitFor(() => lines.some(line => line.level === 'error'));

         expect(lines.filter(line => line.level === 'error').map(line => line.message.split('\n')[0])).toEqual([
            `A recovery build of ${DOC_URI.toString()} failed. Error: recovery broke`
         ]);
      });

      it('logs a recovery build that fails after its wait reached the state at debug, since the waiter got what it asked for', async () => {
         const previous = Logger.getLevel();
         Logger.setLevel('debug');
         try {
            const { logger, lines } = makeCapturingLogger();
            const stuck = documentAt(DocumentState.ComputedScopes);
            let failRecovery!: (error: Error) => void;
            class FailingRecoveryBuilder extends OrphanBuilder {
               protected override requeueOrphaned(): Promise<void> {
                  return new Promise<void>((_resolve, reject) => (failRecovery = reject));
               }
            }
            const builder = new FailingRecoveryBuilder(stuck, DocumentState.Validated, makeServicesWithDocument(stuck, logger));
            const waiting = builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI, CancellationToken.None, true);

            await builder.firePhase(stuck, DocumentState.Validated);
            await waiting;
            failRecovery(new Error('recovery broke'));
            const isLate = (line: CapturedLine): boolean => line.message.includes('recovery broke');
            await waitFor(() => lines.some(isLate));

            expect(lines.filter(isLate).map(line => line.level)).toEqual(['debug']);
         } finally {
            Logger.setLevel(previous);
         }
      });

      it('rejects a stuck-rejecting wait with its failed recovery build as the cause', async () => {
         const stuck = documentAt(DocumentState.ComputedScopes);
         let failRecovery!: (error: Error) => void;
         class FailingRecoveryBuilder extends OrphanBuilder {
            protected override requeueOrphaned(): Promise<void> {
               return new Promise<void>((_resolve, reject) => (failRecovery = reject));
            }
         }
         const builder = new FailingRecoveryBuilder(stuck, DocumentState.Validated);
         const waiting = builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI, CancellationToken.None, true);
         const failure = new Error('recovery broke');

         failRecovery(failure);

         await expect(waiting).rejects.toMatchObject({ cause: failure });
      });

      it('stops re-queuing a document whose build keeps failing', async () => {
         const stuck = documentAt(DocumentState.ComputedScopes);
         const builder = new OrphanBuilder(stuck, DocumentState.Validated);
         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         await builder.drained();
         for (let i = 0; i < 10; i++) {
            builder.failBuild();
            await builder.drained();
         }
         expect(builder.updateCalls.length).toBeLessThanOrEqual(4);
      });

      it('resolves immediately without re-queuing when the document already reached the target', async () => {
         const builder = new OrphanBuilder(documentAt(DocumentState.Validated), DocumentState.Validated);
         await expect(builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI)).resolves.toBeDefined();
         await builder.drained();
         expect(builder.updateCalls).toEqual([]);
      });

      /** Run a locked write until the returned release is called, with the token it holds. */
      async function holdWrite(builder: OrphanBuilder): Promise<{ token: CancellationToken; release: () => void }> {
         return new Promise(entered => {
            void builder.lock.write(
               token =>
                  new Promise<void>(settle => {
                     entered({ token, release: () => settle() });
                  })
            );
         });
      }

      it('re-queues as a locked build of its own, once the locked build in flight is done', async () => {
         // Unlocked, the re-queued build runs beside a locked one, and neither
         // can cancel the other; see `requeueOrphaned` for the alternatives.
         const builder = new OrphanBuilder(documentAt(DocumentState.IndexedReferences), DocumentState.Validated);
         const inFlight = await holdWrite(builder);

         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
         await new Promise(resolve => setTimeout(resolve, 0));

         expect(builder.updateCalls).toEqual([]);
         expect(inFlight.token.isCancellationRequested).toBe(false);

         inFlight.release();
         await builder.drained();
         expect(builder.updateCalls).toEqual([[DOC_URI.toString()]]);
         // A write of its own: the next write cancels it.
         const requeued = builder.lastUpdateToken;
         void builder.lock.write(() => undefined);
         expect(requeued?.isCancellationRequested).toBe(true);
      });

      it('does not build a re-queued document that the write it waited for carried', async () => {
         const orphaned = documentAt(DocumentState.IndexedReferences);
         const builder = new OrphanBuilder(orphaned, DocumentState.Validated);
         const inFlight = await holdWrite(builder);
         void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);

         orphaned.state = DocumentState.Validated;
         inFlight.release();
         await builder.drained();

         expect(builder.updateCalls).toEqual([]);
      });

      describe('a document a validating build skips', () => {
         // An override of `shouldValidate` excluding the document: the build
         // asks for validation and never validates it, so a wait for
         // `Validated` would never end, and a re-queue would skip it again.
         class SkippingBuilder extends OrphanBuilder {
            /** Record the build options the document was last built with, as `prepareBuild` does. */
            builtWith(validation: boolean, completed: boolean): this {
               this.buildState.set(DOC_URI.toString(), { completed, options: { validation } });
               return this;
            }
            protected override shouldValidate(): boolean {
               return false;
            }
         }

         it('resolves at once for a document the build completed without validating', async () => {
            const builder = new SkippingBuilder(documentAt(DocumentState.IndexedReferences), DocumentState.Validated).builtWith(true, true);

            await expect(builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI)).resolves.toBeDefined();
            await builder.drained();
            expect(builder.updateCalls).toEqual([]);
         });

         it('resolves once the build carrying the document has indexed its references', async () => {
            const builder = new SkippingBuilder(documentAt(DocumentState.Linked), DocumentState.Linked).builtWith(true, false);
            const pending = builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);

            await builder.firePhase(documentAt(DocumentState.IndexedReferences), DocumentState.IndexedReferences);

            await expect(pending).resolves.toBeDefined();
         });

         it('waits for a document the build has not indexed yet', async () => {
            // The build writes its options before its first phase, so a skipped
            // document still being parsed would pass for skipped already.
            const builder = new SkippingBuilder(documentAt(DocumentState.Parsed), DocumentState.Linked).builtWith(true, false);
            let resolved = false;
            void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI).then(() => (resolved = true));

            await builder.firePhase(documentAt(DocumentState.Linked), DocumentState.Linked);

            expect(resolved).toBe(false);
         });

         it('still re-queues after a build that did not ask for validation, such as the initial one', async () => {
            const builder = new SkippingBuilder(documentAt(DocumentState.IndexedReferences), DocumentState.Validated).builtWith(
               false,
               true
            );

            void builder.callAwaitDocumentState(DocumentState.Validated, DOC_URI);
            await builder.drained();

            expect(builder.updateCalls).toEqual([[DOC_URI.toString()]]);
         });
      });
   });

   describe('dedupeDiagnostics', () => {
      // The guard for a build that skips the write lock, where two unlocked validation
      // passes make Langium append a second full set onto the first. The contract
      // under test is that it removes ONLY byte-identical entries — anything else
      // would silently drop a distinct finding, and `data` in particular carries
      // quick-fix payloads.
      class ExposedBuilder extends DefaultHydraniumDocumentBuilder {
         callDedupe(document: LangiumDocument): void {
            this.dedupeDiagnostics(document);
         }
      }
      const builder = (): ExposedBuilder => new ExposedBuilder(makeStubServices(makeNoopLogger()), { logLevel: 'off' });
      const at = (line: number, extra: Partial<Diagnostic> = {}): Diagnostic =>
         ({
            range: { start: { line, character: 0 }, end: { line, character: 4 } },
            severity: DiagnosticSeverity.Error,
            message: 'boom',
            ...extra
         }) as Diagnostic;
      const withDiagnostics = (diagnostics: Diagnostic[]): LangiumDocument =>
         ({ uri: URI.parse('file:///a.a'), diagnostics }) as unknown as LangiumDocument;

      it('collapses an exactly duplicated set to one copy', () => {
         const document = withDiagnostics([at(1), at(2), at(1), at(2)]);
         builder().callDedupe(document);
         expect(document.diagnostics).toHaveLength(2);
      });

      it('keeps diagnostics that differ only in data, which carries quick fixes', () => {
         // The case a subset key would get wrong: same range, severity and
         // message, different code-action payload.
         const document = withDiagnostics([at(1, { data: { fix: 'a' } }), at(1, { data: { fix: 'b' } })]);
         builder().callDedupe(document);
         expect(document.diagnostics).toHaveLength(2);
      });

      it('keeps diagnostics that differ only in relatedInformation or code', () => {
         const document = withDiagnostics([
            at(3, { code: 'linking-error' }),
            at(3, { code: 'other-error' }),
            at(3, { relatedInformation: [] })
         ]);
         builder().callDedupe(document);
         expect(document.diagnostics).toHaveLength(3);
      });

      it('leaves a list with no duplicates untouched, array identity included', () => {
         const diagnostics = [at(1), at(2)];
         const document = withDiagnostics(diagnostics);
         builder().callDedupe(document);
         // Same array instance: no reassignment when nothing was removed, so a
         // caller holding a reference sees no churn.
         expect(document.diagnostics).toBe(diagnostics);
      });

      it('tolerates absent and single-entry diagnostics', () => {
         const empty = { uri: URI.parse('file:///a.a') } as unknown as LangiumDocument;
         expect(() => builder().callDedupe(empty)).not.toThrow();
         const single = withDiagnostics([at(1)]);
         builder().callDedupe(single);
         expect(single.diagnostics).toHaveLength(1);
      });
   });

   describe('renderDiagnostics', () => {
      // The pass is a PASS-THROUGH for anything the framework has no identity
      // for — Langium's own sentences, and anything an adopter's validator
      // raised without `acceptMessage`. What it must not do is change such an
      // entry, and the shape where it silently did is a `MarkupContent`
      // message: the renderer answers with a string by contract, so comparing
      // the answer against the message OBJECT never matches and the entry was
      // replaced with its own plain text.
      class ExposedBuilder extends DefaultHydraniumDocumentBuilder {
         callRender(document: LangiumDocument): void {
            this.renderDiagnostics(document);
         }
      }
      const builder = (): ExposedBuilder => new ExposedBuilder(makeStubServices(makeNoopLogger()), { logLevel: 'off' });
      const withDiagnostics = (diagnostics: Diagnostic[]): LangiumDocument =>
         ({ uri: URI.parse('file:///a.a'), diagnostics }) as unknown as LangiumDocument;
      const markup = (value: string): Diagnostic =>
         ({
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
            severity: DiagnosticSeverity.Error,
            message: { kind: 'markdown', value }
         }) as unknown as Diagnostic;

      it('leaves a MarkupContent message with no identity as MARKUP', () => {
         // LSP 3.18 widened `Diagnostic.message` to `string | MarkupContent`, so
         // this is a legal diagnostic an adopter can raise. Flattening it here
         // is silent data loss on the pass-through path — the client renders
         // plain text where the server sent markdown, and nothing reports it.
         const document = withDiagnostics([markup('**bold** finding')]);

         builder().callRender(document);

         expect(document.diagnostics?.[0].message).toEqual({ kind: 'markdown', value: '**bold** finding' });
      });

      it('leaves the array instance alone when nothing rendered', () => {
         // Same claim as dedupe's: no reassignment when nothing changed, so a
         // caller holding a reference sees no churn. Also the discriminating
         // read for the row above — a replaced entry means a replaced array.
         const diagnostics = [markup('**bold** finding')];
         const document = withDiagnostics(diagnostics);

         builder().callRender(document);

         expect(document.diagnostics).toBe(diagnostics);
      });

      it('leaves a plain string message with no identity untouched', () => {
         const diagnostics = [
            {
               range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
               severity: DiagnosticSeverity.Error,
               message: "Could not resolve reference to Entity named 'X'."
            } as Diagnostic
         ];
         const document = withDiagnostics(diagnostics);

         builder().callRender(document);

         expect(document.diagnostics).toBe(diagnostics);
      });

      it('does replace an entry whose renderer changed the text', () => {
         // The control on the three rows above: they assert the pass leaves
         // things alone, and a pass that rendered NOTHING would satisfy all of
         // them. This is the same comparison from the other side.
         const shouting = new (class extends DefaultMessageRenderer {
            override renderDiagnostic(diagnostic: Diagnostic): string {
               return Diagnostic.getMessageString(diagnostic).toUpperCase();
            }
         })(makeNoopSharedServices());
         const local = new ExposedBuilder(
            makeStubServices(makeNoopLogger(), () => shouting),
            { logLevel: 'off' }
         );
         const diagnostics = [markup('**bold** finding')];
         const document = withDiagnostics(diagnostics);

         local.callRender(document);

         expect(document.diagnostics).not.toBe(diagnostics);
         expect(document.diagnostics?.[0].message).toBe('**BOLD** FINDING');
      });

      it('tolerates absent and empty diagnostics', () => {
         const empty = { uri: URI.parse('file:///a.a') } as unknown as LangiumDocument;
         expect(() => builder().callRender(empty)).not.toThrow();
         const none = withDiagnostics([]);
         expect(() => builder().callRender(none)).not.toThrow();
      });
   });

   describe('onDocumentPhaseDelivered', () => {
      // What a document's phase listeners delivered is known only once the last
      // of them ran: a cancel between two skips the rest, and nothing runs them
      // later.
      const makeDocument = (): LangiumDocument =>
         ({ uri: URI.parse('file:///workspace/a.a'), textDocument: { version: 1 } }) as LangiumDocument;

      it('tells its listener after every phase listener ran, with the version they ran at', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         const order: string[] = [];
         builder.onDocumentPhaseDelivered(DocumentState.Validated, (_document, version) => void order.push(`delivered v${version}`));
         builder.onDocumentPhase(DocumentState.Validated, () => void order.push('first'));
         // A write landing during the listeners moves the live version on.
         builder.onDocumentPhase(DocumentState.Validated, delivered => {
            order.push('second');
            (delivered.textDocument as { version: number }).version = 2;
         });

         await builder.notifyDocumentPhase(makeDocument(), DocumentState.Validated, CancellationToken.None);

         expect(order).toEqual(['first', 'second', 'delivered v1']);
      });

      it('does not tell its listener when a cancel skipped a phase listener', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         const cancel = new CancellationTokenSource();
         const order: string[] = [];
         builder.onDocumentPhaseDelivered(DocumentState.Validated, () => void order.push('delivered'));
         builder.onDocumentPhase(DocumentState.Validated, () => {
            order.push('first');
            cancel.cancel();
         });
         builder.onDocumentPhase(DocumentState.Validated, () => void order.push('second'));

         await builder.notifyDocumentPhase(makeDocument(), DocumentState.Validated, cancel.token);

         expect(order).toEqual(['first']);
      });

      it('tells its listener for a document with no phase listener at all', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         const deliveries: LangiumDocument[] = [];
         builder.onDocumentPhaseDelivered(DocumentState.Validated, delivered => void deliveries.push(delivered));

         const document = makeDocument();
         await builder.notifyDocumentPhase(document, DocumentState.Validated, CancellationToken.None);

         expect(deliveries).toEqual([document]);
      });
   });

   describe('isInsideBuildUpdate and activeBuild', () => {
      it.each([
         ['build', true, (builder: HydraniumDocumentBuilder) => builder.build([])],
         ['update', false, (builder: HydraniumDocumentBuilder) => builder.update([], [])]
      ] as const)('report a %s while it runs and nothing once it has ended', async (_kind, insideBuild, run) => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         let seenInside: boolean | undefined;
         builder.onUpdate(() => void (seenInside = builder.isInsideBuildUpdate()));
         expect(builder.activeBuild).toBeUndefined();

         const build = run(builder);
         const active = builder.activeBuild;
         expect(active).toBeInstanceOf(Promise);
         await build;

         expect(seenInside).toBe(insideBuild);
         expect(builder.isInsideBuildUpdate()).toBe(false);
         expect(builder.activeBuild).toBeUndefined();
         await expect(active).resolves.toBeUndefined();
      });

      it('report no build once one has failed', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         builder.onUpdate(() => {
            throw new Error('listener failed');
         });

         const update = builder.update([], []);
         const active = builder.activeBuild;
         await expect(update).rejects.toThrow('listener failed');

         expect(builder.activeBuild).toBeUndefined();
         await expect(active).resolves.toBeUndefined();
      });

      it('tell an update listener a build calls it only before its first await, also while an update overlaps', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         const seen: string[] = [];
         const gate = new Deferred<void>();
         const bothCalled = new Deferred<void>();
         builder.onUpdate(async () => {
            seen.push(`before await ${builder.isInsideBuildUpdate()}`);
            if (seen.length === 2) {
               bothCalled.resolve();
            }
            await gate.promise;
            seen.push(`after await ${builder.isInsideBuildUpdate()}`);
         });

         const build = builder.build([]);
         const update = builder.update([], []);
         await bothCalled.promise;
         gate.resolve();
         await Promise.all([build, update]);

         expect(seen).toEqual(['before await true', 'before await false', 'after await false', 'after await false']);
      });

      it('tell each running build its kind after the update listeners, also while a build and an update overlap', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         // Langium's `build` hands its options on unchanged, which tells the two builds apart.
         const buildOptions = {};
         const kinds = new Map<string, RunningBuild['kind'] | undefined>();
         builder.onBuildEnded(event => kinds.set(event.build?.options === buildOptions ? 'build()' : 'update()', event.build?.kind));
         const gate = new Deferred<void>();
         let calls = 0;
         const bothCalled = new Deferred<void>();
         builder.onUpdate(async () => {
            if (++calls === 2) {
               bothCalled.resolve();
            }
            await gate.promise;
         });

         const build = builder.build([], buildOptions);
         const update = builder.update([], []);
         await bothCalled.promise;
         gate.resolve();
         await Promise.all([build, update]);

         expect(Object.fromEntries(kinds)).toEqual({ 'build()': 'build', 'update()': 'update' });
      });

      it('relink no document within a build when no build is linking', async () => {
         const builder = new DefaultHydraniumDocumentBuilder(makeStubServices(makeNoopLogger()));
         const document = makeFakeDocument('file:///a.x', makeFakeAstNode({ $type: 'Root' }), { state: DocumentState.Validated });

         await expect(builder.relinkInRunningBuild(document, document, CancellationToken.None)).resolves.toBe(false);
         expect(document.state).toBe(DocumentState.Validated);
      });

      it('report a build in progress until the last of two overlapping builds has ended', async () => {
         const { builder } = makeTestBuilder(makeNoopLogger());
         const context = (kind: BuildSessionContext['kind']): BuildSessionContext => ({
            kind,
            trigger: 'a.x',
            triggerCountsDocs: false,
            changed: [],
            deleted: []
         });
         const first = new Deferred<void>();
         const firstBuild = builder.callRunInSession(context('build'), 'first', () => first.promise);
         const active = builder.activeBuild;
         let ended = false;
         void active?.then(() => (ended = true));

         await builder.callRunInSession(context('update'), 'second', async () => undefined);
         expect(builder.activeBuild).toBe(active);
         await Promise.resolve();
         expect(ended, 'the end resolved while the first build ran').toBe(false);

         first.resolve();
         await firstBuild;
         await active;
         expect(builder.activeBuild).toBeUndefined();
      });
   });
});
