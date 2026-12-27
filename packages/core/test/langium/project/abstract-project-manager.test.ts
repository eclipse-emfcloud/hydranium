/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
   DefaultWorkspaceLock,
   type DocumentBuilder,
   DocumentState,
   type DocumentUpdateListener,
   OperationCancelled,
   ReadPriority,
   type FileSystemProvider,
   type LangiumDocument,
   type LangiumDocuments,
   URI,
   UriUtils,
   type WorkspaceLock
} from '@hydranium/langium';
import { CancellationToken, Disposable } from 'vscode-languageserver';
import { Deferred, Logger, type Project, UNQUALIFIED_PROJECT_REFERENCE } from '@hydranium/protocol';
import { makeFakeClock } from '@hydranium/protocol/testing';
import { AbstractProjectManager, type ProjectManagerOptions } from '../../../src/langium/project/abstract-project-manager.js';
import type { ProjectChangeEvent } from '../../../src/langium/project/project-change-event.js';
import { notFound } from '../../../src/langium/workspace/file-not-found.js';
import { DefaultHydraniumWorkspaceLock } from '../../../src/langium/workspace/hydranium-workspace-lock.js';
import {
   makeCapturingLogger,
   makeFakeAstNode,
   makeFakeDocument,
   makeNoopSharedServices,
   makeNoopTracer
} from '../../../src/testing/index.js';
import { createSynchronousReadLockScope, ReadLockWaitError, setReadLockScope } from '../../../src/langium/workspace/read-lock-scope.js';
import { nodeReadLockScope } from '../../../src/node/write-lock-scope-node.js';

// ============================================================
// Test fixtures
// ============================================================

const URI_DESCRIPTOR_A = URI.parse('file:///workspace/projA/project.a');
const URI_DESCRIPTOR_B = URI.parse('file:///workspace/projB/project.a');
const URI_MEMBER_A1 = URI.parse('file:///workspace/projA/Element1.a');
const URI_MEMBER_A2 = URI.parse('file:///workspace/projA/Element2.a');
const URI_MEMBER_B1 = URI.parse('file:///workspace/projB/Element1.a');
const URI_OUTSIDE = URI.parse('file:///workspace/other/Stranger.a');
/** Not a descriptor, but the projects typed by it change with it. */
const URI_TYPE = URI.parse('file:///workspace/types/Base.type');

const isDescriptorPredicate = (uri: URI | string): boolean => {
   const s = typeof uri === 'string' ? uri : uri.toString();
   return s.endsWith('/project.a');
};

interface FakeDescriptor {
   id: string;
   version?: string;
   dependencies?: readonly string[];
   referenceName?: string;
}

function fakeDocument(uri: URI, state?: DocumentState): LangiumDocument {
   return makeFakeDocument(uri, makeFakeAstNode({ $type: 'Test' }), { state });
}

interface Stubs {
   fileSystemProvider: FileSystemProvider;
   langiumDocuments: LangiumDocuments;
   documentBuilder: DocumentBuilder;
   logger: Logger;
   // Stand-in for the framework's HydraniumWorkspaceManager — only `wsRelativePath`
   // is exercised by the change-logging path. Returns `<parentDir>/<file>` so the
   // asserted log lines are deterministic (e.g. `projA/project.a`).
   workspaceManager: { wsRelativePath: (uri: URI | string) => string };
   triggerBuildUpdate: (changed: URI[], deleted: URI[]) => Promise<void>;
   logs: { level: string; message: string }[];
   knownDocuments: URI[];
   /** What the stub builder reports as `isInsideBuildUpdate()`. */
   insideBuildUpdate: boolean;
   /** Every `resetToState` call, as `<state>:<uri>`. */
   resets: string[];
   /** How many `update` calls the builder took. */
   updates: number;
   /** What the stub builder reports as `activeBuild`. */
   activeBuild?: Promise<void>;
   /** What each `update` call rejects with, in turn. One past the end resolves. */
   updateErrors: unknown[];
   /** The URI strings each document refers to, as the reference index holds them, by URI string. */
   references: Map<string, string[]>;
   /** Each document's state where it is not `Validated`, by URI string. */
   states: Map<string, DocumentState>;
   /** Deliver `uri`'s `Validated` phase without linking it, as a build that only validates does. */
   validateOnly: (uri: URI) => void;
   /** Run `uri`'s `Linked` listeners without delivering it, as a build that has not delivered it yet. */
   linkOnly: (uri: URI) => void;
   /** What the stub builder reports as `shouldValidateDocument`. Without validation, `update` ends at `IndexedReferences`. */
   validates: boolean;
   /** Without it, `update` runs no `Linked` listener, as under Langium's `eagerLinking: false`. */
   eagerLinking: boolean;
   /** Called by `update` once it has delivered `document`, before it checks its token for the next. */
   onBuilt?: (document: LangiumDocument) => void;
   /** How many `Linked`, `IndexedReferences` and `Validated` listeners are registered. */
   phaseListeners: () => number;
   /** Run the build-ended listeners, as a build that ends does. */
   endBuild: (completed?: boolean) => void;
}

function makeStubs(knownDocuments: URI[] = []): Stubs {
   const updateListeners: DocumentUpdateListener[] = [];
   const linkedListeners: Array<(document: LangiumDocument) => void> = [];
   const indexedListeners: Array<(document: LangiumDocument) => void> = [];
   const deliveredListeners: Array<(document: LangiumDocument) => void> = [];
   const buildEndedListeners: Array<(event: { completed: boolean }) => void> = [];
   const { logger, lines: logs } = makeCapturingLogger();

   const docs: URI[] = [...knownDocuments];
   const langiumDocuments = {
      getOrCreateDocument: async (uri: URI) => {
         if (!docs.find(d => d.toString() === uri.toString())) {
            docs.push(uri);
         }
         return fakeDocument(uri);
      },
      hasDocument: (uri: URI) => docs.some(d => d.toString() === uri.toString()),
      getDocument: (uri: URI) =>
         docs.find(known => known.toString() === uri.toString()) ? fakeDocument(uri, stubs.states.get(uri.toString())) : undefined,
      get all() {
         return docs.map(uri => fakeDocument(uri, stubs.states.get(uri.toString())));
      }
   } as unknown as LangiumDocuments;

   const documentBuilder = {
      isInsideBuildUpdate: () => stubs.insideBuildUpdate,
      get activeBuild() {
         return stubs.activeBuild;
      },
      resetToState: (document: LangiumDocument, state: DocumentState) => {
         stubs.resets.push(`${state}:${document.uri.toString()}`);
         stubs.states.set(document.uri.toString(), state);
      },
      markNextReason: () => undefined,
      shouldValidateDocument: () => stubs.validates,
      // Like Langium's, it rejects once its token is cancelled, checked before
      // each document, and it links and delivers what it was given and every
      // document left below Validated.
      update: async (changed: URI[], deleted: URI[], token = CancellationToken.None) => {
         const error = stubs.updateErrors[stubs.updates++];
         await Promise.resolve();
         // As Langium's, it tells the update listeners first, even of an empty update.
         await Promise.all(updateListeners.map(listener => Promise.resolve(listener(changed, deleted))));
         if (token.isCancellationRequested) {
            throw OperationCancelled;
         }
         if (error !== undefined) {
            throw error;
         }
         const built = new Set([...changed.map(uri => uri.toString()), ...stubs.states.keys()]);
         for (const key of built) {
            if (token.isCancellationRequested) {
               throw OperationCancelled;
            }
            const from = stubs.states.get(key) ?? DocumentState.Changed;
            stubs.states.delete(key);
            const document = fakeDocument(URI.parse(key));
            // As the real builder, a phase the document has reached is not run
            // again, and a cancel skips the listeners after it and withholds
            // the deliveries.
            for (const listener of from < DocumentState.Linked && stubs.eagerLinking ? linkedListeners : []) {
               if (token.isCancellationRequested) {
                  break;
               }
               listener(document);
            }
            if (!token.isCancellationRequested) {
               indexedListeners.forEach(listener => listener(document));
               if (stubs.validates) {
                  deliveredListeners.forEach(listener => listener(document));
               }
            }
            stubs.onBuilt?.(document);
         }
      },
      onDocumentPhase: (state: DocumentState, listener: (document: LangiumDocument) => void) => {
         if (state === DocumentState.Linked) {
            linkedListeners.push(listener);
         }
         return Disposable.create(() => undefined);
      },
      onBuildEnded: (listener: (event: { completed: boolean }) => void) => {
         buildEndedListeners.push(listener);
         return Disposable.create(() => undefined);
      },
      onDocumentPhaseDelivered: (state: DocumentState, listener: (document: LangiumDocument) => void) => {
         if (state === DocumentState.Validated) {
            deliveredListeners.push(listener);
         } else if (state === DocumentState.IndexedReferences) {
            indexedListeners.push(listener);
         }
         return Disposable.create(() => undefined);
      },
      onUpdate: (listener: DocumentUpdateListener) => {
         updateListeners.push(listener);
         return Disposable.create(() => {
            const idx = updateListeners.indexOf(listener);
            if (idx >= 0) {
               updateListeners.splice(idx, 1);
            }
         });
      }
   } as unknown as DocumentBuilder;

   const fileSystemProvider = {
      readDirectory: async () => []
   } as unknown as FileSystemProvider;

   const workspaceManager = {
      wsRelativePath: (uri: URI | string): string => {
         const u = typeof uri === 'string' ? URI.parse(uri) : uri;
         return `${UriUtils.basename(UriUtils.dirname(u))}/${UriUtils.basename(u)}`;
      }
   };

   const triggerBuildUpdate = async (changed: URI[], deleted: URI[]): Promise<void> => {
      await Promise.all(updateListeners.map(listener => Promise.resolve(listener(changed, deleted))));
   };

   const stubs: Stubs = {
      fileSystemProvider,
      langiumDocuments,
      documentBuilder,
      logger,
      workspaceManager,
      triggerBuildUpdate,
      logs,
      knownDocuments: docs,
      insideBuildUpdate: false,
      resets: [],
      updates: 0,
      updateErrors: [],
      references: new Map(),
      states: new Map(),
      validateOnly: uri => deliveredListeners.forEach(listener => listener(fakeDocument(uri))),
      linkOnly: uri => linkedListeners.forEach(listener => listener(fakeDocument(uri))),
      validates: true,
      eagerLinking: true,
      phaseListeners: () => linkedListeners.length + indexedListeners.length + deliveredListeners.length,
      endBuild: (completed = true) => buildEndedListeners.forEach(listener => listener({ completed }))
   };
   return stubs;
}

/**
 * Concrete test subclass: descriptor identified by suffix; parsing pulls
 * from a controlled map; discovery skips the FS walk via override.
 */
class TestProjectManager extends AbstractProjectManager {
   get projectRegistry(): Map<string, Project> {
      return this.projects;
   }
   readonly events: ProjectChangeEvent[] = [];
   descriptors = new Map<string, FakeDescriptor>();
   discoveryUris: URI[] = [];
   /** Non-descriptor URI → the ids of the projects it changes. */
   typedBy = new Map<string, string[]>();
   /** Thrown by `projectsAffectedBy` when set. */
   affectedByError: Error | undefined;
   /** How often `projectsAffectedBy` was asked. */
   affectedByAsks = 0;

   constructor(stubs: Stubs, options: ProjectManagerOptions = {}, lock: WorkspaceLock = new DefaultWorkspaceLock()) {
      // The default Tracer wraps the Logger slot, so the manager's log lines
      // flow into stubs.logger (a capturing logger, asserted via stubs.logs).
      const services = makeNoopSharedServices({
         Logger: stubs.logger,
         workspace: {
            FileSystemProvider: stubs.fileSystemProvider,
            LangiumDocuments: stubs.langiumDocuments,
            DocumentBuilder: stubs.documentBuilder,
            IndexManager: {
               isAffected: (document: LangiumDocument, changed: Set<string>) =>
                  (stubs.references.get(document.uri.toString()) ?? []).some(target => changed.has(target))
            },
            WorkspaceManager: stubs.workspaceManager,
            WorkspaceLock: lock
         }
      });
      super(services, options);
      this.onProjectsChanged(event => this.events.push(event));
   }

   get lock(): WorkspaceLock {
      return this.workspaceLock;
   }

   /** Every member key the deferred relink still tracks, by set. */
   get trackedMembers(): Record<string, string[]> {
      return {
         pending: [...this.pendingMemberRelink.keys()],
         resets: [...this.pendingMemberResets],
         unrelinked: [...this.unrelinkedMembers],
         linked: [...this.linkedMembers]
      };
   }

   affectedProjects(directlyChanged: readonly string[]): readonly string[] {
      return this.getAffectedProjects(directlyChanged);
   }

   override isProjectDescriptor(uri: URI | string): boolean {
      return isDescriptorPredicate(uri);
   }

   protected override async parseProjectDescriptor(uri: URI): Promise<Project | undefined> {
      const descriptor = this.descriptors.get(uri.toString());
      if (!descriptor) {
         return undefined;
      }
      return {
         id: descriptor.id,
         referenceName: descriptor.referenceName ?? descriptor.id,
         version: descriptor.version,
         dependencies: descriptor.dependencies
      };
   }

   protected override async findDescriptorUris(): Promise<URI[]> {
      return this.discoveryUris;
   }

   protected override projectsAffectedBy(changed: readonly URI[], deleted: readonly URI[]): readonly string[] {
      this.affectedByAsks++;
      if (this.affectedByError) {
         throw this.affectedByError;
      }
      return [...changed, ...deleted].flatMap(uri => this.typedBy.get(uri.toString()) ?? []);
   }
}

class TransitiveProjectManager extends TestProjectManager {
   protected override getAffectedProjects(directlyChanged: readonly string[]): readonly string[] {
      // Simple transitive: if a project depends on a changed one, include it.
      const result = new Set(directlyChanged);
      for (const p of this.getProjects()) {
         if (p.dependencies?.some(dep => result.has(dep))) {
            result.add(p.id);
         }
      }
      return [...result];
   }
}

// ============================================================
// Discovery
// ============================================================

describe('AbstractProjectManager discovery', () => {
   it('parses descriptors, populates registry, resolves ready, emits added event', async () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];

      await mgr.discoverProjects([]);
      await mgr.ready;

      expect(
         mgr
            .getProjects()
            .map(p => p.id)
            .sort()
      ).toEqual(['A@1', 'B@1']);
      expect(mgr.getProjectById('A@1')?.id).toBe('A@1');
      expect(mgr.events).toHaveLength(1);
      expect([...mgr.events[0].added].sort()).toEqual(['A@1', 'B@1']);
      expect(mgr.events[0].updated).toEqual([]);
      expect(mgr.events[0].removed).toEqual([]);
   });

   it('discovery with no descriptors resolves ready and emits nothing', async () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      await mgr.discoverProjects([]);
      await mgr.ready;
      expect(mgr.getProjects()).toEqual([]);
      expect(mgr.events).toEqual([]);
   });

   it('keeps discovery fail-soft, so invalid descriptors log and others continue', async () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      // B has no descriptor entry — parseProjectDescriptor returns undefined
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];

      await mgr.discoverProjects([]);
      expect(mgr.getProjects().map(p => p.id)).toEqual(['A@1']);
      expect(mgr.events[0].added).toEqual(['A@1']);
   });

   it('second discoverProjects call is ignored with a warning', async () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      expect(mgr.getProjects().map(p => p.id)).toEqual(['A@1']);
      expect(stubs.logs.some(l => l.level === 'warn' && l.message.includes('more than once'))).toBe(true);
   });
});

// ============================================================
// Queries
// ============================================================

describe('AbstractProjectManager membership queries', () => {
   let stubs: Stubs;
   let mgr: TestProjectManager;

   beforeEach(async () => {
      stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_A2, URI_MEMBER_B1, URI_OUTSIDE]);
      mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
   });

   it('getProject returns the owning project for member URIs (closest-ancestor)', () => {
      expect(mgr.getProject(URI_MEMBER_A1)?.id).toBe('A@1');
      expect(mgr.getProject(URI_MEMBER_A2)?.id).toBe('A@1');
      expect(mgr.getProject(URI_MEMBER_B1)?.id).toBe('B@1');
   });

   it('getProject returns the project directly for descriptor URIs', () => {
      expect(mgr.getProject(URI_DESCRIPTOR_A)?.id).toBe('A@1');
   });

   it('getProject returns undefined for URIs outside any project', () => {
      expect(mgr.getProject(URI_OUTSIDE)).toBeUndefined();
   });

   it('getProject accepts string URIs', () => {
      expect(mgr.getProject(URI_MEMBER_A1.toString())?.id).toBe('A@1');
   });

   it('getProject delegates membership to the overridable computeProject seam', () => {
      class SeamManager extends TestProjectManager {
         protected override computeProject(): Project | undefined {
            return { id: 'SEAM', referenceName: 'seam', version: '1', dependencies: [] };
         }
      }
      const seamMgr = new SeamManager(stubs);
      // URI_OUTSIDE resolves to undefined via the default scan; overriding the seam wins.
      expect(seamMgr.getProject(URI_OUTSIDE)?.id).toBe('SEAM');
   });

   it('getProject does not return a stale project after a descriptor is removed (cache invalidation)', async () => {
      expect(mgr.getProject(URI_MEMBER_A1)?.id).toBe('A@1'); // prime the membership cache
      mgr.descriptors.delete(URI_DESCRIPTOR_A.toString());
      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]);
      expect(mgr.getProject(URI_MEMBER_A1)).toBeUndefined();
   });

   it('getProjectUris lists member URIs for a project', () => {
      const uris = mgr.getProjectUris('A@1').map(u => u.toString());
      expect(uris).toContain(URI_DESCRIPTOR_A.toString());
      expect(uris).toContain(URI_MEMBER_A1.toString());
      expect(uris).toContain(URI_MEMBER_A2.toString());
      expect(uris).not.toContain(URI_MEMBER_B1.toString());
   });

   it('getProjectUris returns [] for unknown project id', () => {
      expect(mgr.getProjectUris('does-not-exist')).toEqual([]);
   });

   it('getVisibleProjects default walks Project.dependencies transitively', async () => {
      // Re-create with B → A so the transitive case is exercised.
      stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const transitive = new TestProjectManager(stubs);
      transitive.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      transitive.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      transitive.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await transitive.discoverProjects([]);
      expect([...transitive.getVisibleProjects('B@1')].sort()).toEqual(['A@1', 'B@1']);
      // Self-only when there are no deps.
      expect(transitive.getVisibleProjects('A@1')).toEqual(['A@1']);
   });

   it('getVisibleProjects returns [] for unknown project id', () => {
      expect(mgr.getVisibleProjects('does-not-exist')).toEqual([]);
   });

   it('isVisible holds across projects via dependencies', async () => {
      stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const transitive = new TestProjectManager(stubs);
      transitive.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      transitive.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      transitive.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await transitive.discoverProjects([]);
      expect(transitive.isVisible('B@1', 'A@1')).toBe(true);
   });

   it('isVisible does not hold across projects without a dependency', () => {
      expect(mgr.isVisible('A@1', 'B@1')).toBe(false);
   });

   it('isVisible gates a project seeing itself via the selfVisible flag', () => {
      expect(mgr.isVisible('A@1', 'A@1')).toBe(false); // default
      expect(mgr.isVisible('A@1', 'A@1', true)).toBe(true);
      expect(mgr.isVisible('A@1', 'A@1', false)).toBe(false);
   });

   it('isVisible returns false for an unknown source regardless of selfVisible', () => {
      expect(mgr.isVisible('does-not-exist', 'A@1')).toBe(false);
      expect(mgr.isVisible('does-not-exist', 'does-not-exist', true)).toBe(false);
   });
});

// ============================================================
// Incremental updates
// ============================================================

describe('AbstractProjectManager incremental updates', () => {
   it('ignores a virtual descriptor URI on build update (a virtual document is never a descriptor)', async () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      // A virtual document (no backing file) whose URI would otherwise match the
      // adopter's descriptor predicate (`.../project.a`). It must never be
      // treated as a project descriptor — indexing a contributed stdlib/library
      // virtual document must not spawn a phantom project.
      const virtualDescriptor = URI.parse('virtual:lib/project.a');
      mgr.descriptors.set(virtualDescriptor.toString(), { id: 'lib' });
      await stubs.triggerBuildUpdate([virtualDescriptor], []);

      expect(mgr.getProjects()).toEqual([]);
      expect(mgr.events).toEqual([]);
   });

   it('updates a project when its descriptor changes', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      // Same id, new version — counts as 'updated'
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2.0' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events).toHaveLength(1);
      expect(mgr.events[0].updated).toEqual(['A@1']);
      expect(mgr.events[0].added).toEqual([]);
      expect(mgr.events[0].removed).toEqual([]);
      expect(mgr.getProjectById('A@1')?.version).toBe('2.0');
   });

   it('adds a new project when a new descriptor appears', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      stubs.knownDocuments.push(URI_DESCRIPTOR_B);
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B], []);

      expect(mgr.events[0].added).toEqual(['B@1']);
      expect(mgr.events[0].updated).toEqual([]);
      expect(
         mgr
            .getProjects()
            .map(p => p.id)
            .sort()
      ).toEqual(['A@1', 'B@1']);
   });

   it('removes a project when its descriptor is deleted', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', version: '3.0' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_B]);
      expect(mgr.events[0].removed.map(entry => entry.id)).toEqual(['B@1']);
      expect(mgr.events[0].removed).toHaveLength(1);
      expect(mgr.events[0].removed[0].snapshot.id).toBe('B@1');
      expect(mgr.events[0].removed[0].snapshot.version).toBe('3.0');
      expect(mgr.getProjects().map(p => p.id)).toEqual(['A@1']);
   });

   it('drops a project whose descriptor file was deleted before the build that reloads it, logging no error', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;
      stubs.logs.length = 0;
      vi.spyOn(stubs.langiumDocuments, 'getOrCreateDocument').mockRejectedValue(notFound('gone', URI_DESCRIPTOR_B));

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B], []);

      expect(stubs.logs.filter(line => line.level === 'error')).toEqual([]);
      expect(mgr.events[0].removed.map(entry => entry.id)).toEqual(['B@1']);
      expect(mgr.getProjects().map(p => p.id)).toEqual(['A@1']);
   });

   it('still logs a descriptor whose read fails for a missing file of another document', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_B]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      vi.spyOn(stubs.langiumDocuments, 'getOrCreateDocument').mockRejectedValue(notFound('gone', URI_DESCRIPTOR_A));

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B], []);

      expect(stubs.logs.filter(line => line.level === 'error').map(line => line.message)).toEqual([
         expect.stringContaining(`Failed to parse project descriptor at ${URI_DESCRIPTOR_B.toString()}`)
      ]);
   });

   it('treats a descriptor id change as remove-old + add-new', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@2' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events[0].added).toEqual(['A@2']);
      expect(mgr.events[0].removed.map(entry => entry.id)).toEqual(['A@1']);
      expect(mgr.events[0].updated).toEqual([]);
   });

   it('ignores non-descriptor URIs in the update', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      await stubs.triggerBuildUpdate([URI_MEMBER_A1], []);
      expect(mgr.events).toEqual([]);
   });

   it('emits nothing when a changed descriptor produces no registry change', async () => {
      // A descriptor-shaped URI that never parsed (no descriptor entry) and was
      // never registered. It survives the descriptor filter, so onBuildUpdate's
      // no-descriptors early return does NOT fire, but the per-URI loop adds
      // nothing: newProject is undefined and previousProjectId is undefined, so
      // added/updated/removed all stay empty. The all-three-empty guard before
      // the emit must suppress it; an `if (false)` mutant of that guard instead
      // emits an empty `{ added: [], updated: [], removed: [] }` event.
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      // Note: no descriptors registered, no discovery — registry is empty.
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
      expect(mgr.events).toEqual([]);
   });

   it('affectedDocuments excludes descriptor URIs and includes member URIs of changed projects', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_A2, URI_MEMBER_B1]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      const affected = mgr.events[0].affectedDocuments.map(u => u.toString());
      expect(affected).toContain(URI_MEMBER_A1.toString());
      expect(affected).toContain(URI_MEMBER_A2.toString());
      expect(affected).not.toContain(URI_MEMBER_B1.toString());
      expect(affected).not.toContain(URI_DESCRIPTOR_A.toString());
   });

   it('a metadata-only change (version) emits updated but rebuilds no members', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1, URI_MEMBER_A2]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      // version is pass-through metadata the framework never reads, so
      // requiresMemberRebuild returns false: the event still reports the
      // project as updated, but no member documents are scheduled to rebuild.
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2.0' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events).toHaveLength(1);
      expect(mgr.events[0].updated).toEqual(['A@1']);
      expect(mgr.events[0].affectedDocuments).toEqual([]);
      expect(mgr.getProjectById('A@1')?.version).toBe('2.0');
   });

   it('a dependencies change rebuilds the project members', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      // Gaining a dependency changes the visibility closure — a member-observable
      // build input — so members must rebuild.
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', dependencies: ['B@1'] });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events[0].updated).toEqual(['A@1']);
      expect(mgr.events[0].affectedDocuments.map(u => u.toString())).toContain(URI_MEMBER_A1.toString());
   });

   it('getAffectedProjects override drives transitive cascade through affectedDocuments', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1]);
      const mgr = new TransitiveProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      const affected = mgr.events[0].affectedDocuments.map(u => u.toString());
      // A's own member + B's member (transitive)
      expect(affected).toContain(URI_MEMBER_A1.toString());
      expect(affected).toContain(URI_MEMBER_B1.toString());
   });
});

describe('AbstractProjectManager.projectsAffectedBy', () => {
   async function setup(): Promise<{ stubs: Stubs; mgr: TestProjectManager }> {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1, URI_TYPE]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;
      mgr.typedBy.set(URI_TYPE.toString(), ['A@1']);
      return { stubs, mgr };
   }

   it('resets the members of a named project and its dependents, and announces it updated only once a build completes', async () => {
      const { stubs, mgr } = await setup();

      await stubs.triggerBuildUpdate([URI_TYPE], []);

      // A descriptor is a member of its project, and only the changed document triggered the update.
      expect(mgr.events).toEqual([
         { added: [], updated: [], removed: [], affectedDocuments: [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1] }
      ]);
      stubs.endBuild(false);
      expect(mgr.events, 'a build that did not complete announced it').toHaveLength(1);
      stubs.endBuild();
      stubs.endBuild();
      expect(mgr.events.slice(1)).toEqual([{ added: [], updated: ['A@1'], removed: [], affectedDocuments: [] }]);
   });

   it('announces a project named for a deleted document only once a build completes', async () => {
      const { stubs, mgr } = await setup();

      await stubs.triggerBuildUpdate([], [URI_TYPE]);
      expect(mgr.events.flatMap(event => event.updated)).toEqual([]);
      stubs.endBuild();

      expect(mgr.events.map(event => event.updated)).toEqual([[], ['A@1']]);
   });

   it('announces a project two documents or two updates name once', async () => {
      const { stubs, mgr } = await setup();
      mgr.typedBy.set(URI_MEMBER_B1.toString(), ['A@1']);

      await stubs.triggerBuildUpdate([], [URI_TYPE, URI_MEMBER_B1]);
      await stubs.triggerBuildUpdate([URI_MEMBER_B1], []);
      stubs.endBuild();

      expect(mgr.events.flatMap(event => event.updated)).toEqual(['A@1']);
   });

   it('announces a named project after the registry event of a later update that removes and adds it again', async () => {
      const { stubs, mgr } = await setup();

      await stubs.triggerBuildUpdate([URI_TYPE], []);
      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]);
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], [URI_TYPE]);
      stubs.endBuild();

      expect(mgr.events.map(event => [event.added, event.removed.map(entry => entry.id), event.updated])).toEqual([
         [[], [], []],
         [[], ['A@1'], []],
         [['A@1'], [], []],
         [[], [], ['A@1']]
      ]);
   });

   it('does not announce a named project a later update removes or renames before a build completes', async () => {
      const { stubs, mgr } = await setup();

      await stubs.triggerBuildUpdate([URI_TYPE], []);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@2' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_B]);
      mgr.typedBy.set(URI_TYPE.toString(), ['B@1']);
      await stubs.triggerBuildUpdate([URI_TYPE], []);
      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]);
      stubs.endBuild();

      expect(mgr.events.flatMap(event => event.updated)).toEqual([]);
   });

   it('does not ask on an explicit build, which reports the documents it builds as changed', async () => {
      const { stubs, mgr } = await setup();
      stubs.insideBuildUpdate = true;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1, URI_TYPE], []);
      stubs.endBuild();

      expect(mgr.events).toEqual([{ added: [], updated: ['A@1', 'B@1'], removed: [], affectedDocuments: [] }]);
   });

   it('announces a project an earlier update named once an explicit build completes', async () => {
      const { stubs, mgr } = await setup();

      await stubs.triggerBuildUpdate([URI_TYPE], []);
      stubs.insideBuildUpdate = true;
      await stubs.triggerBuildUpdate([URI_TYPE, URI_MEMBER_A1], []);
      stubs.endBuild();

      expect(mgr.events.map(event => event.updated)).toEqual([[], ['A@1']]);
   });

   it('names a project whose descriptor appears in the same update', async () => {
      const { stubs, mgr } = await setup();
      const descriptorC = URI.parse('file:///workspace/projC/project.a');
      stubs.knownDocuments.push(descriptorC);
      mgr.descriptors.set(descriptorC.toString(), { id: 'C@1' });
      mgr.typedBy.set(URI_TYPE.toString(), ['C@1']);

      await stubs.triggerBuildUpdate([descriptorC, URI_TYPE], []);
      stubs.endBuild();

      expect(mgr.events.map(event => [event.added, event.updated])).toEqual([
         [['C@1'], []],
         [[], ['C@1']]
      ]);
   });

   it('still announces the descriptor change of an update whose ask throws, and names every project', async () => {
      const { stubs, mgr } = await setup();
      mgr.affectedByError = new Error('broken hook');

      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'], version: '2' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B, URI_TYPE], []);
      stubs.endBuild();

      expect(mgr.events.map(event => [event.updated, event.affectedDocuments])).toEqual([
         [['B@1'], [URI_DESCRIPTOR_A, URI_MEMBER_A1, URI_MEMBER_B1]],
         [['A@1', 'B@1'], []]
      ]);
   });

   it('does not ask on an update that changes and deletes nothing', async () => {
      const { stubs, mgr } = await setup();

      await stubs.triggerBuildUpdate([], []);
      await stubs.triggerBuildUpdate([URI_TYPE], []);

      expect(mgr.affectedByAsks).toBe(1);
   });

   it('ignores an id no project is registered under', async () => {
      const { stubs, mgr } = await setup();
      mgr.typedBy.set(URI_TYPE.toString(), ['Z@1']);

      await stubs.triggerBuildUpdate([URI_TYPE], []);
      stubs.endBuild();

      expect(mgr.events).toEqual([]);
   });

   it('announces a changed descriptor at once, and a project it names again once a build completes', async () => {
      const { stubs, mgr } = await setup();

      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'], version: '2' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B, URI_TYPE], []);
      expect(mgr.events.map(event => event.updated)).toEqual([['B@1']]);
      stubs.endBuild();

      expect(mgr.events.map(event => event.updated)).toEqual([['B@1'], ['A@1']]);
   });
});

// ============================================================
// Listener registration / disposal
// ============================================================

describe('AbstractProjectManager.onProjectsChanged', () => {
   it('listener fires on registry change and dispose stops it', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];

      const received: ProjectChangeEvent[] = [];
      const disposable = mgr.onProjectsChanged(e => received.push(e));
      await mgr.discoverProjects([]);
      expect(received).toHaveLength(1);

      disposable.dispose();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
      expect(received).toHaveLength(1); // unchanged after dispose
   });

   it('a throwing listener does not prevent other listeners from running', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];

      mgr.onProjectsChanged(() => {
         throw new Error('boom');
      });
      const received: ProjectChangeEvent[] = [];
      mgr.onProjectsChanged(e => received.push(e));

      await mgr.discoverProjects([]);
      expect(received).toHaveLength(1);
      expect(stubs.logs.some(l => l.level === 'error' && l.message.includes('boom'))).toBe(true);
   });

   it('logs a listener that rejects', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      mgr.onProjectsChanged(async () => {
         throw new Error('boom');
      });

      await mgr.discoverProjects([]);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(stubs.logs.filter(line => line.level === 'error').map(line => line.message)).toEqual([
         expect.stringContaining('Project change listener failed: Error: boom')
      ]);
   });
});

// ============================================================
// isUnqualifiedProjectReference / isSingleProject
// ============================================================

describe('AbstractProjectManager.isUnqualifiedProjectReference', () => {
   it('true when the owning project uses the unqualified-reference sentinel', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1]);
      const mgr = new TestProjectManager(stubs);
      // parseProjectDescriptor sets referenceName = id; use the sentinel as the id
      // so the owning project's referenceName === UNQUALIFIED_PROJECT_REFERENCE.
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: UNQUALIFIED_PROJECT_REFERENCE });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      expect(mgr.isUnqualifiedProjectReference(URI_MEMBER_A1)).toBe(true);
   });

   it('false when the owning project has a qualified reference name', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      // referenceName === 'A@1' !== '' → must be false. Kills the
      // ConditionalExpression `true`/`||false`→true and EqualityOperator (!==) mutants.
      expect(mgr.isUnqualifiedProjectReference(URI_MEMBER_A1)).toBe(false);
   });

   it('true when the URI is owned by no project at all', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_OUTSIDE]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      // getProject(URI_OUTSIDE) === undefined → first disjunct true. Kills the
      // `project === undefined` → `false` and the LogicalOperator (&&) mutants.
      expect(mgr.isUnqualifiedProjectReference(URI_OUTSIDE)).toBe(true);
   });
});

describe('AbstractProjectManager.isSingleProject', () => {
   it('does not enumerate the registry for repeated project count checks', () => {
      const mgr = new TestProjectManager(makeStubs());
      const enumerate = vi.spyOn(mgr.projectRegistry, 'values');
      for (let i = 0; i < 256; i++) {
         expect(mgr.isSingleProject()).toBe(true);
      }
      expect(enumerate).not.toHaveBeenCalled();
   });
   it('counts registered projects independently of a getProjects override', () => {
      class CustomProjectManager extends TestProjectManager {
         listedProjects: readonly Project[] = [];
         override getProjects(): readonly Project[] {
            return this.listedProjects;
         }
      }
      const mgr = new CustomProjectManager(makeStubs());
      const first = { id: 'first', referenceName: 'first' };
      const second = { id: 'second', referenceName: 'second' };
      mgr.listedProjects = [first, second];
      expect(mgr.isSingleProject()).toBe(true);
      mgr.projectRegistry.set(first.id, first);
      mgr.projectRegistry.set(second.id, second);
      mgr.listedProjects = [];
      expect(mgr.isSingleProject()).toBe(false);
   });
   it('true with zero projects', () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      expect(mgr.isSingleProject()).toBe(true);
   });

   it('true with exactly one project', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      // length 1 → <= 1 → true. Kills `< 1` (would be false) and the `false` literal mutant.
      expect(mgr.isSingleProject()).toBe(true);
   });

   it('false with two projects', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      // length 2 → false. Kills `> 1` (true), `true` literal, and `< 1` mutants.
      expect(mgr.isSingleProject()).toBe(false);
   });
});

describe('AbstractProjectManager affected project scaling', () => {
   it.each([64, 128, 256])('reads dependencies linearly for a reverse ordered chain of %i projects', size => {
      let reads = 0;
      class ChainManager extends TestProjectManager {
         constructor() {
            super(makeStubs());
            for (let i = 0; i < size; i++) {
               const dependencies = i + 1 < size ? [`p${i + 1}`] : [];
               this.projects.set(`p${i}`, {
                  id: `p${i}`,
                  referenceName: `p${i}`,
                  get dependencies() {
                     reads++;
                     return dependencies;
                  }
               });
            }
         }
      }
      const mgr = new ChainManager();
      expect(new Set(mgr.affectedProjects([`p${size - 1}`]))).toEqual(new Set(Array.from({ length: size }, (_, i) => `p${i}`)));
      expect(reads).toBeLessThanOrEqual(size * 2);
   });
});

// ============================================================
// Default filesystem descriptor walk (findDescriptorUris /
// walkForDescriptors / shouldEnterDirectory) — not overridden here.
// ============================================================

interface FsTree {
   [path: string]: Array<{ name: string; dir?: boolean }>;
}

/**
 * Test manager that uses the *default* FS-walking discovery (no
 * findDescriptorUris override) backed by an in-memory directory tree.
 */
class WalkingProjectManager extends AbstractProjectManager {
   readonly events: ProjectChangeEvent[] = [];

   constructor(stubs: Stubs) {
      // The default Tracer wraps the Logger slot, so the manager's log lines
      // flow into stubs.logger (a capturing logger, asserted via stubs.logs).
      const services = makeNoopSharedServices({
         Logger: stubs.logger,
         workspace: {
            FileSystemProvider: stubs.fileSystemProvider,
            LangiumDocuments: stubs.langiumDocuments,
            DocumentBuilder: stubs.documentBuilder,
            WorkspaceManager: stubs.workspaceManager
         }
      });
      super(services);
      this.onProjectsChanged(event => this.events.push(event));
   }

   override isProjectDescriptor(uri: URI | string): boolean {
      return isDescriptorPredicate(uri);
   }

   protected override async parseProjectDescriptor(uri: URI): Promise<Project | undefined> {
      return { id: uri.toString(), referenceName: uri.toString() };
   }
}

function makeFsStubs(tree: FsTree): Stubs {
   const stubs = makeStubs();
   const fileSystemProvider = {
      readDirectory: async (dir: URI) => {
         const entries = tree[dir.toString()] ?? [];
         return entries.map(entry => ({
            uri: URI.parse(dir.toString() + '/' + entry.name),
            isDirectory: !!entry.dir,
            isFile: !entry.dir
         }));
      }
   } as unknown as FileSystemProvider;
   return { ...stubs, fileSystemProvider };
}

describe('AbstractProjectManager default FS descriptor walk', () => {
   const ROOT = 'file:///ws';

   it('walks recursively and collects descriptor files', async () => {
      const tree: FsTree = {
         [ROOT]: [{ name: 'project.a' }, { name: 'sub', dir: true }, { name: 'README.md' }],
         [ROOT + '/sub']: [{ name: 'project.a' }, { name: 'Element.a' }]
      };
      const stubs = makeFsStubs(tree);
      const mgr = new WalkingProjectManager(stubs);
      await mgr.discoverProjects([{ uri: ROOT, name: 'ws' }]);
      const ids = mgr
         .getProjects()
         .map(p => p.id)
         .sort();
      // Both project.a descriptors found; the non-descriptor files excluded.
      // Kills the walk's `isFile && isDescriptorUri` → `||` LogicalOperator and
      // the `isFile`→true/false ConditionalExpression mutants, plus its
      // isDirectory branch.
      expect(ids).toEqual([ROOT + '/project.a', ROOT + '/sub/project.a']);
   });

   it('skips hidden, node_modules and out directories', async () => {
      const tree: FsTree = {
         [ROOT]: [
            { name: '.hidden', dir: true },
            { name: 'node_modules', dir: true },
            { name: 'out', dir: true },
            { name: 'src', dir: true }
         ],
         [ROOT + '/.hidden']: [{ name: 'project.a' }],
         [ROOT + '/node_modules']: [{ name: 'project.a' }],
         [ROOT + '/out']: [{ name: 'project.a' }],
         [ROOT + '/src']: [{ name: 'project.a' }]
      };
      const stubs = makeFsStubs(tree);
      const mgr = new WalkingProjectManager(stubs);
      await mgr.discoverProjects([{ uri: ROOT, name: 'ws' }]);
      const ids = mgr.getProjects().map(p => p.id);
      // Only src/project.a survives the shouldEnterDirectory filter.
      // Kills shouldEnterDirectory's startsWith('.'), node_modules and out
      // EqualityOperator / LogicalOperator / BooleanLiteral mutants and the
      // `return false`→`return true` flip on hidden dirs.
      expect(ids).toEqual([ROOT + '/src/project.a']);
   });

   it('enters a normal directory whose name merely contains a dot', async () => {
      // 'a.b' does not start with '.', is not node_modules/out → must be entered.
      // Distinguishes startsWith('.') from endsWith('.') / includes mutants.
      const tree: FsTree = {
         [ROOT]: [{ name: 'a.b', dir: true }],
         [ROOT + '/a.b']: [{ name: 'project.a' }]
      };
      const stubs = makeFsStubs(tree);
      const mgr = new WalkingProjectManager(stubs);
      await mgr.discoverProjects([{ uri: ROOT, name: 'ws' }]);
      expect(mgr.getProjects().map(p => p.id)).toEqual([ROOT + '/a.b/project.a']);
   });

   it('a directory ending in a dot is still entered (kills endsWith mutant)', async () => {
      // shouldEnterDirectory uses startsWith('.'); a name ending in '.' must NOT
      // be skipped. Under the MethodExpression mutant (endsWith) it would be skipped.
      const tree: FsTree = {
         [ROOT]: [{ name: 'trailing.', dir: true }],
         [ROOT + '/trailing.']: [{ name: 'project.a' }]
      };
      const stubs = makeFsStubs(tree);
      const mgr = new WalkingProjectManager(stubs);
      await mgr.discoverProjects([{ uri: ROOT, name: 'ws' }]);
      expect(mgr.getProjects().map(p => p.id)).toEqual([ROOT + '/trailing./project.a']);
   });

   it('logs a warning and continues when a directory cannot be read', async () => {
      const stubs = makeStubs();
      const failing = {
         readDirectory: async () => {
            throw new Error('EACCES');
         }
      } as unknown as FileSystemProvider;
      const mgr = new WalkingProjectManager({ ...stubs, fileSystemProvider: failing });
      await mgr.discoverProjects([{ uri: ROOT, name: 'ws' }]);
      expect(mgr.getProjects()).toEqual([]);
      // Kills the warn StringLiteral→'' mutant (message must mention the failure).
      expect(stubs.logs.some(l => l.level === 'warn' && l.message.includes('Failed to read directory'))).toBe(true);
      // With its stack, since this line ends the failure.
      expect(stubs.logs.find(l => l.message.includes('Failed to read directory'))?.message).toMatch(/\n\s+at /);
   });

   it('collects descriptors from multiple workspace folders', async () => {
      const ROOT2 = 'file:///ws2';
      const tree: FsTree = {
         [ROOT]: [{ name: 'project.a' }],
         [ROOT2]: [{ name: 'project.a' }]
      };
      const stubs = makeFsStubs(tree);
      const mgr = new WalkingProjectManager(stubs);
      await mgr.discoverProjects([
         { uri: ROOT, name: 'ws' },
         { uri: ROOT2, name: 'ws2' }
      ]);
      // Kills the `for (const folder of folders)` empty-body mutant: with an
      // empty loop only one (or zero) folder would be walked.
      expect(
         mgr
            .getProjects()
            .map(p => p.id)
            .sort()
      ).toEqual([ROOT + '/project.a', ROOT2 + '/project.a']);
   });
});

// ============================================================
// getProject closest-ancestor selection
// ============================================================

describe('AbstractProjectManager.getProject closest ancestor', () => {
   const OUTER_DESC = URI.parse('file:///ws/project.a');
   const INNER_DESC = URI.parse('file:///ws/inner/project.a');
   const INNER_MEMBER = URI.parse('file:///ws/inner/Element.a');
   const OUTER_MEMBER = URI.parse('file:///ws/Element.a');

   async function nested(): Promise<TestProjectManager> {
      const stubs = makeStubs([OUTER_DESC, INNER_DESC, INNER_MEMBER, OUTER_MEMBER]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(OUTER_DESC.toString(), { id: 'OUTER' });
      mgr.descriptors.set(INNER_DESC.toString(), { id: 'INNER' });
      mgr.discoveryUris = [OUTER_DESC, INNER_DESC];
      await mgr.discoverProjects([]);
      return mgr;
   }

   it('picks the deepest ancestor descriptor directory (longest fsPath wins)', async () => {
      const mgr = await nested();
      // INNER_MEMBER is under both ws/ and ws/inner/; the longer path must win.
      // Kills computeProject's `directory.fsPath.length > bestLength` → `&& true`
      // (would pick the first match) and `>=` EqualityOperator mutants, plus the
      // `bestLength = -1` seed's UnaryOperator mutant.
      expect(mgr.getProject(INNER_MEMBER)?.id).toBe('INNER');
   });

   it('deepest ancestor wins regardless of descriptor registration / iteration order', async () => {
      // The descriptorDirectories Map iterates in insertion order. Register the
      // OUTER descriptor LAST so it is the final match the `&& true` mutant
      // sees. With `length > bestLength` replaced by `&& true`, the loop keeps
      // overwriting `bestDescriptorUri` with whichever ancestor it visits last
      // (= OUTER here) — so it would wrongly return OUTER. The unmutated code
      // still returns INNER because /ws/inner is the strictly-longer ancestor.
      const stubs = makeStubs([OUTER_DESC, INNER_DESC, INNER_MEMBER]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(INNER_DESC.toString(), { id: 'INNER' });
      mgr.descriptors.set(OUTER_DESC.toString(), { id: 'OUTER' });
      // INNER inserted first, OUTER inserted last → OUTER is the last Map entry.
      mgr.discoveryUris = [INNER_DESC, OUTER_DESC];
      await mgr.discoverProjects([]);
      expect(mgr.getProject(INNER_MEMBER)?.id).toBe('INNER');
   });

   it('a member only under the outer project resolves to the outer project', async () => {
      const mgr = await nested();
      expect(mgr.getProject(OUTER_MEMBER)?.id).toBe('OUTER');
   });

   it('a direct descriptor hit short-circuits ancestor search', async () => {
      const mgr = await nested();
      // INNER_DESC is itself a descriptor → direct hit returns INNER even though
      // OUTER is also an ancestor. Kills the `if (false)` mutant of
      // computeProject's direct-descriptor-hit branch.
      expect(mgr.getProject(INNER_DESC)?.id).toBe('INNER');
   });

   it('returns undefined when no descriptor directory is an ancestor', async () => {
      const mgr = await nested();
      // Kills the `!bestDescriptorUri` → `if (false)` mutant in computeProject
      // (would then try to index projectByDescriptor with undefined).
      expect(mgr.getProject(URI.parse('file:///elsewhere/Thing.a'))).toBeUndefined();
   });
});

// ============================================================
// getAffectedProjects default transitive cascade (reverse dep walk)
// ============================================================

describe('AbstractProjectManager.getAffectedProjects default cascade', () => {
   it('walks the dependency graph transitively in reverse', async () => {
      // C → B → A. A change to A must cascade to B and C through the default
      // getAffectedProjects fixpoint loop (no override).
      const URI_C_DESC = URI.parse('file:///workspace/projC/project.a');
      const URI_C_MEMBER = URI.parse('file:///workspace/projC/Element.a');
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_C_DESC, URI_MEMBER_A1, URI_MEMBER_B1, URI_C_MEMBER]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.descriptors.set(URI_C_DESC.toString(), { id: 'C@1', dependencies: ['B@1'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_C_DESC];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      const affected = mgr.events[0].affectedDocuments.map(u => u.toString());
      // The transitive (two-hop) reach to C only happens if the `while (grew)`
      // loop iterates more than once. Kills the `grew = true`→false BooleanLiteral,
      // `while (false)` ConditionalExpression, and the `some`→`every` mutants.
      expect(affected).toContain(URI_MEMBER_A1.toString());
      expect(affected).toContain(URI_MEMBER_B1.toString());
      expect(affected).toContain(URI_C_MEMBER.toString());
   });

   it('does not cascade to an unrelated project', async () => {
      // B depends on A; X depends on nothing. A change to A must NOT affect X.
      // In getAffectedProjects, kills the `result.has(project.id)` → `if (true)`
      // mutant (would skip-continue every project, breaking the cascade) and the
      // `dependencies?.some(...)` → `if (true)` mutant (would pull in X).
      const URI_X_DESC = URI.parse('file:///workspace/projX/project.a');
      const URI_X_MEMBER = URI.parse('file:///workspace/projX/Element.a');
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_X_DESC, URI_MEMBER_B1, URI_X_MEMBER]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.descriptors.set(URI_X_DESC.toString(), { id: 'X@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_X_DESC];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      const affected = mgr.events[0].affectedDocuments.map(u => u.toString());
      expect(affected).toContain(URI_MEMBER_B1.toString());
      expect(affected).not.toContain(URI_X_MEMBER.toString());
   });
});

// ============================================================
// getVisibleProjects cycle-safety (collectVisibleProjects visited guard)
// ============================================================

describe('AbstractProjectManager.getVisibleProjects cycles', () => {
   it('handles a dependency cycle without infinite recursion or duplicates', async () => {
      // A → B → A. collectVisibleProjects' visited guard must stop the recursion.
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', dependencies: ['B@1'] });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      // Each project appears exactly once. Kills the `visited.has` → `if (false)`
      // mutant (would recurse forever / duplicate entries).
      expect([...mgr.getVisibleProjects('A@1')].sort()).toEqual(['A@1', 'B@1']);
   });

   it('skips a declared dependency that is not registered', async () => {
      // A declares a dep on a project that does not exist. collectVisibleProjects
      // must add the missing id to `visited` but not to `ordered`.
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', dependencies: ['GHOST'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      // GHOST is visited but yields no project → not in the result. Kills the
      // unregistered-id `!project` → `if (false)` mutant (would push GHOST).
      expect([...mgr.getVisibleProjects('A@1')]).toEqual(['A@1']);
   });
});

// ============================================================
// emit listener-snapshot isolation (the .slice() in emit)
// ============================================================

describe('AbstractProjectManager.emit snapshot isolation', () => {
   it('a listener that registers another listener during emit does not fire it for the same event', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];

      const lateCalls: ProjectChangeEvent[] = [];
      mgr.onProjectsChanged(() => {
         // Register a second listener mid-iteration. The emit() snapshot (.slice())
         // means it must NOT receive the current event. Without the slice the
         // mutated live array would feed it the same event.
         mgr.onProjectsChanged(event => lateCalls.push(event));
      });

      await mgr.discoverProjects([]);
      // Kills emit's `.slice()` → identity MethodExpression mutant.
      expect(lateCalls).toHaveLength(0);
   });
});

// ============================================================
// onBuildUpdate: invalid descriptor drops a previously-valid project
// ============================================================

describe('AbstractProjectManager when a descriptor becomes invalid', () => {
   it('drops a project whose descriptor no longer parses', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;

      // Remove the descriptor entry so parseProjectDescriptor returns undefined.
      mgr.descriptors.delete(URI_DESCRIPTOR_A.toString());
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      // Exercises onBuildUpdate's `else if (previousProjectId)` invalid-descriptor
      // branch and its `if (previousProject)` snapshot push. Kills the `if (false)`
      // mutants of both.
      expect(mgr.events[0].removed.map(entry => entry.id)).toEqual(['A@1']);
      expect(mgr.getProjects()).toEqual([]);
   });
});

// ============================================================
// Project change logging
// ============================================================

/** Subclass that renames the user-facing concept to an adopter's own term. */
class CustomConceptManager extends TestProjectManager {
   protected override conceptName(): string {
      return 'model set';
   }
}

describe('AbstractProjectManager change logging', () => {
   it('logs Add/Update with the default concept name and ws-relative location on discovery', async () => {
      const stubs = makeStubs();
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      expect(stubs.logs).toContainEqual({ level: 'info', message: 'Add/Update project "A@1" from projA/project.a' });
   });

   it('logs Add/Update on an incremental descriptor update', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      stubs.logs.length = 0;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2.0' });
      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
      expect(stubs.logs).toContainEqual({ level: 'info', message: 'Add/Update project "A@1" from projA/project.a' });
   });

   it('logs Remove with the concept name and location when a descriptor is deleted', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new TestProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      stubs.logs.length = 0;

      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]);
      expect(stubs.logs).toContainEqual({ level: 'info', message: 'Remove project "A@1" from projA/project.a' });
   });

   it('uses the overridden concept name in change-log lines', async () => {
      const stubs = makeStubs();
      const mgr = new CustomConceptManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);
      expect(stubs.logs).toContainEqual({ level: 'info', message: 'Add/Update model set "A@1" from projA/project.a' });
   });
});

// ============================================================
// Deferred member relink
// ============================================================

describe('AbstractProjectManager with deferMemberRelink', () => {
   async function setup(lock?: WorkspaceLock): Promise<{ stubs: Stubs; mgr: TestProjectManager; log: string[] }> {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_A2, URI_MEMBER_B1]);
      const mgr = new TestProjectManager(stubs, { deferMemberRelink: true }, lock);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;
      // The workspace manager's cascade, which also resets the members a
      // follow-up build emits.
      mgr.onProjectsChanged(event =>
         event.affectedDocuments.forEach(uri => stubs.documentBuilder.resetToState(fakeDocument(uri), DocumentState.Changed))
      );
      const log: string[] = [];
      mgr.onMemberRelinkStarted(documents => log.push(`started ${documents.map(uri => UriUtils.basename(uri)).join(',')}`));
      mgr.onMemberRelinkFinished(({ completed }) => log.push(`finished completed=${completed}`));
      onTestFinished(() =>
         expect(mgr.trackedMembers, 'the settled relink left members tracked').toEqual({
            pending: [],
            resets: [],
            unrelinked: [],
            linked: []
         })
      );
      return { stubs, mgr, log };
   }

   /** Change `descriptor` to `referenceName` inside a lock write, as a build of an update runs. */
   async function changeInWrite(stubs: Stubs, mgr: TestProjectManager, descriptor: URI, id: string, referenceName: string): Promise<void> {
      mgr.descriptors.set(descriptor.toString(), { id, referenceName });
      await mgr.lock.write(async token => {
         await stubs.triggerBuildUpdate([descriptor], []);
         expect(token.isCancellationRequested, 'the build of the change was cancelled').toBe(false);
         expect(stubs.updates, 'the members were built inside the build of the change').toBe(0);
      });
   }

   it('relinks members in a build queued after the build of an update, which it does not cancel', async () => {
      const { stubs, mgr, log } = await setup();

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      expect(mgr.events.map(event => event.affectedDocuments)).toEqual([[]]);
      await mgr.memberRelinkSettled();

      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A1}`, `${DocumentState.Changed}:${URI_MEMBER_A2}`]);
      expect(mgr.events.slice(1), 'the follow-up build did not reset its members through the change event').toEqual([
         { added: [], updated: [], removed: [], affectedDocuments: [URI_MEMBER_A1, URI_MEMBER_A2] }
      ]);
      expect(stubs.updates).toBe(1);
      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=true']);
   });

   it('relinks the members of a project a non-descriptor document names in the follow-up build', async () => {
      const { stubs, mgr, log } = await setup();
      mgr.typedBy.set(URI_TYPE.toString(), ['A@1']);

      await mgr.lock.write(async () => {
         await stubs.triggerBuildUpdate([URI_TYPE], []);
         expect(stubs.updates, 'the members were built inside the build of the change').toBe(0);
      });
      expect(mgr.events, 'the build of the change carried a member').toEqual([]);
      await mgr.memberRelinkSettled();

      expect(mgr.events).toEqual([
         { added: [], updated: [], removed: [], affectedDocuments: [URI_DESCRIPTOR_A, URI_MEMBER_A1, URI_MEMBER_A2] }
      ]);
      expect(log).toEqual(['started project.a,Element1.a,Element2.a', 'finished completed=true']);
      stubs.endBuild();
      expect(mgr.events.at(-1)).toEqual({ added: [], updated: ['A@1'], removed: [], affectedDocuments: [] });
   });

   it('refuses a wait inside a request for a relink, which waits for the request, once the grace period has passed', async () => {
      setReadLockScope(nodeReadLockScope);
      try {
         const clock = makeFakeClock();
         const { stubs, mgr } = await setup(
            new DefaultHydraniumWorkspaceLock({ Clock: clock, Tracer: makeNoopTracer() }, { readWaitGraceMs: 10 })
         );
         await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');

         const settled = mgr.lock.read(() => mgr.memberRelinkSettled(), ReadPriority.Immediate);
         const refused = expect(settled).rejects.toBeInstanceOf(ReadLockWaitError);
         // A macrotask, so the wait has started its grace period.
         await new Promise(resolve => setTimeout(resolve, 0));
         clock.advance(10);

         await refused;
         await mgr.memberRelinkSettled();
         expect(stubs.updates).toBe(1);
      } finally {
         setReadLockScope(createSynchronousReadLockScope());
      }
   });

   it('waits inside a request for no relink once none is pending', async () => {
      setReadLockScope(nodeReadLockScope);
      try {
         const { mgr } = await setup(new DefaultHydraniumWorkspaceLock({ Clock: makeFakeClock(), Tracer: makeNoopTracer() }));

         await expect(mgr.lock.read(() => mgr.memberRelinkSettled().then(() => 'settled'), ReadPriority.Immediate)).resolves.toBe(
            'settled'
         );
      } finally {
         setReadLockScope(createSynchronousReadLockScope());
      }
   });

   it('leaves out of the follow-up build a member the build of the change was given', async () => {
      const { stubs, mgr, log } = await setup();

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      await mgr.lock.write(() => stubs.triggerBuildUpdate([URI_DESCRIPTOR_A, URI_MEMBER_A1], []));
      await mgr.memberRelinkSettled();

      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A2}`]);
      expect(log).toEqual(['started Element2.a', 'finished completed=true']);
   });

   it('keeps in the build of the change a member already below its last phase, which that build builds anyway', async () => {
      const { stubs, mgr, log } = await setup();
      stubs.states.set(URI_MEMBER_A1.toString(), DocumentState.ComputedScopes);

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      expect(mgr.events.map(event => event.affectedDocuments)).toEqual([[URI_MEMBER_A1]]);
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element2.a', 'finished completed=true']);
   });

   it.each([
      ['validating', true],
      ['not validating', false]
   ])('leaves out of the follow-up build a member a later write relinked first, %s', async (_label, validates) => {
      const { stubs, mgr, log } = await setup();
      stubs.validates = validates;

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      const change = mgr.lock.write(() => stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []));
      // Writes run before reads, so this edit builds before the follow-up
      // takes its members.
      const edit = mgr.lock.write(() => stubs.documentBuilder.update([URI_MEMBER_A1], []));
      await Promise.all([change, edit]);
      await mgr.memberRelinkSettled();

      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A2}`]);
      expect(log).toEqual(['started Element2.a', 'finished completed=true']);
   });

   it('keeps in the follow-up build a member a later build only validated', async () => {
      const { stubs, mgr, log } = await setup();

      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      const change = mgr.lock.write(() => stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []));
      const validation = mgr.lock.write(() => stubs.validateOnly(URI_MEMBER_A1));
      await Promise.all([change, validation]);
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=true']);
   });

   it('queues no follow-up write once a later write relinked every member, so it cancels no other write', async () => {
      const { stubs, mgr, log } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      let otherCancelled: boolean | undefined;

      const change = mgr.lock.write(async () => {
         // Shares the batch of the read that takes the members, before it.
         void mgr.lock.read(() => {
            void mgr.lock.write(token => {
               otherCancelled = token.isCancellationRequested;
            });
         });
         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
      });
      const edit = mgr.lock.write(() => stubs.documentBuilder.update([URI_MEMBER_A1, URI_MEMBER_A2], []));
      await Promise.all([change, edit]);
      await mgr.memberRelinkSettled();
      await mgr.lock.write(() => undefined);

      expect(otherCancelled).toBe(false);
      expect(log).toEqual([]);
   });

   it('registers no phase listener while nothing defers', async () => {
      const { stubs, mgr } = await setup();
      expect(stubs.phaseListeners()).toBe(0);

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();
      expect(stubs.phaseListeners()).toBe(3);
   });

   it('resets every member in an explicit build, and builds the ones it does not carry in a follow-up', async () => {
      const { stubs, mgr, log } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });

      // As the real builder, it answers only until the listeners' first await.
      stubs.insideBuildUpdate = true;
      const build = stubs.triggerBuildUpdate([URI_DESCRIPTOR_A, URI_MEMBER_A1], []);
      stubs.insideBuildUpdate = false;
      await build;
      await mgr.memberRelinkSettled();

      expect(mgr.events.map(event => event.affectedDocuments.map(uri => uri.toString()))).toEqual([
         [URI_MEMBER_A1.toString(), URI_MEMBER_A2.toString()],
         [URI_MEMBER_A2.toString()]
      ]);
      expect(stubs.updates).toBe(1);
      expect(log).toEqual(['started Element2.a', 'finished completed=true']);
   });

   it('takes every change made before the follow-up build starts into that one build', async () => {
      const { stubs, mgr, log } = await setup();

      // The second change lands while the lock read that takes the first is queued.
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', referenceName: 'B-renamed' });
      await mgr.lock.write(async () => {
         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B], []);
      });
      await mgr.memberRelinkSettled();

      expect(stubs.updates).toBe(1);
      expect(log).toEqual(['started Element1.a,Element2.a,Element1.a', 'finished completed=true']);
   });

   it('relinks in the follow-up the documents that refer to a member, or that no build has indexed yet', async () => {
      const { stubs, mgr } = await setup();
      const [referring, unindexed, unrelated] = ['referring', 'unindexed', 'unrelated'].map(name => URI.parse(`file:///other/${name}.a`));
      stubs.knownDocuments.push(referring, unindexed, unrelated);
      stubs.references.set(referring.toString(), [URI_MEMBER_A1.toString()]);
      stubs.references.set(unrelated.toString(), [URI_MEMBER_B1.toString()]);

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      stubs.states.set(unindexed.toString(), DocumentState.Linked);
      await mgr.memberRelinkSettled();

      const relinked = stubs.resets.filter(reset => reset.startsWith(`${DocumentState.ComputedScopes}:`));
      expect(relinked).toEqual([referring, unindexed].map(uri => `${DocumentState.ComputedScopes}:${uri.toString()}`));
   });

   it('stops tracking the members a completed follow-up build took, although no Linked listener saw them', async () => {
      const { stubs, mgr, log } = await setup();
      stubs.eagerLinking = false;

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=true']);
   });

   it('reports a follow-up build that fails as not completed, and still settles', async () => {
      const { stubs, mgr, log } = await setup();
      stubs.updateErrors = [new Error('link failed')];

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=false']);
      expect(stubs.logs.some(line => line.level === 'error' && line.message.includes('link failed'))).toBe(true);
   });

   /** Cancel the first follow-up build as it starts, with a write running `action`. */
   function cancelFirstFollowUp(mgr: TestProjectManager, log: string[], action: () => Promise<void> | void): void {
      mgr.onMemberRelinkStarted(() => {
         if (log.length === 1) {
            void mgr.lock.write(action);
         }
      });
   }

   it('queues a follow-up build a write cancelled again, without resetting its members again', async () => {
      const { stubs, mgr, log } = await setup();
      cancelFirstFollowUp(mgr, log, () => undefined);

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual([
         'started Element1.a,Element2.a',
         'finished completed=false',
         'started Element1.a,Element2.a',
         'finished completed=true'
      ]);
      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A1}`, `${DocumentState.Changed}:${URI_MEMBER_A2}`]);
      expect(stubs.updates).toBe(2);
      expect(
         stubs.logs.some(line => line.level === 'error'),
         'a cancellation was logged as a failure'
      ).toBe(false);
   });

   it('queues a follow-up build a write cancelled partway again with only the members it did not relink', async () => {
      const { stubs, mgr, log } = await setup();
      stubs.onBuilt = document => {
         if (log.length === 1 && UriUtils.basename(document.uri) === 'Element1.a') {
            void mgr.lock.write(() => undefined);
         }
      };

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=false', 'started Element2.a', 'finished completed=true']);
      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A1}`, `${DocumentState.Changed}:${URI_MEMBER_A2}`]);
   });

   it('queues a follow-up build again when a write cancelled it in the last listeners of its last member', async () => {
      const { stubs, mgr, log } = await setup();
      stubs.documentBuilder.onDocumentPhase(DocumentState.Linked, document => {
         if (log.length === 1 && UriUtils.basename(document.uri) === 'Element2.a') {
            void mgr.lock.write(() => undefined);
         }
      });

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=false', 'started Element2.a', 'finished completed=true']);
   });

   it('queues a follow-up build a write cancelled before it started again as it was, unannounced', async () => {
      const { stubs, mgr, log } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'A-renamed' });
      let later: Promise<void> | undefined;

      await mgr.lock.write(async () => {
         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
         // Shares the batch of the read that queues the follow-up build, after
         // it, so its write cancels that one.
         void mgr.lock.read(() => {
            later = mgr.lock.write(() => undefined);
         });
      });
      await mgr.memberRelinkSettled();
      await later;

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=true']);
      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A1}`, `${DocumentState.Changed}:${URI_MEMBER_A2}`]);
      expect(stubs.updates).toBe(1);
   });

   it('counts a member a cancelled follow-up build linked as linked, although the cancel skipped its Linked listener', async () => {
      const { stubs, mgr, log } = await setup();
      // Registered before the manager's, which it registers on its first relink.
      stubs.documentBuilder.onDocumentPhase(DocumentState.Linked, document => {
         if (log.length === 1 && UriUtils.basename(document.uri) === 'Element1.a') {
            stubs.states.set(document.uri.toString(), DocumentState.Linked);
            void mgr.lock.write(() => undefined);
         }
      });

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual([
         'started Element1.a,Element2.a',
         'finished completed=false',
         'started Element1.a,Element2.a',
         'finished completed=true'
      ]);
      expect(stubs.resets).toEqual([`${DocumentState.Changed}:${URI_MEMBER_A1}`, `${DocumentState.Changed}:${URI_MEMBER_A2}`]);
   });

   it('announces no second follow-up build when the write that cancelled the first built the members', async () => {
      const { stubs, mgr, log } = await setup();
      cancelFirstFollowUp(mgr, log, () => stubs.documentBuilder.update([], []));

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=false']);
      expect(stubs.states.size, 'a member was left unbuilt').toBe(0);
   });

   it('starts the follow-up build only once a build running outside the lock has ended', async () => {
      const { stubs, mgr, log } = await setup();
      const unlocked = new Deferred<void>();
      stubs.activeBuild = unlocked.promise;

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      // The first read can share a batch with the manager's. The second waits
      // for any write it queued.
      await mgr.lock.read(() => undefined);
      await mgr.lock.read(() => undefined);
      expect(log, 'the follow-up build started while another build ran').toEqual([]);

      stubs.activeBuild = undefined;
      unlocked.resolve();
      await mgr.memberRelinkSettled();
      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=true']);
   });

   it('settles only after a follow-up build queued while it waits', async () => {
      const { stubs, mgr, log } = await setup();
      // The first follow-up build queues a change of B while it runs.
      mgr.onMemberRelinkStarted(() => {
         if (log.length === 1) {
            mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', referenceName: 'B-renamed' });
            void stubs.triggerBuildUpdate([URI_DESCRIPTOR_B], []);
         }
      });

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started Element1.a,Element2.a', 'finished completed=true', 'started Element1.a', 'finished completed=true']);
   });

   it('calls every listener and finishes the follow-up build when a listener throws', async () => {
      const { stubs, mgr, log } = await setup();
      const throwing = (): void => {
         throw new Error('listener failed');
      };
      mgr.onMemberRelinkStarted(throwing);
      mgr.onMemberRelinkFinished(throwing);
      mgr.onMemberRelinkStarted(() => log.push('later started listener'));
      mgr.onMemberRelinkFinished(() => log.push('later finished listener'));

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();

      expect(stubs.updates).toBe(1);
      expect(log).toEqual([
         'started Element1.a,Element2.a',
         'later started listener',
         'finished completed=true',
         'later finished listener'
      ]);
      expect(stubs.logs.filter(line => line.level === 'error' && line.message.includes('listener failed'))).toHaveLength(2);
   });

   it('logs a listener that rejects', async () => {
      const { stubs, mgr } = await setup();
      const rejecting = async (): Promise<void> => {
         throw new Error('listener failed');
      };
      mgr.onMemberRelinkStarted(rejecting);
      mgr.onMemberRelinkFinished(rejecting);

      await changeInWrite(stubs, mgr, URI_DESCRIPTOR_A, 'A@1', 'A-renamed');
      await mgr.memberRelinkSettled();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(stubs.logs.filter(line => line.level === 'error').map(line => line.message)).toEqual([
         expect.stringContaining('A member relink listener failed: Error: listener failed'),
         expect.stringContaining('A member relink listener failed: Error: listener failed')
      ]);
   });
});

// ============================================================
// Direct-only visibility
// ============================================================

describe('AbstractProjectManager with direct visibility', () => {
   const URI_DESCRIPTOR_C = URI.parse('file:///workspace/projC/project.a');

   // C requires B, B requires A.
   async function setup(options: ProjectManagerOptions): Promise<TestProjectManager> {
      const mgr = new TestProjectManager(makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_DESCRIPTOR_C]), options);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.descriptors.set(URI_DESCRIPTOR_C.toString(), { id: 'C@1', dependencies: ['B@1', 'B@1', 'missing'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_DESCRIPTOR_C];
      await mgr.discoverProjects([]);
      return mgr;
   }

   it('shows a project only the registered projects it names', async () => {
      const mgr = await setup({ visibility: 'direct' });
      expect(mgr.getVisibleProjects('C@1')).toEqual(['C@1', 'B@1']);
      expect(mgr.isVisible('C@1', 'A@1')).toBe(false);
   });

   it('still rebuilds every transitive dependent of a changed project', async () => {
      const mgr = await setup({ visibility: 'direct' });
      expect([...mgr.affectedProjects(['A@1'])].sort()).toEqual(['A@1', 'B@1', 'C@1']);
   });

   it('keeps the transitive closure by default', async () => {
      const mgr = await setup({});
      expect(mgr.getVisibleProjects('C@1')).toEqual(['C@1', 'B@1', 'A@1']);
      expect([...mgr.affectedProjects(['A@1'])].sort()).toEqual(['A@1', 'B@1', 'C@1']);
   });
});

describe('AbstractProjectManager with a hook that throws', () => {
   type Hook =
      | 'logProjectChange'
      | 'isProjectDescriptor'
      | 'requiresMemberRebuild'
      | 'getAffectedProjects'
      | 'collectAffectedDocuments'
      | 'shouldDeferMemberRelink'
      | 'lastPhaseOf'
      | 'parseProjectDescriptor'
      | 'computeProject'
      | 'registerProjectBeforeSuper'
      | 'registerProjectAfterSuper';
   const URI_DESCRIPTOR_C = URI.parse('file:///workspace/projC/project.a');

   class FailingProjectManager extends TestProjectManager {
      failing: Hook | undefined;
      /** Throws from conceptName too, which the failure messages read. */
      conceptNameFails = false;
      /** The descriptor whose load throws, synchronously as an override may. */
      failingLoad: URI | undefined;
      /** The descriptor whose load throws once `super` loaded it. */
      failingAfterLoad: URI | undefined;
      /** Asked for its project as a descriptor parses, as a parser may. */
      askedOnParse: URI | undefined;
      /** Throws from invalidateMembershipCache once set. */
      invalidationFails = false;

      fail(hook: Hook): void {
         if (this.failing === hook) {
            throw new Error(`${hook} failed`);
         }
      }

      override isProjectDescriptor(uri: URI | string): boolean {
         this.fail('isProjectDescriptor');
         return super.isProjectDescriptor(uri);
      }

      protected override logProjectChange(action: 'Add/Update' | 'Remove', id: string, uri: URI): void {
         this.fail('logProjectChange');
         super.logProjectChange(action, id, uri);
      }

      protected override requiresMemberRebuild(previous: Project, updated: Project): boolean {
         this.fail('requiresMemberRebuild');
         return super.requiresMemberRebuild(previous, updated);
      }

      protected override getAffectedProjects(directlyChanged: readonly string[]): readonly string[] {
         this.fail('getAffectedProjects');
         return super.getAffectedProjects(directlyChanged);
      }

      protected override collectAffectedDocuments(affectedProjectIds: ReadonlySet<string>, excludedUris: ReadonlySet<string>): URI[] {
         this.fail('collectAffectedDocuments');
         return super.collectAffectedDocuments(affectedProjectIds, excludedUris);
      }

      protected override shouldDeferMemberRelink(): boolean {
         this.fail('shouldDeferMemberRelink');
         return super.shouldDeferMemberRelink();
      }

      protected override lastPhaseOf(document: LangiumDocument): DocumentState {
         this.fail('lastPhaseOf');
         return super.lastPhaseOf(document);
      }

      protected override async parseProjectDescriptor(uri: URI): Promise<Project | undefined> {
         if (this.askedOnParse) {
            this.getProject(this.askedOnParse);
         }
         this.fail('parseProjectDescriptor');
         return super.parseProjectDescriptor(uri);
      }

      protected override loadDescriptor(uri: URI): Promise<Project | undefined> {
         if (uri.toString() === this.failingLoad?.toString()) {
            throw new Error('loadDescriptor failed');
         }
         if (uri.toString() === this.failingAfterLoad?.toString()) {
            return super.loadDescriptor(uri).then(() => Promise.reject(new Error('loadDescriptor failed after super')));
         }
         return super.loadDescriptor(uri);
      }

      protected override registerProject(uri: URI, project: Project): void {
         this.fail('registerProjectBeforeSuper');
         super.registerProject(uri, project);
         this.fail('registerProjectAfterSuper');
      }

      protected override computeProject(target: URI): Project | undefined {
         this.fail('computeProject');
         return super.computeProject(target);
      }

      protected override invalidateMembershipCache(): void {
         if (this.invalidationFails) {
            throw new Error('invalidateMembershipCache failed');
         }
         super.invalidateMembershipCache();
      }

      protected override conceptName(): string {
         if (this.conceptNameFails) {
            throw new Error('conceptName failed');
         }
         return super.conceptName();
      }
   }

   async function setup(options: ProjectManagerOptions = {}): Promise<{ stubs: Stubs; mgr: FailingProjectManager }> {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1]);
      const mgr = new FailingProjectManager(stubs, options);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'] });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      mgr.events.length = 0;
      return { stubs, mgr };
   }

   afterEach(() => Logger.setLevel('info'));

   const errors = (stubs: Stubs): string[] => stubs.logs.filter(line => line.level === 'error').map(line => line.message);
   /** A hook's later throws in an update log at debug. */
   const failures = (stubs: Stubs): string[] =>
      stubs.logs.filter(line => line.level === 'error' || line.level === 'debug').map(line => `${line.level} ${line.message}`);

   it('reloads a registered descriptor whose predicate throws', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2' });
      mgr.failing = 'isProjectDescriptor';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events.map(event => event.updated)).toEqual([['A@1']]);
      expect(mgr.getProjectById('A@1')?.version).toBe('2');
      expect(errors(stubs)).toEqual([expect.stringContaining('isProjectDescriptor failed')]);
   });

   it('takes no new descriptor whose predicate throws', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_C.toString(), { id: 'C@1' });
      mgr.failing = 'isProjectDescriptor';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_C], []);

      expect(mgr.events).toEqual([]);
      expect(mgr.getProjectById('C@1')).toBeUndefined();
      expect(errors(stubs)).toEqual([expect.stringContaining('isProjectDescriptor failed')]);
   });

   it('rebuilds the members and dependents of a project whose rebuild check throws', async () => {
      const { stubs, mgr } = await setup();
      // A version-only change rebuilds nothing when the check answers.
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2' });
      mgr.failing = 'requiresMemberRebuild';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events).toEqual([
         { added: [], updated: ['A@1'], removed: [], affectedDocuments: [URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1] }
      ]);
      expect(errors(stubs)).toEqual([expect.stringContaining('requiresMemberRebuild failed')]);
   });

   it('logs a hook that throws for some documents at error once per update, and the rest at debug', async () => {
      Logger.setLevel('debug');
      class PartlyFailingProjectManager extends FailingProjectManager {
         override isProjectDescriptor(uri: URI | string): boolean {
            if (uri.toString().includes('/Element')) {
               throw new Error('isProjectDescriptor failed');
            }
            return super.isProjectDescriptor(uri);
         }
      }
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1]);
      const mgr = new PartlyFailingProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);

      // The check answers for the descriptor between the two members it throws for.
      await stubs.triggerBuildUpdate([URI_MEMBER_A1, URI_DESCRIPTOR_A, URI_MEMBER_B1], []);
      await stubs.triggerBuildUpdate([URI_MEMBER_A1, URI_DESCRIPTOR_A, URI_MEMBER_B1], []);

      expect(
         failures(stubs)
            .filter(line => line.includes('isProjectDescriptor failed'))
            .map(line => line.split(' ')[0])
      ).toEqual(['error', 'debug', 'error', 'debug']);
   });

   it('removes the project of a descriptor whose load throws, and still loads the next one', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'], version: '2' });
      mgr.failingLoad = URI_DESCRIPTOR_A;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B], []);

      expect(mgr.events.map(event => [event.updated, event.removed.map(entry => entry.id)])).toEqual([[['B@1'], ['A@1']]]);
      expect(mgr.getProjectById('B@1')?.version).toBe('2');
      expect(errors(stubs)).toEqual([expect.stringContaining('loadDescriptor failed')]);
   });

   it('registers no project for a new descriptor whose load throws after super', async () => {
      const { stubs, mgr } = await setup();
      stubs.knownDocuments.push(URI_DESCRIPTOR_C);
      mgr.descriptors.set(URI_DESCRIPTOR_C.toString(), { id: 'C@1' });
      mgr.failingAfterLoad = URI_DESCRIPTOR_C;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_C], []);

      expect(mgr.getProjectById('C@1')).toBeUndefined();
      expect(mgr.getProject(URI_DESCRIPTOR_C)).toBeUndefined();
      expect(mgr.events).toEqual([]);
      expect(errors(stubs)).toEqual([expect.stringContaining('loadDescriptor failed after super')]);
   });

   it('removes a project whose reload throws after super', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@2' });
      mgr.failingAfterLoad = URI_DESCRIPTOR_A;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.getProjects().map(project => project.id)).toEqual(['B@1']);
      expect(mgr.events.map(event => event.removed.map(entry => entry.id))).toEqual([['A@1']]);
   });

   it('keeps the project of another descriptor whose id a load reuses and then throws after super', async () => {
      const { stubs, mgr } = await setup();
      stubs.knownDocuments.push(URI_DESCRIPTOR_C);
      mgr.descriptors.set(URI_DESCRIPTOR_C.toString(), { id: 'A@1', referenceName: 'copy' });
      mgr.failingAfterLoad = URI_DESCRIPTOR_C;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_C], []);

      expect(mgr.getProjectById('A@1')?.referenceName).toBe('A@1');
      expect(mgr.getProject(URI_MEMBER_A1)?.id).toBe('A@1');
      expect(mgr.events).toEqual([]);
   });

   it('announces a new descriptor whose membership cache fails to clear', async () => {
      const { stubs, mgr } = await setup();
      stubs.knownDocuments.push(URI_DESCRIPTOR_C);
      mgr.descriptors.set(URI_DESCRIPTOR_C.toString(), { id: 'C@1' });
      mgr.invalidationFails = true;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_C], []);

      expect(mgr.events.map(event => event.added)).toEqual([['C@1']]);
      expect(errors(stubs)).toEqual([expect.stringContaining('invalidateMembershipCache failed')]);
   });

   it('drops the memberships of a removed project when clearing them throws', async () => {
      const { stubs, mgr } = await setup();
      expect(mgr.getProject(URI_MEMBER_B1)?.id).toBe('B@1');
      mgr.invalidationFails = true;

      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_B]);

      expect(mgr.getProject(URI_MEMBER_B1)).toBeUndefined();
   });

   it('drops a membership asked for in discovery before its project registered, when clearing them throws', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_B1]);
      const mgr = new FailingProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      mgr.askedOnParse = URI_MEMBER_B1;
      mgr.invalidationFails = true;

      await mgr.discoverProjects([]);

      expect(mgr.getProject(URI_MEMBER_B1)?.id).toBe('B@1');
   });

   it('gives a later descriptor of the same update no membership of a project the update removed', async () => {
      class RecordingManager extends FailingProjectManager {
         readonly seen: Array<string | undefined> = [];
         protected override async parseProjectDescriptor(uri: URI): Promise<Project | undefined> {
            if (uri.toString() === URI_DESCRIPTOR_B.toString()) {
               this.seen.push(this.getProject(URI_MEMBER_A1)?.id);
            }
            return super.parseProjectDescriptor(uri);
         }
      }
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1]);
      const mgr = new RecordingManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      await mgr.discoverProjects([]);
      expect(mgr.getProject(URI_MEMBER_A1)?.id).toBe('A@1');
      mgr.descriptors.delete(URI_DESCRIPTOR_A.toString());
      mgr.seen.length = 0;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B], []);

      expect(mgr.seen).toEqual([undefined]);
   });

   it('shows a removal log the registry without the removed project, for a deleted, invalid or renamed descriptor', async () => {
      class RemovalRecordingManager extends FailingProjectManager {
         readonly seen: Array<[string, string | undefined, string | undefined]> = [];
         /** Give every document the first registered project, and ask for one on each Add. */
         firstRegistered = false;
         protected override computeProject(target: URI): Project | undefined {
            return this.firstRegistered ? this.projects.values().next().value : super.computeProject(target);
         }
         protected override logProjectChange(action: 'Add/Update' | 'Remove', id: string, uri: URI): void {
            if (action === 'Remove') {
               this.seen.push([id, this.getProjectById(id)?.id, this.getProject(URI_MEMBER_A1)?.id]);
            } else if (this.firstRegistered) {
               this.getProject(URI_MEMBER_A1);
            }
            super.logProjectChange(action, id, uri);
         }
      }
      const removals: Array<(mgr: RemovalRecordingManager, stubs: Stubs) => Promise<void>> = [
         (_mgr, stubs) => stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]),
         (mgr, stubs) => {
            // The parse memoizes the membership after the update's first clear.
            mgr.askedOnParse = URI_MEMBER_A1;
            mgr.descriptors.delete(URI_DESCRIPTOR_A.toString());
            return stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
         },
         (mgr, stubs) => {
            // The Add log memoizes the membership while both projects are registered.
            mgr.firstRegistered = true;
            mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@2' });
            return stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
         }
      ];
      const seen = [];
      for (const remove of removals) {
         const stubs = makeStubs([URI_DESCRIPTOR_A, URI_MEMBER_A1]);
         const mgr = new RemovalRecordingManager(stubs);
         mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
         mgr.discoveryUris = [URI_DESCRIPTOR_A];
         await mgr.discoverProjects([]);
         expect(mgr.getProject(URI_MEMBER_A1)?.id).toBe('A@1');

         await remove(mgr, stubs);
         seen.push(...mgr.seen);
      }

      expect(seen).toEqual([
         ['A@1', undefined, undefined],
         ['A@1', undefined, undefined],
         ['A@1', undefined, 'A@2']
      ]);
   });

   it('drops a membership a descriptor asked for as it failed to parse', async () => {
      const { stubs, mgr } = await setup();
      mgr.askedOnParse = URI_MEMBER_A1;
      mgr.failing = 'parseProjectDescriptor';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.getProjectById('A@1')).toBeUndefined();
      expect(mgr.getProject(URI_MEMBER_A1)).toBeUndefined();
   });

   it('announces a project whose registration throws after super, in an update and in discovery', async () => {
      const { stubs, mgr } = await setup();
      stubs.knownDocuments.push(URI_DESCRIPTOR_C);
      mgr.descriptors.set(URI_DESCRIPTOR_C.toString(), { id: 'C@1' });
      mgr.failing = 'registerProjectAfterSuper';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_C], []);

      expect(mgr.events.map(event => event.added)).toEqual([['C@1']]);
      const discovering = new FailingProjectManager(makeStubs([URI_DESCRIPTOR_A]));
      discovering.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      discovering.discoveryUris = [URI_DESCRIPTOR_A];
      discovering.failing = 'registerProjectAfterSuper';
      await discovering.discoverProjects([]);
      expect(discovering.events.map(event => event.added)).toEqual([['A@1']]);
   });

   it('keeps a project an override registers as a copy or after an await, in an update and in discovery', async () => {
      class CopyingManager extends FailingProjectManager {
         protected override registerProject(uri: URI, project: Project): void {
            super.registerProject(uri, { ...project });
         }
      }
      class AwaitingManager extends FailingProjectManager {
         protected override async registerProject(uri: URI, project: Project): Promise<void> {
            await Promise.resolve();
            super.registerProject(uri, project);
         }
      }
      for (const Manager of [CopyingManager, AwaitingManager]) {
         const stubs = makeStubs([URI_DESCRIPTOR_A]);
         const mgr = new Manager(stubs);
         mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
         mgr.discoveryUris = [URI_DESCRIPTOR_A];
         await mgr.discoverProjects([]);
         mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2' });

         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

         expect(mgr.events.map(event => [event.added, event.updated, event.removed.map(entry => entry.id)])).toEqual([
            [['A@1'], [], []],
            [[], ['A@1'], []]
         ]);
         expect(mgr.getProjectById('A@1')).toBeDefined();
      }
   });

   it('keeps a project whose parser returns the same instance on reload', async () => {
      class CachingManager extends FailingProjectManager {
         readonly parsed = new Map<string, Project | undefined>();
         protected override async parseProjectDescriptor(uri: URI): Promise<Project | undefined> {
            const key = uri.toString();
            if (!this.parsed.has(key)) {
               this.parsed.set(key, await super.parseProjectDescriptor(uri));
            }
            return this.parsed.get(key);
         }
      }
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new CachingManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events.map(event => [event.added, event.updated, event.removed.map(entry => entry.id)])).toEqual([
         [['A@1'], [], []],
         [[], ['A@1'], []]
      ]);
      expect(mgr.getProjectById('A@1')).toBeDefined();
   });

   it('keeps a project an override registers as the same cached copy on reload', async () => {
      class CachedCopyManager extends FailingProjectManager {
         cached: Project | undefined;
         protected override registerProject(uri: URI, project: Project): void {
            this.cached ??= { ...project };
            super.registerProject(uri, this.cached);
         }
      }
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new CachedCopyManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];
      await mgr.discoverProjects([]);

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events.map(event => [event.added, event.updated, event.removed.map(entry => entry.id)])).toEqual([
         [['A@1'], [], []],
         [[], ['A@1'], []]
      ]);
      expect(mgr.getProjectById('A@1')).toBeDefined();
   });

   it('removes a project whose reload fails to register before super', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2' });
      mgr.failing = 'registerProjectBeforeSuper';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.getProjectById('A@1')).toBeUndefined();
      expect(mgr.events.map(event => event.removed.map(entry => entry.id))).toEqual([['A@1']]);
   });

   it('lets a membership that throws reach the caller, and asks again next time', async () => {
      const { mgr } = await setup();
      mgr.failing = 'computeProject';
      expect(() => mgr.getProject(URI_MEMBER_A1)).toThrow('computeProject failed');
      mgr.failing = undefined;

      expect(mgr.getProject(URI_MEMBER_A1)?.id).toBe('A@1');
   });

   it('relinks a document whose membership throws, and still announces the change', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });
      mgr.failing = 'computeProject';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events.map(event => event.updated)).toEqual([['A@1']]);
      expect(mgr.events[0].affectedDocuments.map(uri => uri.toString())).toContain(URI_MEMBER_A1.toString());
      expect(errors(stubs)).toEqual([expect.stringContaining('computeProject failed')]);
   });

   it('resets every document a fallback names in an explicit build, and builds the ones it does not carry in a follow-up', async () => {
      const cases: Array<{ hook: Hook; built: URI[]; followUp: URI[] }> = [
         {
            hook: 'collectAffectedDocuments',
            built: [URI_DESCRIPTOR_A, URI_MEMBER_A1],
            followUp: [URI_DESCRIPTOR_B, URI_MEMBER_B1]
         },
         {
            hook: 'getAffectedProjects',
            built: [URI_DESCRIPTOR_A, URI_MEMBER_A1],
            followUp: [URI_DESCRIPTOR_B, URI_MEMBER_B1]
         },
         {
            // B depends on A, so it relinks too.
            hook: 'requiresMemberRebuild',
            built: [URI_DESCRIPTOR_A],
            followUp: [URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1]
         }
      ];
      for (const { hook, built, followUp } of cases) {
         const { stubs, mgr } = await setup();
         // Unchanged, so only the fallback relinks anything.
         mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
         mgr.failing = hook;
         stubs.insideBuildUpdate = true;

         await stubs.triggerBuildUpdate(built, []);
         stubs.insideBuildUpdate = false;
         await mgr.memberRelinkSettled();

         expect(
            mgr.events.map(event => event.affectedDocuments.map(uri => uri.toString()).sort()),
            hook
         ).toEqual([[URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1], followUp].map(uris => uris.map(uri => uri.toString()).sort()));
         expect(stubs.updates, hook).toBe(1);
      }
   });

   it('logs an async change log that rejects', async () => {
      class RejectingLogManager extends FailingProjectManager {
         protected override async logProjectChange(): Promise<void> {
            throw new Error('logProjectChange rejected');
         }
      }
      const stubs = makeStubs([URI_DESCRIPTOR_A]);
      const mgr = new RejectingLogManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A];

      await mgr.discoverProjects([]);
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(mgr.events.map(event => event.added)).toEqual([['A@1']]);
      expect(errors(stubs)).toEqual([expect.stringContaining('logProjectChange rejected')]);
   });

   it('skips a descriptor whose load throws after super in discovery', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const mgr = new FailingProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      mgr.failingAfterLoad = URI_DESCRIPTOR_A;

      await mgr.discoverProjects([]);

      expect(mgr.getProjects().map(project => project.id)).toEqual(['B@1']);
      expect(mgr.events.map(event => event.added)).toEqual([['B@1']]);
   });

   it('skips a descriptor whose load throws in discovery and announces the rest', async () => {
      const stubs = makeStubs([URI_DESCRIPTOR_A, URI_DESCRIPTOR_B]);
      const mgr = new FailingProjectManager(stubs);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1' });
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1' });
      mgr.discoveryUris = [URI_DESCRIPTOR_A, URI_DESCRIPTOR_B];
      mgr.failingLoad = URI_DESCRIPTOR_A;

      await mgr.discoverProjects([]);

      expect(mgr.events.map(event => event.added)).toEqual([['B@1']]);
      expect(errors(stubs)).toEqual([expect.stringContaining('loadDescriptor failed')]);
   });

   it('announces the change when a hook throws and so does the concept name its failure message reads', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2' });
      mgr.failing = 'requiresMemberRebuild';
      mgr.conceptNameFails = true;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events).toEqual([
         { added: [], updated: ['A@1'], removed: [], affectedDocuments: [URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1] }
      ]);
      expect(errors(stubs)).toEqual([
         expect.stringMatching(/^Failed to log the Add\/Update of "A@1" .*: Error: conceptName failed/),
         expect.stringMatching(/^Failed to describe the failure of requiresMemberRebuild, .*: Error: conceptName failed/),
         expect.stringMatching(/^requiresMemberRebuild failed, .*: Error: requiresMemberRebuild failed/)
      ]);
   });

   it('logs a descriptor that fails to parse when the concept name throws too', async () => {
      const { stubs, mgr } = await setup();
      mgr.failing = 'parseProjectDescriptor';
      mgr.conceptNameFails = true;

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(errors(stubs)).toEqual([
         expect.stringMatching(/^Failed to find the concept name, so it is "project", .*: Error: conceptName failed/),
         expect.stringContaining(
            `Failed to parse project descriptor at ${URI_DESCRIPTOR_A.toString()}: Error: parseProjectDescriptor failed`
         ),
         expect.stringMatching(/^Failed to log the Remove of "A@1" .*: Error: conceptName failed/)
      ]);
   });

   it('logs a failed follow-up relink when the concept name throws too', async () => {
      const { stubs, mgr } = await setup({ deferMemberRelink: true });
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });
      stubs.updateErrors = [new Error('link failed')];
      mgr.onMemberRelinkStarted(() => {
         mgr.conceptNameFails = true;
      });

      await mgr.lock.write(() => stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []));
      await mgr.memberRelinkSettled();

      expect(errors(stubs)).toEqual([
         expect.stringMatching(/^Failed to find the concept name, so it is "project", .*: Error: conceptName failed/),
         expect.stringContaining('Relinking project members failed: Error: link failed')
      ]);
   });

   it('rebuilds every project when finding the dependents of a changed one throws', async () => {
      const { stubs, mgr } = await setup();
      // A does not depend on B, so only the fallback rebuilds it.
      mgr.descriptors.set(URI_DESCRIPTOR_B.toString(), { id: 'B@1', dependencies: ['A@1'], referenceName: 'renamed' });
      mgr.failing = 'getAffectedProjects';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_B], []);

      expect(mgr.events).toEqual([
         { added: [], updated: ['B@1'], removed: [], affectedDocuments: [URI_DESCRIPTOR_A, URI_MEMBER_A1, URI_MEMBER_B1] }
      ]);
      expect(errors(stubs)).toEqual([expect.stringContaining('getAffectedProjects failed')]);
   });

   it('relinks every document an update carries but the changed descriptor when collecting them throws', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });
      // In no project, so only a fallback that relinks every document takes it.
      stubs.knownDocuments.push(URI_OUTSIDE);
      mgr.failing = 'collectAffectedDocuments';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events).toEqual([
         { added: [], updated: ['A@1'], removed: [], affectedDocuments: [URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1, URI_OUTSIDE] }
      ]);
      expect(errors(stubs)).toEqual([expect.stringContaining('collectAffectedDocuments failed')]);
   });

   it('relinks the members in the build of the change when the defer check throws', async () => {
      const { stubs, mgr } = await setup({ deferMemberRelink: true });
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });
      mgr.failing = 'shouldDeferMemberRelink';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
      await mgr.memberRelinkSettled();

      expect(mgr.events).toEqual([
         { added: [], updated: ['A@1'], removed: [], affectedDocuments: [URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1] }
      ]);
      expect(stubs.updates, 'no follow-up build was queued').toBe(0);
      expect(errors(stubs)).toEqual([expect.stringContaining('shouldDeferMemberRelink failed')]);
   });

   it('lets the build of the change carry a member whose last phase throws, as one validated', async () => {
      const { stubs, mgr } = await setup({ deferMemberRelink: true });
      Logger.setLevel('debug');
      // Without validation its last phase is `IndexedReferences`, so it is deferred when that is known.
      stubs.validates = false;
      stubs.states.set(URI_MEMBER_B1.toString(), DocumentState.IndexedReferences);
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });
      mgr.failing = 'lastPhaseOf';

      // In a write, as the build of a change runs, so the follow-up waits until the hook answers again.
      await mgr.lock.write(async () => {
         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
         mgr.failing = undefined;
      });
      await mgr.memberRelinkSettled();

      expect(mgr.events[0]).toEqual({ added: [], updated: ['A@1'], removed: [], affectedDocuments: [URI_MEMBER_B1] });
      expect(failures(stubs).filter(line => line.includes('lastPhaseOf failed'))).toEqual([
         expect.stringMatching(/^error .*next throws here are logged at debug: Error: lastPhaseOf failed/),
         expect.stringMatching(/^debug .*: Error: lastPhaseOf failed/),
         expect.stringMatching(/^debug .*: Error: lastPhaseOf failed/)
      ]);
   });

   it('keeps a linked member queued when its last phase throws as it is delivered', async () => {
      const { stubs, mgr } = await setup({ deferMemberRelink: true });
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });

      await mgr.lock.write(async () => {
         await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);
         // Linked since it was queued, so a delivery at its last phase would take it as relinked.
         stubs.linkOnly(URI_MEMBER_A1);
         mgr.failing = 'lastPhaseOf';
         expect(() => stubs.validateOnly(URI_MEMBER_A1)).not.toThrow();
         mgr.failing = undefined;
         expect(mgr.trackedMembers.unrelinked).toContain(URI_MEMBER_A1.toString());
      });
      await mgr.memberRelinkSettled();

      expect(errors(stubs)).toEqual([expect.stringContaining('lastPhaseOf failed')]);
   });

   it('removes the project of a deleted registered descriptor whose predicate throws', async () => {
      const { stubs, mgr } = await setup();
      mgr.failing = 'isProjectDescriptor';

      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]);

      expect(mgr.events.map(event => event.removed.map(entry => entry.id))).toEqual([['A@1']]);
      expect(mgr.getProjectById('A@1')).toBeUndefined();
      expect(errors(stubs)).toEqual([expect.stringContaining('isProjectDescriptor failed')]);
   });

   it('keeps and announces an updated project whose change log throws', async () => {
      const { stubs, mgr } = await setup();
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', version: '2' });
      mgr.failing = 'logProjectChange';

      await stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []);

      expect(mgr.events.map(event => [event.updated, event.removed.map(entry => entry.id)])).toEqual([[['A@1'], []]]);
      expect(mgr.getProjectById('A@1')?.version).toBe('2');
      expect(errors(stubs)).toEqual([expect.stringContaining('logProjectChange failed')]);
   });

   it('announces a removed project whose change log throws', async () => {
      const { stubs, mgr } = await setup();
      mgr.failing = 'logProjectChange';

      await stubs.triggerBuildUpdate([], [URI_DESCRIPTOR_A]);

      expect(mgr.events.map(event => event.removed.map(entry => entry.id))).toEqual([['A@1']]);
      expect(errors(stubs)).toEqual([expect.stringContaining('logProjectChange failed')]);
   });

   it('resets and relinks a requeued member whose last phase throws in the follow-up build', async () => {
      const { stubs, mgr } = await setup({ deferMemberRelink: true });
      Logger.setLevel('debug');
      // The workspace manager's cascade, which also resets the members a follow-up build emits.
      mgr.onProjectsChanged(event =>
         event.affectedDocuments.forEach(uri => stubs.documentBuilder.resetToState(fakeDocument(uri), DocumentState.Changed))
      );
      const log: string[] = [];
      let eventsBeforeRetry = 0;
      mgr.onMemberRelinkStarted(() => {
         log.push('started');
         if (log.length === 1) {
            // A write cancels the first follow-up, which queues its members again without a reset.
            void mgr.lock.write(() => undefined);
         } else {
            eventsBeforeRetry = mgr.events.length;
            mgr.failing = 'lastPhaseOf';
         }
      });
      mgr.onMemberRelinkFinished(({ completed }) => {
         log.push(`finished completed=${completed}`);
         mgr.failing = undefined;
      });
      mgr.descriptors.set(URI_DESCRIPTOR_A.toString(), { id: 'A@1', referenceName: 'renamed' });

      await mgr.lock.write(() => stubs.triggerBuildUpdate([URI_DESCRIPTOR_A], []));
      await mgr.memberRelinkSettled();

      expect(log).toEqual(['started', 'finished completed=false', 'started', 'finished completed=true']);
      const members = [URI_DESCRIPTOR_B, URI_MEMBER_A1, URI_MEMBER_B1];
      expect(
         mgr.events.slice(eventsBeforeRetry).map(event => event.affectedDocuments),
         'the second follow-up resets the members'
      ).toEqual([members]);
      // The stub build delivers the phases too, which logs the delivery fallback.
      expect(failures(stubs).filter(message => message.includes('so it is reset'))).toEqual(
         members.map(uri => expect.stringContaining(`Failed to find the last phase of ${uri.toString()}, so it is reset`))
      );
      // The relink's own update, which its listeners hear too, starts no new run of the log.
      expect(
         errors(stubs).filter(message => message.includes('lastPhaseOf failed')),
         'one error line for the relink'
      ).toHaveLength(1);
   });

   it('skips a file whose predicate throws in the discovery walk and finds the rest', async () => {
      const root = 'file:///ws';
      class FailingWalk extends WalkingProjectManager {
         override isProjectDescriptor(uri: URI | string): boolean {
            if (uri.toString() === `${root}/sub/project.a`) {
               throw new Error('isProjectDescriptor failed');
            }
            return super.isProjectDescriptor(uri);
         }
      }
      const stubs = makeFsStubs({ [root]: [{ name: 'project.a' }, { name: 'sub', dir: true }], [`${root}/sub`]: [{ name: 'project.a' }] });
      const mgr = new FailingWalk(stubs);

      await mgr.discoverProjects([{ uri: root, name: 'ws' }]);
      await mgr.ready;

      expect(mgr.getProjects().map(project => project.id)).toEqual([`${root}/project.a`]);
      expect(errors(stubs)).toEqual([expect.stringContaining('isProjectDescriptor failed')]);
   });

   it('skips a directory whose entry check throws in the discovery walk and finds the rest', async () => {
      const root = 'file:///ws';
      class FailingWalk extends WalkingProjectManager {
         protected override shouldEnterDirectory(uri: URI, name: string): boolean {
            if (name === 'broken') {
               throw new Error('shouldEnterDirectory failed');
            }
            return super.shouldEnterDirectory(uri, name);
         }
      }
      const stubs = makeFsStubs({
         [root]: [
            { name: 'broken', dir: true },
            { name: 'sub', dir: true }
         ],
         [`${root}/broken`]: [{ name: 'project.a' }],
         [`${root}/sub`]: [{ name: 'project.a' }]
      });
      const mgr = new FailingWalk(stubs);

      await mgr.discoverProjects([{ uri: root, name: 'ws' }]);
      await mgr.ready;

      expect(mgr.getProjects().map(project => project.id)).toEqual([`${root}/sub/project.a`]);
      expect(errors(stubs)).toEqual([expect.stringContaining('shouldEnterDirectory failed')]);
   });

   it('settles ready when finding the descriptors throws, and rejects discovery', async () => {
      class FailingDiscovery extends WalkingProjectManager {
         protected override async findDescriptorUris(): Promise<URI[]> {
            throw new Error('findDescriptorUris failed');
         }
      }
      const mgr = new FailingDiscovery(makeFsStubs({}));

      await expect(mgr.discoverProjects([])).rejects.toThrow('findDescriptorUris failed');
      await expect(mgr.ready).resolves.toBeUndefined();
   });
});
