/********************************************************************************
 * Copyright (c) 2026 CrossBreeze, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
   chmodSync,
   existsSync,
   linkSync,
   lstatSync,
   mkdirSync,
   mkdtempSync,
   readFileSync,
   readdirSync,
   realpathSync,
   rmSync,
   statSync,
   symlinkSync,
   writeFileSync
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { URI, UriUtils } from '@hydranium/langium';
import { makeFakeClock } from '@hydranium/protocol/testing';
import { DefaultFileSystemProvider } from '../../src/node/node-file-system-provider.js';
import { RENAME_GAP_BUDGET_MS } from '../../src/node/rename-over-open-readers.js';
import { makeNoopSharedServices } from '../../src/testing/index.js';
import { makeStubSelfSaveRegistry } from '../../src/testing/stub-self-save-registry.js';

/**
 * The `realpath` primitive — the behaviour {@link RealpathDocumentUriPolicy}
 * delegates onto the filesystem seam. Contract:
 * - resolve a `file:` URI to its real on-disk path (symlinks collapsed);
 * - return `undefined` when the filesystem knows the path is absent;
 * - pass a non-`file:` URI through unchanged (cannot be statted → treat as present).
 */
describe('DefaultFileSystemProvider.realpath', () => {
   // A symlinked *directory* makes the resolved (real) path differ from the
   // syntactic path on every platform, so the assertions distinguish a genuine
   // realpath resolution from a passthrough.
   let root: string;
   let realDir: string;
   let linkDir: string;
   let symlinkSupported = true;
   let provider: DefaultFileSystemProvider;

   const services = makeNoopSharedServices({
      workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() }
   });

   /** URI of `name` addressed through the symlinked directory. */
   const viaLink = (name: string): URI => URI.file(join(linkDir, name));
   /** The real (resolved) URI of `name`. */
   const real = (name: string): URI => URI.file(join(realDir, name));

   beforeAll(() => {
      provider = new DefaultFileSystemProvider(services, { additionalRoots: [URI.file(tmpdir())] });
      // Resolved at creation: the temp root can itself be a symlink — on macOS
      // `tmpdir()` answers `/tmp`, which links to `/private/tmp` — and
      // `realpath` collapses the whole path, so an expectation built from the
      // unresolved root differs by a prefix that is not the link under test.
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hydranium-realpath-')));
      realDir = join(root, 'real');
      linkDir = join(root, 'link');
      mkdirSync(realDir);
      writeFileSync(join(realDir, 'present.fake'), 'content');
      try {
         symlinkSync(realDir, linkDir, 'dir');
      } catch {
         // Windows without the symlink privilege — skip symlink-dependent cases.
         symlinkSupported = false;
      }
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   it('resolves a symlinked path to its real on-disk path', context => {
      // `context.skip()`, not an early `return`: a return reports GREEN having
      // asserted nothing, which is indistinguishable from a real pass. The
      // predicate is only known after `beforeAll` has tried the symlink, so
      // `it.skipIf` — evaluated at collection — cannot see it.
      context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
      const resolved = provider.realpath(viaLink('present.fake'));
      expect(resolved && UriUtils.normalize(resolved)).toBe(UriUtils.normalize(real('present.fake')));
   });

   it('returns undefined when the filesystem knows the path is absent', () => {
      expect(provider.realpath(URI.file(join(realDir, 'absent.fake')))).toBeUndefined();
   });

   it('answers the on-disk spelling of a path given in another case, where the filesystem ignores case', context => {
      // The default filesystem of the macOS leg. The JavaScript
      // `fs.realpathSync` keeps the case it was given, so two spellings of
      // one file would key two documents; Windows uses it anyway, to keep
      // mapped and `subst` drives (see `documentRealpath`).
      writeFileSync(join(realDir, 'Mixed.fake'), 'content');
      context.skip(process.platform === 'win32', 'Windows keeps the spelling it is given');
      context.skip(!existsSync(join(realDir, 'mixed.fake')), 'case-sensitive filesystem');
      const resolved = provider.realpath(URI.file(join(realDir, 'mixed.fake')));
      expect(resolved && UriUtils.basename(resolved)).toBe('Mixed.fake');
   });

   describe('resolveLinks', () => {
      const normalized = (uri: URI): string => UriUtils.normalize(uri);

      it('follows a link to nothing to the path it names', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         symlinkSync(join(realDir, 'gone.fake'), join(root, 'dangling.fake'), 'file');
         expect(normalized(provider.resolveLinks(URI.file(join(root, 'dangling.fake'))))).toBe(normalized(real('gone.fake')));
      });

      it('follows a chain of links ending in nothing', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         symlinkSync(join(realDir, 'gone.fake'), join(root, 'dangling-end.fake'), 'file');
         symlinkSync(join(root, 'dangling-end.fake'), join(root, 'chain.fake'), 'file');
         expect(normalized(provider.resolveLinks(URI.file(join(root, 'chain.fake'))))).toBe(normalized(real('gone.fake')));
      });

      it('follows a link whose target is spelled relative to it', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         symlinkSync(join('real', 'gone.fake'), join(root, 'relative.fake'), 'file');
         expect(normalized(provider.resolveLinks(URI.file(join(root, 'relative.fake'))))).toBe(normalized(real('gone.fake')));
      });

      it('gives up on a loop of links and names one of them under its real directory', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         symlinkSync(join(root, 'loop-b.fake'), join(root, 'loop-a.fake'), 'file');
         symlinkSync(join(root, 'loop-a.fake'), join(root, 'loop-b.fake'), 'file');
         const answered = normalized(provider.resolveLinks(URI.file(join(root, 'loop-a.fake'))));
         expect([normalized(URI.file(join(root, 'loop-a.fake'))), normalized(URI.file(join(root, 'loop-b.fake')))]).toContain(answered);
      });

      it('names a missing file under its real directory', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         expect(normalized(provider.resolveLinks(viaLink('absent.fake')))).toBe(normalized(real('absent.fake')));
      });

      it('names a path through a directory link to nothing as spelled beyond it', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         symlinkSync(join(realDir, 'gone-dir'), join(root, 'dangling-dir'), 'dir');
         expect(normalized(provider.resolveLinks(URI.file(join(root, 'dangling-dir', 'x.fake'))))).toBe(
            normalized(URI.file(join(realDir, 'gone-dir', 'x.fake')))
         );
      });

      it('answers a present path as realpath does', context => {
         context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
         expect(normalized(provider.resolveLinks(viaLink('present.fake')))).toBe(normalized(real('present.fake')));
      });

      it('passes a non-file URI through unchanged', () => {
         const builtin = URI.parse('builtin:///Element.fake');
         expect(provider.resolveLinks(builtin)).toBe(builtin);
      });
   });

   it('passes a non-file URI through unchanged (cannot stat → treated as present, never undefined)', () => {
      const builtin = URI.parse('builtin:///Element.fake');
      expect(provider.realpath(builtin)).toBe(builtin);
   });
});

/**
 * The `mtimeMs` primitive and its one consumer. Contract:
 * - report the file's on-disk mtime for a `file:` URI;
 * - return `undefined` when the path cannot be statted, so callers treat the
 *   mtime as unknown rather than failing;
 * - `writeFile` records the POST-write mtime with the self-save registry, which
 *   is what lets the watcher recognise its own echo later.
 *
 * Real filesystem on purpose: this provider IS the seam onto `fsp.stat`, so
 * stubbing it would leave nothing under test. Consumers that merely read the
 * mtime (e.g. `HydraniumDocumentUpdateHandler`) inject a constant instead.
 */
describe('DefaultFileSystemProvider.mtimeMs', () => {
   let root: string;
   let provider: DefaultFileSystemProvider;
   let selfSaveRegistry: ReturnType<typeof makeStubSelfSaveRegistry>;

   beforeAll(() => {
      selfSaveRegistry = makeStubSelfSaveRegistry();
      provider = new DefaultFileSystemProvider(makeNoopSharedServices({ workspace: { SelfSaveRegistry: selfSaveRegistry } }), {
         additionalRoots: [URI.file(tmpdir())]
      });
      root = mkdtempSync(join(tmpdir(), 'hydranium-mtime-'));
      writeFileSync(join(root, 'present.fake'), 'content');
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   it('reports the on-disk mtime of an existing file', async () => {
      const file = join(root, 'present.fake');
      // `statSync` is the oracle, not a tautology: the provider still has to
      // derive `fsPath` from the URI and pick `mtimeMs` off the stat result.
      expect(await provider.mtimeMs(URI.file(file))).toBe(statSync(file).mtimeMs);
   });

   it('returns undefined when the file is absent', async () => {
      expect(await provider.mtimeMs(URI.file(join(root, 'absent.fake')))).toBeUndefined();
   });

   it('returns undefined for a URI that cannot be statted', async () => {
      expect(await provider.mtimeMs(URI.parse('builtin:///Element.fake'))).toBeUndefined();
   });

   it('writeFile registers the post-write mtime with the self-save registry', async () => {
      const file = join(root, 'nested', 'written.fake');
      await provider.writeFile(URI.file(file), 'written content');
      // Parent directory is created on demand, and the content landed.
      expect(statSync(file).isFile()).toBe(true);
      expect(selfSaveRegistry.registerCalls).toEqual([{ fsPath: URI.file(file).fsPath, mtimeMs: statSync(file).mtimeMs }]);
   });
});

/**
 * The Windows wait has no Windows in it: the platform is stubbed and `exists`
 * scripted, so these run and discriminate on every platform, and the budget
 * runs on a fake clock's stopwatch, which each answer advances.
 */
describe('DefaultFileSystemProvider.existsSettled', () => {
   const FILE = URI.file('/hydranium-test/settled.a');

   /**
    * A provider whose `exists` gives `answers` in turn, each taking `stepMs` of
    * the clock and first running `onCall` with its index.
    */
   const makeScripted = (answers: boolean[], stepMs = 0, onCall?: (call: number) => void) => {
      const clock = makeFakeClock();
      let calls = 0;
      class ScriptedFileSystemProvider extends DefaultFileSystemProvider {
         override async exists(): Promise<boolean> {
            onCall?.(calls);
            clock.advance(stepMs);
            return answers[Math.min(calls++, answers.length - 1)];
         }
      }
      const provider = new ScriptedFileSystemProvider(
         makeNoopSharedServices({ Clock: clock, workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } }),
         { additionalRoots: [URI.file('/hydranium-test')] }
      );
      return { provider, clock, calls: () => calls };
   };

   const onPlatform = async (platform: NodeJS.Platform, run: () => Promise<void>): Promise<void> => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
         await run();
      } finally {
         if (original) {
            Object.defineProperty(process, 'platform', original);
         }
      }
   };

   it('answers true at once for a file that is there', async () => {
      const { provider, calls } = makeScripted([true]);
      await onPlatform('win32', async () => expect(await provider.existsSettled(FILE)).toBe(true));
      expect(calls()).toBe(1);
   });

   it('takes a miss as final off Windows', async () => {
      const { provider, calls } = makeScripted([false, true]);
      await onPlatform('linux', async () => expect(await provider.existsSettled(FILE)).toBe(false));
      expect(calls()).toBe(1);
   });

   it('answers true on Windows as soon as a missed file is back', async () => {
      const { provider, calls } = makeScripted([false, false, true]);
      await onPlatform('win32', async () => expect(await provider.existsSettled(FILE)).toBe(true));
      expect(calls()).toBe(3);
   });

   it('answers false on Windows once a miss outlasts the budget, rather than waiting on', async () => {
      // Each answer takes a quarter of the budget: the stopwatch starts after
      // the first miss, and the four polls after it spend the budget.
      const { provider, calls } = makeScripted([false], RENAME_GAP_BUDGET_MS / 4);
      await onPlatform('win32', async () => expect(await provider.existsSettled(FILE)).toBe(false));
      // Exactly five is the whole claim: one poll short gives up early, and an
      // unbounded wait never answers.
      expect(calls()).toBe(5);
   });

   it('keeps waiting out a miss on Windows when the wall clock jumps forward', async () => {
      // An hour's jump on the first poll, after the wait has started.
      const scripted = makeScripted([false, false, true], 0, call => {
         if (call === 1) {
            scripted.clock.jumpWallClock(60 * 60 * 1000);
         }
      });
      await onPlatform('win32', async () => expect(await scripted.provider.existsSettled(FILE)).toBe(true));
      expect(scripted.calls()).toBe(3);
   });

   it('takes a miss as final for a URI that names no disk location, on Windows too', async () => {
      const { provider, calls } = makeScripted([false, true]);
      await onPlatform('win32', async () => expect(await provider.existsSettled(URI.parse('memory:///settled.a'))).toBe(false));
      expect(calls()).toBe(1);
   });
});

/**
 * `writeFile` under two racing writers. Contract:
 * - every state a reader can observe is one COMPLETE revision, never a
 *   truncated or half-written file;
 * - on Windows only, a reader can also find the file missing or refused for a
 *   moment, since the replacing rename leaves the name unresolvable while it
 *   runs; elsewhere the file never vanishes;
 * - nothing is serialised, so which of the two writers wins is not asserted —
 *   a lost write is the framework's documented single-writer limit, and an
 *   assertion that both survived would test a promise nobody made.
 *
 * Sequential writes never tear, so the writers have to overlap: each write is
 * large enough that its truncate-then-fill is several event-loop turns wide,
 * and the reader samples between them. The sample floor is asserted because a
 * reader that never got the loop back would report zero torn samples for the
 * same reason a correct implementation does.
 */
describe('DefaultFileSystemProvider.writeFile under concurrent writers', () => {
   let root: string;
   let provider: DefaultFileSystemProvider;

   const SIZE = 2 * 1024 * 1024;
   const ROUNDS = 4;
   const before = 'c'.repeat(SIZE);
   const first = 'a'.repeat(SIZE);
   const second = 'b'.repeat(SIZE);
   // What a Windows reader gets inside the replacing rename's gap: the name
   // missing, or the replaced file refused.
   const WINDOWS_REPLACE_GAP = new Set(['ENOENT', 'EPERM']);

   beforeAll(() => {
      provider = new DefaultFileSystemProvider(makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } }), {
         additionalRoots: [URI.file(tmpdir())]
      });
      root = mkdtempSync(join(tmpdir(), 'hydranium-atomic-write-'));
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   it('never exposes a partial file to a concurrent reader', async () => {
      const file = join(root, 'contended.fake');
      const uri = URI.file(file);
      const complete = new Set([before, first, second]);
      const torn: string[] = [];
      let samples = 0;
      let writing = true;

      // Describes a sample without embedding megabytes in the failure message.
      const shape = (text: string): string => `${text.length} bytes, [${new Set(text).size} distinct chars]`;

      const sample = async (): Promise<void> => {
         while (writing) {
            samples++;
            try {
               const seen = readFileSync(file, 'utf8');
               if (!complete.has(seen)) {
                  torn.push(shape(seen));
               }
            } catch (err: unknown) {
               // Any other failure is torn, with its errno, so a new code shows
               // what the reader hit.
               const code = err instanceof Error && 'code' in err ? String((err as NodeJS.ErrnoException).code) : String(err);
               if (!(process.platform === 'win32' && WINDOWS_REPLACE_GAP.has(code))) {
                  torn.push(`unreadable (${code})`);
               }
            }
            // A 1ms yield rather than `setImmediate`. Each sample reads two
            // megabytes, so a same-tick loop holds the destination open for
            // very nearly the whole run — and on Windows an open destination is
            // what makes the replacing rename fail. That starved the write's
            // retry budget and failed this test for LIVENESS while `torn` was
            // empty, which is the opposite of what it exists to catch. The gap
            // only has to exceed a rename; sample density is unaffected at this
            // file size, and the control for that is breaking `writeFile` to a
            // non-atomic write and confirming this test still reddens.
            await new Promise(resolve => setTimeout(resolve, 1));
         }
      };

      writeFileSync(file, before);
      const reader = sample();
      // Writes until the reader has sampled enough for an empty `torn` to mean
      // something. A fixed round count checked against a sample floor
      // afterwards fails a starved run in which nothing tore.
      for (let round = 0; round < ROUNDS || samples < ROUNDS; round++) {
         await Promise.all([provider.writeFile(uri, first), provider.writeFile(uri, second)]);
      }
      writing = false;
      await reader;

      expect(torn).toEqual([]);
      expect(complete.has(readFileSync(file, 'utf8'))).toBe(true);
   });

   // The success path sweeps the staging file by moving it, so only a FAILED
   // write exercises the cleanup — and a leftover staging file is the shape a
   // later workspace scan or a `--force` clean has to reason about.
   it('removes the staging file and rethrows when the write cannot complete', async () => {
      const blocked = join(root, 'blocked.fake');
      // A non-empty directory at the target makes `rename` fail after the
      // staging file has already been written, which is the only ordering that
      // leaves something to clean up.
      mkdirSync(blocked);
      writeFileSync(join(blocked, 'occupant'), 'x');

      await expect(provider.writeFile(URI.file(blocked), 'content')).rejects.toThrow();
      expect(readdirSync(root).filter(entry => entry.endsWith('.tmp'))).toEqual([]);
   });
});

/**
 * What a staged replacement has to carry over from the file it replaces, since
 * a `rename` starts from a NEW file rather than from the target. Contract:
 * - a symlinked target keeps its link, and the file it points at is what gets
 *   replaced — an in-place write follows the link, so anything less is a
 *   regression against the plain overwrite this replaced;
 * - an existing target's permission bits survive the write;
 * - a target sharing its inode with another name is written IN PLACE, because a
 *   rename would leave that other name on the previous revision with nothing
 *   raised, and a single-link target still goes through the rename — so the
 *   fallback has to be observable in BOTH directions or an inverted test for
 *   `nlink` would turn every write non-atomic unnoticed.
 *
 * Ownership, extended attributes and ACLs are documented as NOT carried over,
 * so nothing here asserts them.
 */
describe('DefaultFileSystemProvider.writeFile preserves the target it replaces', () => {
   let root: string;
   let provider: DefaultFileSystemProvider;
   let symlinkSupported = true;
   let modeSupported = true;
   /**
    * Whether this filesystem both accepts a `link()` and reports the resulting
    * `nlink` — the two things the in-place fallback is selected by. Where either
    * is missing the fallback cannot fire, so the case is skipped rather than
    * failed.
    */
   let hardLinkSupported = true;
   /** Whether `ino` discriminates, which is what tells a rename from an in-place write. */
   let inodeObservable = true;
   /** Mode a fresh write lands on here (umask-dependent), measured rather than computed. */
   let defaultMode: number;
   /** A mode that DIFFERS from `defaultMode`, so a lost mode cannot read as preserved. */
   let carriedMode: number;

   beforeAll(() => {
      provider = new DefaultFileSystemProvider(makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } }), {
         additionalRoots: [URI.file(tmpdir())]
      });
      root = mkdtempSync(join(tmpdir(), 'hydranium-write-preserve-'));

      const probe = join(root, 'probe.fake');
      writeFileSync(probe, '');
      defaultMode = statSync(probe).mode & 0o777;
      carriedMode = defaultMode === 0o600 ? 0o640 : 0o600;
      // Windows honours only the read-only bit, so a chmod that does not stick
      // is a platform limit rather than a failure — measure it here, because a
      // test that cannot observe the mode would report GREEN having proved
      // nothing about whether the write carried it.
      chmodSync(probe, carriedMode);
      modeSupported = (statSync(probe).mode & 0o777) === carriedMode;

      try {
         symlinkSync(probe, join(root, 'probe-link.fake'), 'file');
      } catch {
         symlinkSupported = false;
      }

      // A separate probe, because a hard link to `probe` would leave every
      // later reader of it looking at an nlink of 2.
      const linkProbe = join(root, 'link-probe.fake');
      writeFileSync(linkProbe, '');
      inodeObservable = statSync(linkProbe).ino !== 0;
      try {
         linkSync(linkProbe, join(root, 'link-probe-second.fake'));
         hardLinkSupported = statSync(linkProbe).nlink === 2;
      } catch {
         hardLinkSupported = false;
      }
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   it('replaces the file a symlinked target points at, leaving the link a link', async context => {
      context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
      // The real file sits in a DIFFERENT directory from the link on purpose. A
      // same-directory pair still discriminates on `lstat`, but only a separate
      // directory shows the staging file following the RESOLVED destination —
      // which is what keeps the rename inside one filesystem when a link
      // crosses one.
      const linkDir = join(root, 'links');
      const realDir = join(root, 'store');
      mkdirSync(linkDir);
      mkdirSync(realDir);
      const realFile = join(realDir, 'model.fake');
      const link = join(linkDir, 'model.fake');
      writeFileSync(realFile, 'previous');
      symlinkSync(realFile, link, 'file');

      await provider.writeFile(URI.file(link), 'replacement');

      // Reading back THROUGH the link is satisfied by a regular file sitting at
      // the link's path, so it passes in the broken state too and is asserted
      // last, as a consistency check rather than as the discriminator.
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(realFile, 'utf8')).toBe('replacement');
      expect(readFileSync(link, 'utf8')).toBe('replacement');
      // Staged beside the destination, and swept from both candidate directories.
      expect(readdirSync(realDir).filter(entry => entry.endsWith('.tmp'))).toEqual([]);
      expect(readdirSync(linkDir).filter(entry => entry.endsWith('.tmp'))).toEqual([]);
   });

   it('carries the existing permission bits onto the replacement', async context => {
      context.skip(!modeSupported, 'chmod has no effect on this platform');
      const file = join(root, 'restricted.fake');
      writeFileSync(file, 'previous');
      chmodSync(file, carriedMode);

      await provider.writeFile(URI.file(file), 'replacement');

      expect(statSync(file).mode & 0o777).toBe(carriedMode);
      // Without this the assertion above could be satisfied by a write that
      // carried nothing and merely landed on the process default.
      expect(carriedMode).not.toBe(defaultMode);
      expect(readFileSync(file, 'utf8')).toBe('replacement');
   });

   it('leaves a created file on the process default, having nothing to carry', async () => {
      const file = join(root, 'created.fake');
      await provider.writeFile(URI.file(file), 'fresh');
      expect(readFileSync(file, 'utf8')).toBe('fresh');
      expect(statSync(file).mode & 0o777).toBe(defaultMode);
   });

   it('writes a multiply-linked target in place, so every name sees the new content', async context => {
      context.skip(!hardLinkSupported, 'hard links unavailable or nlink unreported on this filesystem');
      const primary = join(root, 'linked.fake');
      const secondary = join(root, 'linked-alias.fake');
      writeFileSync(primary, 'previous');
      linkSync(primary, secondary);
      // The precondition the fallback keys off. Without it the write takes the
      // staged branch and the assertions below say nothing about the fallback.
      expect(statSync(primary).nlink).toBe(2);

      await provider.writeFile(URI.file(primary), 'replacement');

      expect(statSync(primary).nlink).toBe(2);
      // Surviving link and landed content are asserted TOGETHER: a write that
      // did nothing at all satisfies the nlink assertion on its own, and reading
      // only `primary` cannot tell a preserved inode from a fresh file that
      // happens to sit at that path.
      expect(readFileSync(primary, 'utf8')).toBe('replacement');
      expect(readFileSync(secondary, 'utf8')).toBe('replacement');
      expect(readdirSync(root).filter(entry => entry.endsWith('.tmp'))).toEqual([]);
   });

   it('still stages a single-link target, replacing it with a new inode', async context => {
      context.skip(!inodeObservable, 'ino is not reported on this filesystem');
      const file = join(root, 'single-link.fake');
      writeFileSync(file, 'previous');
      const replaced = statSync(file);
      expect(replaced.nlink).toBe(1);

      await provider.writeFile(URI.file(file), 'replacement');

      // The inode is the only local observable that separates the two branches:
      // an in-place write keeps it, a rename cannot, since the staging file is
      // created while the old one is still linked. Were the nlink test inverted,
      // every write would quietly stop being indivisible and only this reddens.
      expect(statSync(file).ino).not.toBe(replaced.ino);
      expect(readFileSync(file, 'utf8')).toBe('replacement');
   });
});

/**
 * The read surface against URIs that name no disk location. Contract:
 * - a URI this provider cannot reach on disk is answered "nothing here" and is
 *   never turned into a path — `URI.fsPath` yields one for any scheme, so
 *   delegating to Node would silently answer about an unrelated real file;
 * - a `file:` URI is untouched by that rule.
 *
 * The masquerading URIs below are built with `.with({ scheme })` off a real
 * `file:` URI rather than parsed from a string, so `fsPath` is byte-identical
 * to the occupied path on every platform. Each case asserts that collision as a
 * PRECONDITION: without it the provider would answer "absent" for the boring
 * reason that nothing is there, and the test would pass having proved nothing.
 */
describe('DefaultFileSystemProvider read surface for URIs that name no disk location', () => {
   let root: string;
   let occupiedPath: string;
   let provider: DefaultFileSystemProvider;

   /** The occupied on-disk path, re-addressed under a scheme that is not `file:`. */
   const masquerading = (scheme: string): URI => URI.file(occupiedPath).with({ scheme });

   beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'hydranium-read-surface-'));
      occupiedPath = join(root, 'occupied.fake');
      writeFileSync(occupiedPath, 'unrelated on-disk content');

      provider = new DefaultFileSystemProvider(makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } }), {
         additionalRoots: [URI.file(tmpdir())]
      });
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   describe('an unreachable URI whose fsPath collides with a real file', () => {
      // `virtual:` for a scheme the framework knows and does not back with disk,
      // and `builtin:` for one it knows nothing about — the rule is the scheme
      // not being `file:`, not the scheme being recognised.
      for (const scheme of ['virtual', 'builtin']) {
         it(`is reported absent under \`${scheme}:\`, not present via the occupied path`, async () => {
            const uri = masquerading(scheme);
            // Without this the assertions below are satisfied by an empty directory.
            expect(uri.fsPath).toBe(URI.file(occupiedPath).fsPath);
            expect(statSync(uri.fsPath).isFile()).toBe(true);

            expect(uri.scheme).toBe(scheme);
            expect(provider.existsSync(uri)).toBe(false);
            expect(await provider.exists(uri)).toBe(false);
         });

         it(`refuses to stat under \`${scheme}:\` rather than describing the occupant`, async () => {
            const uri = masquerading(scheme);
            expect(() => provider.statSync(uri)).toThrow();
            await expect(provider.stat(uri)).rejects.toThrow();
         });

         it(`refuses to read under \`${scheme}:\` rather than returning the occupant's content`, async () => {
            const uri = masquerading(scheme);
            expect(() => provider.readFileSync(uri)).toThrow();
            await expect(provider.readFile(uri)).rejects.toThrow();
            // The binary pair is asserted separately: it reaches `fs` by its own
            // route, so a guard on the text methods alone still leaks the file.
            expect(() => provider.readBinarySync(uri)).toThrow();
            await expect(provider.readBinary(uri)).rejects.toThrow();
         });

         it(`lists no children under \`${scheme}:\` for a directory that does exist`, async () => {
            const uri = URI.file(root).with({ scheme });
            // The directory really is populated, so an empty listing is the rule
            // firing rather than there being nothing to find.
            expect(readdirSync(uri.fsPath).length).toBeGreaterThan(0);
            expect(provider.readDirectorySync(uri)).toEqual([]);
            expect(await provider.readDirectory(uri)).toEqual([]);
         });
      }
   });

   describe('an ordinary `file:` URI', () => {
      it('still reads, stats and lists off disk', async () => {
         const uri = URI.file(occupiedPath);
         expect(provider.existsSync(uri)).toBe(true);
         expect(await provider.exists(uri)).toBe(true);
         expect(provider.statSync(uri).isFile).toBe(true);
         expect(provider.readFileSync(uri)).toBe('unrelated on-disk content');
         expect(await provider.readFile(uri)).toBe('unrelated on-disk content');
         expect(provider.readDirectorySync(URI.file(root)).map(entry => UriUtils.basename(entry.uri))).toContain('occupied.fake');
      });

      it('reports an absent file absent', async () => {
         const absent = URI.file(join(root, 'absent.fake'));
         expect(provider.existsSync(absent)).toBe(false);
         expect(await provider.exists(absent)).toBe(false);
      });
   });
});

/**
 * The WRITE counterpart of the read-surface suite, and the reason it is
 * separate: `URI.fsPath` yields a path for any scheme, so a write that skips
 * the disk-serving check does not fail on an unreachable URI — it CREATES a
 * real file at whatever path the URI happens to map to. That is strictly worse
 * than the read case, which only mis-reports.
 *
 * Every destination sits inside a disposable temp directory, so a regression
 * that writes stays contained rather than landing somewhere a test run has no
 * business touching. Each case asserts the `fsPath` collision as a
 * PRECONDITION, for the same reason the read cases do: without it the
 * "nothing was created" assertion passes having proved nothing.
 *
 * The target is nested one directory deep so the assertions also cover the
 * `mkdir` that runs BEFORE the write — a guard placed after it would leave a
 * directory tree behind for a URI naming no disk location.
 */
describe('DefaultFileSystemProvider write surface for URIs that name no disk location', () => {
   let root: string;
   let provider: DefaultFileSystemProvider;

   beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'hydranium-write-surface-'));
      provider = new DefaultFileSystemProvider(makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } }), {
         additionalRoots: [URI.file(tmpdir())]
      });
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   // `memory:`/`untitled:` for the schemes an editor really produces for a
   // document with no disk backing, `https:` for a remote one, and `virtual:`
   // for the framework's own — the rule is the scheme not being `file:`.
   for (const scheme of ['memory', 'untitled', 'https', 'virtual']) {
      it(`refuses to write under \`${scheme}:\` and leaves nothing on disk`, async () => {
         const directory = join(root, `${scheme}-destination`);
         const target = join(directory, 'written.fake');
         const uri = URI.file(target).with({ scheme });

         // Without this the assertions below are satisfied by a URI that never
         // addressed the temp directory in the first place.
         expect(uri.scheme).toBe(scheme);
         expect(uri.fsPath).toBe(URI.file(target).fsPath);

         await expect(provider.writeFile(uri, 'content that must never reach disk')).rejects.toThrow();

         // Neither the file nor the parent `mkdir` creates.
         expect(existsSync(target)).toBe(false);
         expect(existsSync(directory)).toBe(false);
      });

      it(`reports no mtime under \`${scheme}:\` rather than the occupant's`, async () => {
         const occupied = join(root, `${scheme}-occupied.fake`);
         writeFileSync(occupied, 'unrelated on-disk content');
         const uri = URI.file(occupied).with({ scheme });
         expect(statSync(uri.fsPath).isFile()).toBe(true);

         expect(await provider.mtimeMs(uri)).toBeUndefined();
      });
   }

   describe('an ordinary `file:` URI', () => {
      it('still writes, creating the parent directory', async () => {
         const target = join(root, 'real-destination', 'written.fake');
         await provider.writeFile(URI.file(target), 'content');
         expect(readFileSync(target, 'utf8')).toBe('content');
      });

      it('still reports an mtime', async () => {
         const target = join(root, 'mtime.fake');
         writeFileSync(target, 'content');
         expect(await provider.mtimeMs(URI.file(target))).toBe(statSync(target).mtimeMs);
      });
   });
});

describe('DefaultFileSystemProvider.deleteFile', () => {
   let root: string;
   let provider: DefaultFileSystemProvider;
   let symlinkSupported = true;

   beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'hydranium-delete-'));
      provider = new DefaultFileSystemProvider(makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } }), {
         additionalRoots: [URI.file(tmpdir())]
      });
      const probe = join(root, 'probe.fake');
      writeFileSync(probe, '');
      try {
         symlinkSync(probe, join(root, 'probe-link.fake'), 'file');
      } catch {
         symlinkSupported = false;
      }
   });

   afterAll(() => {
      rmSync(root, { recursive: true, force: true });
   });

   it('removes the file and leaves its emptied parent directory in place', async () => {
      const directory = join(root, 'emptied');
      const target = join(directory, 'gone.fake');
      mkdirSync(directory);
      writeFileSync(target, 'content');

      await provider.deleteFile(URI.file(target));

      expect(existsSync(target)).toBe(false);
      expect(readdirSync(directory)).toEqual([]);
   });

   it('resolves for a file that is already gone', async () => {
      await expect(provider.deleteFile(URI.file(join(root, 'never-there.fake')))).resolves.toBeUndefined();
   });

   it('removes a symlink and leaves the file it points at', async context => {
      context.skip(!symlinkSupported, 'symlinkSync denied on this platform');
      const realFile = join(root, 'target.fake');
      const link = join(root, 'link.fake');
      writeFileSync(realFile, 'kept');
      symlinkSync(realFile, link, 'file');

      await provider.deleteFile(URI.file(link));

      expect(existsSync(link)).toBe(false);
      expect(readFileSync(realFile, 'utf8')).toBe('kept');
   });

   it('refuses to remove a directory', async () => {
      const directory = join(root, 'a-directory');
      mkdirSync(directory);

      await expect(provider.deleteFile(URI.file(directory))).rejects.toThrow();
      expect(statSync(directory).isDirectory()).toBe(true);
   });

   for (const scheme of ['memory', 'untitled', 'https', 'virtual']) {
      it(`refuses to delete under \`${scheme}:\` and leaves the occupant of its path`, async () => {
         const occupied = join(root, `${scheme}-occupied.fake`);
         writeFileSync(occupied, 'unrelated on-disk content');
         const uri = URI.file(occupied).with({ scheme });

         await expect(provider.deleteFile(uri)).rejects.toThrow(`Cannot delete ${uri.toString()}`);
         expect(existsSync(occupied)).toBe(true);
      });
   }
});

describe('DefaultFileSystemProvider translated failures', () => {
   const uri = URI.parse('memory:///a.x');
   const cases: Array<[string, string, (provider: DefaultFileSystemProvider) => unknown]> = [
      ['readFile', 'no-such-file', provider => provider.readFile(uri)],
      ['readFileSync', 'no-such-file', provider => provider.readFileSync(uri)],
      ['readBinary', 'no-such-file', provider => provider.readBinary(uri)],
      ['readBinarySync', 'no-such-file', provider => provider.readBinarySync(uri)],
      ['stat', 'no-such-path', provider => provider.stat(uri)],
      ['statSync', 'no-such-path', provider => provider.statSync(uri)],
      ['writeFile', 'unsupported-write', provider => provider.writeFile(uri, '')],
      ['deleteFile', 'unsupported-delete', provider => provider.deleteFile(uri)]
   ];
   it.each(cases)('renders the declared failure from %s', async (_name, code, invoke) => {
      const services = makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() } });
      services.MessageRenderer.renderMessage = (message, ..._params) => `translated: ${message.code}`;
      const provider = new DefaultFileSystemProvider(services, { additionalRoots: [URI.file(tmpdir())] });
      await expect(Promise.resolve().then(() => invoke(provider))).rejects.toThrow(`translated: hydranium/core/${code}`);
   });
});

describe('DefaultFileSystemProvider workspace containment', () => {
   let root: string;
   let workspace: string;
   let provider: DefaultFileSystemProvider;

   beforeAll(() => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hydranium-access-')));
      workspace = join(root, 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(root, 'outside.fake'), 'outside');
      provider = new DefaultFileSystemProvider(
         makeNoopSharedServices({
            workspace: {
               SelfSaveRegistry: makeStubSelfSaveRegistry(),
               WorkspaceManager: { workspaceFolders: [{ uri: URI.file(workspace).toString(), name: 'workspace' }] }
            }
         })
      );
   });

   afterAll(() => rmSync(root, { recursive: true, force: true }));

   it('permits workspace reads and writes but refuses sibling paths', async () => {
      const inside = URI.file(join(workspace, 'new', 'a.fake'));
      await provider.writeFile(inside, 'inside');
      expect(await provider.readFile(inside)).toBe('inside');
      const outside = URI.file(join(root, 'outside.fake'));
      await expect(provider.readFile(outside)).rejects.toThrow('outside the allowed filesystem roots');
      await expect(provider.writeFile(outside, 'changed')).rejects.toThrow('outside the allowed filesystem roots');
      await expect(provider.deleteFile(outside)).rejects.toThrow('outside the allowed filesystem roots');
      expect(readFileSync(outside.fsPath, 'utf8')).toBe('outside');
      await expect(provider.writeFile(URI.file(join(root, 'workspace-other', 'new.fake')), '')).rejects.toThrow();
      expect(existsSync(join(root, 'workspace-other'))).toBe(false);
   });

   it('refuses symlink escapes including a new file below a linked directory', async () => {
      symlinkSync(root, join(workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      const linked = URI.file(join(workspace, 'escape', 'outside.fake'));
      await expect(provider.readFile(linked)).rejects.toThrow('outside the allowed filesystem roots');
      await expect(provider.writeFile(URI.file(join(workspace, 'escape', 'new.fake')), '')).rejects.toThrow();
      expect(existsSync(join(root, 'new.fake'))).toBe(false);
   });

   it.for(['delete', 'write'] as const)(
      'refuses an outside symlink entry during %s even when its target is inside',
      async (operation, context) => {
         const target = join(workspace, `entry-${operation}.fake`);
         if (operation === 'delete') {
            writeFileSync(target, 'inside');
         }
         const entry = join(root, `outside-${operation}.fake`);
         try {
            symlinkSync(target, entry, 'file');
         } catch (error) {
            context.skip(
               process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM',
               'file symlinks require privilege'
            );
            throw error;
         }
         const uri = URI.file(entry);
         const mutation = operation === 'delete' ? provider.deleteFile(uri) : provider.writeFile(uri, 'outside write');
         await expect(mutation).rejects.toThrow('outside the allowed filesystem roots');
         expect(lstatSync(entry).isSymbolicLink()).toBe(true);
         if (operation === 'delete') {
            expect(readFileSync(target, 'utf8')).toBe('inside');
         } else {
            expect(existsSync(target)).toBe(false);
         }
      }
   );

   it('refuses synchronous and metadata reads outside the roots', async () => {
      const outside = URI.file(join(root, 'outside.fake'));
      expect(() => provider.readFileSync(outside)).toThrow('outside the allowed filesystem roots');
      expect(() => provider.readBinarySync(outside)).toThrow('outside the allowed filesystem roots');
      expect(() => provider.statSync(outside)).toThrow('outside the allowed filesystem roots');
      await expect(provider.readBinary(outside)).rejects.toThrow('outside the allowed filesystem roots');
      await expect(provider.stat(outside)).rejects.toThrow('outside the allowed filesystem roots');
   });

   it('answers an existing file outside the roots as absent from the probes', async () => {
      const outside = URI.file(join(root, 'outside.fake'));
      expect(provider.existsSync(outside)).toBe(false);
      expect(provider.readDirectorySync(URI.file(root))).toEqual([]);
      expect(await provider.exists(outside)).toBe(false);
      expect(await provider.existsSettled(outside)).toBe(false);
      expect(await provider.mtimeMs(outside)).toBeUndefined();
      expect(await provider.readDirectory(URI.file(root))).toEqual([]);
   });

   it.for(['readFile', 'readFileSync', 'readBinary', 'readBinarySync', 'stat', 'statSync', 'deleteFile', 'writeFile'] as const)(
      'refuses parent traversal after a symlink during %s',
      async operation => {
         const outsideDirectory = join(root, `parent-${operation}`);
         mkdirSync(join(outsideDirectory, 'sub'), { recursive: true });
         const link = join(workspace, `link-${operation}`);
         symlinkSync(join(outsideDirectory, 'sub'), link, process.platform === 'win32' ? 'junction' : 'dir');
         const outside = join(outsideDirectory, 'secret.fake');
         writeFileSync(outside, 'outside');
         writeFileSync(join(workspace, 'secret.fake'), 'inside');
         const uri = URI.file(`${link}/../secret.fake`);
         await expect(
            Promise.resolve().then(async () => {
               await (operation === 'writeFile' ? provider.writeFile(uri, 'changed') : provider[operation](uri));
            })
         ).rejects.toThrow('outside the allowed filesystem roots');
         expect(readFileSync(outside, 'utf8')).toBe('outside');
         expect(readFileSync(join(workspace, 'secret.fake'), 'utf8')).toBe('inside');
      }
   );

   it.for(['exists', 'existsSync', 'existsSettled', 'mtimeMs', 'readDirectory', 'readDirectorySync'] as const)(
      'answers parent traversal after a symlink as absent during %s',
      async operation => {
         const outside = join(root, `parent-${operation}`);
         mkdirSync(join(outside, 'sub'), { recursive: true });
         writeFileSync(join(outside, 'secret.fake'), 'outside');
         const link = join(workspace, `link-${operation}`);
         symlinkSync(join(outside, 'sub'), link, process.platform === 'win32' ? 'junction' : 'dir');
         const directory = operation === 'readDirectory' || operation === 'readDirectorySync';
         const answer = await provider[operation](URI.file(directory ? `${link}/..` : `${link}/../secret.fake`));
         expect(answer).toEqual(directory ? [] : operation === 'mtimeMs' ? undefined : false);
      }
   );

   it('checks parent traversal inside an existing symlink target using filesystem semantics', async context => {
      const outside = join(root, 'target-parent');
      mkdirSync(join(outside, 'sub'), { recursive: true });
      const link = join(workspace, 'target-link');
      symlinkSync(join(outside, 'sub'), link, process.platform === 'win32' ? 'junction' : 'dir');
      writeFileSync(join(outside, 'secret.fake'), 'outside');
      writeFileSync(join(workspace, 'secret.fake'), 'inside');
      const alias = join(workspace, 'target-alias.fake');
      try {
         symlinkSync(`${link}/../secret.fake`, alias, 'file');
      } catch (error) {
         context.skip(process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM', 'file symlinks require privilege');
         throw error;
      }
      // Windows normalizes the target's parent traversal before following the
      // directory link. POSIX follows the link first. Verify the disk target
      // independently before checking that the provider authorizes that target.
      if (process.platform === 'win32') {
         expect(readFileSync(alias, 'utf8')).toBe('inside');
         await expect(provider.readFile(URI.file(alias))).resolves.toBe('inside');
         await provider.writeFile(URI.file(alias), 'changed');
         expect(readFileSync(join(workspace, 'secret.fake'), 'utf8')).toBe('changed');
      } else {
         expect(readFileSync(alias, 'utf8')).toBe('outside');
         await expect(provider.readFile(URI.file(alias))).rejects.toThrow('outside the allowed filesystem roots');
         await expect(provider.writeFile(URI.file(alias), 'changed')).rejects.toThrow('outside the allowed filesystem roots');
         expect(readFileSync(join(workspace, 'secret.fake'), 'utf8')).toBe('inside');
      }
      expect(readFileSync(join(outside, 'secret.fake'), 'utf8')).toBe('outside');
   });

   it('judges a link to nothing by the path it names', async context => {
      const entry = join(workspace, 'dangling-out.fake');
      try {
         symlinkSync(join(root, 'not-yet.fake'), entry, 'file');
      } catch (error) {
         context.skip(process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM', 'file symlinks require privilege');
         throw error;
      }
      await expect(provider.writeFile(URI.file(entry), 'outside write')).rejects.toThrow('outside the allowed filesystem roots');
      expect(() => provider.readFileSync(URI.file(entry))).toThrow('outside the allowed filesystem roots');
      expect(lstatSync(entry).isSymbolicLink()).toBe(true);
   });

   it('writes through a link to the file the access check resolved', async context => {
      context.skip(process.platform === 'win32', 'Windows normalizes the parent traversal before following the link');
      const outside = join(root, 'write-parent');
      mkdirSync(outside);
      mkdirSync(join(workspace, 'write-sub'));
      symlinkSync(join(workspace, 'write-sub'), join(outside, 'dir-link'), 'dir');
      writeFileSync(join(workspace, 'write-target.fake'), 'inside');
      // Lexically `<outside>/write-target.fake`. The kernel follows `dir-link` first.
      const alias = join(workspace, 'write-alias.fake');
      symlinkSync(`${outside}/dir-link/../write-target.fake`, alias, 'file');
      await provider.writeFile(URI.file(alias), 'changed');
      expect(readFileSync(join(workspace, 'write-target.fake'), 'utf8')).toBe('changed');
      expect(existsSync(join(outside, 'write-target.fake'))).toBe(false);
   });

   it('allows an explicit additional root before initialization', async () => {
      const configured = new DefaultFileSystemProvider(
         makeNoopSharedServices({
            workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry() }
         }),
         { additionalRoots: [URI.file(root)] }
      );
      expect(await configured.readFile(URI.file(join(root, 'outside.fake')))).toBe('outside');
   });

   it('resolves the roots again once the workspace folders are replaced', async () => {
      const manager: { workspaceFolders?: Array<{ uri: string; name: string }> } = {};
      const late = new DefaultFileSystemProvider(
         makeNoopSharedServices({ workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry(), WorkspaceManager: manager } })
      );
      const file = URI.file(join(root, 'outside.fake'));
      expect(await late.exists(file)).toBe(false);
      manager.workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }];
      expect(await late.exists(file)).toBe(true);
   });

   it('denies access before workspace roots are known', async () => {
      const closed = new DefaultFileSystemProvider(
         makeNoopSharedServices({
            workspace: { SelfSaveRegistry: makeStubSelfSaveRegistry(), WorkspaceManager: { workspaceFolders: undefined } }
         })
      );
      await expect(closed.readFile(URI.file(join(root, 'outside.fake')))).rejects.toThrow('outside the allowed filesystem roots');
   });
});
