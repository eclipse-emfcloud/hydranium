/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { type Tracer } from '@hydranium/protocol';
import { type FileSystemNode, URI, UriUtils } from '@hydranium/langium';
import { NodeFileSystemProvider } from '@hydranium/langium/node';
import { randomUUID } from 'node:crypto';
import { readlinkSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type WritableFileSystemProvider } from '../langium/workspace/file-system-provider.js';
import { isFileNotFound } from '../langium/workspace/file-not-found.js';
import { type SelfSaveRegistry } from '../langium/workspace/self-save-registry.js';
import { documentRealpath } from './document-realpath.js';
import { RENAME_GAP_BUDGET_MS, renameOverOpenReaders } from './rename-over-open-readers.js';
import { type LogNameOptions } from '../langium/diagnostics/logger.js';
import { serverSharedFactory, type ServerSharedServicesMinimal } from '../langium/shared-services.js';
import {
   FILE_ACCESS_DENIED,
   NO_SUCH_FILE,
   NO_SUCH_PATH,
   UNSUPPORTED_DELETE,
   UNSUPPORTED_WRITE
} from '../langium/workspace/in-memory-file-system-provider.js';

/** Host-owned additions to the workspace roots the Node filesystem may access. */
export interface NodeFileSystemOptions extends LogNameOptions {
   /** Extra directory roots, including libraries loaded before workspace initialization. Never populate these from document requests. */
   readonly additionalRoots?: readonly URI[];
}

/**
 * Node-based default {@link WritableFileSystemProvider}. Extends Langium's
 * {@link NodeFileSystemProvider} with an async {@link writeFile} that
 * creates parent directories on demand, replaces the target whole unless
 * that would break a hard link, and registers the resulting mtime with the
 * {@link SelfSaveRegistry} bound at `services.workspace.SelfSaveRegistry` — so
 * consumers can suppress the `didChangeWatchedFiles` echo for their own writes.
 *
 * Disk operations are confined to workspace roots and explicit additional roots
 * (see {@link isAccessible}). {@link realpath} and {@link resolveLinks} answer
 * for any path, since identity grants no permission to read or write.
 *
 * Its read surface refuses to derive a disk path from a URI that names no disk
 * location — see {@link servesFromDisk}, which is the one place that judgement
 * is made. Every method that derives an OS path is held to it, writes most of
 * all: a read that skipped it would only mis-report, while a write would CREATE
 * a file at a path the URI never named. Behind the framework's
 * `FileSystemProviderRegistry`, a `virtual:` URI goes to the framework's own
 * provider for that scheme, not here.
 *
 * Server-only (`@hydranium/core/node`): pulls `node:fs`. The portable `.`
 * entry falls back to `DefaultEmptyFileSystemProvider`, so a Node host passes
 * this one through `context.fileSystemProvider` (see {@link NodeFileSystem})
 * to get real disk I/O.
 */
export class DefaultFileSystemProvider extends NodeFileSystemProvider implements WritableFileSystemProvider {
   readonly selfSaveRegistry: SelfSaveRegistry;
   protected readonly tracer: Tracer;
   /** The last {@link resolvedRoots} answer and the lists it was resolved from. */
   protected roots?: { folders: unknown; additional: unknown; paths: readonly string[] };

   constructor(
      protected readonly services: ServerSharedServicesMinimal,
      protected readonly options: NodeFileSystemOptions = {}
   ) {
      super();
      this.selfSaveRegistry = services.workspace.SelfSaveRegistry;
      this.tracer = services.Tracer.for(options.logName ?? this.constructor.name).trace('instantiated');
   }

   /**
    * Whether `uri` names something this provider can reach on disk.
    *
    * Only a `file:` URI does. `URI.fsPath` yields a path for ANY scheme — for a
    * hierarchical one it is the path component, which for a schemed URI with no
    * authority comes out RELATIVE — so delegating an unrecognised scheme to Node
    * does not fail, it probes `<cwd>/<path>` and answers about whatever
    * unrelated file happens to sit there. A server whose working directory is
    * the workspace root makes that collision ordinary rather than exotic.
    *
    * Note the deliberate disagreement with {@link realpath}, which treats a
    * non-`file:` URI as PRESENT. The two degrade in opposite directions because
    * they answer different questions: identity has to hand back a usable URI, so
    * its safe answer is the one it was given, while occupancy and content must
    * not be invented from an unrelated path, so their safe answer is "nothing
    * here". A subclass adding a second on-disk scheme widens this and nothing
    * else.
    */
   protected servesFromDisk(uri: URI): boolean {
      return uri.scheme === 'file';
   }

   /**
    * Whether the resolved `uri` lies under a permitted root: a workspace folder
    * or one of the host's `additionalRoots`. A lexical prefix check would admit
    * sibling names and links leading out of a root, so the target is resolved
    * first, through the nearest existing parent for a file not yet created.
    * `'entry'` resolves only the parent, for an unlink or a replace, which
    * changes the directory entry even where a final link points inside a root.
    *
    * Resolution is the native one, as the kernel follows a path, except that
    * the text of a link to nothing is joined lexically. The JS
    * `realpath` behind {@link realpath} folds a `dir-link/..` inside a link's
    * text lexically, which can name a different file than the one opened. The
    * host must protect the roots from concurrent symlink replacement, which no
    * path check can.
    */
   protected async isAccessible(uri: URI, location: AccessLocation = 'target'): Promise<boolean> {
      if (hasParentSegment(uri)) {
         return false;
      }
      const path = location === 'entry' ? dirname(uri.fsPath) : uri.fsPath;
      const resolved = await followLinksAsync(path);
      return this.isUnderRoot(location === 'entry' ? join(resolved, basename(uri.fsPath)) : resolved);
   }

   /** The blocking {@link isAccessible}, for the synchronous read surface. */
   protected isAccessibleSync(uri: URI, location: AccessLocation = 'target'): boolean {
      if (hasParentSegment(uri)) {
         return false;
      }
      const resolve = (path: string): string => followLinks(path, realpathSync.native);
      return this.isUnderRoot(location === 'entry' ? join(resolve(dirname(uri.fsPath)), basename(uri.fsPath)) : resolve(uri.fsPath));
   }

   /** Rejects with `EACCES` unless {@link isAccessible}. */
   protected async assertAccess(uri: URI, location?: AccessLocation): Promise<void> {
      if (!(await this.isAccessible(uri, location))) {
         throw this.accessDenied(uri);
      }
   }

   /** Throws `EACCES` unless {@link isAccessibleSync}. */
   protected assertAccessSync(uri: URI, location?: AccessLocation): void {
      if (!this.isAccessibleSync(uri, location)) {
         throw this.accessDenied(uri);
      }
   }

   protected isUnderRoot(resolved: string): boolean {
      return this.resolvedRoots().some(root => {
         const path = relative(root, resolved);
         return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
      });
   }

   /**
    * The permitted roots with their links followed. Read on use, since the
    * provider exists before the workspace is initialized, and resolved again
    * only when the folder list or the host's root list is replaced.
    */
   protected resolvedRoots(): readonly string[] {
      const folders = this.services.workspace.WorkspaceManager?.workspaceFolders;
      const additional = this.options.additionalRoots;
      if (!this.roots || this.roots.folders !== folders || this.roots.additional !== additional) {
         const paths = [...(folders ?? []).map(folder => URI.parse(folder.uri)), ...(additional ?? [])]
            .filter(root => root.scheme === 'file')
            .map(root => followLinks(root.fsPath, realpathSync.native));
         this.roots = { folders, additional, paths };
      }
      return this.roots.paths;
   }

   // Each read answers from disk for a path this provider can reach, and
   // otherwise with the filesystem's own "nothing here" — never a probe
   // against a path derived from a URI that names no disk location.
   // A path outside the permitted roots is refused with `EACCES`.
   override async readFile(uri: URI): Promise<string> {
      if (!this.servesFromDisk(uri)) {
         throw this.noSuchFile(uri);
      }
      await this.assertAccess(uri);
      return super.readFile(uri);
   }

   override readFileSync(uri: URI): string {
      if (!this.servesFromDisk(uri)) {
         throw this.noSuchFile(uri);
      }
      this.assertAccessSync(uri);
      return super.readFileSync(uri);
   }

   override async readBinary(uri: URI): Promise<Uint8Array> {
      if (!this.servesFromDisk(uri)) {
         throw this.noSuchFile(uri);
      }
      await this.assertAccess(uri);
      return super.readBinary(uri);
   }

   override readBinarySync(uri: URI): Uint8Array {
      if (!this.servesFromDisk(uri)) {
         throw this.noSuchFile(uri);
      }
      this.assertAccessSync(uri);
      return super.readBinarySync(uri);
   }

   override async stat(uri: URI): Promise<FileSystemNode> {
      if (!this.servesFromDisk(uri)) {
         throw this.noSuchPath(uri);
      }
      await this.assertAccess(uri);
      return super.stat(uri);
   }

   override statSync(uri: URI): FileSystemNode {
      if (!this.servesFromDisk(uri)) {
         throw this.noSuchPath(uri);
      }
      this.assertAccessSync(uri);
      return super.statSync(uri);
   }

   // Delegating to `existsSync` would be shorter and would put a blocking stat
   // on the async path. A path outside the roots answers `false`, the same as
   // a missing one, so the answer reveals nothing about it.
   override async exists(uri: URI): Promise<boolean> {
      return this.servesFromDisk(uri) && (await this.isAccessible(uri)) && super.exists(uri);
   }

   override existsSync(uri: URI): boolean {
      return this.servesFromDisk(uri) && this.isAccessibleSync(uri) && super.existsSync(uri);
   }

   /**
    * On Windows a miss is polled for up to {@link RENAME_GAP_BUDGET_MS}, since a
    * replacing rename there can hide the name from a reader for a while; it
    * answers `true` as soon as the file is back. Elsewhere a miss is final.
    */
   async existsSettled(uri: URI): Promise<boolean> {
      if (await this.exists(uri)) {
         return true;
      }
      if (process.platform !== 'win32' || !this.servesFromDisk(uri) || !(await this.isAccessible(uri))) {
         return false;
      }
      // A stopwatch, not two `now()` readings: a wall-clock jump would end the
      // wait early, removing a file that is only being replaced.
      const waited = this.services.Clock.stopwatch();
      while (waited.elapsedMs < RENAME_GAP_BUDGET_MS) {
         // Not `clock.setTimer`: it unrefs its timer, so a process with only
         // this check pending could exit mid-wait.
         await new Promise(resolve => setTimeout(resolve, 10));
         if (await this.exists(uri)) {
            return true;
         }
      }
      return false;
   }

   // A URI this provider cannot reach on disk, or may not, has no children
   // rather than an error: a workspace walk enumerates folders it was handed,
   // and failing one aborts the walk where an empty listing contributes nothing.
   override async readDirectory(uri: URI): Promise<FileSystemNode[]> {
      return this.servesFromDisk(uri) && (await this.isAccessible(uri)) ? super.readDirectory(uri) : [];
   }

   override readDirectorySync(uri: URI): FileSystemNode[] {
      return this.servesFromDisk(uri) && this.isAccessibleSync(uri) ? super.readDirectorySync(uri) : [];
   }

   /**
    * Write `content` to `uri` via a staging file and a `rename` — or, onto a
    * destination carrying more than one hard link, in place — then register the
    * resulting mtime with the {@link SelfSaveRegistry}.
    *
    * The rename is what makes the replacement indivisible: a concurrent reader
    * observes either the previous complete file or the new one. An in-place
    * overwrite cannot offer that, because the target is truncated before the
    * first byte lands, so a reader in that window gets a short or empty file —
    * and a model file that fails to parse is worse than one holding a previous
    * good revision. On Windows the replacing rename also leaves the name
    * unresolvable for a moment, so a reader there can find the file missing
    * (`ENOENT`) or refused (`EPERM`), never torn, and must not take either for
    * a deletion; {@link existsSettled} waits that moment out. It does NOT
    * serialise writers: two writers still race, and the loser's content is
    * replaced wholesale rather than interleaved.
    *
    * The destination is the RESOLVED path, resolved natively as
    * {@link isAccessible} resolves it: a `rename` onto a symlink replaces the
    * link itself with a regular file and leaves the file it pointed at holding
    * the previous revision, where an in-place write would have followed the
    * link. A URI that resolves to nothing is the create case and stages beside
    * its own path — which includes a DANGLING link, matching {@link realpath},
    * whose `undefined` there is the same "absent" answer the document-identity
    * policy acts on.
    *
    * Three constraints on the staging file. It is a sibling of the RESOLVED
    * DESTINATION and not of `uri` — `rename` is only indivisible within one
    * filesystem, and a link can point across one. Its name carries the pid and
    * a random component, so two writers cannot select the same path and destroy
    * each other's staging copy. And it ends in a suffix no grammar claims, so a
    * workspace scan crossing the window cannot mistake it for a document.
    *
    * Replacing a file carries its permission bits over, and the staging file is
    * created no wider than them so the pending content is never briefly more
    * readable than what it replaces. Ownership, extended attributes and ACLs are
    * NOT carried over, so a target relying on any of them must not be written
    * through here: an owner cannot be restored by a process that does not own
    * it, and Node exposes no API to read the other two, so copying them would
    * mean shelling out.
    *
    * A destination with more than one hard link is written IN PLACE instead,
    * keeping the inode. Renaming over such a path gives it a NEW inode, so
    * every other name silently keeps the previous revision — the same stale-read
    * outcome the staging file exists to prevent, and it happens on every write
    * rather than only under contention. Keeping the inode preserves all its
    * names, plus the mode, owner, extended attributes and ACLs that hang off it,
    * for free; what it gives up is indivisibility, so that one write CAN be read
    * torn by a concurrent reader. Breaking a link is certain where tearing is
    * only possible, which is what settles the trade.
    */
   async writeFile(uri: URI, content: string): Promise<void> {
      // BEFORE the `mkdir`, and before any other OS path is derived. The read
      // surface degrades to "nothing here" for a URI naming no disk location;
      // a write has no such harmless degradation — `fsPath` would hand it a
      // real path regardless of scheme, so an unguarded write does not fail,
      // it CREATES a file (and the directories above it) somewhere unrelated.
      // Rejecting is the only safe answer: a caller holding a `memory:` or
      // `untitled:` document has nowhere for it to go, and inventing a
      // destination from the path component is never what it meant.
      if (!this.servesFromDisk(uri)) {
         throw this.unsupportedWrite(uri);
      }
      // The write lands on the resolved target and replaces the entry, so both
      // must lie under a root.
      await this.assertAccess(uri);
      await this.assertAccess(uri, 'entry');
      await fsp.mkdir(UriUtils.dirname(uri).fsPath, { recursive: true });
      const destination = await fsp.realpath(uri.fsPath).catch(() => uri.fsPath);
      const replaced = await replacedFile(destination);
      if (replaced !== undefined && replaced.links > 1) {
         // Keeping the inode is the only way this write reaches the other names.
         await fsp.writeFile(destination, content);
      } else {
         const staging = `${destination}.${process.pid}.${randomUUID()}.tmp`;
         try {
            const mode = replaced?.mode;
            await fsp.writeFile(staging, content, { mode });
            if (mode !== undefined) {
               // `open` masks its mode argument with the umask, so the create
               // above can only under-permit; an explicit chmod is what makes
               // the carried mode exact.
               await fsp.chmod(staging, mode);
            }
            await renameOverOpenReaders(staging, destination);
         } catch (err: unknown) {
            // A failed write must not leave the staging file behind for the next
            // workspace scan or a later `--force` cleanup to trip over.
            await fsp.rm(staging, { force: true });
            throw err;
         }
      }
      const mtimeMs = await this.mtimeMs(uri);
      if (mtimeMs !== undefined) {
         this.selfSaveRegistry.register(uri.fsPath, mtimeMs);
      }
   }

   /**
    * Unlink `uri`, which removes a symlink rather than the file it points at
    * and leaves a parent directory it empties in place. A file already gone is
    * no error; a directory is refused, as `unlink` refuses it.
    */
   async deleteFile(uri: URI): Promise<void> {
      // Before the path is derived, for the reason `writeFile` gives: `fsPath`
      // would name an unrelated file for a URI naming no disk location.
      if (!this.servesFromDisk(uri)) {
         throw new Error(this.services.MessageRenderer.renderMessage(UNSUPPORTED_DELETE, { uri: uri.toString() }));
      }
      await this.assertAccess(uri, 'entry');
      try {
         await fsp.unlink(uri.fsPath);
      } catch (error: unknown) {
         if (!isFileNotFound(error, uri)) {
            throw error;
         }
      }
   }

   async mtimeMs(uri: URI): Promise<number | undefined> {
      // Same rule as the read surface, and "unknown" is already the answer the
      // caller handles — so a URI naming no disk location reports no mtime
      // rather than the modification time of whatever occupies its `fsPath`.
      // A stamp borrowed from an unrelated file is worse than none: the
      // self-save registry keys on it to suppress a watcher echo, so a
      // coincidental match would drop a real external change. A path outside
      // the roots is "unknown" too.
      if (!this.servesFromDisk(uri) || !(await this.isAccessible(uri))) {
         return undefined;
      }
      try {
         const stat = await fsp.stat(uri.fsPath);
         return stat.mtimeMs;
      } catch {
         // Missing file / stat failure — caller treats as "unknown".
         return undefined;
      }
   }

   /**
    * Real on-disk identity of `uri` via {@link documentRealpath} — symlinks
    * collapsed, `..`/`.` walked, and case-folded on a case-insensitive
    * filesystem except on Windows, where the drive is kept as spelled. A
    * non-`file:` URI cannot be statted, so it passes through unchanged (treated
    * as present). A resolution failure (missing / unreadable) returns
    * `undefined` — the filesystem's "absent" signal the document-identity policy
    * depends on.
    *
    * Uncached on purpose: outside Windows it is a single `realpath(3)`, unlike
    * the JavaScript `fs.realpathSync`, which makes an `lstat` per path segment,
    * and the kernel caches the dentry/inode lookups it walks, so repeated
    * resolution of a live path is cheap. A userspace cache would add a staleness
    * hazard (a re-pointed symlink resolving to its old target with no
    * invalidation); #658 has the measurements behind leaving it out.
    */
   realpath(uri: URI): URI | undefined {
      if (uri.scheme !== 'file') {
         return uri;
      }
      try {
         return URI.file(realpathOfDocument(uri.fsPath));
      } catch {
         return undefined;
      }
   }

   /**
    * The path `uri` names with every link followed, a link to nothing
    * included, so a file reached through a link keys the same before it
    * exists and once it does. What is missing is joined as spelled under the
    * real path of what exists. A non-`file:` URI passes through unchanged.
    */
   resolveLinks(uri: URI): URI {
      return uri.scheme === 'file' ? URI.file(followLinks(uri.fsPath)) : uri;
   }

   /** The "no content here" rejection, for a URI naming no readable file. */
   protected noSuchFile(uri: URI): Error {
      return new Error(this.services.MessageRenderer.renderMessage(NO_SUCH_FILE, { uri: uri.toString() }));
   }

   /** The "nothing occupies this" rejection, for a URI naming no filesystem node. */
   protected noSuchPath(uri: URI): Error {
      return new Error(this.services.MessageRenderer.renderMessage(NO_SUCH_PATH, { uri: uri.toString() }));
   }

   /** The `EACCES` rejection, for a path outside the permitted roots. */
   protected accessDenied(uri: URI): Error {
      return Object.assign(new Error(this.services.MessageRenderer.renderMessage(FILE_ACCESS_DENIED, { uri: uri.toString() })), {
         code: 'EACCES'
      });
   }

   /** The "nowhere to put this" rejection, for a write to a URI with no disk backing. */
   protected unsupportedWrite(uri: URI): Error {
      return new Error(this.services.MessageRenderer.renderMessage(UNSUPPORTED_WRITE, { uri: uri.toString() }));
   }
}

/** Which path {@link DefaultFileSystemProvider.isAccessible} resolves: the file, or the directory entry naming it. */
export type AccessLocation = 'target' | 'entry';

// Node normalizes `link/..` lexically while the kernel follows the link, so a
// path with a parent segment is refused before it is resolved or used.
function hasParentSegment(uri: URI): boolean {
   return uri.fsPath.split(sep).includes('..');
}

const realpathOfDocument = documentRealpath();

/** `path` with its links followed; see `DefaultFileSystemProvider.resolveLinks`. */
function followLinks(path: string, real: (path: string) => string = realpathOfDocument, hops = 0): string {
   try {
      return real(path);
   } catch {
      // Absent somewhere along the way.
   }
   // A link to nothing is followed to what it names; a chain is bounded as
   // the kernel bounds one.
   if (hops < 40) {
      let target: string | undefined;
      try {
         target = readlinkSync(path);
      } catch {
         // Not a link, or not there.
      }
      if (target !== undefined) {
         return followLinks(resolve(dirname(path), target), real, hops + 1);
      }
   }
   const parent = dirname(path);
   return parent === path ? path : join(followLinks(parent, real, hops), basename(path));
}

/** {@link followLinks} with the native resolution, off the event loop. */
async function followLinksAsync(path: string, hops = 0): Promise<string> {
   try {
      return await fsp.realpath(path);
   } catch {
      // Absent somewhere along the way.
   }
   if (hops < 40) {
      const target = await fsp.readlink(path).catch(() => undefined);
      if (target !== undefined) {
         return followLinksAsync(resolve(dirname(path), target), hops + 1);
      }
   }
   const parent = dirname(path);
   return parent === path ? path : join(await followLinksAsync(parent, hops), basename(path));
}

/**
 * What a write has to know about the regular file at `path` before replacing
 * it: the permission bits to carry over, and how many names share its inode.
 * Both come off one stat, so neither costs a syscall the other does not.
 */
interface ReplacedFile {
   /** Permission bits, masked to the mode a `chmod` takes. */
   readonly mode: number;
   /** `nlink` — above 1, a rename would strand every other name. */
   readonly links: number;
}

/**
 * Facts about the regular file `path` replaces, or `undefined` when there is
 * nothing to replace — the path is absent (a create, which takes the process
 * default mode and has no other name), or is not a regular file (a directory,
 * where the write is about to fail anyway).
 */
async function replacedFile(path: string): Promise<ReplacedFile | undefined> {
   try {
      const stat = await fsp.stat(path);
      return stat.isFile() ? { mode: stat.mode & 0o777, links: stat.nlink } : undefined;
   } catch {
      return undefined;
   }
}

/**
 * Module fragment that binds the writable Node {@link DefaultFileSystemProvider},
 * spread into the services context on a Node host.
 *
 * The framework counterpart to Langium's `NodeFileSystem` (`langium/node`): same
 * role, but supplies the *writable* provider (`writeFile` + `mtimeMs`) the
 * framework slot requires. Langium's fragment cannot stand in for it — its
 * provider carries no `writeFile`, so the slot silently falls back to
 * `DefaultEmptyFileSystemProvider` and the host gets no-op writes and a
 * throwing `readFile` instead of disk access.
 */
export const NodeFileSystem = nodeFileSystem();

/**
 * {@link NodeFileSystem} with options, such as the `additionalRoots` a host
 * grants for libraries it loads outside the workspace folders.
 */
export function nodeFileSystem(options: NodeFileSystemOptions = {}): {
   fileSystemProvider: (services: unknown) => DefaultFileSystemProvider;
} {
   return { fileSystemProvider: serverSharedFactory(services => new DefaultFileSystemProvider(services, options)) };
}
