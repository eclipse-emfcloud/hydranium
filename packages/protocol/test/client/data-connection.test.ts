/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

/**
 * Several participants over one data connection, each a client session the
 * server registered.
 *
 * The assertions read what the SERVER received, and in what order: the server
 * keys its opens and watches per `(uri, clientId)`, and the session model rests
 * on the registration arriving before the session's first call and on a close
 * arriving after the calls it must not overtake. Only the wire shows either.
 *
 * Closes fired without being awaited are polled for, never timed. `tick` stays
 * right for the assertions that are an ABSENCE, which no amount of polling can
 * establish.
 */

import { describe, expect, it, vi } from 'vitest';
import { type Disposable, ResponseError, type MessageConnection } from 'vscode-jsonrpc';
import { type Clock, SystemClock } from '../../src/clock';
import { FRAMEWORK_CLIENT_IDS, UNKNOWN_CLIENT_ID } from '../../src/client-ids';
import {
   DATA_CONNECTION_SESSION_RESTORE_FAILED,
   DATA_CONNECTION_WATCH_RESTORE_FAILED,
   DataConnection,
   DataConnectionWithEvents
} from '../../src/client/data-connection';
import { DataEvents } from '../../src/client/data-events';
import { DATA_SERVER_NOT_READY, type RpcConnectionGeneration } from '../../src/client/rpc-connection';
import {
   DATA_SESSION_ANSWER_WITHOUT_MODEL,
   DATA_SESSION_RESTORE_FAILED,
   DATA_SESSION_UNSAVED_LOST,
   DataSession,
   type DataSessionFactory,
   type DataSessionHost,
   type DataSessionOpening,
   type DataSessionOpenOptions,
   type DataSessionRegisterEvent
} from '../../src/client/data-session';
import {
   DATA_SERVER_WIRE_PREFIX,
   type DataClientProtocol,
   type DataServerProtocol,
   type TransferDocumentDeletedEvent,
   type TransferDocumentDirtyChangedEvent
} from '../../src/data';
import {
   ConflictError,
   DocumentNotOpenError,
   DuplicateClientIdError,
   isDuplicateClientIdError,
   isReservedClientIdError,
   isSessionClosedError
} from '../../src/errors';
import { asModelVersion } from '../../src/model-service/base-version';
import { type LogLevel, Logger } from '../../src/logger';
import { NoopLogger } from '../../src/noop-logger';
import { bindRpcMethods } from '../../src/rpc/bind-rpc-methods';
import { makeFakeClock, tick, waitFor } from '../../src/testing';
import { type FakeDataPort, makeFakeDataPort } from '../../src/testing/data-doubles';
import { makeDuplexConnectionPair } from '../../src/testing/node';
import type { TransferElement } from '../../src/transfer-element';

interface ProbeElement extends TransferElement {
   $type: 'TypeOne';
}

type Method =
   | 'createSession'
   | 'closeSession'
   | 'open'
   | 'create'
   | 'watch'
   | 'unwatch'
   | 'close'
   | 'update'
   | 'updates'
   | 'save'
   | 'persist'
   | 'delete';

interface ServerCall {
   readonly method: Method;
   readonly clientId: string;
   readonly uri?: string;
   readonly baseVersion?: unknown;
   readonly model?: unknown;
   /** For `open`: the open's options. */
   readonly options?: unknown;
   /** For `updates`: each update's `uri` and `baseVersion`. */
   readonly updates?: readonly { readonly uri: string; readonly baseVersion: unknown }[];
}

const URI_A = 'file:///a.x';
const URI_B = 'file:///b.x';
const URI_C = 'file:///c.x';
const MODEL = { $type: 'TypeOne' } as const;

/** The epoch of the first server a harness connects to. */
const EPOCH = 'epoch-1';
/** The epoch of the server a harness's second connection reaches, restarted unless the server is the same. */
const RESTARTED_EPOCH = 'epoch-2';

/**
 * A document as the server answers with it: a text block whenever it knows the
 * text or its dirty state, and a model parsed from the text at `modelVersion`.
 */
function document(uri: string, version = 1, dirty?: boolean, textHash?: string, modelVersion = version, epoch = EPOCH): unknown {
   return {
      uri,
      epoch,
      model: { root: { $type: 'TypeOne' }, diagnostics: [], version: modelVersion, hash: 'model' },
      ...(dirty !== undefined || textHash !== undefined ? { text: { version, hash: textHash ?? '', dirty: dirty ?? false } } : {})
   };
}

/** A promise a test releases by hand, for holding a server handler open. */
interface Gate {
   readonly promise: Promise<void>;
   release(): void;
}

function gate(): Gate {
   let release!: () => void;
   const promise = new Promise<void>(resolve => {
      release = resolve;
   });
   return { promise, release };
}

/** Knobs a lifecycle test needs and a plain echo cannot give it. Read per call, so a test can flip them. */
interface ServerBehaviour {
   /** Held before the readiness gate answers. */
   readyGate?: Promise<void>;
   /** Runs as a readiness request arrives, before it answers. */
   beforeReady?: () => void;
   /** Held before an open answers. */
   openGate?: Promise<void>;
   /** Runs as an open takes effect, once its gate let it on and it did not fail. */
   onOpened?: (uri: string) => void;
   /** Answer an open or create with `watch` as a server that ignores it: no watch and no `sequence`. */
   ignoresWatch?: boolean;
   /**
    * The version every answer for a URI carries. Absent, each connection
    * numbers a URI afresh from 1, as a restarted server does, and each write
    * moves it on by one.
    */
   versions?: Map<string, number>;
   /** Answer every connection in one epoch, as one server does. Absent, each connection is a restarted server with its own. */
   sameServer?: boolean;
   /** Held before the registration answers. */
   createGate?: Promise<void>;
   /** Held before an update answers. */
   updateGate?: Promise<void>;
   /** Held before a set of updates answers. */
   updatesGate?: Promise<void>;
   /** Held before a save answers. */
   saveGate?: Promise<void>;
   /** Per URI, the version a persist answers it wrote; absent, the version the server holds. */
   persistedVersions?: Map<string, number>;
   persistGate?: Promise<void>;
   /** Held before a delete answers. */
   deleteGate?: Promise<void>;
   /** Refuse every delete with a `ConflictError`. */
   refuseDeletes?: boolean;
   /** Send no deletion for a delete, as a client that does not bind `onDocumentDeleted` hears none. */
   silentDeletes?: boolean;
   /** Refuse every registration as a duplicate id. */
   refuseSessions?: boolean;
   failWatch?: boolean;
   failUnwatch?: boolean;
   /** URIs with no document, which a read answers without a model. */
   gone?: Set<string>;
   /** Runs as a read arrives, before it answers. */
   beforeRead?: (uri: string) => void;
   /** Held before a read answers. */
   readGate?: Promise<void>;
   failReads?: boolean;
   failClose?: boolean;
   /**
    * Per URI, the version of the text the model of an open and a read was
    * parsed from; absent, the text's version.
    */
   modelVersions?: Map<string, number>;
   /** Per URI, the `dirty` an open and a read answer with; absent, they carry none. */
   dirty?: Map<string, boolean>;
   /** Runs as a watch arrives, before it answers. */
   beforeWatch?: (uri: string) => void;
   /** Held before a watch takes its answer. */
   watchGate?: Promise<void>;
   /** Held after a watch has taken its answer, before it is sent. */
   answerGate?: Promise<void>;
   /** The position of the last event sent, which every event and watch answer carries. */
   sent?: { sequence: number };
   /**
    * Per URI, the text the server holds. Set, every answer carries it as its
    * `text.hash`, and a write replaces it with the written model.
    */
   texts?: Map<string, string>;
   /** Refuse every update, with a `ConflictError` or with a plain error. */
   refuseUpdates?: 'conflict' | 'error';
   /** Answer every update with no model, as no data server does. */
   answerWithoutModel?: boolean;
   /** URIs whose open fails. */
   failOpens?: Set<string>;
   /** URIs another client writes between a create and its answer, which then holds a version past the one the create made. */
   writtenBeforeCreateAnswers?: Set<string>;
   /** A create and a watch answer without text, as a server that holds none does. */
   answersWithoutText?: boolean;
   /**
    * The URI an answer names for the URI a call named, as a server keys its
    * documents; absent, the one the call named.
    */
   canonical?: (uri: string) => string;
}

function textOf(model: unknown): string {
   return typeof model === 'string' ? model : JSON.stringify(model);
}

/**
 * Bind a server that records every call, on one connection generation. The
 * `calls` array is shared across generations; the versions it answers with
 * are not, see {@link ServerBehaviour.versions}. It answers in `epoch`, and
 * refuses a write gated on a version of another, as a data server does.
 */
function recordingServer(connection: MessageConnection, calls: ServerCall[], behaviour: ServerBehaviour, epoch: string): void {
   const record = (
      method: Method,
      args: {
         clientId: string;
         uri?: string;
         baseVersion?: unknown;
         model?: unknown;
         options?: unknown;
         updates?: { uri: string; baseVersion: unknown }[];
      }
   ): void => {
      const call: ServerCall = { method, clientId: args.clientId };
      calls.push({
         ...call,
         ...(args.uri !== undefined ? { uri: args.uri } : {}),
         ...(args.baseVersion !== undefined ? { baseVersion: args.baseVersion } : {}),
         ...(args.model !== undefined ? { model: args.model } : {}),
         ...(args.options !== undefined ? { options: args.options } : {}),
         ...(args.updates !== undefined
            ? { updates: args.updates.map(update => ({ uri: update.uri, baseVersion: update.baseVersion })) }
            : {})
      });
   };
   const answered = (uri: string): string => behaviour.canonical?.(uri) ?? uri;
   const stamped = (uri: string, version?: number, dirty?: boolean, textHash?: string, modelVersion?: number): unknown =>
      document(uri, version, dirty, textHash, modelVersion ?? version, epoch);
   const numbered = new Map<string, number>();
   const versionOf = (uri: string): number => behaviour.versions?.get(uri) ?? numbered.get(uri) ?? 1;
   const moveOn = (uri: string): number => {
      numbered.set(uri, (numbered.get(uri) ?? 1) + 1);
      return versionOf(uri);
   };
   const assertEpoch = (uri: string, gate: { baseVersion: unknown; baseEpoch?: unknown }): void => {
      if (typeof gate.baseVersion === 'number' && gate.baseEpoch !== epoch) {
         throw new ConflictError(uri, asModelVersion(gate.baseVersion), versionOf(uri));
      }
   };
   const written = (uri: string, model: unknown): string | undefined => {
      behaviour.dirty?.set(uri, true);
      if (!behaviour.texts) {
         return undefined;
      }
      behaviour.texts.set(uri, textOf(model));
      return textOf(model);
   };
   // A write's answer, built from the text it wrote.
   const wrote = (uri: string, model: unknown): unknown => {
      const version = moveOn(uri);
      return { ...(stamped(answered(uri), version, undefined, written(uri, model)) as object), written: { version } };
   };
   const read = (uri: string): unknown =>
      stamped(answered(uri), versionOf(uri), behaviour.dirty?.get(uri), behaviour.texts?.get(uri), behaviour.modelVersions?.get(uri));
   // An open or create that watches places the watch inside its request, as
   // a data server does, and answers what it holds then, with the position of
   // the last event sent when the request began. A failed watch fails the
   // request, which the server undoes itself.
   const watchedAnswer = async (args: { uri: string; clientId: string }, sequence: number, answer: () => unknown): Promise<unknown> => {
      record('watch', args);
      behaviour.beforeWatch?.(args.uri);
      await behaviour.watchGate;
      if (behaviour.failWatch) {
         throw new Error('watch refused');
      }
      const taken = answer();
      await behaviour.answerGate;
      return { ...(taken as object), sequence };
   };
   const target = {
      waitForReady: async (): Promise<void> => {
         behaviour.beforeReady?.();
         await behaviour.readyGate;
      },
      createSession: async (args: { clientId: string }): Promise<{ epoch: string }> => {
         record('createSession', args);
         await behaviour.createGate;
         if (behaviour.refuseSessions) {
            throw new DuplicateClientIdError(args.clientId);
         }
         return { epoch };
      },
      closeSession: async (args: { clientId: string }): Promise<void> => {
         record('closeSession', args);
      },
      openModelDocument: async (args: { uri: string; clientId: string; options?: unknown; watch?: boolean }): Promise<unknown> => {
         record('open', args);
         const sequence = (behaviour.sent ??= { sequence: 0 }).sequence;
         await behaviour.openGate;
         if (behaviour.failOpens?.has(args.uri)) {
            throw new Error('open refused');
         }
         behaviour.onOpened?.(args.uri);
         return args.watch && !behaviour.ignoresWatch ? watchedAnswer(args, sequence, () => read(args.uri)) : read(args.uri);
      },
      getModelDocument: async (args: { uri: string }): Promise<unknown> => {
         behaviour.beforeRead?.(args.uri);
         await behaviour.readGate;
         if (behaviour.failReads) {
            throw new Error('read refused');
         }
         // A URI with no document reads back without a model.
         return behaviour.gone?.has(args.uri) ? { uri: answered(args.uri), epoch } : read(args.uri);
      },
      createModelDocument: async (args: { uri: string; clientId: string; watch?: boolean }): Promise<unknown> => {
         record('create', args);
         const sequence = (behaviour.sent ??= { sequence: 0 }).sequence;
         const created = versionOf(args.uri);
         if (behaviour.writtenBeforeCreateAnswers?.has(args.uri)) {
            moveOn(args.uri);
         }
         const answer = (): unknown => ({
            ...((behaviour.answersWithoutText
               ? stamped(answered(args.uri))
               : stamped(answered(args.uri), versionOf(args.uri), true)) as object),
            created: { version: created }
         });
         return args.watch && !behaviour.ignoresWatch ? watchedAnswer(args, sequence, answer) : answer();
      },
      watchModelDocument: async (args: { uri: string; clientId: string }): Promise<unknown> => {
         record('watch', args);
         behaviour.beforeWatch?.(args.uri);
         await behaviour.watchGate;
         if (behaviour.failWatch) {
            throw new Error('watch refused');
         }
         // Taken once the watch is in place, as a server answers it, with the
         // position of the last event sent; an event sent while the answer
         // waits to go out counts past it.
         const sent = (behaviour.sent ??= { sequence: 0 });
         const exists = !behaviour.gone?.has(args.uri);
         const answer = {
            uri: answered(args.uri),
            epoch,
            exists,
            sequence: sent.sequence,
            ...(exists && !behaviour.answersWithoutText
               ? {
                    text: {
                       version: versionOf(args.uri),
                       hash: behaviour.texts?.get(args.uri) ?? '',
                       dirty: behaviour.dirty?.get(args.uri) ?? false
                    }
                 }
               : {})
         };
         await behaviour.answerGate;
         return answer;
      },
      unwatchModelDocument: async (args: { uri: string; clientId: string }): Promise<void> => {
         record('unwatch', args);
         if (behaviour.failUnwatch) {
            throw new Error('unwatch refused');
         }
      },
      closeModelDocument: async (args: { uri: string; clientId: string }): Promise<void> => {
         record('close', args);
         if (behaviour.failClose) {
            throw new Error('close refused');
         }
      },
      updateModelDocument: async (args: {
         uri: string;
         clientId: string;
         baseVersion: unknown;
         baseEpoch?: unknown;
         model: unknown;
      }): Promise<unknown> => {
         record('update', args);
         await behaviour.updateGate;
         assertEpoch(args.uri, args);
         if (behaviour.refuseUpdates === 'conflict') {
            throw new ConflictError(args.uri, asModelVersion(0), 1);
         }
         if (behaviour.refuseUpdates === 'error') {
            throw new Error('update refused');
         }
         if (behaviour.answerWithoutModel) {
            return { uri: answered(args.uri), epoch };
         }
         return wrote(args.uri, args.model);
      },
      updateModelDocuments: async (args: {
         clientId: string;
         updates: { uri: string; baseVersion: unknown; baseEpoch?: unknown; model: unknown }[];
      }): Promise<unknown> => {
         record('updates', args);
         await behaviour.updatesGate;
         args.updates.forEach(update => assertEpoch(update.uri, update));
         return args.updates.map(update => wrote(update.uri, update.model));
      },
      saveModelDocument: async (args: {
         uri: string;
         clientId: string;
         baseVersion: unknown;
         baseEpoch?: unknown;
         model: unknown;
      }): Promise<unknown> => {
         record('save', args);
         assertEpoch(args.uri, args);
         // Taken on arrival: a write landing while the save waits is not
         // what it wrote.
         const taken = versionOf(args.uri);
         await behaviour.saveGate;
         const textHash = written(args.uri, args.model);
         behaviour.dirty?.set(args.uri, false);
         return {
            ...(stamped(answered(args.uri), versionOf(args.uri), undefined, textHash) as object),
            persisted: { version: taken }
         };
      },
      persistModelDocument: async (args: {
         uri: string;
         clientId: string;
         baseVersion: unknown;
         baseEpoch?: unknown;
      }): Promise<unknown> => {
         record('persist', args);
         assertEpoch(args.uri, args);
         const taken = versionOf(args.uri);
         await behaviour.persistGate;
         behaviour.dirty?.set(args.uri, false);
         return {
            ...(stamped(answered(args.uri), versionOf(args.uri), undefined, behaviour.texts?.get(args.uri)) as object),
            persisted: { version: behaviour.persistedVersions?.get(args.uri) ?? taken }
         };
      },
      deleteModelDocument: async (args: { uri: string; clientId: string; baseVersion: unknown; baseEpoch?: unknown }): Promise<void> => {
         record('delete', args);
         await behaviour.deleteGate;
         assertEpoch(args.uri, args);
         if (behaviour.refuseDeletes) {
            throw new ConflictError(args.uri, asModelVersion(0), 1);
         }
         // Before the answer, as a server sends it from the build the delete waits for.
         if (!behaviour.silentDeletes) {
            await connection.sendNotification(`${DATA_SERVER_WIRE_PREFIX}onDocumentDeleted`, {
               uri: answered(args.uri),
               sourceClientId: args.clientId
            });
         }
      }
   };
   bindRpcMethods(
      connection,
      target,
      [
         'waitForReady',
         'createSession',
         'closeSession',
         'openModelDocument',
         'getModelDocument',
         'createModelDocument',
         'watchModelDocument',
         'unwatchModelDocument',
         'closeModelDocument',
         'updateModelDocument',
         'updateModelDocuments',
         'saveModelDocument',
         'persistModelDocument',
         'deleteModelDocument'
      ],
      { methodNamespace: DATA_SERVER_WIRE_PREFIX }
   );
}

/** A connection that shows what it recorded of the dirty states its client was told. */
class InspectableConnection extends DataConnection<ProbeElement> {
   get toldDirty(): ReadonlyMap<string, boolean> {
      return this.dirtyStates;
   }

   /** How many watches record the events heard while they are in flight. */
   get watchesInFlight(): number {
      return this.heardInFlight.size;
   }
}

interface Harness {
   readonly connection: InspectableConnection;
   /** The connection's client. */
   readonly events: DataEvents<ProbeElement>;
   readonly calls: ServerCall[];
   readonly port: FakeDataPort;
   /** Drop the current transport, as a host does when its connection dies. */
   dropTransport(): void;
   /** Send the client a dirty flip over the current transport, as a server does. Given a `sequence`, as {@link notifyDeleted}. */
   notifyDirty(uri: string, dirty: boolean, sequence?: number): Promise<void>;
   /**
    * Send the client an update event of `uri` holding `text` at `version`, 1
    * by default, as a server does for a watched document. Given a
    * `sequence`, as {@link notifyDeleted}.
    */
   notifyUpdated(
      uri: string,
      text: string,
      sourceClientId: string,
      reason?: 'changed' | 'rebuilt',
      version?: number,
      sequence?: number
   ): Promise<void>;
   /**
    * Send the client a deletion of `uri` by `sourceClientId`, the unknown
    * client by default, over the current transport, as a server does. Given
    * a `sequence`, it was numbered earlier, and is delivered only now.
    */
   notifyDeleted(uri: string, sourceClientId?: string, sequence?: number): Promise<void>;
   dispose(): void;
}

function harness(
   behaviour: ServerBehaviour = {},
   boundMs?: number,
   events = new DataEvents<ProbeElement>(),
   clock?: Clock,
   logger?: Logger,
   sessionFactory?: DataSessionFactory<ProbeElement, DataServerProtocol<ProbeElement>>
): Harness {
   const calls: ServerCall[] = [];
   const pairs: ReturnType<typeof makeDuplexConnectionPair>[] = [];
   const sent = (behaviour.sent ??= { sequence: 0 });
   const epochOf = (): string => (behaviour.sameServer ? EPOCH : `epoch-${pairs.length}`);
   const port = makeFakeDataPort({
      connect: () => {
         const pair = makeDuplexConnectionPair();
         pairs.push(pair);
         recordingServer(pair.left, calls, behaviour, epochOf());
         return pair.right;
      },
      logger
   });
   const connection = new InspectableConnection(port, events, {
      sessionFactory:
         sessionFactory ??
         (boundMs === undefined ? undefined : (clientId, host, label) => new BoundedSession(clientId, host, label, boundMs, clock))
   });
   return {
      connection,
      events,
      calls,
      port,
      dropTransport: () => {
         port.fireDispose();
         const pair = pairs.at(-1);
         if (pair) {
            closeEnds(pair);
         }
      },
      notifyDirty: (uri, dirty, sequence = ++sent.sequence) =>
         pairs.at(-1)!.left.sendNotification(`${DATA_SERVER_WIRE_PREFIX}onDocumentDirtyChanged`, {
            uri,
            text: { version: 1, hash: '', dirty },
            sequence
         }),
      notifyUpdated: (uri, text, sourceClientId, reason = 'changed', version = 1, sequence = ++sent.sequence) =>
         pairs.at(-1)!.left.sendNotification(`${DATA_SERVER_WIRE_PREFIX}onDocumentUpdated`, {
            document: document(uri, version, undefined, text, version, epochOf()),
            sourceClientId,
            reason,
            sequence
         }),
      notifyDeleted: (uri, sourceClientId = UNKNOWN_CLIENT_ID, sequence = ++sent.sequence) =>
         pairs.at(-1)!.left.sendNotification(`${DATA_SERVER_WIRE_PREFIX}onDocumentDeleted`, { uri, sourceClientId, sequence }),
      dispose: () => {
         connection.dispose();
         pairs.forEach(closeEnds);
      }
   };
}

/**
 * Dispose both ends of `pair` but leave its streams open: a reply the server
 * is still writing would fail on a destroyed stream, and vscode-jsonrpc leaves
 * that rejection unhandled.
 */
function closeEnds(pair: ReturnType<typeof makeDuplexConnectionPair>): void {
   pair.left.dispose();
   pair.right.dispose();
}

/** A session with the default bounds, on `clock`. */
class ClockedSession extends DataSession<ProbeElement> {
   protected override readonly clock: Clock;

   constructor(clientId: string, host: DataSessionHost<ProbeElement, DataServerProtocol<ProbeElement>>, label: string, clock: Clock) {
      super(clientId, host, label);
      this.clock = clock;
   }
}

/** A session with its own in-flight bound, on `clock` if given, handed out through `sessionFactory`. */
class BoundedSession extends DataSession<ProbeElement> {
   protected override readonly settleBeforeCloseMs: number;
   protected override readonly clock: Clock;

   constructor(
      clientId: string,
      host: DataSessionHost<ProbeElement, DataServerProtocol<ProbeElement>>,
      label: string,
      boundMs: number,
      clock: Clock = new SystemClock()
   ) {
      super(clientId, host, label);
      this.settleBeforeCloseMs = boundMs;
      this.clock = clock;
   }

   /** The server's URI the session keeps per URI it has open. */
   get serverUrisKept(): ReadonlyMap<string, string> {
      return new Map([...this.opens].map(([uri, open]) => [uri, open.serverUri]));
   }

   /** The URIs the session keeps an unsaved write, a last answer or a saved version of. */
   get recordedUris(): ReadonlySet<string> {
      return new Set([...this.unsavedWrites.keys(), ...this.lastAnswers.keys(), ...this.savedVersions.keys()]);
   }

   /** The options the session keeps per URI it has open. */
   get openOptionsKept(): ReadonlyMap<string, unknown> {
      return new Map([...this.opens].map(([uri, open]) => [uri, open.options]));
   }
}

/** The server's URIs `session`, a {@link BoundedSession}, keeps. */
function serverUrisOf(session: DataSession<ProbeElement>): ReadonlyMap<string, string> {
   if (!(session instanceof BoundedSession)) {
      throw new Error('not a BoundedSession');
   }
   return session.serverUrisKept;
}

/** The URIs `session`, a {@link BoundedSession}, keeps records of. */
function recordsOf(session: DataSession<ProbeElement>): ReadonlySet<string> {
   if (!(session instanceof BoundedSession)) {
      throw new Error('not a BoundedSession');
   }
   return session.recordedUris;
}

/** The open options `session`, a {@link BoundedSession}, keeps. */
function openOptionsOf(session: DataSession<ProbeElement>): ReadonlyMap<string, unknown> {
   if (!(session instanceof BoundedSession)) {
      throw new Error('not a BoundedSession');
   }
   return session.openOptionsKept;
}

const of = (calls: readonly ServerCall[], ...methods: Method[]): ServerCall[] => calls.filter(call => methods.includes(call.method));

/**
 * A harness whose sessions log to `lines`, as `level uri`, each line that
 * says a document is gone; restore the log level with `restoreLevel`.
 */
function loggingHarness(behaviour: ServerBehaviour): Harness & { readonly lines: string[]; restoreLevel(): void } {
   const lines: string[] = [];
   class GoneLog extends NoopLogger {
      override withUri(uri: string): this {
         return this.with(uri);
      }

      protected override emit(level: LogLevel, _label: string, message: string): void {
         if (message.includes('is gone')) {
            lines.push(`${level} ${this.component?.split('] [').at(-1)}`);
         }
      }
   }
   const previousLevel = Logger.getLevel();
   Logger.setLevel('debug');
   return { ...harness(behaviour, 10_000, undefined, undefined, new GoneLog()), lines, restoreLevel: () => Logger.setLevel(previousLevel) };
}

/** The deletions `events` delivers, from now on: which document, by whom. */
function deletionsOf(events: DataEvents<ProbeElement>): TransferDocumentDeletedEvent[] {
   const deletions: TransferDocumentDeletedEvent[] = [];
   events.onDidDeleteDocument(event => deletions.push({ uri: event.uri, sourceClientId: event.sourceClientId }));
   return deletions;
}

describe('DataConnection.lifecycle hooks', () => {
   it('reports connecting then ready around the two waits', async () => {
      const pair = makeDuplexConnectionPair();
      recordingServer(pair.left, [], {}, EPOCH);
      const port = makeFakeDataPort({ connect: () => pair.right });
      const steps: string[] = [];
      const connection = new DataConnection<ProbeElement>(port, new DataEvents<ProbeElement>(), {
         onConnecting: () => steps.push('connecting'),
         onReady: () => steps.push('ready'),
         onFailed: () => steps.push('failed')
      });
      try {
         await connection.createSession('panel').openDocument({ uri: URI_A });
         expect(steps).toEqual(['connecting', 'ready']);
      } finally {
         connection.dispose();
         closeEnds(pair);
      }
   });

   it('reports a failure instead of readiness when the transport never opens', async () => {
      const steps: string[] = [];
      const port = makeFakeDataPort({ connect: () => Promise.reject(new Error('no transport')) });
      const connection = new DataConnection<ProbeElement>(port, new DataEvents<ProbeElement>(), {
         onConnecting: () => steps.push('connecting'),
         onReady: () => steps.push('ready'),
         onFailed: () => steps.push('failed')
      });
      try {
         await expect(connection.connected()).rejects.toThrow('no transport');
         expect(steps).toEqual(['connecting', 'failed']);
      } finally {
         connection.dispose();
      }
   });
});

describe('DataConnection.createSession', () => {
   it('mints label#uuid by default and takes a fixed id as given', () => {
      const { connection, dispose } = harness();
      try {
         const first = connection.createSession('panel');
         const second = connection.createSession('panel');
         const fixed = connection.createSession('tree', 'tree-1');

         expect(first.clientId).toMatch(/^panel#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
         expect(second.clientId).not.toBe(first.clientId);
         expect(first.label).toBe('panel');
         expect(fixed.clientId).toBe('tree-1');
         expect(connection.createSession().clientId).toMatch(/^session#/);
      } finally {
         dispose();
      }
   });

   it('mints a session outside a secure context, where crypto has no randomUUID', () => {
      const { connection, dispose } = harness();
      vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
      try {
         expect(connection.createSession('panel').clientId).toMatch(/^panel#/);
      } finally {
         vi.unstubAllGlobals();
         dispose();
      }
   });

   it('registers each session on the wire, and queues its calls behind the registration', async () => {
      const registration = gate();
      const { connection, calls, dispose } = harness({ createGate: registration.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         const tree = connection.createSession('tree', 'tree');
         const opening = panel.openDocument({ uri: URI_A });
         const writing = tree.updateDocument({ uri: URI_B, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'createSession').length === 2);
         await tick(5);

         expect(of(calls, 'open', 'update')).toEqual([]);
         registration.release();
         await Promise.all([opening, writing]);

         const order = calls.map(call => `${call.method}:${call.clientId}`);
         expect(order.slice(0, 2)).toEqual(['createSession:panel', 'createSession:tree']);
         expect([...order.slice(2)].sort()).toEqual(['open:panel', 'update:tree', 'watch:panel']);
      } finally {
         registration.release();
         dispose();
      }
   });

   it('fails every call of a session the server refused to register', async () => {
      const { connection, dispose } = harness({ refuseSessions: true });
      try {
         const panel = connection.createSession('panel', 'panel');

         const rejection = await panel.openDocument({ uri: URI_A }).then(
            () => undefined,
            (error: unknown) => error
         );

         expect(isDuplicateClientIdError(rejection)).toBe(true);
         await expect(panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' })).rejects.toBeInstanceOf(ResponseError);
      } finally {
         dispose();
      }
   });

   it('refuses a clientId the framework reserves for its own broadcasts', () => {
      const { connection, dispose } = harness();
      try {
         // A session under one of these would match the framework's OWN
         // broadcasts as its own echoes and drop them. Every reserved id is
         // checked, since the guard is a list membership and a single case
         // passes for a hardcoded comparison against that one value.
         for (const reserved of FRAMEWORK_CLIENT_IDS) {
            const refusal = thrownBy(() => connection.createSession('panel', reserved));
            expect(isReservedClientIdError(refusal)).toBe(true);
            expect(refusal).toMatchObject({ clientId: reserved });
         }
      } finally {
         dispose();
      }
   });

   it('refuses a clientId a live participant already holds, and frees it again on dispose', () => {
      const { connection, dispose } = harness();
      try {
         const first = connection.createSession('form', 'form-editor');

         const refusal = thrownBy(() => connection.createSession('form', 'form-editor'));
         expect(isDuplicateClientIdError(refusal)).toBe(true);
         expect(refusal).toMatchObject({ clientId: 'form-editor' });
         expect(() => connection.createSession('tree', 'tree')).not.toThrow();

         first.dispose();
         expect(() => connection.createSession('form', 'form-editor')).not.toThrow();
      } finally {
         dispose();
      }
   });
});

function thrownBy(action: () => unknown): unknown {
   try {
      action();
   } catch (error: unknown) {
      return error;
   }
   throw new Error('expected the call to throw');
}

describe('DataConnection.onDidCreateSession', () => {
   it('announces each session before createSession returns it, once the connection can let it go', () => {
      const { connection, dispose } = harness();
      try {
         const announced: DataSession<ProbeElement>[] = [];
         connection.onDidCreateSession(session => {
            announced.push(session);
            // Ended by the first listener to see it: the connection's own
            // removal must already be subscribed, or the id stays taken.
            if (session.label === 'brief') {
               session.dispose();
            }
         });

         const panel = connection.createSession('panel', 'panel');
         const brief = connection.createSession('brief', 'brief');

         expect(announced).toEqual([panel, brief]);
         expect([panel.isDisposed, brief.isDisposed]).toEqual([false, true]);
         expect(connection.liveSessions).toEqual([panel]);
         expect(() => connection.createSession('brief', 'brief')).not.toThrow();
      } finally {
         dispose();
      }
   });

   it('lists the sessions started before a listener subscribed', () => {
      const { connection, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const tree = connection.createSession('tree', 'tree');
         tree.dispose();

         expect(connection.liveSessions).toEqual([panel]);
      } finally {
         dispose();
      }
   });
});

describe('DataConnection.sessions', () => {
   it('stamps each session its own clientId on the wire', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const tree = connection.createSession('tree', 'tree');

         await panel.openDocument({ uri: URI_A });
         await tree.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });

         expect(of(calls, 'open', 'update').map(call => call.clientId)).toEqual(['panel', 'tree']);
      } finally {
         dispose();
      }
   });

   it('recognises only its own echo', () => {
      const { connection, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const tree = connection.createSession('tree', 'tree');

         expect(panel.isOwnEcho('panel')).toBe(true);
         expect(panel.isOwnEcho('tree')).toBe(false);
         expect(tree.isOwnEcho('tree')).toBe(true);
      } finally {
         dispose();
      }
   });

   it('ends only the disposing session on the server, and leaves the connection usable', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const tree = connection.createSession('tree', 'tree');
         await panel.openDocument({ uri: URI_A });
         await tree.openDocument({ uri: URI_B });

         panel.dispose();
         await waitFor(() => of(calls, 'closeSession').length > 0);
         await tree.openDocument({ uri: URI_C });

         // One session close, and no per-document close: ending the session is
         // what closes its documents on the server.
         expect(of(calls, 'closeSession', 'close')).toEqual([{ method: 'closeSession', clientId: 'panel' }]);
         await expect(panel.openDocument({ uri: URI_C })).rejects.toSatisfy(isSessionClosedError);
      } finally {
         dispose();
      }
   });

   it('detaches its sessions on dispose rather than closing over a dying wire', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });

         connection.dispose();
         await tick(5);

         expect(of(calls, 'closeSession', 'close')).toEqual([]);
         await expect(panel.openDocument({ uri: URI_C })).rejects.toSatisfy(isSessionClosedError);
      } finally {
         dispose();
      }
   });

   it('closes a document only once the session’s update of it has answered', async () => {
      const update = gate();
      const { connection, calls, dispose } = harness({ updateGate: update.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const closing = panel.closeDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'update').length === 1);
         await tick(5);

         expect(of(calls, 'close')).toEqual([]);
         update.release();
         await Promise.all([writing, closing]);

         expect(of(calls, 'update', 'close').map(call => call.method)).toEqual(['update', 'close']);
      } finally {
         update.release();
         dispose();
      }
   });

   it('ends the session only once its save has answered', async () => {
      const save = gate();
      const { connection, calls, dispose } = harness({ saveGate: save.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const saving = panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'save').length === 1);

         panel.dispose();
         await tick(5);

         expect(of(calls, 'closeSession')).toEqual([]);
         save.release();
         await saving;
         await waitFor(() => of(calls, 'closeSession').length === 1, { message: 'the session was never ended' });
      } finally {
         save.release();
         dispose();
      }
   });

   it('ends the session after the bound when a save never answers, through a session the factory built', async () => {
      const save = gate();
      const { connection, calls, dispose } = harness({ saveGate: save.promise }, 30);
      try {
         const panel = connection.createSession('panel', 'panel');
         expect(panel).toBeInstanceOf(BoundedSession);
         await panel.openDocument({ uri: URI_A });
         void panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' }).catch(() => undefined);
         await waitFor(() => of(calls, 'save').length === 1);

         panel.dispose();

         await waitFor(() => of(calls, 'closeSession').length === 1, { message: 'the bound never released the close' });
      } finally {
         save.release();
         dispose();
      }
   });

   it('never registers a session disposed before its registration was sent', async () => {
      const ready = gate();
      const { connection, calls, dispose } = harness({ readyGate: ready.promise });
      try {
         const panel = connection.createSession('panel', 'panel');

         panel.dispose();
         ready.release();
         await connection.connected();
         await tick(5);

         expect(of(calls, 'createSession', 'closeSession')).toEqual([]);
      } finally {
         ready.release();
         dispose();
      }
   });

   it('never sends a call that waited on the registration of a session disposed meanwhile', async () => {
      const registration = gate();
      const { connection, calls, dispose } = harness({ createGate: registration.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'createSession').length > 0);

         panel.dispose();
         registration.release();

         await expect(opening).rejects.toSatisfy(isSessionClosedError);
         await waitFor(() => of(calls, 'closeSession').length > 0);
         expect(of(calls, 'open')).toEqual([]);
      } finally {
         registration.release();
         dispose();
      }
   });

   it('withOpenDocument leaves open a document an open of the session is still making', async () => {
      const opening = gate();
      const behaviour: ServerBehaviour = { openGate: opening.promise };
      const { connection, calls, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         const plain = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 1);

         const withOpen = panel.withOpenDocument({ uri: URI_A }, () => undefined);
         opening.release();
         await Promise.all([plain, withOpen]);

         expect(of(calls, 'close')).toEqual([]);
      } finally {
         opening.release();
         dispose();
      }
   });

   it('rejects an open whose watch failed, and sends no close, since the server undid the open', async () => {
      const { connection, calls, dispose } = harness({ failWatch: true });
      try {
         const panel = connection.createSession('panel', 'panel');

         await expect(panel.openDocument({ uri: URI_A })).rejects.toThrow('watch refused');

         expect(of(calls, 'open', 'watch', 'close').map(call => call.method)).toEqual(['open', 'watch']);
      } finally {
         dispose();
      }
   });

   it('leaves open a document it had open when the watch of a repeat open fails, and rejects', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.failWatch = true;

         await expect(panel.openDocument({ uri: URI_A })).rejects.toThrow('watch refused');

         expect(of(calls, 'close')).toEqual([]);
         behaviour.failWatch = false;
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(reconnect), 'open').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('leaves open a document another open is still watching when the watch of a second open fails', async () => {
      let watches = 0;
      const held = gate();
      const behaviour: ServerBehaviour = {
         watchGate: held.promise,
         beforeWatch: () => {
            watches += 1;
            if (watches === 2) {
               throw new Error('watch refused');
            }
         }
      };
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         const first = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await expect(panel.openDocument({ uri: URI_A })).rejects.toThrow('watch refused');
         held.release();
         await first;

         expect(of(calls, 'close')).toEqual([]);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
      } finally {
         held.release();
         dispose();
      }
   });

   it('creates a document, watches it and writes a set in one call', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.createDocument({ uri: URI_A, text: '' });
         await panel.openDocument({ uri: URI_B });
         const written = await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: MODEL, baseVersion: 'any' },
               { uri: URI_B, model: MODEL, baseVersion: 'any' }
            ]
         });

         expect(written.map(written => written.uri)).toEqual([URI_A, URI_B]);
         expect(of(calls, 'create', 'watch', 'updates').map(call => `${call.method}:${call.uri ?? ''}`)).toEqual([
            `create:${URI_A}`,
            `watch:${URI_A}`,
            `watch:${URI_B}`,
            'updates:'
         ]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument closes only an open it made', async () => {
      const { connection, calls, dispose } = harness({ versions: new Map([[URI_B, 2]]) });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });

         const version = await panel.withOpenDocument({ uri: URI_B }, opened => opened.model!.version);
         await panel.withOpenDocument({ uri: URI_A }, () => undefined);
         await expect(panel.withOpenDocument({ uri: URI_C }, () => Promise.reject(new Error('callback failed')))).rejects.toThrow(
            'callback failed'
         );

         expect(version).toBe(2);
         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_B, URI_C]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument leaves open a document its callback opens', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.withOpenDocument({ uri: URI_A }, () => panel.openDocument({ uri: URI_A }));

         expect(of(calls, 'close')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument leaves open a document an open joins while its own open is under way', async () => {
      const opening = gate();
      const { connection, calls, dispose } = harness({ openGate: opening.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         const withOpen = panel.withOpenDocument({ uri: URI_A }, () => undefined);
         await waitFor(() => of(calls, 'open').length === 1);

         const plain = panel.openDocument({ uri: URI_A });
         opening.release();
         await Promise.all([withOpen, plain]);

         expect(of(calls, 'close')).toEqual([]);
      } finally {
         opening.release();
         dispose();
      }
   });

   it('withOpenDocument leaves open a document a nested withOpenDocument still runs on, which closes it', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const running = gate();
         let inner: Promise<void> | undefined;

         await panel.withOpenDocument({ uri: URI_A }, () => {
            inner = panel.withOpenDocument({ uri: URI_A }, () => running.promise);
         });
         expect(of(calls, 'close')).toEqual([]);
         running.release();
         await inner;

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument sends no second close after its callback closed the document', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.withOpenDocument({ uri: URI_A }, () => panel.closeDocument({ uri: URI_A }));

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument sends no second close after a close its callback left under way', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');

         let closing: Promise<void> | undefined;
         await panel.withOpenDocument({ uri: URI_A }, () => {
            closing = panel.closeDocument({ uri: URI_A });
         });
         await closing;

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument sends no close once its callback disposed the session', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.withOpenDocument({ uri: URI_A }, () => panel.dispose());

         expect(of(calls, 'close')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument closes a document an earlier open of the session opened and a close closed', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.closeDocument({ uri: URI_A });

         await panel.withOpenDocument({ uri: URI_A }, () => undefined);

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A, URI_A]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument still closes after an open in its callback failed', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.withOpenDocument({ uri: URI_A }, async () => {
            behaviour.failOpens = new Set([URI_A]);
            await expect(panel.openDocument({ uri: URI_A })).rejects.toThrow('open refused');
         });

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it.each([
      ['fails, closes the document', true, [URI_A]],
      ['succeeds, leaves the document open', false, []]
   ] as const)('withOpenDocument, when an open its callback started is still under way as it ends and %s', async (_how, fails, closed) => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         let late: Promise<unknown> | undefined;

         await panel.withOpenDocument({ uri: URI_A }, async () => {
            behaviour.openGate = held.promise;
            behaviour.failOpens = fails ? new Set([URI_A]) : undefined;
            late = panel.openDocument({ uri: URI_A }).catch(() => undefined);
            await waitFor(() => of(calls, 'open').length === 2);
         });
         expect(of(calls, 'close')).toEqual([]);
         held.release();
         await late;
         // An open waits for a close of the URI under way, so a close the
         // late open started without awaiting it is recorded once this answers.
         behaviour.failOpens = undefined;
         await panel.openDocument({ uri: URI_A });

         expect(of(calls, 'close').map(call => call.uri)).toEqual(closed);
      } finally {
         held.release();
         dispose();
      }
   });

   it('withOpenDocument tells its own open from an explicit one under a subclass that overrides trackOpen', async () => {
      class ForwardingSession extends DataSession<ProbeElement> {
         protected override trackOpen<T>(
            uri: string,
            options: DataSessionOpenOptions<ProbeElement, DataServerProtocol<ProbeElement>>,
            call: (opening: DataSessionOpening<ProbeElement, DataServerProtocol<ProbeElement>>) => Promise<T>
         ): Promise<T> {
            return super.trackOpen(uri, options, call);
         }
      }
      const { connection, calls, dispose } = harness(
         {},
         undefined,
         undefined,
         undefined,
         undefined,
         (clientId, host, label) => new ForwardingSession(clientId, host, label)
      );
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.withOpenDocument({ uri: URI_A }, () => undefined);
         await panel.withOpenDocument({ uri: URI_B }, () => panel.openDocument({ uri: URI_B }));

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument closes a document whose earlier open the restore failed to re-open', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         dropTransport();
         await panel.connected();
         behaviour.failOpens = undefined;

         await panel.withOpenDocument({ uri: URI_A }, () => undefined);

         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });
});

describe('DataSession after a dropped connection', () => {
   it.each([
      ['an update', 'update'],
      ['an update of several documents', 'updates'],
      ['a save', 'save'],
      ['a persist', 'persist'],
      ['a deletion', 'delete']
   ] as const)(
      'sends %s gated on a version from before a restart with its epoch, which the restarted server refuses',
      async (_name, method) => {
         const { connection, calls, dropTransport, dispose } = harness();
         try {
            const panel = connection.createSession('panel', 'panel');
            const opened = await panel.openDocument({ uri: URI_A });
            const baseVersion = opened.model!.version;
            const baseEpoch = opened.epoch;

            dropTransport();
            const sent =
               method === 'update'
                  ? panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion, baseEpoch })
                  : method === 'updates'
                    ? panel.updateDocuments({ updates: [{ uri: URI_A, model: MODEL, baseVersion, baseEpoch }] })
                    : method === 'save'
                      ? panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion, baseEpoch })
                      : method === 'persist'
                        ? panel.persistDocument({ uri: URI_A, baseVersion, baseEpoch })
                        : panel.deleteDocument({ uri: URI_A, baseVersion, baseEpoch });

            await expect(sent).rejects.toThrow(ConflictError);
            expect(of(calls, method)).toHaveLength(1);
         } finally {
            dispose();
         }
      }
   );

   it.each([
      ['an update', 'update'],
      ['an update of several documents', 'updates']
   ] as const)('reads no base for %s gated on a version from before a restart', async (_name, method) => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         behaviour.versions = new Map([[URI_A, 2]]);
         dropTransport();
         await panel.connected();
         const reads: string[] = [];
         behaviour.beforeRead = uri => reads.push(uri);

         const update = { uri: URI_A, model: MODEL, baseVersion: opened.model!.version, baseEpoch: opened.epoch };
         await expect(method === 'update' ? panel.updateDocument(update) : panel.updateDocuments({ updates: [update] })).rejects.toThrow(
            ConflictError
         );
         expect({ reads, sent: of(calls, method).length }).toEqual({ reads: [], sent: 1 });
      } finally {
         dispose();
      }
   });

   it('bases a write on the text of an update that arrived before its open answered, without reading it again', async () => {
      const behaviour: ServerBehaviour = { texts: new Map([[URI_A, 'initial']]) };
      const { connection, calls, events, notifyUpdated, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);
         const heard = new Promise<void>(resolve => {
            const subscription = events.onDidUpdateDocument(() => {
               subscription.dispose();
               resolve();
            });
         });
         await notifyUpdated(URI_A, 'theirs', 'other', 'changed', 2);
         await heard;
         held.release();
         const opened = await opening;
         behaviour.versions = new Map([[URI_A, 2]]);
         const reads: string[] = [];
         behaviour.beforeRead = uri => reads.push(uri);

         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: asModelVersion(2), baseEpoch: opened.epoch });

         expect(reads).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('tells its listeners the epoch of each registration, and a reconnect to the same server as no restart', async () => {
      const { connection, dropTransport, dispose } = harness({ sameServer: true });
      try {
         const panel = connection.createSession('panel', 'panel');
         const registrations: DataSessionRegisterEvent[] = [];
         panel.onDidRegister(event => registrations.push(event));
         await panel.connected();

         dropTransport();
         await panel.connected();

         expect(registrations).toEqual([
            { epoch: EPOCH, reconnected: false, restarted: false },
            { epoch: EPOCH, reconnected: true, restarted: false }
         ]);
      } finally {
         dispose();
      }
   });

   it('reports no restart for a reconnect after a registration that never answered', async () => {
      const held = gate();
      const { connection, calls, dropTransport, dispose } = harness({ createGate: held.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         const registrations: DataSessionRegisterEvent[] = [];
         panel.onDidRegister(event => registrations.push(event));
         const first = panel.connected().catch(() => undefined);
         await waitFor(() => of(calls, 'createSession').length === 1);

         dropTransport();
         held.release();
         await first;
         await panel.connected();

         expect(registrations).toEqual([{ epoch: RESTARTED_EPOCH, reconnected: true, restarted: false }]);
      } finally {
         dispose();
      }
   });

   it('tells its listeners of a reconnect to a restarted server before the documents restored on it', async () => {
      const { connection, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const told: unknown[] = [];
         panel.onDidRegister(event => told.push(event));
         panel.onDidRestoreDocument(event => told.push(event.uri));
         await panel.openDocument({ uri: URI_A });

         dropTransport();
         await panel.connected();

         expect(told).toEqual([
            { epoch: EPOCH, reconnected: false, restarted: false },
            { epoch: RESTARTED_EPOCH, reconnected: true, restarted: true },
            URI_A
         ]);
      } finally {
         dispose();
      }
   });

   it('sends an update gated on a version from before a reconnect to the same server', async () => {
      const { connection, calls, dropTransport, dispose } = harness({ texts: new Map([[URI_A, 'clean']]), sameServer: true });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;

         dropTransport();
         const sent = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: asModelVersion(1), baseEpoch: EPOCH });

         await expect(sent).resolves.toBeDefined();
         expect(of(calls.slice(before), 'update').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it("sends a persist gated on the version of another client's update after a reconnect to the same server", async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const { connection, events, calls, dropTransport, notifyUpdated, dispose } = harness({ texts, versions, sameServer: true });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const heard = new Promise<void>(resolve => events.onDidUpdateDocument(() => resolve()));
         texts.set(URI_A, 'theirs');
         versions.set(URI_A, 2);
         await notifyUpdated(URI_A, 'theirs', 'other', 'changed', 2);
         await heard;
         const before = calls.length;

         dropTransport();
         const sent = panel.persistDocument({ uri: URI_A, baseVersion: asModelVersion(2), baseEpoch: EPOCH });

         await expect(sent).resolves.toBeDefined();
         expect(of(calls.slice(before), 'persist').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it("sends an update gated on 'any' from before a restore", async () => {
      const { connection, calls, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;

         dropTransport();
         const sent = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });

         await expect(sent).resolves.toBeDefined();
         expect(of(calls.slice(before), 'update').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('sends each member of a set with its own epoch, so a restarted server refuses one gated before the restart', async () => {
      const { connection, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const kept = await panel.openDocument({ uri: URI_B });
         let sent: Promise<unknown> | undefined;
         panel.onDidRestoreDocument(event => {
            const reopened = event.document;
            if (event.uri === URI_A && reopened?.model) {
               sent = panel.updateDocuments({
                  updates: [
                     { uri: URI_A, model: MODEL, baseVersion: reopened.model.version, baseEpoch: reopened.epoch },
                     { uri: URI_B, model: MODEL, baseVersion: kept.model!.version, baseEpoch: kept.epoch }
                  ]
               });
               // Handled at once, since the refusal can land before the test awaits it.
               sent.catch(() => undefined);
            }
         });

         dropTransport();
         await waitFor(() => sent !== undefined, { message: 'A never restored' });

         await expect(sent).rejects.toThrow(ConflictError);
      } finally {
         dispose();
      }
   });

   it('takes a write gated on the version a restore event hands out while it restores another document', async () => {
      const { connection, calls, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         let sent: Promise<unknown> | undefined;
         panel.onDidRestoreDocument(event => {
            const reopened = event.document;
            if (event.uri === URI_A && reopened?.model) {
               sent = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: reopened.model.version, baseEpoch: reopened.epoch });
            }
         });

         const before = calls.length;
         dropTransport();
         await waitFor(() => sent !== undefined, { message: 'A never restored' });

         await expect(sent).resolves.toBeDefined();
         expect(of(calls.slice(before), 'update').map(call => call.uri)).toEqual([URI_A]);
      } finally {
         dispose();
      }
   });

   it('restores a session with documents open at once, without a call of its own', async () => {
      const { connection, calls, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         const idle = connection.createSession('idle', 'idle');
         await panel.openDocument({ uri: URI_A });
         await idle.connected();
         const before = calls.length;

         dropTransport();

         await waitFor(() => of(calls.slice(before), 'watch').length === 1, { message: 'the open session never restored' });
         expect(calls.slice(before).map(call => `${call.method}:${call.clientId}`)).toEqual([
            'createSession:panel',
            'open:panel',
            'watch:panel'
         ]);
         // The restore reads the dirty state after the watch. A request still
         // queued when the harness tears the pair down fails its write outside
         // any caller, as an unhandled rejection.
         await panel.connected();
      } finally {
         dispose();
      }
   });

   it('reports the unsaved write of a server sending no text lost when the restarted server re-opens at its answered version', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const written = await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });

         // Numbered afresh, the restarted server reaches the same version for other text.
         behaviour.versions = new Map([[URI_A, written.model!.version]]);
         dropTransport();
         await panel.connected();

         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);
      } finally {
         dispose();
      }
   });

   it('reports once the documents whose unsaved write the re-opened version no longer holds, and sends nothing', async () => {
      const { connection, calls, port, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         await panel.openDocument({ uri: URI_C });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await panel.updateDocument({ uri: URI_B, model: MODEL, baseVersion: 'any' });
         const before = calls.length;

         dropTransport();
         await panel.saveDocument({ uri: URI_C, model: MODEL, baseVersion: 'any' });

         // The re-opens answer v1 where the writes were answered v2: the
         // text changed while the session was gone, and nothing is sent to
         // put it back.
         expect(calls.slice(before).map(call => `${call.method}:${call.uri ?? ''}`)).toEqual([
            'createSession:',
            `open:${URI_A}`,
            `watch:${URI_A}`,
            `open:${URI_B}`,
            `watch:${URI_B}`,
            `open:${URI_C}`,
            `watch:${URI_C}`,
            `save:${URI_C}`
         ]);
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);
         expect(port.reported[0].message.params).toEqual({ uris: `${URI_A}, ${URI_B}` });

         // Reported once: the record is dropped, and the documents stay open.
         const again = calls.length;
         dropTransport();
         await panel.connected();
         expect(port.reported).toHaveLength(1);
         expect(of(calls.slice(again), 'open').map(call => call.uri)).toEqual([URI_A, URI_B, URI_C]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a write the re-opened document still holds', async () => {
      const versions = new Map([[URI_A, 5]]);
      const { connection, calls, port, dropTransport, dispose } = harness({ versions, sameServer: true });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         versions.set(URI_A, 6);
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const before = calls.length;

         dropTransport();
         await panel.connected();

         expect(calls.slice(before).map(call => call.method)).toEqual(['createSession', 'open', 'watch']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a write a save or a close has settled', async () => {
      const { connection, port, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await panel.updateDocument({ uri: URI_B, model: MODEL, baseVersion: 'any' });
         await panel.closeDocument({ uri: URI_B });

         dropTransport();
         await panel.connected();

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('sends nothing for a write the re-opened document still holds by its text, whatever its version', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;

         dropTransport();
         await panel.connected();

         // The re-open answers v1 where the write was answered v2; the text
         // is the write's all the same.
         expect(calls.slice(before).map(call => call.method)).toEqual(['createSession', 'open', 'watch']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('re-sends the last written model, based on the re-opened version, to a document back at the text the first unsaved write was based on', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const first = await panel.updateDocument({
            uri: URI_A,
            model: 'first',
            baseVersion: opened.model!.version,
            baseEpoch: opened.epoch
         });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: first.model!.version, baseEpoch: first.epoch });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(calls.slice(before).map(call => `${call.method}:${String(call.model ?? '')}:${String(call.baseVersion ?? '')}`)).toEqual([
            'createSession::',
            'open::',
            'watch::',
            'update:edited:1'
         ]);
         expect(port.reported).toEqual([]);

         // The re-sent write is the session's last one now: a document still
         // holding it needs nothing.
         const again = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(again), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports, and re-sends nothing to, a document whose text is neither the last write nor its base', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('reports a write based on any version, whose base the session cannot tell', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: 'any' });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('takes the base from a read when the first write is based on a version no call of the session answered', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map<string, number>();
      const { connection, calls, port, dropTransport, dispose } = harness({ texts, versions });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         // Another client's write, which the caller learns of from a read.
         texts.set(URI_A, 'theirs');
         versions.set(URI_A, 7);
         const read = await (await panel.connected()).getModelDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: read.model!.version, baseEpoch: read.epoch });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('re-sends a set written together in one call, and only when every document of it passes', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
            ]
         });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         texts.set(URI_B, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([
            {
               method: 'updates',
               clientId: 'panel',
               updates: [
                  { uri: URI_A, baseVersion: 1 },
                  { uri: URI_B, baseVersion: 1 }
               ]
            }
         ]);
         expect(port.reported).toEqual([]);

         const again = calls.length;
         dropTransport();
         texts.set(URI_A, 'clean');
         texts.set(URI_B, 'theirs');
         await panel.connected();

         expect(of(calls.slice(again), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: `${URI_A}, ${URI_B}` }]);
      } finally {
         dispose();
      }
   });

   it('reports a re-send the server refuses as a conflict, and retries nothing', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         behaviour.refuseUpdates = 'conflict';
         await panel.connected();

         expect(of(calls.slice(before), 'update')).toHaveLength(1);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);

         // Reported once: the record is gone.
         const again = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(again), 'update')).toEqual([]);
         expect(port.reported).toHaveLength(1);
      } finally {
         dispose();
      }
   });

   it('takes no base from a read at another version than the write was based on', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map<string, number>();
      const { connection, calls, port, dropTransport, dispose } = harness({ texts, versions });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         versions.set(URI_A, 9);
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: asModelVersion(5), baseEpoch: EPOCH });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('writes again only the documents of a set that the re-open lost', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
            ]
         });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([
            { method: 'updates', clientId: 'panel', updates: [{ uri: URI_A, baseVersion: 1 }] }
         ]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('pairs each answer of a set written again with its own document', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         // B first, alone, so the session met B before A.
         const single = await panel.updateDocument({
            uri: URI_B,
            model: 'single-b',
            baseVersion: openedB.model!.version,
            baseEpoch: openedB.epoch
         });
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: single.model!.version, baseEpoch: single.epoch }
            ]
         });

         dropTransport();
         texts.set(URI_A, 'clean');
         texts.set(URI_B, 'clean');
         await panel.connected();
         expect(of(calls, 'updates')).toHaveLength(2);

         // Each record holds its own document's answer, so both still hold
         // their write.
         const again = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(again), 'update', 'updates')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('writes nothing of a set one of whose documents cannot be re-opened', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
            ]
         });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         texts.set(URI_B, 'clean');
         behaviour.failOpens = new Set([URI_B]);
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_RESTORE_FAILED.code, DATA_SESSION_UNSAVED_LOST.code]);
         expect(port.reported[1].message.params).toEqual({ uris: URI_A });
      } finally {
         dispose();
      }
   });

   it('reports a write answered without a model, and keeps it below every version', async () => {
      const behaviour: ServerBehaviour = { texts: new Map([[URI_A, 'clean']]) };
      const { connection, port, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         behaviour.answerWithoutModel = true;

         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_ANSWER_WITHOUT_MODEL.code]);
         expect(port.reported[0].message.params).toEqual({ uri: URI_A });
      } finally {
         dispose();
      }
   });

   it('reports a document whose re-open failed in its watch as not restored, and sends no close', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const reconnect = calls.length;
         behaviour.failWatch = true;
         const restored: unknown[] = [];
         panel.onDidRestoreDocument(event => restored.push(event));

         dropTransport();
         await panel.connected();
         await waitFor(() => restored.length > 0, { message: 'no restore event' });

         expect(of(calls.slice(reconnect), 'open', 'watch', 'close').map(call => `${call.method} ${call.uri}`)).toEqual([
            `open ${URI_A}`,
            `watch ${URI_A}`
         ]);
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_RESTORE_FAILED.code]);
         expect(restored).toEqual([{ uri: URI_A, reopened: false }]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write sent again that fails without a conflict, and reports it as not restored', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         dropTransport();
         texts.set(URI_A, 'clean');
         behaviour.refuseUpdates = 'error';
         await panel.connected();
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_RESTORE_FAILED.code]);

         // The next restore decides again, and writes it.
         behaviour.refuseUpdates = undefined;
         const again = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(again), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toHaveLength(1);
      } finally {
         dispose();
      }
   });

   it('counts a write a restore sends again as in flight until it answers', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;
         const held = gate();
         behaviour.updateGate = held.promise;

         dropTransport();
         texts.set(URI_A, 'clean');
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'update').length === 1, { message: 'the restore never wrote again' });
         expect(panel.hasWritesInFlight).toBe(true);

         held.release();
         await restoring;
         expect(panel.hasWritesInFlight).toBe(false);
      } finally {
         dispose();
      }
   });

   it('counts a set a restore sends again as in flight until it answers', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
            ]
         });
         const before = calls.length;
         const held = gate();
         behaviour.updatesGate = held.promise;

         dropTransport();
         texts.set(URI_A, 'clean');
         texts.set(URI_B, 'clean');
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'updates').length === 1, { message: 'the restore never wrote the set again' });
         expect(panel.hasWritesInFlight).toBe(true);

         held.release();
         await restoring;
         expect(panel.hasWritesInFlight).toBe(false);
      } finally {
         dispose();
      }
   });

   it('leaves out a document closed while the restore runs, and writes nothing to it', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;

         dropTransport();
         texts.set(URI_A, 'clean');
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1, { message: 'the restore never re-opened' });
         const closing = panel.closeDocument({ uri: URI_A });
         await tick();
         held.release();
         await restoring;
         await closing;

         expect(of(calls.slice(before), 'update')).toEqual([]);
         // The restore closes what it re-opened, and the caller's close then finds nothing open.
         expect(of(calls.slice(before), 'close').map(call => call.uri)).toEqual([URI_A, URI_A]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('writes nothing for a session disposed while its restore runs', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;

         dropTransport();
         texts.set(URI_A, 'clean');
         const restoring = panel.connected().catch(() => undefined);
         await waitFor(() => of(calls.slice(before), 'open').length === 1, { message: 'the restore never re-opened' });
         panel.dispose();
         held.release();
         await restoring;
         await waitFor(() => of(calls.slice(before), 'closeSession').length === 1, { message: 'the session never ended' });

         expect(of(calls.slice(before), 'update')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write that answered while a save of the document ran', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const saving = gate();
      const behaviour: ServerBehaviour = { texts, saveGate: saving.promise };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const saved = panel.saveDocument({ uri: URI_A, model: 'clean', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'save').length === 1, { message: 'the save never reached the server' });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         saving.release();
         await saved;
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps no record of a write that answered after a save of the document at its version', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const held = gate();
      const behaviour: ServerBehaviour = { texts, versions, updateGate: held.promise };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const late = panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'update').length === 1, { message: 'the write never reached the server' });
         // The save persists the write, whose answer then comes last.
         versions.set(URI_A, 2);
         await panel.saveDocument({ uri: URI_A, model: 'edited', baseVersion: 'any' });
         held.release();
         await late;
         const before = calls.length;

         // The re-open finds another client's text, which a record of the
         // saved write would report as the write lost.
         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();

         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write whose answer comes after a repeat open at its version', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const held = gate();
      const behaviour: ServerBehaviour = { texts, versions, updateGate: held.promise };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const late = panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'update').length === 1, { message: 'the write never reached the server' });
         // The write is applied, and a repeat open answers at its version first.
         versions.set(URI_A, 2);
         texts.set(URI_A, 'edited');
         await panel.withOpenDocument({ uri: URI_A }, () => undefined);
         held.release();
         await late;
         const before = calls.length;

         // A restarted server, whose file still holds the base text.
         dropTransport();
         texts.set(URI_A, 'clean');
         versions.set(URI_A, 1);
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps no record of a write that a persist of the document saved', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const edited = await panel.updateDocument({
            uri: URI_A,
            model: 'edited',
            baseVersion: opened.model!.version,
            baseEpoch: opened.epoch
         });
         await panel.persistDocument({ uri: URI_A, baseVersion: edited.model!.version, baseEpoch: edited.epoch });
         const before = calls.length;

         // The re-open finds another client's text, which a record of the
         // persisted write would report as the write lost.
         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();

         expect(of(calls, 'persist')).toEqual([{ method: 'persist', clientId: 'panel', uri: URI_A, baseVersion: edited.model!.version }]);
         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write that landed after a persist took its text, whatever order they answer in', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const held = gate();
      const behaviour: ServerBehaviour = { texts, versions, updateGate: held.promise, persistedVersions: new Map([[URI_A, 1]]) };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const late = panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'update').length === 1, { message: 'the write never reached the server' });
         // The persist wrote the text at version 1, and the write lands at 2
         // before the persist answers with the model built from it.
         versions.set(URI_A, 2);
         texts.set(URI_A, 'edited');
         await panel.persistDocument({ uri: URI_A, baseVersion: 'any' });
         held.release();
         await late;
         const before = calls.length;

         // A restarted server, whose file holds what the persist wrote.
         dropTransport();
         texts.set(URI_A, 'clean');
         versions.set(URI_A, 1);
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('drops the record of a write that answered while a persist ran, when the persist wrote it', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const updating = gate();
      const persisting = gate();
      const behaviour: ServerBehaviour = {
         texts,
         versions,
         updateGate: updating.promise,
         persistGate: persisting.promise,
         persistedVersions: new Map([[URI_A, 2]])
      };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const write = panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'update').length === 1, { message: 'the write never reached the server' });
         const persisted = panel.persistDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'persist').length === 1, { message: 'the persist never reached the server' });
         // The write lands at 2, the persist takes it, and the write answers
         // while the persist is still writing.
         versions.set(URI_A, 2);
         updating.release();
         await write;
         persisting.release();
         await persisted;
         const before = calls.length;

         // The re-open finds another client's text, which a record of the
         // persisted write would report as the write lost.
         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();

         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write applied after a save of the document', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.saveDocument({ uri: URI_A, model: 'clean', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps no record of a write after a save that answered at the version the write left unchanged', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts, versions });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         versions.set(URI_A, 2);
         await panel.saveDocument({ uri: URI_A, model: 'saved', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         // The server holds the text already, so the write mints no version.
         await panel.updateDocument({ uri: URI_A, model: 'saved', baseVersion: asModelVersion(2), baseEpoch: EPOCH });
         const before = calls.length;

         // The re-open finds another client's text, which a record of the
         // write would report as the write lost.
         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();

         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write to a restarted server numbered below the last save', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 5]]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts, versions });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.saveDocument({ uri: URI_A, model: 'clean', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         // The restarted server numbers afresh, below the save's v5.
         dropTransport();
         versions.set(URI_A, 1);
         await panel.connected();
         versions.set(URI_A, 2);
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: asModelVersion(1), baseEpoch: RESTARTED_EPOCH });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         versions.set(URI_A, 1);
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the later of two writes when a save answers between them', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const heldUpdate = gate();
      const heldSave = gate();
      const behaviour: ServerBehaviour = { texts, versions, updateGate: heldUpdate.promise, saveGate: heldSave.promise };
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const earlier = panel.updateDocument({
            uri: URI_A,
            model: 'earlier',
            baseVersion: opened.model!.version,
            baseEpoch: opened.epoch
         });
         await waitFor(() => of(calls, 'update').length === 1, { message: 'the first write never reached the server' });
         const saving = panel.saveDocument({ uri: URI_A, model: 'saved', baseVersion: 'any' });
         await waitFor(() => of(calls, 'save').length === 1, { message: 'the save never reached the server' });
         behaviour.updateGate = undefined;
         versions.set(URI_A, 6);
         await panel.updateDocument({ uri: URI_A, model: 'later', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         // The save answers v4 and the earlier write v5, both below the later
         // write's v6.
         versions.set(URI_A, 4);
         heldSave.release();
         await saving;
         versions.set(URI_A, 5);
         heldUpdate.release();
         await earlier;
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         versions.set(URI_A, 1);
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['later']);
      } finally {
         dispose();
      }
   });

   it('keeps the later of two writes of a document that answer out of order', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 1]]);
      const held = gate();
      const behaviour: ServerBehaviour = { texts, versions, updateGate: held.promise };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const first = panel.updateDocument({ uri: URI_A, model: 'first', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'update').length === 1, { message: 'the first write never reached the server' });
         behaviour.updateGate = undefined;
         versions.set(URI_A, 3);
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         versions.set(URI_A, 2);
         held.release();
         await first;
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('numbers from the re-opened version of a restarted server that kept the write', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 5]]);
      const { connection, calls, port, dropTransport, dispose } = harness({ texts, versions });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         versions.set(URI_A, 6);
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         dropTransport();
         versions.set(URI_A, 1);
         await panel.connected();
         versions.set(URI_A, 2);
         await panel.updateDocument({ uri: URI_A, model: 'later', baseVersion: asModelVersion(1), baseEpoch: RESTARTED_EPOCH });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['later']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('numbers from the answer of a write sent again to a restarted server', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 5]]);
      const behaviour: ServerBehaviour = { texts, versions };
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         versions.set(URI_A, 6);
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         // The re-open answers v1, and the write sent again v2.
         dropTransport();
         texts.set(URI_A, 'clean');
         versions.set(URI_A, 1);
         behaviour.beforeWatch = () => versions.set(URI_A, 2);
         await panel.connected();
         behaviour.beforeWatch = undefined;
         versions.set(URI_A, 3);
         await panel.updateDocument({ uri: URI_A, model: 'later', baseVersion: asModelVersion(2), baseEpoch: RESTARTED_EPOCH });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['later']);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('numbers from the re-opened version of a restarted server a write sent again failed on', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const versions = new Map([[URI_A, 5]]);
      const behaviour: ServerBehaviour = { texts, versions };
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         versions.set(URI_A, 6);
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         dropTransport();
         texts.set(URI_A, 'clean');
         versions.set(URI_A, 1);
         behaviour.refuseUpdates = 'error';
         await panel.connected();
         behaviour.refuseUpdates = undefined;
         versions.set(URI_A, 2);
         await panel.updateDocument({ uri: URI_A, model: 'later', baseVersion: asModelVersion(1), baseEpoch: RESTARTED_EPOCH });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['later']);
      } finally {
         dispose();
      }
   });

   it('drops the record of a write once its document turns clean, and keeps it while the document turns dirty', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, calls, port, dropTransport, notifyDirty, dispose } = harness({ texts, dirty: new Map() });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await notifyDirty(URI_A, true);
         await waitFor(() => connection.toldDirty.get(URI_A) === true, { message: 'the dirty flip never arrived' });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();
         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);

         // Another client saves the text with an edit of its own, and the
         // server restarts: the file holds neither the write nor its base,
         // yet nothing of the session's was lost.
         await notifyDirty(URI_A, false);
         await waitFor(() => connection.toldDirty.get(URI_A) === false, { message: 'the clean flip never arrived' });
         const again = calls.length;

         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();
         expect(of(calls.slice(again), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('drops the record of a write another client replaced while the connection held, and reports nothing', async () => {
      // Superseded before the answer, the answer names the other client's text
      // and nothing is reported; superseded after it, the same.
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, events, calls, port, dropTransport, notifyUpdated, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const heard = new Promise<void>(resolve => events.onDidUpdateDocument(() => resolve()));
         texts.set(URI_A, 'theirs');
         await notifyUpdated(URI_A, 'theirs', 'other');
         await heard;
         const before = calls.length;

         dropTransport();
         await panel.connected();
         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the record of a write through its own echo, an event holding its text and a rebuild', async () => {
      // The echo of an earlier write of its own arrives late, with that
      // write's text. An integrity repair already in the write's answer
      // arrives under the integrity author with the answered text. Neither
      // replaced the write.
      const texts = new Map([[URI_A, 'clean']]);
      const { connection, events, calls, dropTransport, notifyUpdated, dispose } = harness({ texts });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         let heard = 0;
         events.onDidUpdateDocument(() => heard++);
         await notifyUpdated(URI_A, 'an earlier write', 'panel');
         await notifyUpdated(URI_A, 'edited', 'integrity');
         await notifyUpdated(URI_A, 'other text', 'unknown', 'rebuilt');
         await waitFor(() => heard === 3, { message: 'the update events never arrived' });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();
         expect(of(calls.slice(before), 'update').map(call => call.model)).toEqual(['edited']);
      } finally {
         dispose();
      }
   });

   it('drops the record of a write once its document turns clean under the URI the server keys it by', async () => {
      const spelled = 'file:///C:/ws/a.x';
      const canonical = 'file:///c%3A/ws/a.x';
      const texts = new Map([[spelled, 'clean']]);
      const { connection, calls, port, dropTransport, notifyDirty, dispose } = harness({
         texts,
         canonical: uri => (uri === spelled ? canonical : uri)
      });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: spelled });
         await panel.updateDocument({ uri: spelled, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await notifyDirty(canonical, false);
         await waitFor(() => connection.toldDirty.get(canonical) === false, { message: 'the clean flip never arrived' });
         const before = calls.length;

         dropTransport();
         texts.set(spelled, 'theirs');
         await panel.connected();
         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('drops the record of a write once its document turns clean under the URI its re-open named', async () => {
      const spelled = 'file:///ws/link/a.x';
      const moved = 'file:///ws/moved/a.x';
      let target = 'file:///ws/target/a.x';
      const texts = new Map([[spelled, 'clean']]);
      const { connection, calls, port, dropTransport, notifyDirty, dispose } = harness({
         texts,
         dirty: new Map(),
         canonical: uri => (uri === spelled ? target : uri)
      });
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: spelled });
         await panel.updateDocument({ uri: spelled, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });

         // The server resolves the caller's URI to another file after the
         // drop, as a link retargeted meanwhile does.
         dropTransport();
         target = moved;
         await panel.connected();
         await notifyDirty(moved, false);
         await waitFor(() => connection.toldDirty.get(moved) === false, { message: 'the clean flip never arrived' });
         const before = calls.length;

         dropTransport();
         texts.set(spelled, 'theirs');
         await panel.connected();
         expect(of(calls.slice(before), 'update')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('keeps the URI the last open of a document named until it closes, fails to re-open, or the session detaches', async () => {
      const behaviour: ServerBehaviour = { canonical: uri => `${uri}#served` };
      const { connection, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         await panel.openDocument({ uri: URI_C });

         await panel.closeDocument({ uri: URI_A });
         expect([...serverUrisOf(panel)]).toEqual([
            [URI_B, `${URI_B}#served`],
            [URI_C, `${URI_C}#served`]
         ]);

         // The re-open names another URI, which replaces the first.
         behaviour.failOpens = new Set([URI_C]);
         behaviour.canonical = uri => `${uri}#moved`;
         dropTransport();
         await panel.connected();
         expect([...serverUrisOf(panel)]).toEqual([[URI_B, `${URI_B}#moved`]]);

         panel.detach();
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('keeps a re-opened document whose deletion under the restarted key was sent before the re-open began', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, events, notifyDeleted, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         // The restarted server keys the document anew, so no live handler matches its deletion.
         behaviour.canonical = uri => `${uri}#moved`;
         behaviour.sent = { sequence: 1 };
         const held = gate();
         behaviour.openGate = held.promise;
         const before = calls.length;
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1, { message: 'the restore never re-opened' });
         const heard = new Promise<void>(resolve => {
            const subscription = events.onDidDeleteDocument(() => {
               subscription.dispose();
               resolve();
            });
         });
         await notifyDeleted(`${URI_A}#moved`, 'other', 1);
         await heard;
         behaviour.openGate = undefined;
         held.release();
         await restoring;

         expect({ open: [...serverUrisOf(panel)], closes: of(calls.slice(before), 'close').length }).toEqual({
            open: [[URI_A, `${URI_A}#moved`]],
            closes: 0
         });
      } finally {
         dispose();
      }
   });

   it('watches in a second request on a server that ignores watch, for an open, a create and a re-open', async () => {
      const behaviour: ServerBehaviour = { ignoresWatch: true };
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.createDocument({ uri: URI_B, text: 'created' });
         const before = calls.length;
         dropTransport();
         await panel.connected();

         const sent = (from: number): string[] =>
            of(calls.slice(from), 'open', 'create', 'watch').map(call => `${call.method} ${call.uri}`);
         expect({ opened: sent(0).slice(0, 4), restored: sent(before) }).toEqual({
            opened: [`open ${URI_A}`, `watch ${URI_A}`, `create ${URI_B}`, `watch ${URI_B}`],
            restored: [`open ${URI_A}`, `watch ${URI_A}`, `open ${URI_B}`, `watch ${URI_B}`]
         });
      } finally {
         dispose();
      }
   });

   it('reads a re-opened document again after a restore only on a server that ignores watch', async () => {
      const restoreReads = async (ignoresWatch: boolean): Promise<string[]> => {
         const behaviour: ServerBehaviour = { ignoresWatch, texts: new Map([[URI_A, 'initial']]) };
         const { connection, dropTransport, dispose } = harness(behaviour, 10_000);
         try {
            const panel = connection.createSession('panel', 'panel');
            await panel.openDocument({ uri: URI_A });
            const reads: string[] = [];
            behaviour.beforeRead = uri => reads.push(uri);
            dropTransport();
            await panel.connected();
            return reads;
         } finally {
            dispose();
         }
      };

      expect({ watching: await restoreReads(false), ignoring: await restoreReads(true) }).toEqual({ watching: [], ignoring: [URI_A] });
   });

   it('closes and unwatches an open whose watch fails on a server that ignores watch', async () => {
      const { connection, calls, dispose } = harness({ ignoresWatch: true, failWatch: true }, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await expect(panel.openDocument({ uri: URI_A })).rejects.toThrow('watch refused');

         expect({
            calls: of(calls, 'open', 'watch', 'close', 'unwatch').map(call => call.method),
            records: serverUrisOf(panel).size
         }).toEqual({
            calls: ['open', 'watch', 'close', 'unwatch'],
            records: 0
         });
      } finally {
         dispose();
      }
   });

   it('re-opens each document with the options its first open passed, until it closes or fails to re-open', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 10_000);
      const reopened = (before: number): [string | undefined, unknown][] =>
         of(calls.slice(before), 'open').map(call => [call.uri, call.options]);
      try {
         const panel = connection.createSession('panel', 'panel');
         // A failed open records nothing; the server keeps a repeat open's
         // first options, and so does the session.
         behaviour.failOpens = new Set([URI_A]);
         await expect(panel.openDocument({ uri: URI_A, options: { mode: 'failed' } })).rejects.toThrow('open refused');
         expect(openOptionsOf(panel).has(URI_A)).toBe(false);
         behaviour.failOpens = undefined;
         await panel.openDocument({ uri: URI_A, options: { mode: 'first' } });
         await panel.openDocument({ uri: URI_A, options: { mode: 'repeat' } });
         await panel.openDocument({ uri: URI_B, options: { mode: 'b' } });
         await panel.openDocument({ uri: URI_C, options: { mode: 'c' } });

         let before = calls.length;
         dropTransport();
         await panel.connected();
         expect(reopened(before)).toEqual([
            [URI_A, { mode: 'first' }],
            [URI_B, { mode: 'b' }],
            [URI_C, { mode: 'c' }]
         ]);

         // A closed document's next open passes its own options; one closed
         // while the restore runs is left out, its options with it.
         await panel.closeDocument({ uri: URI_A });
         expect(openOptionsOf(panel).has(URI_A)).toBe(false);
         await panel.openDocument({ uri: URI_A, options: { mode: 'reopened' } });
         before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1, { message: 'the restore never re-opened' });
         const closing = panel.closeDocument({ uri: URI_C });
         await tick();
         behaviour.openGate = undefined;
         held.release();
         await restoring;
         await closing;
         expect(reopened(before)).toEqual([
            [URI_B, { mode: 'b' }],
            [URI_A, { mode: 'reopened' }]
         ]);
         expect(openOptionsOf(panel).has(URI_C)).toBe(false);

         // A failed re-open forgets the document with its options.
         behaviour.failOpens = new Set([URI_B]);
         dropTransport();
         await panel.connected();
         expect(openOptionsOf(panel).has(URI_B)).toBe(false);
         behaviour.failOpens = undefined;
         await panel.openDocument({ uri: URI_B });
         before = calls.length;
         dropTransport();
         await panel.connected();
         expect(reopened(before)).toEqual([
            [URI_A, { mode: 'reopened' }],
            [URI_B, undefined]
         ]);
      } finally {
         dispose();
      }
   });

   it('re-opens with the options of the open sent first, when a later open of the URI answers first', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         // The server keeps the options of the open that arrives first, and a
         // second open joins it.
         const held = gate();
         behaviour.openGate = held.promise;
         const first = panel.openDocument({ uri: URI_A, options: { mode: 'first' } });
         await waitFor(() => of(calls, 'open').length === 1, { message: 'the first open was never sent' });
         behaviour.openGate = undefined;
         await panel.openDocument({ uri: URI_A, options: { mode: 'second' } });
         held.release();
         await first;
         expect([...openOptionsOf(panel)]).toEqual([[URI_A, { mode: 'first' }]]);

         const before = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(before), 'open').map(call => call.options)).toEqual([{ mode: 'first' }]);
      } finally {
         dispose();
      }
   });

   it('keeps the options of the open sent first when a later open of the URI fails on its own', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         const held = gate();
         behaviour.openGate = held.promise;
         const first = panel.openDocument({ uri: URI_A, options: { mode: 'first' } });
         await waitFor(() => of(calls, 'open').length === 1, { message: 'the first open was never sent' });
         behaviour.openGate = undefined;
         behaviour.failWatch = true;
         await expect(panel.openDocument({ uri: URI_A, options: { mode: 'second' } })).rejects.toThrow('watch refused');
         behaviour.failWatch = false;
         held.release();
         await first;
         expect([...openOptionsOf(panel)]).toEqual([[URI_A, { mode: 'first' }]]);

         const before = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(before), 'open').map(call => call.options)).toEqual([{ mode: 'first' }]);
      } finally {
         dispose();
      }
   });

   it('keeps the options of a failed first open while a later open of the URI holds it open', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         const held = gate();
         behaviour.openGate = held.promise;
         const first = panel.openDocument({ uri: URI_A, options: { mode: 'first' } });
         await waitFor(() => of(calls, 'open').length === 1, { message: 'the first open was never sent' });
         behaviour.openGate = undefined;
         await panel.openDocument({ uri: URI_A, options: { mode: 'second' } });
         behaviour.failWatch = true;
         held.release();
         await expect(first).rejects.toThrow('watch refused');
         behaviour.failWatch = false;
         expect([...openOptionsOf(panel)]).toEqual([[URI_A, { mode: 'first' }]]);

         const before = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(before), 'open').map(call => call.options)).toEqual([{ mode: 'first' }]);
      } finally {
         dispose();
      }
   });

   it('re-opens with the options of a later open of the URI that the server took after the first open failed', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         // The first open fails on the server before the second reaches it,
         // so the server opens the document afresh with the second's options.
         const first = gate();
         behaviour.openGate = first.promise;
         behaviour.failOpens = new Set([URI_A]);
         const failing = panel.openDocument({ uri: URI_A, options: { mode: 'first' } });
         await waitFor(() => of(calls, 'open').length === 1, { message: 'the first open was never sent' });
         const second = gate();
         behaviour.openGate = second.promise;
         const opening = panel.openDocument({ uri: URI_A, options: { mode: 'second' } });
         await waitFor(() => of(calls, 'open').length === 2, { message: 'the second open was never sent' });
         first.release();
         await expect(failing).rejects.toThrow('open refused');
         behaviour.failOpens = undefined;
         behaviour.openGate = undefined;
         second.release();
         await opening;

         const before = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(before), 'open').map(call => call.options)).toEqual([{ mode: 'second' }]);
      } finally {
         dispose();
      }
   });

   it('re-opens with the options of an open sent after a close, not of the open from before the close still under way', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, 50);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         behaviour.openGate = held.promise;
         const before = panel.openDocument({ uri: URI_A, options: { mode: 'before' } });
         await waitFor(() => of(calls, 'open').length === 1, { message: 'the first open was never sent' });
         behaviour.openGate = undefined;
         // The close outwaits the held open, marks it and goes to the server
         // first; the open after it is the one the server keeps.
         await panel.closeDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_A, options: { mode: 'after' } });
         expect([...openOptionsOf(panel)]).toEqual([[URI_A, { mode: 'after' }]]);
         held.release();
         await before;

         const sent = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(sent), 'open').map(call => call.options)).toEqual([{ mode: 'after' }]);
      } finally {
         held.release();
         dispose();
      }
   });

   it('restores every other session and watch, and stays usable, when one session fails to reconnect', async () => {
      class RefusingSession extends DataSession<ProbeElement> {
         override reconnect(): void {
            throw new Error('reconnect refused');
         }
      }
      const { logger, lines } = capturingLogger();
      const { connection, calls, port, dropTransport, dispose } = harness(
         {},
         undefined,
         undefined,
         undefined,
         logger,
         (clientId, host, label) =>
            label === 'refusing' ? new RefusingSession(clientId, host, label) : new DataSession<ProbeElement>(clientId, host, label)
      );
      try {
         await connection.createSession('refusing', 'refusing').connected();
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const watch = await connection.watchDocument(URI_B);
         const before = calls.length;

         dropTransport();

         await waitFor(
            () =>
               of(calls.slice(before), 'watch').some(call => call.clientId === 'panel') &&
               of(calls.slice(before), 'watch').some(call => call.uri === URI_B),
            { message: 'the other session or the watch never came back' }
         );
         await connection.connected();
         const errors = lines.filter(line => line.level === 'error').map(line => line.message);
         expect(errors.length).toBeGreaterThan(0);
         expect(errors.every(message => message.includes('refusing'))).toBe(true);
         expect(port.reported.length).toBe(errors.length);
         expect(port.reported.every(report => report.message.code === DATA_CONNECTION_SESSION_RESTORE_FAILED.code)).toBe(true);
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
         await panel.connected();
      } finally {
         dispose();
      }
   });

   it('restores a session with documents open once a later connection is ready, after its reconnect failed at readiness', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         behaviour.readyGate = refusedReadiness();

         dropTransport();
         await waitFor(() => port.reported.length > 0, { message: 'the failed reconnect was never reported' });
         behaviour.readyGate = undefined;
         await connection.createSession('tree', 'tree').openDocument({ uri: URI_B });

         await waitFor(() => of(calls.slice(before), 'watch').some(call => call.clientId === 'panel'), {
            message: 'the panel never restored on the healthy connection'
         });
         expect(of(calls.slice(before), 'open').filter(call => call.clientId === 'panel')).toEqual([
            { method: 'open', clientId: 'panel', uri: URI_A }
         ]);
         await panel.connected();
      } finally {
         dispose();
      }
   });

   it('sends no session close over the dropped connection when disposed before it restored', async () => {
      const { connection, calls, dropTransport, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });

         dropTransport();
         panel.dispose();
         await tick(5);

         // The server ended the session when the connection dropped, and a fresh
         // connection just to end it again would register nothing to end.
         expect(of(calls, 'closeSession')).toEqual([]);
         expect(of(calls, 'createSession')).toHaveLength(1);
      } finally {
         dispose();
      }
   });
});

/** A logger whose derived loggers all keep the lines they emit in `lines`. */
function capturingLogger(): { logger: Logger; lines: { level: LogLevel; message: string }[] } {
   const lines: { level: LogLevel; message: string }[] = [];
   class Capturing extends NoopLogger {
      protected override emit(level: LogLevel, _label: string, message: string): void {
         lines.push({ level, message });
      }
   }
   return { logger: new Capturing(), lines };
}

/** A readiness gate that refuses, handled so it is not reported before the server awaits it. */
function refusedReadiness(): Promise<void> {
   const refused = Promise.reject(new Error('not ready'));
   refused.catch(() => undefined);
   return refused;
}

describe('DataConnection.onDidReconnect', () => {
   it('fires once per reconnect, and not for the first connection', async () => {
      const { connection, calls, dropTransport, dispose } = harness();
      try {
         let fired = 0;
         connection.onDidReconnect(() => {
            fired++;
            // What a watcher does on the event: ask the server again.
            void connection
               .connected()
               .then(server => server.watchModelDocument({ uri: URI_C, clientId: 'reader' }))
               // Still unanswered when the test disposes the connection.
               .catch(() => undefined);
         });
         await connection.watchDocument(URI_A);
         expect(fired).toBe(0);
         const before = calls.length;

         dropTransport();
         await waitFor(() => of(calls.slice(before), 'watch').some(call => call.uri === URI_C), {
            message: 'the reconnect never fired'
         });

         expect(fired).toBe(1);
         expect(of(calls.slice(before), 'watch').map(call => call.uri)).toEqual([URI_A, URI_C]);
      } finally {
         dispose();
      }
   });

   it('fires once a later connection is ready after a reconnect failed at readiness', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         let fired = 0;
         connection.onDidReconnect(() => fired++);
         await connection.watchDocument(URI_A);
         behaviour.readyGate = refusedReadiness();

         dropTransport();
         await waitFor(() => port.reported.length > 0, { message: 'the failed reconnect was never reported' });
         expect(fired).toBe(0);
         behaviour.readyGate = undefined;
         await connection.connected();

         expect(fired).toBe(1);
         await waitFor(() => of(calls, 'watch').length === 2, { message: 'the watch never came back' });
      } finally {
         dispose();
      }
   });

   it('keeps the connection usable when a listener throws', async () => {
      const { connection, dropTransport, dispose } = harness();
      try {
         await connection.connected();
         connection.onDidReconnect(() => {
            throw new Error('listener refused');
         });
         const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

         dropTransport();
         await tick(5);

         await expect(connection.connected()).resolves.toBeDefined();
         error.mockRestore();
      } finally {
         dispose();
      }
   });
});

describe('DataConnection.watchDocument', () => {
   const watcherOf = (calls: readonly ServerCall[]): string => of(calls, 'watch')[0].clientId;

   it('watches under an id of its own, registering and opening nothing, and unwatches on dispose', async () => {
      const { connection, calls, dispose } = harness();
      try {
         const watch = await connection.watchDocument(URI_A, 'outline');

         const watcher = watcherOf(calls);
         expect(watcher).toMatch(/^outline#/);
         expect(calls).toEqual([{ method: 'watch', clientId: watcher, uri: URI_A }]);
         expect(connection.liveSessions).toEqual([]);

         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
         expect(of(calls, 'unwatch')).toEqual([{ method: 'unwatch', clientId: watcher, uri: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('rejects when the watch fails, and watches nothing after a drop', async () => {
      const { connection, calls, dropTransport, dispose } = harness({ failWatch: true });
      try {
         await expect(connection.watchDocument(URI_A)).rejects.toThrow(/watch refused/);
         expect(connection.watchesInFlight).toBe(0);
         const before = calls.length;

         dropTransport();
         await tick(5);

         expect(calls.slice(before)).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('rejects, and sends no watch, when the connection is disposed before it is ready', async () => {
      const ready = gate();
      const { connection, calls, port, dispose } = harness({ readyGate: ready.promise });
      try {
         const watching = connection.watchDocument(URI_A);

         connection.dispose();
         ready.release();

         await expect(watching).rejects.toThrow();
         expect(of(calls, 'watch')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         ready.release();
         dispose();
      }
   });

   it('watches again under the same id after a dropped connection, without a call of its own', async () => {
      const { connection, calls, dropTransport, dispose } = harness();
      try {
         const watch = await connection.watchDocument(URI_A);
         const watcher = watcherOf(calls);
         const before = calls.length;

         dropTransport();

         await waitFor(() => of(calls.slice(before), 'watch').length === 1, { message: 'the watch never came back' });
         expect(calls.slice(before)).toEqual([{ method: 'watch', clientId: watcher, uri: URI_A }]);
         watch.dispose();
      } finally {
         dispose();
      }
   });

   it('watches nothing again after a drop once disposed, and reports nothing', async () => {
      const { connection, calls, port, dropTransport, dispose } = harness();
      try {
         const watch = await connection.watchDocument(URI_A);
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
         const before = calls.length;

         dropTransport();
         await tick(5);

         expect(calls.slice(before)).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('tells the client a watched document turned clean while its connection was down', async () => {
      const dirty = new Map([[URI_A, true]]);
      const { connection, events, calls, dropTransport, notifyDirty, dispose } = harness({ dirty });
      try {
         const flips: boolean[] = [];
         events.onDidChangeDocumentDirty(event => flips.push(event.text?.dirty ?? false));
         const watch = await connection.watchDocument(URI_A);
         await notifyDirty(URI_A, true);
         await waitFor(() => connection.toldDirty.get(URI_A) === true, { message: 'the dirty flip never arrived' });

         // Saved by another client while this connection was down.
         dirty.set(URI_A, false);
         dropTransport();

         await waitFor(() => connection.toldDirty.get(URI_A) === false, { message: 'the clean state never reached the client' });
         expect(flips).toEqual([true, false]);
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
      } finally {
         dispose();
      }
   });

   it('tells the client nothing again after a reconnect for a watched document whose dirty state held', async () => {
      const { connection, events, calls, dropTransport, notifyDirty, dispose } = harness({ dirty: new Map([[URI_A, true]]) });
      try {
         const flips: boolean[] = [];
         events.onDidChangeDocumentDirty(event => flips.push(event.text?.dirty ?? false));
         const watch = await connection.watchDocument(URI_A);
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1, { message: 'the dirty flip never arrived' });

         dropTransport();
         await waitFor(() => of(calls, 'watch').length === 2, { message: 'the watch never came back' });
         await tick(10);

         expect(flips).toEqual([true]);
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
      } finally {
         dispose();
      }
   });

   it('tells the client a watched document turned clean while its connection was down, after another watch of it was disposed', async () => {
      const dirty = new Map([[URI_A, true]]);
      const { connection, events, calls, dropTransport, notifyDirty, dispose } = harness({ dirty });
      try {
         const flips: boolean[] = [];
         events.onDidChangeDocumentDirty(event => flips.push(event.text?.dirty ?? false));
         const first = await connection.watchDocument(URI_A);
         const second = await connection.watchDocument(URI_A);
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1, { message: 'the dirty flip never arrived' });
         first.dispose();
         await waitFor(() => of(calls, 'unwatch').length === 1);

         dirty.set(URI_A, false);
         dropTransport();

         await waitFor(() => flips.length === 2, { message: 'the clean state never reached the client' });
         expect(flips).toEqual([true, false]);
         second.dispose();
         await waitFor(() => of(calls, 'unwatch').length === 2);
      } finally {
         dispose();
      }
   });

   it('tells the client a watched document turned clean while its connection was down, after a session closed it', async () => {
      const dirty = new Map([[URI_A, true]]);
      const { connection, events, calls, dropTransport, notifyDirty, dispose } = harness({ dirty });
      try {
         const flips: boolean[] = [];
         events.onDidChangeDocumentDirty(event => flips.push(event.text?.dirty ?? false));
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const watch = await connection.watchDocument(URI_A);
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1, { message: 'the dirty flip never arrived' });
         await panel.closeDocument({ uri: URI_A });

         dirty.set(URI_A, false);
         dropTransport();

         await waitFor(() => flips.length === 2, { message: 'the clean state never reached the client' });
         expect(flips).toEqual([true, false]);
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
      } finally {
         dispose();
      }
   });

   it('keeps a document watched whose dirty state the client throws on', async () => {
      const events = new DataEvents<ProbeElement>();
      events.onDocumentDirtyChanged = () => {
         throw new Error('listener failed');
      };
      const { connection, calls, dropTransport, dispose } = harness({ dirty: new Map([[URI_A, true]]) }, undefined, events);
      try {
         const watch = await connection.watchDocument(URI_A);
         dropTransport();
         await waitFor(() => of(calls, 'watch').length === 2);
         await tick(10);

         // Still kept: the next reconnect watches it once more.
         dropTransport();
         await waitFor(() => of(calls, 'watch').length === 3);
         await tick(10);
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);
      } finally {
         dispose();
      }
   });

   it('sends and logs no unwatch on a connection that dropped before it was ready', async () => {
      const { logger, lines } = capturingLogger();
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, undefined, undefined, undefined, logger);
      const previousLevel = Logger.getLevel();
      Logger.setLevel('debug');
      try {
         const watch = await connection.watchDocument(URI_A);
         // Never ready, as in the test above.
         behaviour.readyGate = new Promise<void>(() => undefined);
         let asked = false;
         behaviour.beforeReady = () => {
            asked = true;
         };
         dropTransport();
         // Its readiness request written, so the drop below destroys no queued write.
         await waitFor(() => asked, { message: 'the reconnect never asked for readiness' });

         watch.dispose();
         dropTransport();
         await tick(10);

         expect(lines.filter(line => line.message.startsWith('Unwatch'))).toEqual([]);
         expect(of(calls, 'unwatch')).toEqual([]);
      } finally {
         Logger.setLevel(previousLevel);
         dispose();
      }
   });

   it('opens no further connection once the last watch is disposed while a reconnect is under way', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, port, dropTransport, dispose } = harness(behaviour);
      try {
         const watch = await connection.watchDocument(URI_A);
         // Never ready: an answer on a pipe the test has dropped would fail
         // its write, and the drop alone ends the wait on the client side.
         behaviour.readyGate = new Promise<void>(() => undefined);
         let asked = false;
         behaviour.beforeReady = () => {
            asked = true;
         };
         dropTransport();
         // Its readiness request written, so the drop below destroys no queued write.
         await waitFor(() => asked, { message: 'the reconnect never asked for readiness' });

         watch.dispose();
         dropTransport();
         await tick(10);

         expect(port.connections).toHaveLength(2);
      } finally {
         dispose();
      }
   });

   it('opens no connection to unwatch a watch disposed while its connection is down', async () => {
      const { connection, calls, port, dropTransport, dispose } = harness();
      try {
         const watch = await connection.watchDocument(URI_A);
         const before = calls.length;

         dropTransport();
         watch.dispose();
         await tick(5);

         expect(calls.slice(before)).toEqual([]);
         expect(port.connections).toHaveLength(1);
      } finally {
         dispose();
      }
   });

   it('sends no watch for one disposed while its connection comes back, and reports nothing', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      const ready = gate();
      try {
         const watch = await connection.watchDocument(URI_A);
         const before = calls.length;
         behaviour.readyGate = ready.promise;

         dropTransport();
         await tick(5);
         watch.dispose();
         ready.release();
         await connection.connected();
         await tick(5);

         expect(of(calls.slice(before), 'watch')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         ready.release();
         dispose();
      }
   });

   it('takes back a watch disposed as its connection becomes ready', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      const ready = gate();
      try {
         const watch = await connection.watchDocument(URI_A);
         const before = calls.length;
         behaviour.readyGate = ready.promise;
         dropTransport();
         await tick(5);

         const disposing = connection.connected().then(() => watch.dispose());
         ready.release();
         await disposing;
         await waitFor(() => of(calls.slice(before), 'unwatch').length > 0, { message: 'the watch was never taken back' });

         expect(of(calls.slice(before), 'watch', 'unwatch').at(-1)?.method).toBe('unwatch');
      } finally {
         ready.release();
         dispose();
      }
   });

   it('rejects, and sends no watch, when the connection is disposed just after it is ready', async () => {
      const ready = gate();
      const { connection, calls, dispose } = harness({ readyGate: ready.promise });
      try {
         // Waits on the same readiness as the watch, and runs first.
         const disposing = connection.connected().then(() => connection.dispose());
         const watching = connection.watchDocument(URI_A);
         ready.release();
         await disposing;

         await expect(watching).rejects.toThrow(/disposed/);
         expect(of(calls, 'watch')).toEqual([]);
      } finally {
         ready.release();
         dispose();
      }
   });

   it('rejects a first watch a drop cuts short, and does not watch it again', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         let dropped = false;
         behaviour.beforeWatch = () => {
            if (!dropped) {
               dropped = true;
               dropTransport();
            }
         };

         await expect(connection.watchDocument(URI_A)).rejects.toThrow();
         await connection.connected();
         await tick(5);

         expect(of(calls, 'watch')).toHaveLength(1);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a re-watch that fails after its handle was disposed', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      const answer = gate();
      try {
         const watch = await connection.watchDocument(URI_A);
         behaviour.watchGate = answer.promise;
         dropTransport();
         await waitFor(() => of(calls, 'watch').length === 2, { message: 'the re-watch never arrived' });

         watch.dispose();
         behaviour.failWatch = true;
         answer.release();
         await waitFor(() => of(calls, 'unwatch').length > 0);
         await tick(5);

         expect(port.reported).toEqual([]);
         expect(connection.watchesInFlight).toBe(0);
      } finally {
         answer.release();
         dispose();
      }
   });

   it('reports nothing for a re-watch the connection was disposed during', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      const answer = gate();
      try {
         await connection.watchDocument(URI_A);
         behaviour.watchGate = answer.promise;
         dropTransport();
         await waitFor(() => of(calls, 'watch').length === 2, { message: 'the re-watch never arrived' });

         connection.dispose();
         answer.release();
         await tick(5);

         expect(port.reported).toEqual([]);
      } finally {
         answer.release();
         dispose();
      }
   });

   it('reports only the failed readiness for a watch disposed while its connection fails to come back', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const watch = await connection.watchDocument(URI_A);
         const before = calls.length;
         let refuse!: (error: Error) => void;
         const refused = new Promise<void>((_resolve, reject) => {
            refuse = reject;
         });
         refused.catch(() => undefined);
         behaviour.readyGate = refused;
         dropTransport();
         await tick(5);

         watch.dispose();
         refuse(new Error('not ready'));
         await waitFor(() => port.reported.length > 0, { message: 'the failed reconnect was never reported' });
         await tick(5);

         expect(port.reported.map(report => report.message.code)).toEqual([DATA_SERVER_NOT_READY.code]);
         expect(of(calls.slice(before), 'watch', 'unwatch')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('watches again once a later connection is ready, after a reconnect failed at readiness', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const watch = await connection.watchDocument(URI_A);
         const watcher = watcherOf(calls);
         const before = calls.length;
         behaviour.readyGate = refusedReadiness();

         dropTransport();
         await waitFor(() => port.reported.length > 0, { message: 'the failed reconnect was never reported' });
         behaviour.readyGate = undefined;
         await connection.createSession('panel', 'panel').openDocument({ uri: URI_B });

         await waitFor(() => of(calls.slice(before), 'watch').some(call => call.uri === URI_A), {
            message: 'the watch never came back on the healthy connection'
         });
         expect(of(calls.slice(before), 'watch').find(call => call.uri === URI_A)).toEqual({
            method: 'watch',
            clientId: watcher,
            uri: URI_A
         });
         // Once, by the connection: the watch's own attempt is not reported again.
         expect(port.reported.map(report => report.message.code)).toEqual([DATA_SERVER_NOT_READY.code]);
         watch.dispose();
      } finally {
         dispose();
      }
   });

   it('logs no re-watch for a watch disposed before the re-watch answered', async () => {
      const { logger, lines } = capturingLogger();
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour, undefined, undefined, undefined, logger);
      const answer = gate();
      const previousLevel = Logger.getLevel();
      Logger.setLevel('debug');
      try {
         const watch = await connection.watchDocument(URI_A, 'outline');
         const watcher = watcherOf(calls);
         behaviour.watchGate = answer.promise;
         dropTransport();
         await waitFor(() => of(calls, 'watch').length === 2, { message: 'the re-watch never arrived' });

         watch.dispose();
         answer.release();
         await waitFor(() => of(calls, 'unwatch').length > 0);
         await tick(5);

         expect(lines.filter(line => line.message.includes(watcher))).toEqual([
            { level: 'debug', message: `Watch ${URI_A} as ${watcher}` },
            { level: 'debug', message: `Unwatch ${URI_A} as ${watcher}` }
         ]);
      } finally {
         Logger.setLevel(previousLevel);
         answer.release();
         dispose();
      }
   });

   it('logs placing a watch, placing it again after a drop, and taking it back', async () => {
      const { logger, lines } = capturingLogger();
      const { connection, calls, dropTransport, dispose } = harness({}, undefined, undefined, undefined, logger);
      const previousLevel = Logger.getLevel();
      Logger.setLevel('debug');
      try {
         const watch = await connection.watchDocument(URI_A, 'outline');
         const watcher = watcherOf(calls);
         dropTransport();
         // The line, not the server's receipt: it is logged once the answer is back.
         await waitFor(() => lines.some(line => line.message === `Watch ${URI_A} again as ${watcher}`), {
            message: 'the watch never came back'
         });
         watch.dispose();
         await waitFor(() => of(calls, 'unwatch').length > 0);

         expect(lines.filter(line => line.message.includes(watcher))).toEqual([
            { level: 'debug', message: `Watch ${URI_A} as ${watcher}` },
            { level: 'debug', message: `Watch ${URI_A} again as ${watcher}` },
            { level: 'debug', message: `Unwatch ${URI_A} as ${watcher}` }
         ]);
      } finally {
         Logger.setLevel(previousLevel);
         dispose();
      }
   });

   it('reports a watch it could not place again after a drop', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, port, dropTransport, dispose } = harness(behaviour);
      try {
         const watch = await connection.watchDocument(URI_A);
         behaviour.failWatch = true;

         dropTransport();

         await waitFor(() => port.reported.length > 0, { message: 'the failed watch was never reported' });
         expect(port.reported.map(report => report.message.code)).toEqual([DATA_CONNECTION_WATCH_RESTORE_FAILED.code]);
         expect(port.reported[0].message.text).toContain(URI_A);
         watch.dispose();
      } finally {
         dispose();
      }
   });

   it('reports nothing for a re-watch a later drop cut short, and watches again after that drop', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour);
      try {
         const watch = await connection.watchDocument(URI_A);
         const before = calls.length;
         let cutShort = false;
         behaviour.beforeWatch = () => {
            if (!cutShort) {
               cutShort = true;
               dropTransport();
            }
         };

         dropTransport();

         await waitFor(() => of(calls.slice(before), 'watch').length === 2, { message: 'the second drop never watched again' });
         await tick(5);
         expect(port.reported).toEqual([]);
         watch.dispose();
      } finally {
         dispose();
      }
   });
   /**
    * A port that hands every later generation one live connection, as one
    * over a channel does after its first connection was lost: the server
    * behind it keeps what a failed generation sent.
    */
   function sharedAfterDrop(options: {
      readonly failReady: () => boolean;
      readonly onReady?: () => void;
      readonly behaviour?: ServerBehaviour;
   }): {
      readonly connection: DataConnection<ProbeElement>;
      readonly calls: ServerCall[];
      readonly port: FakeDataPort;
      dropFirst(): void;
      dispose(): void;
   } {
      const calls: ServerCall[] = [];
      const first = makeDuplexConnectionPair();
      const shared = makeDuplexConnectionPair();
      recordingServer(first.left, calls, {}, EPOCH);
      recordingServer(shared.left, calls, options.behaviour ?? {}, 'epoch-2');
      let connects = 0;
      const port = makeFakeDataPort({ connect: () => (++connects === 1 ? first.right : shared.right) });
      class ThrowingConnection extends DataConnection<ProbeElement> {
         protected override generationReady(generation: RpcConnectionGeneration<DataServerProtocol<ProbeElement>>): void {
            super.generationReady(generation);
            if (options.failReady()) {
               throw new Error('not ready');
            }
         }
      }
      const connection = new ThrowingConnection(port, new DataEvents<ProbeElement>(), { onReady: options.onReady });
      return {
         connection,
         calls,
         port,
         dropFirst: () => {
            port.fireDispose();
            closeEnds(first);
         },
         dispose: () => {
            connection.dispose();
            closeEnds(first);
            closeEnds(shared);
         }
      };
   }

   it('takes back, on the next ready connection, a watch disposed while a connection dropped before it was ready', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dropTransport, dispose } = harness(behaviour);
      try {
         const watch = await connection.watchDocument(URI_A);
         const watcher = watcherOf(calls);
         const before = calls.length;
         behaviour.readyGate = new Promise<void>(() => undefined);
         let asked = false;
         behaviour.beforeReady = () => {
            asked = true;
         };
         dropTransport();
         await waitFor(() => asked, { message: 'the reconnect never asked for readiness' });

         watch.dispose();
         dropTransport();
         behaviour.readyGate = undefined;
         await connection.connected();

         await waitFor(() => of(calls.slice(before), 'unwatch').length > 0, { message: 'the watch was never taken back' });
         expect(of(calls.slice(before), 'unwatch')).toEqual([{ method: 'unwatch', clientId: watcher, uri: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('takes back a watch disposed while a connection that then fails at readiness was coming up', async () => {
      let fail = false;
      const behaviour: ServerBehaviour = {};
      const test = sharedAfterDrop({ failReady: () => fail, behaviour });
      const ready = gate();
      try {
         const watch = await test.connection.watchDocument(URI_A);
         const watcher = watcherOf(test.calls);
         const before = test.calls.length;
         fail = true;
         test.dropFirst();
         await expect(test.connection.connected()).rejects.toThrow('not ready');
         behaviour.readyGate = ready.promise;
         let asked = false;
         behaviour.beforeReady = () => {
            asked = true;
         };
         const failing = test.connection.connected();
         failing.catch(() => undefined);
         await waitFor(() => asked, { message: 'the retry never asked for readiness' });

         watch.dispose();
         ready.release();
         await expect(failing).rejects.toThrow('not ready');
         fail = false;
         behaviour.readyGate = undefined;
         await test.connection.connected();

         await waitFor(() => of(test.calls.slice(before), 'unwatch').length > 0, { message: 'the watch was never taken back' });
         expect(of(test.calls.slice(before), 'unwatch')).toEqual([{ method: 'unwatch', clientId: watcher, uri: URI_A }]);
      } finally {
         ready.release();
         test.dispose();
      }
   });

   for (const trigger of ['generationReady', 'onReady'] as const) {
      it(`takes back a watch disposed after its connection failed at readiness, through a throwing ${trigger}`, async () => {
         let fail = false;
         const test = sharedAfterDrop({
            failReady: () => trigger === 'generationReady' && fail,
            onReady: () => {
               if (trigger === 'onReady' && fail) {
                  throw new Error('not ready');
               }
            }
         });
         try {
            const watch = await test.connection.watchDocument(URI_A);
            const watcher = watcherOf(test.calls);
            const before = test.calls.length;
            fail = true;
            test.dropFirst();
            await expect(test.connection.connected()).rejects.toThrow('not ready');
            await waitFor(() => of(test.calls.slice(before), 'watch').length > 0, { message: 'the watch was never sent again' });

            watch.dispose();
            fail = false;
            await test.connection.connected();

            // The failed connection is the one handed back, and its server still holds the watch.
            await waitFor(() => of(test.calls.slice(before), 'unwatch').length > 0, { message: 'the watch was never taken back' });
            expect(of(test.calls.slice(before), 'unwatch')).toEqual([{ method: 'unwatch', clientId: watcher, uri: URI_A }]);
         } finally {
            test.dispose();
         }
      });
   }
});

describe('DataConnection.watchDocument and a document gone while its connection was down', () => {
   /** A harness counting the reads its server answered, and the deletions its client heard. */
   function watching(behaviour: ServerBehaviour = {}): Harness & {
      readonly deletions: TransferDocumentDeletedEvent[];
      /** Drop the transport, and wait until a read after the reconnect has answered and been acted on. */
      reconnect(): Promise<void>;
   } {
      let reads = 0;
      const beforeRead = behaviour.beforeRead;
      behaviour.beforeRead = uri => {
         reads++;
         beforeRead?.(uri);
      };
      const target = harness(behaviour, 10_000);
      const deletions = deletionsOf(target.events);
      return {
         ...target,
         deletions,
         reconnect: async () => {
            const before = reads;
            target.dropTransport();
            await waitFor(() => reads > before, { message: 'nothing was read after the reconnect' });
            // The answer, and what the connection does with it.
            await tick(5);
         }
      };
   }

   const gone = { uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID };

   it('tells the client once of a watched document gone while its connection was down', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, deletions, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(URI_A);
         behaviour.gone = new Set([URI_A]);

         await reconnect();
         expect(deletions).toEqual([gone]);
         await reconnect();
         expect(deletions).toEqual([gone]);
      } finally {
         dispose();
      }
   });

   it('tells the client again of a watched document created again and gone once more by a later reconnect', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, deletions, notifyUpdated, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(URI_A);
         behaviour.gone = new Set([URI_A]);
         await reconnect();
         const heard = new Promise<void>(resolve => events.onDidUpdateDocument(() => resolve()));
         behaviour.gone = undefined;
         await notifyUpdated(URI_A, 'back', 'other');
         await heard;

         behaviour.gone = new Set([URI_A]);
         await reconnect();

         expect(deletions).toEqual([gone, gone]);
      } finally {
         dispose();
      }
   });

   it('tells the client nothing of a watched document that was never there', async () => {
      const behaviour: ServerBehaviour = { gone: new Set([URI_A]) };
      const { connection, deletions, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(URI_A);

         await reconnect();

         expect(deletions).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('tells the client of a watched document created while it watched, once gone while its connection was down', async () => {
      const behaviour: ServerBehaviour = { gone: new Set([URI_A]) };
      const { connection, events, deletions, notifyUpdated, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(URI_A);
         const heard = new Promise<void>(resolve => events.onDidUpdateDocument(() => resolve()));
         behaviour.gone = undefined;
         await notifyUpdated(URI_A, 'created', 'other');
         await heard;
         behaviour.gone = new Set([URI_A]);

         await reconnect();

         expect(deletions).toEqual([gone]);
      } finally {
         dispose();
      }
   });

   it('tells the client nothing again of a watched document whose deletion it heard', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, deletions, notifyDeleted, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(URI_A);
         await notifyDeleted(URI_A, 'other');
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         behaviour.gone = new Set([URI_A]);

         await reconnect();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);
      } finally {
         dispose();
      }
   });

   it('tells the client nothing of a watched document still there after a reconnect', async () => {
      const { connection, deletions, reconnect, dispose } = watching();
      try {
         await connection.watchDocument(URI_A);

         await reconnect();

         expect(deletions).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('names the deletion by the key the server answered the watch with', async () => {
      const spelled = 'file:///A.x';
      const behaviour: ServerBehaviour = { canonical: uri => (uri === spelled ? URI_A : uri) };
      const { connection, deletions, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(spelled);
         behaviour.gone = new Set([spelled]);

         await reconnect();

         expect(deletions).toEqual([gone]);
      } finally {
         dispose();
      }
   });

   it('names the deletion by the key the re-watch answered, where the server resolves the URI to another file than before', async () => {
      const spelled = 'file:///A.x';
      const behaviour: ServerBehaviour = { canonical: uri => (uri === spelled ? URI_A : uri) };
      const { connection, deletions, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(spelled);
         // A link re-pointed at a file that is not there: what the client
         // followed is gone where the link now points, not where it did.
         behaviour.gone = new Set([spelled]);
         behaviour.canonical = uri => (uri === spelled ? URI_B : uri);

         await reconnect();

         expect(deletions).toEqual([{ uri: URI_B, sourceClientId: UNKNOWN_CLIENT_ID }]);
      } finally {
         dispose();
      }
   });

   it('tells the client once of a document two watches and a session followed', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, deletions, reconnect, dispose } = watching(behaviour);
      try {
         await connection.watchDocument(URI_A);
         await connection.watchDocument(URI_A);
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.gone = new Set([URI_A]);
         behaviour.failOpens = new Set([URI_A]);

         await reconnect();
         await panel.connected();
         await tick(5);

         expect(deletions).toEqual([gone]);
      } finally {
         dispose();
      }
   });

   it('keeps the watch when the client throws on the deletion a reconnect found', async () => {
      class Throwing extends DataEvents<ProbeElement> {
         override onDocumentDeleted(): void {
            throw new Error('listener failed');
         }
      }
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour, undefined, new Throwing());
      try {
         await connection.watchDocument(URI_A);
         behaviour.gone = new Set([URI_A]);
         let reads = 0;
         behaviour.beforeRead = () => reads++;

         dropTransport();
         await waitFor(() => reads === 1, { message: 'nothing was read after the reconnect' });
         await tick(5);
         dropTransport();

         await waitFor(() => of(calls, 'watch').length === 3, { message: 'the watch was not sent again' });
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('tells the client nothing again of a deletion heard before its watch answered', async () => {
      const held = gate();
      const behaviour: ServerBehaviour = { watchGate: held.promise };
      const { connection, calls, deletions, notifyDeleted, reconnect, dispose } = watching(behaviour);
      try {
         const watched = connection.watchDocument(URI_A);
         await waitFor(() => of(calls, 'watch').length === 1, { message: 'the watch was never sent' });
         await notifyDeleted(URI_A);
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         // Answered after the deletion, as a server answers once the watch is in place.
         behaviour.gone = new Set([URI_A]);
         behaviour.watchGate = undefined;
         held.release();
         await watched;

         await reconnect();

         expect(deletions).toEqual([gone]);
      } finally {
         held.release();
         dispose();
      }
   });

   describe('while the watch after a reconnect is under way', () => {
      /**
       * Watch, then drop with the document gone, holding the watch sent after
       * the reconnect at `at`, before its answer is taken or after, until
       * `release`; `unhold` lets later watches through.
       */
      async function heldWatch(
         behaviour: ServerBehaviour,
         target: ReturnType<typeof watching>,
         at: 'watchGate' | 'answerGate' = 'watchGate'
      ): Promise<{ watch: Disposable; release(): void; unhold(): void }> {
         const watch = await target.connection.watchDocument(URI_A);
         const held = gate();
         const before = of(target.calls, 'watch').length;
         behaviour.gone = new Set([URI_A]);
         behaviour[at] = held.promise;
         target.dropTransport();
         await waitFor(() => of(target.calls, 'watch').length > before, { message: 'nothing was watched after the reconnect' });
         return { watch, release: held.release, unhold: () => (behaviour[at] = undefined) };
      }

      it('tells the client only the deletion it heard meanwhile', async () => {
         const behaviour: ServerBehaviour = {};
         const target = watching(behaviour);
         try {
            const { release } = await heldWatch(behaviour, target);
            await target.notifyDeleted(URI_A, 'other');
            await waitFor(() => target.deletions.length === 1, { message: 'the deletion never arrived' });

            release();
            await tick(5);

            expect(target.deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);
         } finally {
            target.dispose();
         }
      });

      it('tells the client of no deletion when the document came back meanwhile', async () => {
         const behaviour: ServerBehaviour = {};
         const target = watching(behaviour);
         try {
            const { release } = await heldWatch(behaviour, target);
            const heard = new Promise<void>(resolve => target.events.onDidUpdateDocument(() => resolve()));
            behaviour.gone = undefined;
            await target.notifyUpdated(URI_A, 'back', 'other');
            await heard;

            release();
            await tick(5);

            expect(target.deletions).toEqual([]);
         } finally {
            target.dispose();
         }
      });

      it('tells the client only the deletion it heard when the document came back and went again meanwhile', async () => {
         let reads = 0;
         const behaviour: ServerBehaviour = { beforeRead: () => reads++ };
         const target = watching(behaviour);
         try {
            const { release } = await heldWatch(behaviour, target);
            const heard = new Promise<void>(resolve => target.events.onDidUpdateDocument(() => resolve()));
            await target.notifyUpdated(URI_A, 'back', 'other');
            await heard;
            await target.notifyDeleted(URI_A, 'other');
            await waitFor(() => target.deletions.length === 1, { message: 'the deletion never arrived' });

            const before = reads;
            release();
            // Read back only once the answer was acted on.
            await waitFor(() => reads > before, { message: 'the watch never read the document back' });
            expect(target.deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);

            // Held gone, so a later reconnect still finding it gone tells nothing again.
            await target.reconnect();
            expect(target.deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);
         } finally {
            target.dispose();
         }
      });

      it('tells the client of no deletion when an update sent after the watch took its answer is newer than it', async () => {
         let reads = 0;
         const behaviour: ServerBehaviour = { beforeRead: () => reads++ };
         const target = watching(behaviour);
         try {
            const { release } = await heldWatch(behaviour, target, 'answerGate');
            const heard = new Promise<void>(resolve => target.events.onDidUpdateDocument(() => resolve()));
            // Sent after the server took its answer, which still holds the document gone.
            await target.notifyUpdated(URI_A, 'back', 'other');
            await heard;

            const before = reads;
            release();
            await waitFor(() => reads > before, { message: 'the watch never read the document back' });
            expect(target.deletions).toEqual([]);
            expect(target.connection.watchesInFlight).toBe(0);

            // Held existing, so a later reconnect finding it gone tells it.
            await target.reconnect();
            expect(target.deletions).toEqual([gone]);
         } finally {
            target.dispose();
         }
      });

      it('takes the answer over a deletion sent before it was taken, on the first watch', async () => {
         const behaviour: ServerBehaviour = {};
         const target = watching(behaviour);
         try {
            const held = gate();
            behaviour.watchGate = held.promise;
            const watch = target.connection.watchDocument(URI_A);
            await waitFor(() => of(target.calls, 'watch').length > 0, { message: 'the watch was never sent' });
            // Deleted before the answer was taken, then created again with no update.
            await target.notifyDeleted(URI_A);
            await waitFor(() => target.deletions.length === 1, { message: 'the deletion never arrived' });
            held.release();
            behaviour.watchGate = undefined;
            await watch;

            behaviour.gone = new Set([URI_A]);
            await target.reconnect();

            expect(target.deletions).toEqual([gone, gone]);
         } finally {
            target.dispose();
         }
      });

      it('takes the answer over a deletion sent before it was taken, on a re-watch', async () => {
         let reads = 0;
         const behaviour: ServerBehaviour = { beforeRead: () => reads++ };
         const target = watching(behaviour);
         try {
            await target.connection.watchDocument(URI_A);
            const held = gate();
            const before = of(target.calls, 'watch').length;
            behaviour.watchGate = held.promise;
            target.dropTransport();
            await waitFor(() => of(target.calls, 'watch').length > before, { message: 'nothing was watched after the reconnect' });
            // Deleted before the answer was taken, then created again with no update.
            await target.notifyDeleted(URI_A, 'other');
            await waitFor(() => target.deletions.length === 1, { message: 'the deletion never arrived' });
            const read = reads;
            held.release();
            behaviour.watchGate = undefined;
            await waitFor(() => reads > read, { message: 'the watch never read the document back' });

            behaviour.gone = new Set([URI_A]);
            await target.reconnect();

            expect(target.deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }, gone]);
         } finally {
            target.dispose();
         }
      });

      it('takes a deletion sent after the answer was taken over it, on the first watch', async () => {
         const behaviour: ServerBehaviour = {};
         const target = watching(behaviour);
         try {
            const held = gate();
            behaviour.answerGate = held.promise;
            const watch = target.connection.watchDocument(URI_A);
            await waitFor(() => of(target.calls, 'watch').length > 0, { message: 'the watch was never sent' });
            // Deleted once the answer was taken, which holds the document existing.
            await target.notifyDeleted(URI_A, 'other');
            await waitFor(() => target.deletions.length === 1, { message: 'the deletion never arrived' });
            held.release();
            behaviour.answerGate = undefined;
            await watch;

            // Held gone, so a later reconnect still finding it gone tells nothing again.
            behaviour.gone = new Set([URI_A]);
            await target.reconnect();

            expect(target.deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);
         } finally {
            target.dispose();
         }
      });

      it('takes a deletion sent after the answer was taken over it, on a re-watch', async () => {
         let reads = 0;
         const behaviour: ServerBehaviour = { beforeRead: () => reads++ };
         const target = watching(behaviour);
         try {
            await target.connection.watchDocument(URI_A);
            const held = gate();
            const before = of(target.calls, 'watch').length;
            behaviour.answerGate = held.promise;
            target.dropTransport();
            await waitFor(() => of(target.calls, 'watch').length > before, { message: 'nothing was watched after the reconnect' });
            // Deleted once the answer was taken, which holds the document existing.
            await target.notifyDeleted(URI_A, 'other');
            await waitFor(() => target.deletions.length === 1, { message: 'the deletion never arrived' });
            const read = reads;
            held.release();
            behaviour.answerGate = undefined;
            await waitFor(() => reads > read, { message: 'the watch never read the document back' });

            // Held gone, so a later reconnect still finding it gone tells nothing again.
            behaviour.gone = new Set([URI_A]);
            await target.reconnect();

            expect(target.deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);
         } finally {
            target.dispose();
         }
      });

      it('holds a document existing that an update sent after the first watch took its answer names, over the answer', async () => {
         let reads = 0;
         const behaviour: ServerBehaviour = { beforeRead: () => reads++, gone: new Set([URI_A]) };
         const target = watching(behaviour);
         try {
            const held = gate();
            behaviour.answerGate = held.promise;
            const watch = target.connection.watchDocument(URI_A);
            await waitFor(() => of(target.calls, 'watch').length > 0, { message: 'the watch was never sent' });
            const heard = new Promise<void>(resolve => target.events.onDidUpdateDocument(() => resolve()));
            // Sent after the server took its answer, which holds the document gone.
            await target.notifyUpdated(URI_A, 'back', 'other');
            await heard;
            held.release();
            behaviour.answerGate = undefined;
            await watch;
            expect(target.connection.watchesInFlight).toBe(0);

            await target.reconnect();

            expect(target.deletions).toEqual([gone]);
         } finally {
            target.dispose();
         }
      });

      it('tells the client of no deletion for a watch disposed meanwhile', async () => {
         const behaviour: ServerBehaviour = {};
         const target = watching(behaviour);
         try {
            const { watch, release } = await heldWatch(behaviour, target);
            watch.dispose();

            release();
            await tick(5);

            expect(target.deletions).toEqual([]);
         } finally {
            target.dispose();
         }
      });

      it('tells the client of the deletion once a later reconnect watches again, after a drop cut the watch short', async () => {
         const behaviour: ServerBehaviour = {};
         const target = watching(behaviour);
         try {
            const { release, unhold } = await heldWatch(behaviour, target);
            unhold();

            await target.reconnect();
            release();
            await tick(5);

            expect(target.deletions).toEqual([gone]);
         } finally {
            target.dispose();
         }
      });
   });
});

describe('DataConnection.reportError', () => {
   it('surfaces a failure through the port, for every participant', () => {
      const { connection, port, dispose } = harness();
      try {
         const failure = new Error('boom');
         const reported = { code: 'test/failed', text: 'boom', params: {} };

         connection.reportError(failure, reported);

         // Through the PORT, not swallowed and not a channel of its own: the
         // port is the host's one sink, so a panel and a tree on the same
         // connection report the same way without being handed the transport.
         expect(port.reported).toEqual([{ error: failure, message: reported }]);
      } finally {
         dispose();
      }
   });
});

describe('DataConnectionWithEvents', () => {
   function eventsHarness(): { connection: DataConnectionWithEvents<ProbeElement>; notify: (uri: string) => void; dispose(): void } {
      const pair = makeDuplexConnectionPair();
      recordingServer(pair.left, [], {}, EPOCH);
      const fakePort = makeFakeDataPort({ connect: () => pair.right });
      const connection = new DataConnectionWithEvents<ProbeElement>(fakePort);
      return {
         connection,
         notify: (uri: string) =>
            void pair.left
               .sendNotification(`${DATA_SERVER_WIRE_PREFIX}onDocumentUpdated`, {
                  document: document(uri),
                  sourceClientId: 'panel',
                  reason: 'changed'
               })
               .catch(() => undefined),
         dispose: () => {
            connection.dispose();
            closeEnds(pair);
         }
      };
   }

   it('fans one server push out to every listener', async () => {
      const { connection, notify, dispose } = eventsHarness();
      try {
         // A connection binds exactly ONE client, and a method name maps to one
         // handler — a second registration replaces the first silently. So
         // without the fan-out only the first interested party could ever hear
         // the server, and two listeners is the smallest case that tells
         // fan-out from plain delivery.
         const seen: string[] = [];
         connection.events.onDidUpdateDocument(event => seen.push(`first:${event.document.uri}`));
         connection.events.onDidUpdateDocument(event => seen.push(`second:${event.document.uri}`));
         // The generation, and with it the inbound binding, is built lazily on
         // first use — nothing is bound until something asks.
         await connection.connected();

         notify(URI_A);
         await waitFor(() => seen.length >= 2);

         expect(seen).toEqual([`first:${URI_A}`, `second:${URI_A}`]);
      } finally {
         dispose();
      }
   });

   it('disposes the fan-out it created', async () => {
      const { connection, dispose } = eventsHarness();
      try {
         const seen: string[] = [];
         connection.events.onDidUpdateDocument(() => seen.push('heard'));
         await connection.connected();

         connection.dispose();
         // Driven through the WIRE method rather than the server: disposing the
         // connection already kills the transport, so a real push reaches
         // nothing whether or not the emitters were torn down — the absence
         // would hold in both states and witness neither.
         connection.events.onDocumentUpdated({ document: document(URI_A), sourceClientId: 'panel', reason: 'changed' } as never);

         expect(seen).toEqual([]);
      } finally {
         dispose();
      }
   });
});

describe('DataSession disposal', () => {
   // `closes`: whether the session's end reaches the server, awaited so the
   // teardown does not cut off the server's answer. A detach sends nothing.
   it.each([
      ['dispose', ['dispose'], 1],
      ['detach', ['detach'], 0],
      ['dispose, then detach', ['dispose', 'detach'], 0],
      ['detach, then dispose', ['detach', 'dispose'], 0],
      ['dispose twice', ['dispose', 'dispose'], 1],
      ['detach twice', ['detach', 'detach'], 0]
   ] as const)('fires onDidDispose once for %s', async (_name, steps, closes) => {
      const { connection, calls, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         let fired = 0;
         panel.onDidDispose(() => fired++);

         for (const step of steps) {
            panel[step]();
         }

         expect(fired).toBe(1);
         // The close crosses the wire, so a loaded event loop can take longer
         // than any fixed yield to deliver it; the yield after serves the
         // negative, a second close or one a detach should have cancelled.
         await waitFor(() => of(calls, 'closeSession').length >= closes);
         await tick(5);
         expect(of(calls, 'closeSession')).toHaveLength(closes);
      } finally {
         dispose();
      }
   });

   it('fires onDidDispose for every session when the connection is disposed', async () => {
      const { connection, dispose } = harness();
      const panel = connection.createSession('panel', 'panel');
      const tree = connection.createSession('tree', 'tree');
      await Promise.all([panel.connected(), tree.connected()]);
      const fired: string[] = [];
      panel.onDidDispose(() => fired.push('panel'));
      tree.onDidDispose(() => fired.push('tree'));

      dispose();

      expect(fired).toEqual(['panel', 'tree']);
   });

   it('frees the id on the connection before any other listener runs, so a listener can start a session under it there', async () => {
      // The connection's claim only: a real server still holds the id until the
      // old session's close arrives, and this harness's server refuses nothing.
      const { connection, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         const successors: DataSession<ProbeElement>[] = [];
         panel.onDidDispose(() => successors.push(connection.createSession('panel', 'panel')));

         panel.dispose();

         expect(successors.map(successor => successor.clientId)).toEqual(['panel']);
         expect(connection.liveSessions).toEqual(successors);
      } finally {
         dispose();
      }
   });

   it('frees the id even when a listener throws', async () => {
      const { connection, calls, dispose } = harness();
      // vscode-jsonrpc's emitter reports a throwing listener on the console and
      // carries on; silenced so the run stays readable, and asserted so the
      // isolation this relies on is pinned rather than assumed.
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.connected();
         panel.onDidDispose(() => {
            throw new Error('listener failed');
         });

         expect(() => panel.dispose()).not.toThrow();

         expect(consoleError).toHaveBeenCalled();
         await connection.createSession('panel', 'panel').connected();
         await waitFor(() => of(calls, 'closeSession').length === 1);
      } finally {
         consoleError.mockRestore();
         dispose();
      }
   });

   it('reports a save in flight until it answers', async () => {
      const save = gate();
      const { connection, dispose } = harness({ saveGate: save.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         expect(panel.hasSavesInFlight).toBe(false);

         const saving = panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         expect(panel.hasSavesInFlight).toBe(true);
         let settled = false;
         const waiting = panel.whenSavesSettled().then(() => (settled = true));
         await tick(5);
         expect(settled).toBe(false);

         save.release();
         await Promise.all([saving, waiting]);
         expect(panel.hasSavesInFlight).toBe(false);
      } finally {
         save.release();
         dispose();
      }
   });

   it('counts an update in flight as no save', async () => {
      const update = gate();
      const { connection, dispose } = harness({ updateGate: update.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });

         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });

         expect(panel.hasSavesInFlight).toBe(false);
         update.release();
         await writing;
      } finally {
         update.release();
         dispose();
      }
   });

   it('reports an update in flight until it answers, for a page whose editor shows it only then', async () => {
      const update = gate();
      const { connection, dispose } = harness({ updateGate: update.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         expect(panel.hasWritesInFlight).toBe(false);

         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         expect(panel.hasWritesInFlight).toBe(true);
         let settled = false;
         const waiting = panel.whenWritesSettled().then(result => {
            settled = true;
            return result;
         });
         await tick(5);
         expect(settled).toBe(false);

         update.release();
         await writing;
         await expect(waiting).resolves.toBe(true);
         expect(panel.hasWritesInFlight).toBe(false);
         await expect(panel.whenWritesSettled()).resolves.toBe(true);
      } finally {
         update.release();
         dispose();
      }
   });

   it('waits for an update past the close bound, as the server answers it only after its own bounded settle', async () => {
      const update = gate();
      const clock = makeFakeClock();
      const { connection, dispose } = harness(
         { updateGate: update.promise },
         undefined,
         undefined,
         undefined,
         undefined,
         (clientId, host, label) => new ClockedSession(clientId, host, label, clock)
      );
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         void panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' }).catch(() => undefined);
         let result: boolean | undefined;
         void panel.whenWritesSettled().then(settled => (result = settled));

         clock.advance(10_000);
         await tick(5);
         expect(result).toBeUndefined();
         // Past the server's settle bound too, with room for the update itself.
         clock.advance(19_000);
         await tick(5);
         expect(result).toBeUndefined();
         clock.advance(1_000);

         await waitFor(() => result !== undefined, { message: 'the write bound never released the wait' });
         expect(result).toBe(false);
         expect(panel.hasWritesInFlight).toBe(true);
         update.release();
         await waitFor(() => !panel.hasWritesInFlight);
      } finally {
         update.release();
         dispose();
      }
   });

   it('reports a set of updates in flight until it answers', async () => {
      const { connection, dispose } = harness();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });

         const writing = panel.updateDocuments({
            updates: [
               { uri: URI_A, model: MODEL, baseVersion: 'any' },
               { uri: URI_B, model: MODEL, baseVersion: 'any' }
            ]
         });
         expect(panel.hasWritesInFlight).toBe(true);
         await writing;
         expect(panel.hasWritesInFlight).toBe(false);
      } finally {
         dispose();
      }
   });

   it('counts a save in flight as no update, which hasSavesInFlight reports', async () => {
      const save = gate();
      const { connection, dispose } = harness({ saveGate: save.promise });
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });

         const saving = panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });

         expect(panel.hasWritesInFlight).toBe(false);
         save.release();
         await saving;
      } finally {
         save.release();
         dispose();
      }
   });

   it('stops waiting for a save that never answers once the bound passes on its own clock', async () => {
      const save = gate();
      const clock = makeFakeClock();
      // Far longer than the test runs, so only the session clock can end the wait.
      const boundMs = 60_000;
      const { connection, dispose } = harness({ saveGate: save.promise }, boundMs, undefined, clock);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         void panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' }).catch(() => undefined);
         let settled = false;
         void panel.whenSavesSettled().then(() => (settled = true));
         await tick(5);
         expect(settled).toBe(false);

         clock.advance(boundMs);

         await waitFor(() => settled, { message: 'the bound on the session clock never released the wait' });
         expect(panel.hasSavesInFlight).toBe(true);
         // Answered before the pair goes, so the server's reply has a stream to land on.
         save.release();
         await waitFor(() => !panel.hasSavesInFlight);
      } finally {
         save.release();
         dispose();
      }
   });
});

describe('DataSession.restore and the dirty state', () => {
   /** The dirty flips `events` delivers, as `uri dirty`. */
   function dirtyFlips(events: DataEvents<ProbeElement>): string[] {
      const flips: string[] = [];
      events.onDidChangeDocumentDirty(event => flips.push(`${event.uri} ${event.text?.dirty}`));
      return flips;
   }

   it('tells the client of a flip made while the connection was down', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]) };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const flips = dirtyFlips(events);
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.dirty!.set(URI_A, true);
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1);

         // The server reverted the document when the connection dropped, and
         // no one on the connection heard it.
         behaviour.dirty!.set(URI_A, false);
         dropTransport();
         await panel.connected();

         expect(flips).toEqual([`${URI_A} true`, `${URI_A} false`]);
      } finally {
         dispose();
      }
   });

   it('tells the client of a flip between the re-open and the watch', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]) };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const flips = dirtyFlips(events);
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.dirty!.set(URI_A, true);
         await notifyDirty(URI_A, true);
         behaviour.dirty!.set(URI_A, false);
         await notifyDirty(URI_A, false);
         await waitFor(() => flips.length === 2);

         // The re-open answers clean, and an edit lands before the watch, so
         // no notification reports it.
         behaviour.beforeWatch = uri => behaviour.dirty!.set(uri, true);
         dropTransport();
         await panel.connected();

         expect(flips).toEqual([`${URI_A} true`, `${URI_A} false`, `${URI_A} true`]);
      } finally {
         dispose();
      }
   });

   it('tells the client the restored answer at the version of the text it read, when the model it read is behind', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]), texts: new Map([[URI_A, 'edited']]) };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const told: TransferDocumentDirtyChangedEvent[] = [];
         events.onDidChangeDocumentDirty(event => told.push(event));
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await notifyDirty(URI_A, false);
         await waitFor(() => told.length === 1);

         // The edit is applied and its build has not run yet.
         behaviour.dirty!.set(URI_A, true);
         behaviour.versions = new Map([[URI_A, 3]]);
         behaviour.modelVersions = new Map([[URI_A, 2]]);
         dropTransport();
         await panel.connected();

         expect(told.at(-1)).toEqual({ uri: URI_A, text: { version: 3, hash: 'edited', dirty: true } });
      } finally {
         dispose();
      }
   });

   it('tells the client nothing when the restored answer is the last it was told', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]) };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const flips = dirtyFlips(events);
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.dirty!.set(URI_A, true);
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1);

         dropTransport();
         await panel.connected();
         await tick();

         expect(flips).toEqual([`${URI_A} true`]);
      } finally {
         dispose();
      }
   });

   it('tells the client the restored answer when nothing reached it since its last open', async () => {
      // The client last heard dirty before the close; the open after it
      // answered clean to its caller alone, so what it heard says nothing now.
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]) };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const flips = dirtyFlips(events);
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.dirty!.set(URI_A, true);
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1);
         await panel.closeDocument({ uri: URI_A });
         behaviour.dirty!.set(URI_A, false);
         await panel.openDocument({ uri: URI_A });

         behaviour.dirty!.set(URI_A, true);
         dropTransport();
         await panel.connected();

         expect(flips).toEqual([`${URI_A} true`, `${URI_A} true`]);
      } finally {
         dispose();
      }
   });

   it('forgets what the client was told of a document once it closes', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]) };
      const { connection, notifyDirty, dispose } = harness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await notifyDirty(URI_A, true);
         await waitFor(() => connection.toldDirty.has(URI_A));

         await panel.closeDocument({ uri: URI_A });

         expect(connection.toldDirty.has(URI_A)).toBe(false);
      } finally {
         dispose();
      }
   });

   it('forgets what the client was told of a document closed under another spelling of its URI', async () => {
      const spelled = 'file:///C:/ws/a.x';
      const canonical = 'file:///c%3A/ws/a.x';
      const behaviour: ServerBehaviour = {
         dirty: new Map([[canonical, true]]),
         canonical: uri => (uri === spelled ? canonical : uri)
      };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const flips = dirtyFlips(events);
         const panel = connection.createSession('panel', 'panel');
         const other = connection.createSession('other', 'other');
         await other.openDocument({ uri: canonical });
         await panel.openDocument({ uri: spelled });
         await notifyDirty(canonical, true);
         await waitFor(() => flips.length === 1);

         await panel.closeDocument({ uri: spelled });
         expect(connection.toldDirty.has(canonical)).toBe(false);

         // A close leaves nothing to restore, so the other session's restore
         // tells the client the state again.
         dropTransport();
         await other.connected();
         expect(flips).toEqual([`${canonical} true`, `${canonical} true`]);
      } finally {
         dispose();
      }
   });

   it('tells the client a document written again is dirty, and never that it is clean', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]), texts: new Map([[URI_A, 'clean']]) };
      const { connection, events, notifyDirty, dropTransport, dispose } = harness(behaviour);
      try {
         const flips = dirtyFlips(events);
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await notifyDirty(URI_A, true);
         await waitFor(() => flips.length === 1);

         // Reverted to its file while the connection was down, and then
         // written again by the restore.
         behaviour.dirty!.set(URI_A, false);
         behaviour.texts!.set(URI_A, 'clean');
         dropTransport();
         await panel.connected();
         await tick();

         expect(flips).toEqual([`${URI_A} true`]);
      } finally {
         dispose();
      }
   });

   it('keeps a document restored whose dirty state the client throws on', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, true]]) };
      const events = new DataEvents<ProbeElement>();
      events.onDocumentDirtyChanged = () => {
         throw new Error('listener failed');
      };
      const { connection, calls, dropTransport, dispose } = harness(behaviour, undefined, events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         dropTransport();
         await panel.connected();
         await waitFor(() => of(calls, 'open').length === 2);

         // Still open: the next reconnect re-opens it once more.
         dropTransport();
         await panel.connected();
         await waitFor(() => of(calls, 'open').length === 3);
      } finally {
         dispose();
      }
   });
});

describe('DataSession when a document is deleted', () => {
   /** Send a deletion of `uri`, and wait until the connection's client heard it, which is after every session did. */
   async function deleted(target: Harness, uri: string): Promise<void> {
      const heard = new Promise<void>(resolve => {
         const subscription = target.events.onDidDeleteDocument(event => {
            if (event.uri === uri) {
               subscription.dispose();
               resolve();
            }
         });
      });
      await target.notifyDeleted(uri);
      await heard;
   }

   const sent = (calls: readonly ServerCall[]): string[] =>
      of(calls, 'open', 'watch', 'unwatch', 'close', 'update', 'save').map(call => `${call.method} ${call.uri}`);

   it('forgets the document and unwatches it, and a reconnect re-opens nothing', async () => {
      const target = harness({}, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const before = calls.length;

         await deleted(target, URI_A);
         await waitFor(() => of(calls.slice(before), 'unwatch').length === 1);

         expect(sent(calls.slice(before))).toEqual([`unwatch ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(recordsOf(panel).size).toBe(0);
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(sent(calls.slice(reconnect))).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('matches the server spelling of the URI, and unwatches under the caller spelling', async () => {
      const spelled = 'file:///A.x';
      const target = harness({ canonical: uri => (uri === spelled ? URI_A : uri) }, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: spelled });
         const before = calls.length;

         await deleted(target, URI_A);
         await waitFor(() => of(calls.slice(before), 'unwatch').length === 1);

         expect(sent(calls.slice(before))).toEqual([`unwatch ${spelled}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('logs a plain forget at debug, and dropped unsaved text at warn, under the session and the URI', async () => {
      const lines: string[] = [];
      // A noop logger drops the URI bracket, which a real one appends.
      class Bracketed extends NoopLogger {
         override withUri(uri: string): this {
            return this.with(uri);
         }

         protected override emit(level: LogLevel, _label: string, message: string): void {
            lines.push(`${level} [${this.component}] ${message}`);
         }
      }
      const previousLevel = Logger.getLevel();
      Logger.setLevel('debug');
      const target = harness({}, undefined, undefined, undefined, new Bracketed());
      try {
         const panel = target.connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         await panel.updateDocument({ uri: URI_B, model: MODEL, baseVersion: 'any' });

         await deleted(target, URI_A);
         await deleted(target, URI_B);

         expect(lines.filter(line => line.includes('is gone'))).toEqual([
            `debug [DataSession] [panel] [${URI_A}] Forgot the document: it is gone`,
            `warn [DataSession] [panel] [${URI_B}] Dropped unsaved text: the document is gone`
         ]);
      } finally {
         Logger.setLevel(previousLevel);
         target.dispose();
      }
   });

   it('opens a document deleted while its first open is in flight again, and holds it when its file is back', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.openGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 1);

         await deleted(target, URI_A);
         held.release();
         await opening;

         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `unwatch ${URI_A}`, `open ${URI_A}`, `watch ${URI_A}`]);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(sent(calls.slice(reconnect))).toEqual([`open ${URI_A}`, `watch ${URI_A}`]);
      } finally {
         dispose();
      }
   });

   it('opens a document deleted while its repeat open is in flight again, and records it', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;
         const reopening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls.slice(before), 'open').length === 1);

         await deleted(target, URI_A);
         held.release();
         await reopening;

         expect(sent(calls.slice(before))).toEqual([
            `open ${URI_A}`,
            `watch ${URI_A}`,
            `unwatch ${URI_A}`,
            `open ${URI_A}`,
            `watch ${URI_A}`
         ]);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
      } finally {
         dispose();
      }
   });

   it('keeps forgotten a document whose re-open fails after the deletion', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const held = gate();
         behaviour.openGate = held.promise;
         behaviour.failOpens = new Set([URI_A]);
         const reopening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 2);

         await deleted(target, URI_A);
         held.release();
         await expect(reopening).rejects.toThrow('open refused');

         expect(serverUrisOf(panel).size).toBe(0);
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(sent(calls.slice(reconnect))).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it.each([
      ['write', 'update'],
      ['save', 'save']
   ] as const)(
      'records nothing of a %s answered after the deletion while a re-open that then fails is under way',
      async (_call, method) => {
         const behaviour: ServerBehaviour = {};
         const target = harness(behaviour, 10_000);
         const { connection, calls, dispose } = target;
         try {
            const panel = connection.createSession('panel', 'panel');
            await panel.openDocument({ uri: URI_A });
            const opens = gate();
            const answers = gate();
            behaviour.openGate = opens.promise;
            behaviour.updateGate = answers.promise;
            behaviour.saveGate = answers.promise;
            behaviour.failOpens = new Set([URI_A]);
            const reopening = panel.openDocument({ uri: URI_A });
            const writing =
               method === 'update'
                  ? panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' })
                  : panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
            await waitFor(() => of(calls, 'open').length === 2 && of(calls, method).length === 1);

            await deleted(target, URI_A);
            answers.release();
            await writing;
            opens.release();
            await expect(reopening).rejects.toThrow('open refused');

            expect(serverUrisOf(panel).size).toBe(0);
            expect(recordsOf(panel).size).toBe(0);
         } finally {
            dispose();
         }
      }
   );

   it('records nothing of a write or save answered after the deletion', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         const updates = gate();
         const saves = gate();
         behaviour.updateGate = updates.promise;
         behaviour.saveGate = saves.promise;
         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const saving = panel.saveDocument({ uri: URI_B, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'update', 'save').length === 2);

         await deleted(target, URI_A);
         await deleted(target, URI_B);
         updates.release();
         saves.release();
         await writing;
         await saving;

         expect(recordsOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('records a write answered while its open is still under way', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         held.release();
         await opening;

         expect(recordsOf(panel).has(URI_A)).toBe(true);
      } finally {
         dispose();
      }
   });

   it.each(['turns clean', 'is written over by another client'])(
      'drops the record of a write answered while its open is under way once its document %s under the URI the server keys it by',
      async step => {
         const spelled = 'file:///C:/ws/a.x';
         const canonical = 'file:///c%3A/ws/a.x';
         const behaviour: ServerBehaviour = { canonical: uri => (uri === spelled ? canonical : uri) };
         const { connection, calls, notifyDirty, notifyUpdated, dispose } = harness(behaviour, 10_000);
         try {
            const panel = connection.createSession('panel', 'panel');
            const held = gate();
            behaviour.watchGate = held.promise;
            const opening = panel.openDocument({ uri: spelled });
            await waitFor(() => of(calls, 'watch').length === 1);

            await panel.updateDocument({ uri: spelled, model: MODEL, baseVersion: 'any' });
            await (step === 'turns clean' ? notifyDirty(canonical, false) : notifyUpdated(canonical, 'theirs', 'other', 'changed', 3));
            held.release();
            await opening;

            expect(recordsOf(panel).has(spelled)).toBe(false);
         } finally {
            dispose();
         }
      }
   );

   it('records nothing of a write answered while its open is under way when the open fails', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         behaviour.failWatch = true;
         held.release();
         await expect(opening).rejects.toThrow('watch refused');

         expect(recordsOf(panel).has(URI_A)).toBe(false);
      } finally {
         dispose();
      }
   });

   it('unwatches the document an open answered with when the open sent again after its deletion fails', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.answerGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await deleted(target, URI_A);
         // Only the open sent again fails: the first took its answer already.
         behaviour.failWatch = true;
         held.release();
         await expect(opening).rejects.toThrow('watch refused');

         expect(sent(calls)).toEqual([
            `open ${URI_A}`,
            `watch ${URI_A}`,
            `unwatch ${URI_A}`,
            `open ${URI_A}`,
            `watch ${URI_A}`,
            `close ${URI_A}`,
            `unwatch ${URI_A}`
         ]);
      } finally {
         dispose();
      }
   });

   it('records nothing of a write the server refuses after the deletion', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const held = gate();
         behaviour.updateGate = held.promise;
         behaviour.refuseUpdates = 'error';
         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'update').length === 1);

         await deleted(target, URI_A);
         held.release();
         await expect(writing).rejects.toThrow('update refused');

         expect(recordsOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('opens a document deleted while its watch is under way again, and fails as an open of a gone file does', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await deleted(target, URI_A);
         behaviour.failOpens = new Set([URI_A]);
         held.release();
         await expect(opening).rejects.toThrow('open refused');

         // The deletion's unwatch may have come before the first open's watch,
         // and the deletion need not have ended the first open.
         expect(sent(calls)).toEqual([
            `open ${URI_A}`,
            `watch ${URI_A}`,
            `unwatch ${URI_A}`,
            `open ${URI_A}`,
            `close ${URI_A}`,
            `unwatch ${URI_A}`
         ]);
         expect(serverUrisOf(panel).size).toBe(0);
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(sent(calls.slice(reconnect))).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('opens a document deleted while its watch is under way again, and holds it when its file is back', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await deleted(target, URI_A);
         held.release();
         await opening;

         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `unwatch ${URI_A}`, `open ${URI_A}`, `watch ${URI_A}`]);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
      } finally {
         dispose();
      }
   });

   it('fails an open a deletion overtook as an open of a gone file does when an override sends it no more', async () => {
      /** Sends an open once, as an adopter bounding the sends would. */
      class OneSendSession extends BoundedSession {
         protected override sendsAgain(): boolean {
            return false;
         }
      }
      const behaviour: ServerBehaviour = {};
      const target = harness(
         behaviour,
         undefined,
         undefined,
         undefined,
         undefined,
         (clientId, host, label) => new OneSendSession(clientId, host, label, 10_000)
      );
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await deleted(target, URI_A);
         held.release();
         await expect(opening).rejects.toBeInstanceOf(DocumentNotOpenError);

         // A first open takes the deletion once it answers, so its unwatch follows the close.
         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`, `unwatch ${URI_A}`, `unwatch ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a document opened after a create of it whose watch failed, when it is gone', async () => {
      const behaviour: ServerBehaviour = { failWatch: true };
      const { connection, port, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await expect(panel.createDocument({ uri: URI_A, text: 'created' })).rejects.toThrow('watch refused');
         behaviour.failWatch = false;
         await panel.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('drops a write answered after a deletion heard while the watch of its open is under way', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await deleted(target, URI_A);
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         behaviour.failOpens = new Set([URI_A]);
         held.release();
         await expect(opening).rejects.toThrow('open refused');

         expect(recordsOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   for (const request of ['open', 'create'] as const) {
      it(`${request === 'open' ? 'opens' : 'creates'} a document once when a deletion sent before the request began arrives while it is out`, async () => {
         const behaviour: ServerBehaviour = {};
         const target = harness(behaviour, 10_000);
         const { connection, calls, events, notifyDeleted, dispose } = target;
         try {
            const panel = connection.createSession('panel', 'panel');
            // Numbered before the request reaches the server, delivered while it is out.
            behaviour.sent = { sequence: 1 };
            const held = gate();
            behaviour.watchGate = held.promise;
            const requesting =
               request === 'open' ? panel.openDocument({ uri: URI_A }) : panel.createDocument({ uri: URI_A, text: 'created' });
            await waitFor(() => of(calls, 'watch').length === 1);
            const heard = new Promise<void>(resolve => {
               const subscription = events.onDidDeleteDocument(() => {
                  subscription.dispose();
                  resolve();
               });
            });
            await notifyDeleted(URI_A, UNKNOWN_CLIENT_ID, 1);
            await heard;
            held.release();
            await requesting;

            // Sent once, and neither unwatched nor closed.
            expect(of(calls, request, 'watch', 'unwatch', 'close').map(call => call.method)).toEqual([request, 'watch']);
            expect([...serverUrisOf(panel).values()]).toEqual([URI_A]);
         } finally {
            dispose();
         }
      });
   }

   it('fails a create a deletion sent after it began overtook, rather than creating the document again', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, events, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         behaviour.sent = { sequence: 1 };
         const held = gate();
         behaviour.watchGate = held.promise;
         const creating = panel.createDocument({ uri: URI_A, text: 'created' });
         await waitFor(() => of(calls, 'watch').length === 1);
         const heard = new Promise<void>(resolve => {
            const subscription = events.onDidDeleteDocument(() => {
               subscription.dispose();
               resolve();
            });
         });
         // Another client deleted what the create made.
         await notifyDeleted(URI_A, 'other', 2);
         await heard;
         held.release();

         await expect(creating).rejects.toBeInstanceOf(DocumentNotOpenError);
         expect({ creates: of(calls, 'create').length, closes: of(calls, 'close').length, records: serverUrisOf(panel).size }).toEqual({
            creates: 1,
            closes: 1,
            records: 0
         });
      } finally {
         dispose();
      }
   });

   it('reports nothing for a created document another client wrote while its watch was under way, when it is gone', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, events, port, notifyUpdated, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const creating = panel.createDocument({ uri: URI_A, text: 'created' });
         await waitFor(() => of(calls, 'watch').length === 1);
         const heard = new Promise<void>(resolve => {
            const subscription = events.onDidUpdateDocument(() => {
               subscription.dispose();
               resolve();
            });
         });
         await notifyUpdated(URI_A, 'theirs', 'other', 'changed', 2);
         await heard;
         held.release();
         await creating;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a created document that turned clean while its watch was under way, when it is gone', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, events, port, notifyDirty, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const creating = panel.createDocument({ uri: URI_A, text: 'created' });
         await waitFor(() => of(calls, 'watch').length === 1);
         const heard = new Promise<void>(resolve => {
            const subscription = events.onDidChangeDocumentDirty(() => {
               subscription.dispose();
               resolve();
            });
         });
         await notifyDirty(URI_A, false);
         await heard;
         held.release();
         await creating;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it.each([
      ['another client wrote it', 'superseded'],
      ['it turned clean', 'clean']
   ] as const)(
      'reports a document it created and never saved when it is gone, though it heard during the create that %s before the create began',
      async (_how, step) => {
         // The create begins after the event numbered 1 was sent.
         const behaviour: ServerBehaviour = { sent: { sequence: 1 } };
         const { connection, calls, events, port, notifyDirty, notifyUpdated, dropTransport, dispose } = harness(behaviour, 10_000);
         try {
            const panel = connection.createSession('panel', 'panel');
            const held = gate();
            behaviour.watchGate = held.promise;
            const creating = panel.createDocument({ uri: URI_A, text: 'created' });
            await waitFor(() => of(calls, 'watch').length === 1);
            const heard = new Promise<void>(resolve => {
               const subscription =
                  step === 'clean'
                     ? events.onDidChangeDocumentDirty(() => {
                          subscription.dispose();
                          resolve();
                       })
                     : events.onDidUpdateDocument(() => {
                          subscription.dispose();
                          resolve();
                       });
            });
            // Numbered 1, so sent before the server began the create, and delivered only now.
            await (step === 'clean' ? notifyDirty(URI_A, false, 1) : notifyUpdated(URI_A, 'theirs', 'other', 'changed', 2, 1));
            await heard;
            held.release();
            await creating;
            behaviour.failOpens = new Set([URI_A]);
            behaviour.gone = new Set([URI_A]);

            dropTransport();
            await panel.connected();

            expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
         } finally {
            dispose();
         }
      }
   );

   it('keeps no server URI of a first open whose watch fails', async () => {
      const target = harness({ failWatch: true }, 10_000);
      const { connection, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');

         await expect(panel.openDocument({ uri: URI_A })).rejects.toThrow('watch refused');

         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it.each([
      ['succeeds', undefined],
      ['fails', 'error'],
      ['conflicts', 'conflict']
   ] as const)('reports nothing for a document deleted while the restore writes it again and the write %s', async (_outcome, refusal) => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         const before = calls.length;
         const held = gate();
         behaviour.updateGate = held.promise;
         behaviour.refuseUpdates = refusal;

         dropTransport();
         texts.set(URI_A, 'clean');
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'update').length === 1, { message: 'the restore never wrote again' });
         await deleted(target, URI_A);
         held.release();
         await restoring;

         expect(port.reported).toEqual([]);
         expect(recordsOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('tells the client no dirty state of a document deleted while the restore reads it', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, false]]) };
      const target = harness(behaviour, 10_000);
      const { connection, events, dropTransport, dispose } = target;
      try {
         const flips: string[] = [];
         events.onDidChangeDocumentDirty(event => flips.push(`${event.uri} ${event.text?.dirty}`));
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.dirty!.set(URI_A, true);
         const held = gate();
         let reading = false;
         behaviour.beforeRead = () => (reading = true);
         behaviour.readGate = held.promise;
         const reopening = gate();
         behaviour.openGate = reopening.promise;

         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(target.calls, 'open').length === 2, { message: 'the restore never re-opened the document' });
         // An update heard while the re-open is out has the restore read the dirty state again.
         await target.notifyUpdated(URI_A, 'theirs', 'other');
         behaviour.openGate = undefined;
         reopening.release();
         await waitFor(() => reading, { message: 'the restore never read the dirty state' });
         await deleted(target, URI_A);
         held.release();
         await restoring;

         expect(flips).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('lets a close waiting for a write finish after the deletion', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.updateGate = held.promise;
         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls.slice(before), 'update').length === 1);
         const closing = panel.closeDocument({ uri: URI_A });

         await deleted(target, URI_A);
         await waitFor(() => of(calls.slice(before), 'unwatch').length === 1);
         held.release();
         await writing;
         await closing;

         expect(sent(calls.slice(before))).toEqual([`update ${URI_A}`, `unwatch ${URI_A}`, `close ${URI_A}`]);
         expect(recordsOf(panel).size).toBe(0);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('skips a document a restore has not re-opened yet', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1);

         await deleted(target, URI_B);
         held.release();
         await restoring;
         await waitFor(() => of(calls.slice(before), 'unwatch').length === 1);

         expect(sent(calls.slice(before))).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `unwatch ${URI_B}`]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('closes a document deleted while a restore re-opens it, and reports nothing', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1);

         await deleted(target, URI_A);
         held.release();
         await restoring;
         await waitFor(() => of(calls.slice(before), 'unwatch').length === 1);

         expect(sent(calls.slice(before))).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`, `unwatch ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a document deleted while a restore re-opens it and fails', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;
         behaviour.failOpens = new Set([URI_A]);
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1);

         await deleted(target, URI_A);
         held.release();
         await restoring;

         expect(of(calls.slice(before), 'watch', 'close')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('goes on restoring when its close of a document deleted meanwhile fails, and reads nothing of it', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         const before = calls.length;
         const held = gate();
         behaviour.openGate = held.promise;
         behaviour.failClose = true;
         const reads: string[] = [];
         behaviour.beforeRead = uri => reads.push(uri);
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'open').length === 1);

         await deleted(target, URI_A);
         held.release();
         await restoring;

         expect(sent(calls.slice(before)).slice(0, 5)).toEqual([
            `open ${URI_A}`,
            `watch ${URI_A}`,
            `close ${URI_A}`,
            `open ${URI_B}`,
            `watch ${URI_B}`
         ]);
         expect(serverUrisOf(panel).has(URI_B)).toBe(true);
         expect(reads.filter(uri => uri === URI_A)).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('closes and forgets a document deleted while the watch of its re-open is under way, and unwatches it once the restore ends', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.watchGate = held.promise;
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls.slice(before), 'watch').length === 1);

         await deleted(target, URI_A);
         held.release();
         await restoring;
         await waitFor(() => of(calls.slice(before), 'unwatch').length === 1);

         expect(sent(calls.slice(before))).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`, `unwatch ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('no longer hears deletions once the session was disposed or detached', async () => {
      const { logger, lines } = capturingLogger();
      const previousLevel = Logger.getLevel();
      Logger.setLevel('debug');
      const target = harness({}, undefined, undefined, undefined, logger);
      const { connection, calls, dispose } = target;
      try {
         const disposed = connection.createSession('disposed', 'disposed');
         const detached = connection.createSession('detached', 'detached');
         await disposed.openDocument({ uri: URI_A });
         await detached.openDocument({ uri: URI_A });
         const before = calls.length;
         disposed.dispose();
         detached.detach();

         await deleted(target, URI_A);
         await tick();

         expect(of(calls.slice(before), 'unwatch')).toEqual([]);
         expect(lines.filter(line => line.message.includes('is gone'))).toEqual([]);
      } finally {
         Logger.setLevel(previousLevel);
         dispose();
      }
   });

   it('forgets the document when the unwatch fails', async () => {
      const target = harness({ failUnwatch: true }, 10_000);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });

         await deleted(target, URI_A);
         await waitFor(() => of(calls, 'unwatch').length === 1);
         await tick();

         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('sends no unwatch from a session disposed while the unwatch waits for its registration', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.createGate = held.promise;
         dropTransport();
         await waitFor(() => of(calls.slice(before), 'createSession').length === 1, { message: 'the session never registered again' });

         await deleted(target, URI_A);
         panel.dispose();
         held.release();
         await tick();

         expect(of(calls.slice(before), 'unwatch', 'open')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('re-opens nothing when the connection drops before the unwatch is sent', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         const held = gate();
         behaviour.createGate = held.promise;
         dropTransport();
         await waitFor(() => of(calls.slice(before), 'createSession').length === 1, { message: 'the session never registered again' });

         await deleted(target, URI_A);
         dropTransport();
         behaviour.createGate = undefined;
         held.release();
         await panel.connected();
         await tick();

         expect(of(calls.slice(before), 'open', 'watch')).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('records nothing of a write sent before the deletion and answered once the document is open again', async () => {
      const behaviour: ServerBehaviour = { texts: new Map([[URI_A, 'original']]) };
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const opened = await panel.openDocument({ uri: URI_A });
         const held = gate();
         behaviour.updateGate = held.promise;
         const writing = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: opened.model!.version, baseEpoch: opened.epoch });
         await waitFor(() => of(calls, 'update').length === 1);

         await deleted(target, URI_A);
         behaviour.updateGate = undefined;
         await panel.openDocument({ uri: URI_A });
         held.release();
         await writing;
         // The file is back with the text the write started from.
         behaviour.texts!.set(URI_A, 'original');
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();

         expect(sent(calls.slice(reconnect))).toEqual([`open ${URI_A}`, `watch ${URI_A}`]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports a document it created and never saved when a watch finds it gone before the restore', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         await connection.watchDocument(URI_A);
         const before = calls.length;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         // The session registers again only once the watch told the deletion.
         const held = gate();
         behaviour.createGate = held.promise;

         dropTransport();
         await waitFor(() => of(calls.slice(before), 'createSession').length > 0, { message: 'the session never registered again' });
         await waitFor(() => deletions.length === 1, { message: 'the watch told no deletion' });
         held.release();
         await panel.connected();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('reports a document it created and never saved when a watch finds it gone and a second drop cuts the registration short', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         await connection.watchDocument(URI_A);
         const before = calls.length;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         const held = gate();
         behaviour.createGate = held.promise;

         dropTransport();
         await waitFor(() => of(calls.slice(before), 'createSession').length > 0, { message: 'the session never registered again' });
         await waitFor(() => deletions.length === 1, { message: 'the watch told no deletion' });
         dropTransport();
         behaviour.createGate = undefined;
         held.release();
         await connection.connected();

         await waitFor(() => port.reported.length > 0, { message: 'the loss was never reported' });
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
         // Told once per generation: the watch's, then the restore's on the next.
         expect(new Set(deletions.map(deletion => deletion.uri))).toEqual(new Set([URI_A]));
      } finally {
         dispose();
      }
   });

   it('reports at once a document it created and never saved whose deletion naming no session is heard outside a restore', async () => {
      const target = harness({}, 10_000);
      const { connection, port, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });

         await notifyDeleted(URI_A);
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('reports a document it created and never saved whose deletion naming no session is heard while it registers again', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, calls, port, dropTransport, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         const before = calls.length;
         const held = gate();
         behaviour.createGate = held.promise;

         dropTransport();
         await waitFor(() => of(calls.slice(before), 'createSession').length > 0, { message: 'the session never registered again' });
         await notifyDeleted(URI_A);
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });
         held.release();
         await panel.connected();

         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
         expect(of(calls.slice(before), 'open')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a document it created when a write landed before the create answered, since the text is no longer its own', async () => {
      const target = harness({ writtenBeforeCreateAnswers: new Set([URI_A]) }, 10_000);
      const { connection, port, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });

         await notifyDeleted(URI_A);
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a document it created when a write landed before the watch answered, since the text is no longer its own', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, port, notifyDeleted, dispose } = target;
      try {
         // The create answered the version it made; the watch finds the text moved on.
         behaviour.beforeWatch = () => {
            behaviour.versions = new Map([[URI_A, 2]]);
         };
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });

         await notifyDeleted(URI_A);
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a document it created whose text another client wrote while the connection was down', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, port, dropTransport, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         // The re-open answers the other client's text, still unsaved.
         behaviour.texts = new Map([[URI_A, 'other']]);
         behaviour.dirty = new Map([[URI_A, true]]);
         dropTransport();
         await panel.connected();

         await notifyDeleted(URI_A);
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports a document it created and never saved as its own when the server answers no text to compare', async () => {
      const target = harness({ answersWithoutText: true }, 10_000);
      const { connection, port, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });

         await notifyDeleted(URI_A);
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('reports nothing for a document it created and never saved that another session deleted', async () => {
      const target = harness({}, 10_000);
      const { connection, port, notifyDeleted, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });

         await notifyDeleted(URI_A, 'other');
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports a document created after the deletion when it is gone, after a save sent before the deletion answered', async () => {
      const behaviour: ServerBehaviour = {};
      const target = loggingHarness(behaviour);
      const { connection, calls, port, lines, dropTransport, restoreLevel, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const held = gate();
         behaviour.saveGate = held.promise;
         const saving = panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'save').length === 1);

         await deleted(target, URI_A);
         await panel.createDocument({ uri: URI_A, text: 'created' });
         held.release();
         await saving;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         dropTransport();
         await panel.connected();

         // The first is the deletion heard before the create.
         expect(lines).toEqual([`debug ${URI_A}`, `warn ${URI_A}`]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it('closes again, and leaves closed, a document its caller closed while the watch of its open was under way', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 50);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         // Past the bound, so the close does not wait for the open.
         await panel.closeDocument({ uri: URI_A });
         behaviour.watchGate = undefined;
         held.release();
         await opening;

         // The watch is part of the open, which the server may take after the close.
         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`, `close ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('sends no open again for a document deleted and then closed while the watch of its open was under way', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 50);
      const { connection, calls, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         const held = gate();
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         await deleted(target, URI_A);
         // Past the bound, so the close does not wait for the open.
         await panel.closeDocument({ uri: URI_A });
         behaviour.watchGate = undefined;
         held.release();
         await opening;

         // The close ends the watch too, so the deletion of a first open still out sends no unwatch.
         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`, `close ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('closes again, and leaves closed, a document its caller closed while its open was in flight', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 50);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         behaviour.openGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 1);

         // Past the bound; the server may take the close before the open.
         await panel.closeDocument({ uri: URI_A });
         held.release();
         await opening;

         expect(sent(calls)).toEqual([`open ${URI_A}`, `close ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         held.release();
         dispose();
      }
   });

   it('leaves open a document opened again after a close of it, when an open from before the close answers', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 50);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         behaviour.openGate = held.promise;
         const first = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 1);

         await panel.closeDocument({ uri: URI_A });
         const second = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 2);
         held.release();
         await Promise.all([first, second]);

         expect(sent(calls)).toEqual([`open ${URI_A}`, `close ${URI_A}`, `open ${URI_A}`, `watch ${URI_A}`, `watch ${URI_A}`]);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
      } finally {
         held.release();
         dispose();
      }
   });

   it('closes again a document whose open answered after a close, when the close also ended the open it would defer to', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 50);
      const firstGate = gate();
      const secondGate = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         behaviour.openGate = firstGate.promise;
         const first = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 1);
         behaviour.openGate = secondGate.promise;
         const second = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 2);

         // Past the bound, with both opens in flight.
         await panel.closeDocument({ uri: URI_A });
         behaviour.openGate = undefined;
         firstGate.release();
         await first;
         secondGate.release();
         await second;

         expect(sent(calls)).toEqual([
            `open ${URI_A}`,
            `open ${URI_A}`,
            `close ${URI_A}`,
            `watch ${URI_A}`,
            `close ${URI_A}`,
            `watch ${URI_A}`,
            `close ${URI_A}`
         ]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         firstGate.release();
         secondGate.release();
         dispose();
      }
   });

   it('withOpenDocument closes a document it opened after a close of an open still in flight', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 50);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         behaviour.openGate = held.promise;
         const first = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'open').length === 1);

         await panel.closeDocument({ uri: URI_A });
         const using = panel.withOpenDocument({ uri: URI_A }, () => undefined);
         await waitFor(() => of(calls, 'open').length === 2);
         held.release();
         await Promise.all([first, using]);

         expect(sent(calls)).toEqual([
            `open ${URI_A}`,
            `close ${URI_A}`,
            `open ${URI_A}`,
            `watch ${URI_A}`,
            `watch ${URI_A}`,
            `close ${URI_A}`
         ]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         held.release();
         dispose();
      }
   });

   it('forgets and closes a document deleted while a restore watches it, under the server URI its re-open answered', async () => {
      const behaviour: ServerBehaviour = { canonical: uri => `${uri}#served` };
      const target = harness(behaviour, 10_000);
      const { connection, calls, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.canonical = uri => `${uri}#moved`;
         const held = gate();
         behaviour.watchGate = held.promise;
         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => of(calls, 'watch').length === 2);

         await deleted(target, `${URI_A}#moved`);
         behaviour.watchGate = undefined;
         held.release();
         await restoring;
         await waitFor(() => of(calls, 'unwatch').length === 1);

         expect(of(calls, 'unwatch').map(call => call.uri)).toEqual([URI_A]);
         expect(of(calls, 'close').map(call => call.uri)).toEqual([URI_A]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });
});

describe('DataSession.deleteDocument', () => {
   const sent = (calls: readonly ServerCall[]): string[] =>
      of(calls, 'open', 'create', 'watch', 'unwatch', 'close', 'update', 'save', 'delete').map(call => `${call.method} ${call.uri}`);

   it('deletes a document it has open and forgets it, sending no unwatch for its own deletion', async () => {
      const { connection, calls, port, dropTransport, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const before = calls.length;

         await panel.deleteDocument({ uri: URI_A, baseVersion: asModelVersion(2), baseEpoch: EPOCH });
         await tick();

         expect(of(calls.slice(before), 'delete')).toEqual([{ method: 'delete', clientId: panel.clientId, uri: URI_A, baseVersion: 2 }]);
         expect(sent(calls.slice(before))).toEqual([`delete ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(recordsOf(panel).size).toBe(0);
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(sent(calls.slice(reconnect))).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('logs the deletion of a document it wrote at debug, as its own deletion', async () => {
      const lines: string[] = [];
      class Bracketed extends NoopLogger {
         override withUri(uri: string): this {
            return this.with(uri);
         }

         protected override emit(level: LogLevel, _label: string, message: string): void {
            lines.push(`${level} [${this.component}] ${message}`);
         }
      }
      const previousLevel = Logger.getLevel();
      Logger.setLevel('debug');
      const target = harness({}, undefined, undefined, undefined, new Bracketed());
      try {
         const panel = target.connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });

         await panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });

         expect(lines.filter(line => line.includes(URI_A))).toEqual([
            `debug [DataSession] [panel] [${URI_A}] Forgot the document: this session deleted it`
         ]);
      } finally {
         Logger.setLevel(previousLevel);
         target.dispose();
      }
   });

   it('keeps the document and what it recorded when the delete is refused', async () => {
      const { connection, calls, dropTransport, dispose } = harness({ refuseDeletes: true }, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         expect(recordsOf(panel).has(URI_A)).toBe(true);

         await expect(panel.deleteDocument({ uri: URI_A, baseVersion: 'any' })).rejects.toBeInstanceOf(ConflictError);

         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
         expect(recordsOf(panel).has(URI_A)).toBe(true);
         const reconnect = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(reconnect), 'open', 'watch').map(call => `${call.method} ${call.uri}`)).toEqual([
            `open ${URI_A}`,
            `watch ${URI_A}`
         ]);
      } finally {
         dispose();
      }
   });

   it('forgets the document once the delete answers when it hears no deletion', async () => {
      const { connection, calls, dispose } = harness({ silentDeletes: true }, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const before = calls.length;

         await panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });

         expect(sent(calls.slice(before))).toEqual([`delete ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(recordsOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('sends the delete once its calls in flight on the URI have answered', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         behaviour.updateGate = held.promise;
         const updating = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'update').length === 1);

         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await tick();
         expect(of(calls, 'delete')).toEqual([]);
         held.release();
         await Promise.all([updating, deleting]);

         expect(sent(calls.slice(before))).toEqual([`update ${URI_A}`, `delete ${URI_A}`]);
      } finally {
         held.release();
         dispose();
      }
   });

   it('counts a delete as a save in flight until it answers', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.deleteGate = held.promise;

         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'delete').length === 1);
         expect(panel.hasSavesInFlight).toBe(true);
         held.release();
         await deleting;

         expect(panel.hasSavesInFlight).toBe(false);
      } finally {
         held.release();
         dispose();
      }
   });

   it('rejects once the session has ended, and sends nothing', async () => {
      const { connection, calls, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         panel.dispose();

         await expect(panel.deleteDocument({ uri: URI_A, baseVersion: 'any' })).rejects.toSatisfy(isSessionClosedError);
         expect(of(calls, 'delete')).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('deletes a document withOpenDocument opened for the call, and sends no close after, as the delete ended the open', async () => {
      const { connection, calls, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');

         await panel.withOpenDocument({ uri: URI_A }, () => panel.deleteDocument({ uri: URI_A, baseVersion: 'any' }));

         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `delete ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it.each([
      ['hears its deletion', false],
      ['hears no deletion', true]
   ] as const)(
      'creates a document created while its delete is under way after the delete, and keeps it, when it %s',
      async (_how, silent) => {
         const behaviour: ServerBehaviour = { silentDeletes: silent };
         const { connection, calls, dispose } = harness(behaviour, 10_000);
         const held = gate();
         try {
            const panel = connection.createSession('panel', 'panel');
            await panel.openDocument({ uri: URI_A });
            const before = calls.length;
            behaviour.deleteGate = held.promise;
            const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
            await waitFor(() => of(calls, 'delete').length === 1);

            const creating = panel.createDocument({ uri: URI_A, text: 'again' });
            await tick();
            expect(of(calls, 'create')).toEqual([]);
            held.release();
            await Promise.all([deleting, creating]);

            expect(sent(calls.slice(before))).toEqual([`delete ${URI_A}`, `create ${URI_A}`, `watch ${URI_A}`]);
            expect(serverUrisOf(panel).has(URI_A)).toBe(true);
         } finally {
            held.release();
            dispose();
         }
      }
   );
});

describe('DataSession.deleteDocument at each of its awaits', () => {
   const sent = (calls: readonly ServerCall[]): string[] =>
      of(calls, 'open', 'create', 'watch', 'unwatch', 'close', 'delete', 'closeSession').map(call =>
         call.uri === undefined ? call.method : `${call.method} ${call.uri}`
      );

   it('sends nothing when the session ends while the delete waits for its calls in flight', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.updateGate = held.promise;
         const updating = panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         await waitFor(() => of(calls, 'update').length === 1);
         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });

         panel.dispose();
         held.release();

         await expect(deleting).rejects.toSatisfy(isSessionClosedError);
         await updating.catch(() => undefined);
         expect(of(calls, 'delete')).toEqual([]);
      } finally {
         held.release();
         dispose();
      }
   });

   it('tells the client of a document whose delete landed while the connection dropped, as gone while it was down', async () => {
      const behaviour: ServerBehaviour = { silentDeletes: true };
      const { connection, events, calls, port, dropTransport, dispose } = harness(behaviour, 10_000);
      const deletions = deletionsOf(events);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         behaviour.deleteGate = held.promise;
         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'delete').length === 1);

         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         dropTransport();
         await expect(deleting).rejects.toThrow();
         await panel.connected();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect(port.reported).toEqual([]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         held.release();
         dispose();
      }
   });

   it("forgets the document once when another client's deletion of it is heard while its delete is in flight", async () => {
      const behaviour: ServerBehaviour = { silentDeletes: true };
      const target = harness(behaviour, 10_000);
      const { connection, calls, dispose } = target;
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         behaviour.deleteGate = held.promise;
         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'delete').length === 1);

         await target.notifyDeleted(URI_A);
         await waitFor(() => of(calls, 'unwatch').length === 1);
         held.release();
         await deleting;
         await tick();

         expect(sent(calls.slice(before))).toEqual([`delete ${URI_A}`, `unwatch ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         held.release();
         dispose();
      }
   });

   it('sends a close called while the delete is in flight once the delete has answered', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         behaviour.deleteGate = held.promise;
         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'delete').length === 1);

         const closing = panel.closeDocument({ uri: URI_A });
         await tick();
         expect(of(calls, 'close')).toEqual([]);
         held.release();
         await Promise.all([deleting, closing]);

         expect(sent(calls.slice(before))).toEqual([`delete ${URI_A}`, `close ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         held.release();
         dispose();
      }
   });

   it('sends the delete once an open of the URI called before it has been watched', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         behaviour.watchGate = held.promise;
         const opening = panel.openDocument({ uri: URI_A });
         await waitFor(() => of(calls, 'watch').length === 1);

         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await tick();
         expect(of(calls, 'delete')).toEqual([]);
         behaviour.watchGate = undefined;
         held.release();
         await Promise.all([opening, deleting]);

         expect(sent(calls)).toEqual([`open ${URI_A}`, `watch ${URI_A}`, `delete ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         held.release();
         dispose();
      }
   });

   it('ends the session on the server only once a delete in flight at its dispose has answered', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;
         behaviour.deleteGate = held.promise;
         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'delete').length === 1);

         panel.dispose();
         held.release();
         await deleting;
         await waitFor(() => of(calls, 'closeSession').length === 1);

         expect(sent(calls.slice(before))).toEqual([`delete ${URI_A}`, 'closeSession']);
      } finally {
         held.release();
         dispose();
      }
   });

   it('rejects, and sends nothing, an open waiting for a delete when the session ends', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, calls, dispose } = harness(behaviour, 10_000);
      const held = gate();
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const opens = of(calls, 'open').length;
         behaviour.deleteGate = held.promise;
         const deleting = panel.deleteDocument({ uri: URI_A, baseVersion: 'any' });
         await waitFor(() => of(calls, 'delete').length === 1);
         const opening = panel.openDocument({ uri: URI_A });

         panel.dispose();
         held.release();

         await expect(opening).rejects.toSatisfy(isSessionClosedError);
         await deleting;
         expect(of(calls, 'open')).toHaveLength(opens);
      } finally {
         held.release();
         dispose();
      }
   });
});

describe('DataSession.openDocument while a close is under way', () => {
   const sent = (calls: readonly ServerCall[]): string[] =>
      of(calls, 'open', 'watch', 'unwatch', 'close').map(call => `${call.method} ${call.uri}`);

   it('opens a document opened again while its close is under way, after the close', async () => {
      const { connection, calls, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;

         await Promise.all([panel.closeDocument({ uri: URI_A }), panel.openDocument({ uri: URI_A })]);

         expect(sent(calls.slice(before))).toEqual([`close ${URI_A}`, `open ${URI_A}`, `watch ${URI_A}`]);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument closes after its call a document it opened behind a close under way', async () => {
      const { connection, calls, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;

         await Promise.all([panel.closeDocument({ uri: URI_A }), panel.withOpenDocument({ uri: URI_A }, () => undefined)]);

         expect(sent(calls.slice(before))).toEqual([`close ${URI_A}`, `open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('withOpenDocument leaves open a document another call opens behind the same close', async () => {
      const { connection, calls, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;

         await Promise.all([
            panel.closeDocument({ uri: URI_A }),
            panel.openDocument({ uri: URI_A }),
            panel.withOpenDocument({ uri: URI_A }, () => undefined)
         ]);

         expect(of(calls.slice(before), 'close')).toHaveLength(1);
         expect(serverUrisOf(panel).has(URI_A)).toBe(true);
      } finally {
         dispose();
      }
   });

   it('leaves closed a document closed again after an open that waited for an earlier close', async () => {
      const { connection, calls, dispose } = harness({}, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const before = calls.length;

         await Promise.all([panel.closeDocument({ uri: URI_A }), panel.openDocument({ uri: URI_A }), panel.closeDocument({ uri: URI_A })]);

         expect(sent(calls.slice(before))).toEqual([`close ${URI_A}`, `open ${URI_A}`, `watch ${URI_A}`, `close ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });
});

describe('DataSession.restore of a document that is gone', () => {
   it('forgets a document gone while the connection was down, tells the client of it once, and logs its unsaved writes at warn', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, calls, port, lines, dropTransport, restoreLevel, dispose } = loggingHarness(behaviour);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         const before = calls.length;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect(port.reported).toEqual([]);
         expect(lines).toEqual([`warn ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(of(calls.slice(before), 'update', 'watch')).toEqual([]);
         const again = calls.length;
         dropTransport();
         await panel.connected();
         expect(of(calls.slice(again), 'open')).toEqual([]);
         expect(deletions).toHaveLength(1);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it('logs at debug a gone document it holds nothing unsaved of', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, lines, dropTransport, restoreLevel, dispose } = loggingHarness(behaviour);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect(port.reported).toEqual([]);
         expect(lines).toEqual([`debug ${URI_A}`]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it('names the deletion by the URI the server answered the open with', async () => {
      const spelled = 'file:///A.x';
      const behaviour: ServerBehaviour = { canonical: uri => (uri === spelled ? URI_A : uri) };
      const { connection, events, dropTransport, dispose } = harness(behaviour, 10_000);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: spelled });
         behaviour.failOpens = new Set([spelled]);
         behaviour.gone = new Set([spelled]);
         // A gone file no longer resolves to the key it was open under.
         behaviour.canonical = undefined;

         dropTransport();
         await panel.connected();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
      } finally {
         dispose();
      }
   });

   it('tells the client once of a document two sessions had open, and each forgets it', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, dropTransport, dispose } = harness(behaviour, 10_000);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         const tree = connection.createSession('tree', 'tree');
         await panel.openDocument({ uri: URI_A });
         await tree.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();
         await tree.connected();

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect([serverUrisOf(panel).size, serverUrisOf(tree).size]).toEqual([0, 0]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('goes on restoring when the client throws on the deletion', async () => {
      class Throwing extends DataEvents<ProbeElement> {
         override onDocumentDeleted(): void {
            throw new Error('listener failed');
         }
      }
      const behaviour: ServerBehaviour = {};
      const { connection, calls, port, dropTransport, dispose } = harness(behaviour, 10_000, new Throwing());
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.openDocument({ uri: URI_B });
         const before = calls.length;
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(of(calls.slice(before), 'open', 'watch').map(call => `${call.method} ${call.uri}`)).toEqual([
            `open ${URI_A}`,
            `open ${URI_B}`,
            `watch ${URI_B}`
         ]);
         expect([...serverUrisOf(panel).keys()]).toEqual([URI_B]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports, and logs at warn, a document it created and never saved when it is gone', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, lines, dropTransport, restoreLevel, dispose } = loggingHarness(behaviour);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(lines).toEqual([`warn ${URI_A}`]);
         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it.each([
      ['saved', 'save'],
      ['closed and opened again', 'reopen'],
      ['heard turn clean after another client saved it', 'clean'],
      ['heard another client write over', 'superseded']
   ] as const)('logs at debug a document it created and then %s when it is gone', async (_how, step) => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, lines, notifyDirty, notifyUpdated, dropTransport, restoreLevel, dispose } =
         loggingHarness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         if (step === 'save') {
            await panel.saveDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         } else if (step === 'reopen') {
            await panel.closeDocument({ uri: URI_A });
            await panel.openDocument({ uri: URI_A });
         } else {
            // Heard by the client once every session has.
            const heard = new Promise<void>(resolve => {
               const subscription =
                  step === 'clean'
                     ? events.onDidChangeDocumentDirty(() => {
                          subscription.dispose();
                          resolve();
                       })
                     : events.onDidUpdateDocument(() => {
                          subscription.dispose();
                          resolve();
                       });
            });
            await (step === 'clean' ? notifyDirty(URI_A, false) : notifyUpdated(URI_A, 'theirs', 'other'));
            await heard;
         }
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(lines).toEqual([`debug ${URI_A}`]);
         expect(port.reported).toEqual([]);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it('writes nothing of a set written together one of whose documents a watch finds gone before the restore', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, events, calls, port, dropTransport, dispose } = harness(behaviour, 10_000);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await connection.watchDocument(URI_B);
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
            ]
         });
         const before = calls.length;
         behaviour.failOpens = new Set([URI_B]);
         behaviour.gone = new Set([URI_B]);
         // The session registers again only once the watch told the deletion.
         const held = gate();
         behaviour.createGate = held.promise;

         dropTransport();
         texts.set(URI_A, 'clean');
         await waitFor(() => deletions.length === 1, { message: 'the watch told no deletion' });
         held.release();
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);
         expect(port.reported[0].message.params).toEqual({ uris: URI_A });
      } finally {
         dispose();
      }
   });

   /** A session that wrote A and B in one call, on a harness whose texts the test can move. */
   async function setWritten(behaviour: ServerBehaviour, target: Harness): Promise<DataSession<ProbeElement>> {
      const panel = target.connection.createSession('panel', 'panel');
      const openedA = await panel.openDocument({ uri: URI_A });
      const openedB = await panel.openDocument({ uri: URI_B });
      await panel.updateDocuments({
         updates: [
            { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
            { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
         ]
      });
      return panel;
   }

   it('writes nothing of a set written together one of whose documents is deleted while the session registers again', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { calls, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = await setWritten(behaviour, target);
         const before = calls.length;
         const held = gate();
         behaviour.createGate = held.promise;
         behaviour.failOpens = new Set([URI_B]);
         behaviour.gone = new Set([URI_B]);

         dropTransport();
         texts.set(URI_A, 'clean');
         await waitFor(() => of(calls.slice(before), 'createSession').length > 0, { message: 'the session never registered again' });
         await target.notifyDeleted(URI_B, 'other');
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         held.release();
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
         expect(recordsOf(panel).has(URI_B)).toBe(false);
      } finally {
         dispose();
      }
   });

   it('writes nothing of a set written together one of whose documents is deleted after the restore re-opened it', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { calls, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = await setWritten(behaviour, target);
         const before = calls.length;
         const held = gate();
         behaviour.beforeWatch = uri => {
            if (uri === URI_B) {
               behaviour.watchGate = held.promise;
            }
         };

         dropTransport();
         texts.set(URI_A, 'clean');
         texts.set(URI_B, 'clean');
         await waitFor(() => of(calls.slice(before), 'watch').some(call => call.uri === URI_B), { message: 'the restore never watched B' });
         await target.notifyDeleted(URI_B, 'other');
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         behaviour.watchGate = undefined;
         held.release();
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
         expect(recordsOf(panel).has(URI_B)).toBe(false);
      } finally {
         dispose();
      }
   });

   it('writes nothing of a set one of whose documents is deleted while a registration that is then refused runs', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { calls, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = await setWritten(behaviour, target);
         const before = calls.length;
         const held = gate();
         behaviour.createGate = held.promise;
         behaviour.refuseSessions = true;

         dropTransport();
         await waitFor(() => of(calls.slice(before), 'createSession').length > 0, { message: 'the session never registered again' });
         await target.notifyDeleted(URI_B, 'other');
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         held.release();
         await expect(panel.connected()).rejects.toThrow();
         behaviour.createGate = undefined;
         behaviour.refuseSessions = false;
         texts.set(URI_A, 'clean');
         dropTransport();
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toContainEqual({ uris: URI_A });
      } finally {
         dispose();
      }
   });

   it('writes nothing of a set one of whose documents another client deleted before the drop', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { calls, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = await setWritten(behaviour, target);
         await target.notifyDeleted(URI_B, 'other');
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         const before = calls.length;

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(port.reported.map(entry => entry.message.params)).toEqual([{ uris: URI_A }]);
      } finally {
         dispose();
      }
   });

   it('keeps no write of a document deleted once a restore has ended', async () => {
      const texts = new Map([[URI_A, 'clean']]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { connection, dropTransport, dispose } = target;
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: 'any' });
         dropTransport();
         await panel.connected();

         await target.notifyDeleted(URI_A, 'other');
         await waitFor(() => serverUrisOf(panel).size === 0, { message: 'the session kept the document' });

         expect(recordsOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('keeps no write of a document deleted after the restore decided its set', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const target = harness(behaviour, 10_000);
      const { calls, dropTransport, dispose } = target;
      const deletions = deletionsOf(target.events);
      try {
         const panel = await setWritten(behaviour, target);
         const before = calls.length;
         const held = gate();
         // Each document holds the set's write, so nothing is sent again,
         // and the restore's only reads are those of the dirty states.
         texts.set(URI_A, textOf('edited-a'));
         texts.set(URI_B, textOf('edited-b'));
         let reading = false;
         behaviour.beforeRead = () => (reading = true);
         behaviour.readGate = held.promise;

         dropTransport();
         await waitFor(() => reading, { message: 'the restore never read a dirty state' });
         await target.notifyDeleted(URI_B, 'other');
         await waitFor(() => deletions.length === 1, { message: 'the deletion never arrived' });
         held.release();
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(recordsOf(panel).has(URI_B)).toBe(false);
      } finally {
         dispose();
      }
   });

   it.each([
      ['binds no method', false, false],
      ['binds no method, also when a watch finds it gone', false, true],
      ['leaves the deletion out of the methods it binds', true, false],
      ['leaves the deletion out of the methods it binds, also when a watch finds it gone', true, true]
   ])('reports the unsaved text of a gone document when the client %s', async (_how, implemented, watched) => {
      const behaviour: ServerBehaviour = {};
      const calls: ServerCall[] = [];
      const pairs: ReturnType<typeof makeDuplexConnectionPair>[] = [];
      const port = makeFakeDataPort({
         connect: () => {
            const pair = makeDuplexConnectionPair();
            pairs.push(pair);
            recordingServer(pair.left, calls, behaviour, `epoch-${pairs.length}`);
            return pair.right;
         }
      });
      // A request/response-only client, or one implementing every method but binding only updates.
      const client = implemented ? new DataEvents<ProbeElement>() : {};
      const clientMethods: (keyof DataClientProtocol<ProbeElement>)[] = implemented ? ['onDocumentUpdated'] : [];
      const deleted = vi.fn();
      if (client instanceof DataEvents) {
         client.onDidDeleteDocument(deleted);
      }
      const connection = new DataConnection<ProbeElement, DataServerProtocol<ProbeElement>, Partial<DataClientProtocol<ProbeElement>>>(
         port,
         client,
         { clientMethods }
      );
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         if (watched) {
            await connection.watchDocument(URI_A);
         }
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         // The session registers again only once a watch read the document back.
         let reads = 0;
         behaviour.beforeRead = () => reads++;
         const held = gate();
         behaviour.createGate = watched ? held.promise : undefined;

         port.fireDispose();
         closeEnds(pairs.at(-1)!);
         if (watched) {
            await waitFor(() => reads > 0, { message: 'the watch never read the document' });
            await tick(5);
         }
         held.release();
         await panel.connected();

         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);
         expect(port.reported[0].message.params).toEqual({ uris: URI_A });
         expect(deleted).not.toHaveBeenCalled();
      } finally {
         connection.dispose();
         pairs.forEach(closeEnds);
      }
   });

   it('tells a client nothing of a dirty state a restore read, through a method it leaves out of those it binds', async () => {
      const behaviour: ServerBehaviour = { dirty: new Map([[URI_A, true]]) };
      const calls: ServerCall[] = [];
      const pairs: ReturnType<typeof makeDuplexConnectionPair>[] = [];
      const port = makeFakeDataPort({
         connect: () => {
            const pair = makeDuplexConnectionPair();
            pairs.push(pair);
            recordingServer(pair.left, calls, behaviour, `epoch-${pairs.length}`);
            return pair.right;
         }
      });
      const client = new DataEvents<ProbeElement>();
      const flips = vi.fn();
      client.onDidChangeDocumentDirty(flips);
      const connection = new DataConnection<ProbeElement, DataServerProtocol<ProbeElement>, Partial<DataClientProtocol<ProbeElement>>>(
         port,
         client,
         { clientMethods: ['onDocumentUpdated'] }
      );
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await connection.watchDocument(URI_B);

         port.fireDispose();
         closeEnds(pairs.at(-1)!);
         await panel.connected();
         await waitFor(() => of(calls, 'watch').filter(call => call.uri === URI_B).length === 2, { message: 'the watch never came back' });
         await (await connection.connected()).getModelDocument({ uri: URI_B });

         expect(flips).not.toHaveBeenCalled();
      } finally {
         connection.dispose();
         pairs.forEach(closeEnds);
      }
   });

   it('reports the unsaved text of a gone document to a host that cannot tell the client of the deletion', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, dropTransport, dispose } = harness(
         behaviour,
         undefined,
         undefined,
         undefined,
         undefined,
         (clientId, host, label) => new BoundedSession(clientId, { ...host, restoreDeletion: undefined }, label, 10_000)
      );
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);

         dropTransport();
         await panel.connected();

         expect(deletions).toEqual([]);
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);
         expect(port.reported[0].message.params).toEqual({ uris: URI_A });
      } finally {
         dispose();
      }
   });

   it('writes nothing of a set written together one of whose documents is gone, tells the client of that one first, and reports the other lost', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, events, calls, port, dropTransport, dispose } = harness(behaviour, 10_000);
      const reportedAtDeletion: number[] = [];
      const deletions = deletionsOf(events);
      events.onDidDeleteDocument(() => reportedAtDeletion.push(port.reported.length));
      try {
         const panel = connection.createSession('panel', 'panel');
         const openedA = await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await panel.updateDocuments({
            updates: [
               { uri: URI_A, model: 'edited-a', baseVersion: openedA.model!.version, baseEpoch: openedA.epoch },
               { uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch }
            ]
         });
         const before = calls.length;
         behaviour.failOpens = new Set([URI_B]);
         behaviour.gone = new Set([URI_B]);

         dropTransport();
         texts.set(URI_A, 'clean');
         await panel.connected();

         expect(of(calls.slice(before), 'update', 'updates')).toEqual([]);
         expect(deletions).toEqual([{ uri: URI_B, sourceClientId: UNKNOWN_CLIENT_ID }]);
         expect(reportedAtDeletion).toEqual([0]);
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);
         expect(port.reported[0].message.params).toEqual({ uris: URI_A });
      } finally {
         dispose();
      }
   });

   it('logs at debug a created document a restore read back clean, when it is gone later', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, port, lines, dropTransport, restoreLevel, dispose } = loggingHarness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         // Another client saved it while the connection was down.
         behaviour.dirty = new Map([[URI_A, false]]);
         dropTransport();
         await panel.connected();

         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         dropTransport();
         await panel.connected();

         expect(lines).toEqual([`debug ${URI_A}`]);
         expect(port.reported).toEqual([]);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it('reports the lost text of a created document once, and logs it at debug when it is gone later', async () => {
      const texts = new Map([[URI_A, 'created']]);
      const behaviour: ServerBehaviour = { texts };
      const { connection, port, lines, dropTransport, restoreLevel, dispose } = loggingHarness(behaviour);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         await panel.updateDocument({ uri: URI_A, model: 'edited', baseVersion: 'any' });
         dropTransport();
         texts.set(URI_A, 'theirs');
         await panel.connected();
         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_UNSAVED_LOST.code]);

         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         dropTransport();
         await panel.connected();

         expect(port.reported).toHaveLength(1);
         expect(lines).toEqual([`debug ${URI_A}`]);
      } finally {
         restoreLevel();
         dispose();
      }
   });

   it.each([
      ['an opened document it reads gone', { created: false, gone: true, tells: true }],
      ['a document it created and never saved that it reads gone', { created: true, gone: true, tells: true }],
      ['a written document it reads gone, to a host that cannot tell the client', { created: false, gone: true, tells: false }],
      ['a document it could not re-open for another reason', { created: false, gone: false, tells: true }]
   ])('tells and reports nothing when the session is disposed while the restore reads %s', async (_case, { created, gone, tells }) => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, dropTransport, dispose } = harness(
         behaviour,
         undefined,
         undefined,
         undefined,
         undefined,
         (clientId, host, label) => new BoundedSession(clientId, tells ? host : { ...host, restoreDeletion: undefined }, label, 10_000)
      );
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         if (created) {
            await panel.createDocument({ uri: URI_A, text: 'created' });
         } else {
            await panel.openDocument({ uri: URI_A });
            await panel.updateDocument({ uri: URI_A, model: MODEL, baseVersion: 'any' });
         }
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = gone ? new Set([URI_A]) : undefined;
         const held = gate();
         let reading = false;
         behaviour.beforeRead = () => (reading = true);
         behaviour.readGate = held.promise;

         dropTransport();
         const restoring = panel.connected().catch(() => undefined);
         await waitFor(() => reading, { message: 'the restore never read the document' });
         panel.dispose();
         held.release();
         await restoring;
         await tick(5);

         expect(deletions).toEqual([]);
         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing when the session is disposed while the restore reads a second gone document, after the first went into its report', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, port, dropTransport, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.createDocument({ uri: URI_A, text: 'created' });
         await panel.openDocument({ uri: URI_B });
         behaviour.failOpens = new Set([URI_A, URI_B]);
         behaviour.gone = new Set([URI_A, URI_B]);
         const held = gate();
         let reading = false;
         behaviour.beforeRead = uri => {
            if (uri === URI_B) {
               reading = true;
               behaviour.readGate = held.promise;
            }
         };

         dropTransport();
         const restoring = panel.connected().catch(() => undefined);
         await waitFor(() => reading, { message: 'the restore never read the second document' });
         panel.dispose();
         held.release();
         await restoring;
         await tick(5);

         expect(port.reported).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('tells and reports nothing when the session is disposed while the restore reads a dirty state', async () => {
      const texts = new Map([
         [URI_A, 'clean'],
         [URI_B, 'clean']
      ]);
      const dirty = new Map([[URI_A, false]]);
      const behaviour: ServerBehaviour = { texts, dirty };
      const { connection, calls, events, port, dropTransport, notifyDirty, notifyUpdated, dispose } = harness(behaviour, 10_000);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         const openedB = await panel.openDocument({ uri: URI_B });
         await panel.updateDocument({ uri: URI_B, model: 'edited-b', baseVersion: openedB.model!.version, baseEpoch: openedB.epoch });
         await notifyDirty(URI_A, false);
         await waitFor(() => connection.toldDirty.get(URI_A) === false, { message: 'the clean state never arrived' });
         const flips: unknown[] = [];
         events.onDidChangeDocumentDirty(event => flips.push(event));
         // Made dirty, and B written over, by another client while the connection was down.
         dirty.set(URI_A, true);
         texts.set(URI_B, 'theirs');
         const held = gate();
         let reading = false;
         const readAfterDispose: string[] = [];
         behaviour.beforeRead = uri => {
            if (uri === URI_A) {
               reading = true;
               behaviour.readGate = held.promise;
            }
            if (panel.isDisposed) {
               readAfterDispose.push(uri);
            }
         };

         const reopening = gate();
         behaviour.openGate = reopening.promise;

         dropTransport();
         const restoring = panel.connected().catch(() => undefined);
         await waitFor(() => of(calls, 'open').length === 3, { message: 'the restore never re-opened A' });
         // An update heard while the re-open is out has the restore read the dirty state again.
         await notifyUpdated(URI_A, 'clean', 'other', 'rebuilt');
         behaviour.openGate = undefined;
         reopening.release();
         await waitFor(() => reading, { message: 'the restore never read a dirty state' });
         panel.dispose();
         held.release();
         await restoring;
         await tick(5);

         expect(flips).toEqual([]);
         expect(port.reported).toEqual([]);
         // Nothing is read for a session its caller has ended.
         expect(readAfterDispose).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('tells the client only the deletion it heard while the restore read the document', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, events, dropTransport, dispose } = target;
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         const held = gate();
         let reading = false;
         behaviour.beforeRead = () => (reading = true);
         behaviour.readGate = held.promise;

         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => reading, { message: 'the restore never read the document' });
         await target.notifyDeleted(URI_A, 'other');
         await waitFor(() => deletions.length > 0, { message: 'the deletion never arrived' });
         held.release();
         await restoring;

         expect(deletions).toEqual([{ uri: URI_A, sourceClientId: 'other' }]);
         expect(serverUrisOf(panel).size).toBe(0);
      } finally {
         dispose();
      }
   });

   it('reports a document whose re-open fails when the read fails as well, and tells the client of no deletion', async () => {
      const behaviour: ServerBehaviour = {};
      const { connection, events, port, dropTransport, dispose } = harness(behaviour, 10_000);
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.failReads = true;

         dropTransport();
         await panel.connected();

         expect(port.reported.map(entry => entry.message.code)).toEqual([DATA_SESSION_RESTORE_FAILED.code]);
         expect(serverUrisOf(panel).size).toBe(0);
         expect(deletions).toEqual([]);
      } finally {
         dispose();
      }
   });

   it('reports nothing, and tells the client of no deletion, for a document closed while the restore reads it gone', async () => {
      const behaviour: ServerBehaviour = {};
      const target = harness(behaviour, 10_000);
      const { connection, events, port, dropTransport, dispose } = target;
      const deletions = deletionsOf(events);
      try {
         const panel = connection.createSession('panel', 'panel');
         await panel.openDocument({ uri: URI_A });
         behaviour.failOpens = new Set([URI_A]);
         behaviour.gone = new Set([URI_A]);
         const held = gate();
         let reading = false;
         behaviour.beforeRead = () => (reading = true);
         behaviour.readGate = held.promise;

         dropTransport();
         const restoring = panel.connected();
         await waitFor(() => reading, { message: 'the restore never read the document' });
         const closing = panel.closeDocument({ uri: URI_A });
         await tick();
         held.release();
         await restoring;
         await closing;

         expect(port.reported).toEqual([]);
         expect(deletions).toEqual([]);
      } finally {
         dispose();
      }
   });
});

describe('DataSession opens interrupted at each await', () => {
   type Request = 'open' | 'create';
   /** Where the open waits: for the server to open, to send its watched answer, or to watch in a second request. */
   type Hold = 'open' | 'answer' | 'second watch';
   type Interruption = 'nothing' | 'a close' | 'a close and an open again' | 'a deletion' | 'a dropped connection' | 'the session end';

   /** Something that happened on the server between two calls, before the call at `at`. */
   interface Mark {
      readonly at: number;
      /**
       * An open took effect, as a store registers it only once it read the
       * file, a deletion ended what it held, or the connection dropped, which
       * ends what the server holds and does for the session until it registers
       * again.
       */
      readonly kind: 'opened' | 'deleted' | 'dropped';
   }

   /** Whether the server holds the document open and watched for the session once `calls` and `marks` reached it. */
   function serverHolds(calls: readonly ServerCall[], marks: readonly Mark[]): boolean {
      let held = false;
      let watched = false;
      let dropped = false;
      const apply = (index: number): void =>
         marks
            .filter(mark => mark.at === index)
            .forEach(mark => {
               dropped ||= mark.kind === 'dropped';
               held = mark.kind === 'opened' && !dropped;
               watched &&= held;
            });
      calls.forEach((call, index) => {
         apply(index);
         dropped &&= call.method !== 'createSession';
         if (dropped) {
            return;
         }
         if (call.method === 'create') {
            held = true;
         } else if (call.method === 'watch') {
            watched = held;
         } else if (call.method === 'close' || call.method === 'closeSession') {
            held = watched = false;
         }
      });
      apply(calls.length);
      return held && watched;
   }

   const HOLDS: readonly (readonly [Request, Hold])[] = [
      ['open', 'open'],
      ['open', 'answer'],
      ['open', 'second watch'],
      ['create', 'answer'],
      ['create', 'second watch']
   ];
   const INTERRUPTIONS: readonly Interruption[] = [
      'nothing',
      'a close',
      'a close and an open again',
      'a deletion',
      'a dropped connection',
      'the session end'
   ];
   const CASES = HOLDS.flatMap(([request, hold]) =>
      INTERRUPTIONS.flatMap(interruption =>
         (hold === 'open' ? [false, true] : [false]).map(
            fails => [request === 'open' ? 'an open' : 'a create', hold, interruption, fails ? 'fails' : 'answers', request, fails] as const
         )
      )
   );

   it.each(CASES)(
      'a %s held at its %s, interrupted by %s, whose server then %s, leaves the session and the server agreeing',
      async (_request, hold, interruption, _outcome, request, fails) => {
         const held = gate();
         const behaviour: ServerBehaviour =
            hold === 'open'
               ? { openGate: held.promise }
               : hold === 'answer'
                 ? { answerGate: held.promise }
                 : { ignoresWatch: true, watchGate: held.promise };
         const wire = harness(behaviour, 10_000);
         const marks: Mark[] = [];
         behaviour.onOpened = () => marks.push({ at: wire.calls.length, kind: 'opened' });
         try {
            const panel = wire.connection.createSession('panel', 'panel');
            const first = request === 'open' ? panel.openDocument({ uri: URI_A }) : panel.createDocument({ uri: URI_A, text: '' });
            // Handled at once, as a dropped connection rejects it before it is awaited.
            const settled = first.then(
               () => true,
               () => false
            );
            await waitFor(() => of(wire.calls, hold === 'open' ? 'open' : 'watch').length === 1);
            const later = (async (): Promise<unknown> => {
               if (interruption === 'a close' || interruption === 'a close and an open again') {
                  await panel.closeDocument({ uri: URI_A });
                  return interruption === 'a close' ? undefined : panel.openDocument({ uri: URI_A });
               }
               if (interruption === 'a deletion') {
                  marks.push({ at: wire.calls.length, kind: 'deleted' });
                  return wire.notifyDeleted(URI_A);
               }
               if (interruption === 'a dropped connection') {
                  marks.push({ at: wire.calls.length, kind: 'dropped' });
                  return wire.dropTransport();
               }
               return interruption === 'the session end' ? panel.dispose() : undefined;
            })();
            await tick(2);
            if (fails) {
               behaviour.failOpens = new Set([URI_A]);
            }
            held.release();
            await Promise.allSettled([settled, later]);
            if (!panel.isDisposed) {
               await panel.connected().catch(() => undefined);
            }
            await tick(5);
            // An ended session closes on the server once its calls in flight settle.
            if (interruption === 'the session end') {
               await waitFor(() => of(wire.calls, 'closeSession').length === 1);
            }

            const sessionHolds = !panel.isDisposed && serverUrisOf(panel).has(URI_A);
            expect({ sessionHolds, serverHolds: serverHolds(wire.calls, marks) }).toEqual({ sessionHolds, serverHolds: sessionHolds });
            const intended =
               interruption === 'a close' || interruption === 'the session end'
                  ? false
                  : !fails && (interruption === 'nothing' || interruption === 'a close and an open again')
                    ? true
                    : undefined;
            if (intended !== undefined) {
               expect(sessionHolds).toBe(intended);
            }
         } finally {
            held.release();
            wire.dispose();
         }
      }
   );
});
