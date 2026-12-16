/********************************************************************************
 * Copyright (c) 2026 EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

// Exercise the framework packages from outside the workspace graph, installed
// the way a consumer installs them, then compile and smoke that consumer. Run
// after build. The consumer is the bookstore's server, with the bookstore's
// protocol package packed from this tree in every mode. By default it gets the
// candidate tarballs packed from this tree; `--published-prerelease` gives it
// the published prerelease instead, and `--upgrade-from-published` installs the
// published prerelease first and then upgrades the same consumer to the
// candidates. `--init-scaffold` makes the consumer an `init` scaffold instead,
// changed only in its `@hydranium/*` dependencies, so what is tested is what an
// adopter gets.
//
// The published baseline is the `latest` dist-tag, resolved per run, because a
// release lands with nearly every merge: a version pinned here is stale within
// hours, and nothing would bump it. For the upgrade, `HYDRANIUM_UPGRADE_FROM`
// overrides it, so a failure can be re-run against the version it printed.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { URL, fileURLToPath } from 'node:url';

const negativeMissingPackageFile = process.argv.includes('--negative-missing-package-file');
const publishedPrerelease = process.argv.includes('--published-prerelease');
const upgradeFromPublished = process.argv.includes('--upgrade-from-published');
const initScaffold = process.argv.includes('--init-scaffold');

if ([negativeMissingPackageFile, publishedPrerelease, upgradeFromPublished, initScaffold].filter(Boolean).length > 1) {
   throw new Error(
      '--negative-missing-package-file, --published-prerelease, --upgrade-from-published and --init-scaffold are mutually exclusive'
   );
}

/** `--shapes=<start>:<end>` checks that slice of the scaffold shapes, read as `Array.prototype.slice` reads it. An empty end runs to the last. */
const shapesArguments = process.argv.filter(argument => argument === '--shapes' || argument.startsWith('--shapes='));
const shapesArgument = shapesArguments[0]?.slice('--shapes='.length);

if (shapesArguments.length > 1 || shapesArguments[0] === '--shapes') {
   throw new Error('--shapes takes one value, written as --shapes=<start>:<end>');
}
if (shapesArgument !== undefined && !initScaffold) {
   throw new Error('--shapes needs --init-scaffold');
}

/** The npm bundled with the oldest Node the scaffold declares, which its first install has to survive. */
const SCAFFOLD_NPM = '10.9.2';

/**
 * The oldest TypeScript adopters are told compiles a project; every scaffold is
 * compiled with it too, so raise it together with the adopter requirements. The
 * scaffold's `skipLibCheck` stays on, so this holds its own and generated
 * sources, not the dependencies' declarations.
 */
const TYPESCRIPT_FLOOR = '5.4.5';

/** The floor of the CommonJS members, the client, the VS Code extensions and the Theia ones: they require the ES protocol, which TypeScript allows from 5.8. */
const CLIENT_TYPESCRIPT_FLOOR = '5.8.3';

/** A scaffold smoke starts a server and makes a handful of requests; one that hangs fails at this. */
const SMOKE_TIMEOUT_MS = 2 * 60_000;

/**
 * A test declaring a decorated class, added to every scaffold: under vite 8 it
 * loads only when a tsconfig the transform discovers includes the test.
 */
const DECORATED_TEST = `import { expect, it } from 'vitest';

function marked(target: object): void {
   Reflect.set(target, 'marked', true);
}

@marked
class Decorated {}

it('loads a test declaring a decorated class', () => {
   expect(Reflect.get(Decorated, 'marked')).toBe(true);
});
`;

/** The npm a workspace root declares, which lifts the scaffold's `vitest` hold when it also runs `init`. */
const WORKSPACE_NPM = '11.15.0';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const example = join(root, 'examples/bookstore/server');
const exampleProtocol = join(root, 'examples/bookstore/protocol');
const scratch = mkdtempSync(join(tmpdir(), 'hydranium-packed-consumer-'));
const tarballs = join(scratch, 'tarballs');
const consumer = join(scratch, 'consumer');
const packageDirs = [
   'langium',
   'protocol',
   'core',
   'data-server',
   'glsp-server',
   // The client package and the browser, VS Code and Theia hosts need these.
   ...(initScaffold
      ? [
           'cli',
           'client-browser',
           'glsp-client',
           'client-vscode',
           'data-client-vscode',
           'glsp-client-vscode',
           'client-theia',
           'data-client-theia',
           'glsp-client-theia'
        ]
      : [])
];
const env = { ...process.env, npm_config_workspaces: 'false' };

interface InstalledManifest {
   name?: string;
   version?: string;
}

/** Run a step to completion, failing it after `timeout` ms so a hang does not wait for the job's own limit. */
function run(label: string, program: string, args: string[], cwd: string, runEnv: NodeJS.ProcessEnv = env, timeout = 10 * 60_000): void {
   const result = spawnSync(program, args, { cwd, env: runEnv, stdio: 'inherit', timeout });
   if (result.error) throw new Error(`${label} failed: ${result.error.message}`);
   if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status}`);
}

function packageName(directory: string): string {
   return (JSON.parse(readFileSync(join(root, 'packages', directory, 'package.json'), 'utf8')) as { name: string }).name;
}

function publishedBaseline(override: string | undefined): string {
   const version: string | undefined =
      override || JSON.parse(execFileSync('npm', ['view', '@hydranium/core', 'dist-tags.latest', '--json'], { encoding: 'utf8' }));
   if (!version || !/-next\./.test(version)) {
      const source = override ? 'HYDRANIUM_UPGRADE_FROM' : 'dist-tag latest';
      throw new Error(`expected a published prerelease from ${source}, found ${version ?? 'nothing'}`);
   }
   return version;
}

/** Pack one package directory into `tarballs`, answering its `file:` specifier. */
function packDirectory(directory: string): string {
   const output = execFileSync('npm', ['pack', '--json', '--pack-destination', tarballs], { cwd: directory, encoding: 'utf8' });
   const filename = (JSON.parse(output) as { filename?: string }[])[0]?.filename;
   if (!filename) throw new Error(`npm pack produced no tarball for ${directory}`);
   return `file:${join(tarballs, filename)}`;
}

/** Pack every framework package into `tarballs`, answering name → `file:` specifier. */
function packCandidates(): Map<string, string> {
   return new Map(packageDirs.map(directory => [packageName(directory), packDirectory(join(root, 'packages', directory))]));
}

/**
 * Build and pack the bookstore's protocol package, which its server imports.
 *
 * Packed rather than copied beside the server, so what the consumer compiles
 * against is what npm ships for it: a `files` list that left out its build
 * fails here. Packed from this tree in every mode, since it is never
 * published. Its generated modules are committed, so `tsc` alone builds it.
 */
function packExampleProtocol(): [string, string] {
   run('Bookstore protocol build', 'npx', ['tsc', '-b', join(exampleProtocol, 'tsconfig.json')], root);
   const name = (JSON.parse(readFileSync(join(exampleProtocol, 'package.json'), 'utf8')) as { name: string }).name;
   return [name, packDirectory(exampleProtocol)];
}

/** The bookstore server's declared dependencies. */
function bookstoreDependencies(): Record<string, string> {
   const sourcePackage = JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
   return sourcePackage.dependencies ?? {};
}

/** The bookstore server's declared version of `name`. */
function bookstoreDependency(name: string): string {
   const dependencySpec = bookstoreDependencies()[name];
   if (dependencySpec === undefined) throw new Error(`the bookstore server declares no ${name}`);
   return dependencySpec;
}

/**
 * The versions a published release was built with, for the packages the
 * bookstore server also declares, such as Langium and the LSP chain. They are
 * the exact pins of its CLI's devDependencies. A package the CLI pins no
 * version of takes the range a release package declares, as a dependency or
 * a peer. Ranges need not resolve to one copy of each, so the
 * published-prerelease mode asserts no single copy. The upgrade mode asserts
 * it once it has migrated to the candidate.
 */
function publishedRanges(version: string): Map<string, string> {
   const declaredHere = bookstoreDependencies();
   const ranges = new Map<string, string>();
   for (const directory of packageDirs) {
      const declared = viewPublished(`${packageName(directory)}@${version}`);
      for (const [name, range] of [...Object.entries(declared.dependencies ?? {}), ...Object.entries(declared.peerDependencies ?? {})]) {
         if (name.startsWith('@hydranium/') || declaredHere[name] === undefined) {
            continue;
         }
         // An exact pin is what that package installs, so it wins over a range.
         const known = ranges.get(name);
         if (known !== undefined && isExactVersion(known) && isExactVersion(range) && known !== range) {
            throw new Error(`${version} pins ${name} at both ${known} and ${range}`);
         }
         if (known === undefined || (!isExactVersion(known) && isExactVersion(range))) ranges.set(name, range);
      }
   }
   const built = viewPublished(`@hydranium/cli@${version}`).devDependencies ?? {};
   for (const name of Object.keys(declaredHere)) {
      const pin = built[name];
      if (!name.startsWith('@hydranium/') && pin !== undefined && isExactVersion(pin)) ranges.set(name, pin);
   }
   return ranges;
}

type PublishedManifest = {
   dependencies?: Record<string, string>;
   peerDependencies?: Record<string, string>;
   devDependencies?: Record<string, string>;
};

function viewPublished(spec: string): PublishedManifest {
   return JSON.parse(execFileSync('npm', ['view', spec, '--json'], { env, encoding: 'utf8' })) as PublishedManifest;
}

function isExactVersion(range: string): boolean {
   return /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(range);
}

/** Write the consumer project: the bookstore server's source and dependencies, with `packages` pinned. */
function writeConsumer(packages: Map<string, string>): void {
   const sourcePackage = JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
   const dependencies: Record<string, string> = { ...sourcePackage.dependencies };
   for (const [name, dependencySpec] of packages) dependencies[name] = dependencySpec;
   writeFileSync(
      join(consumer, 'package.json'),
      `${JSON.stringify(
         {
            name: 'hydranium-packed-consumer-check',
            version: '0.0.0',
            private: true,
            type: 'module',
            engines: { node: '>=22.22.2' },
            dependencies,
            devDependencies: { '@types/node': '^22.0.0', typescript: '^5.8.0' }
         },
         null,
         2
      )}\n`
   );
   cpSync(join(example, 'src'), join(consumer, 'src'), { recursive: true });
   cpSync(join(root, 'scripts/fixtures/packed-consumer/smoke.mjs'), join(consumer, 'smoke.mjs'));
   const base = JSON.parse(readFileSync(join(root, 'tsconfig.base.json'), 'utf8')) as { compilerOptions?: Record<string, unknown> };
   writeFileSync(
      join(consumer, 'tsconfig.json'),
      `${JSON.stringify(
         {
            compilerOptions: {
               ...base.compilerOptions,
               composite: false,
               incremental: false,
               declaration: false,
               declarationMap: false,
               module: 'NodeNext',
               moduleResolution: 'NodeNext',
               rootDir: 'src',
               outDir: 'lib'
            },
            include: ['src']
         },
         null,
         2
      )}\n`
   );
   mkdirSync(join(consumer, 'workspace'));
   writeFileSync(join(consumer, 'workspace/catalogue.bookstore'), 'node Bookstore\nnode Fiction -> Bookstore\n');
}

/** Point the consumer's framework dependencies at `packages`, leaving the rest as written. */
function repointConsumer(packages: Map<string, string>): void {
   const manifestPath = join(consumer, 'package.json');
   const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> };
   for (const [name, dependencySpec] of packages) manifest.dependencies[name] = dependencySpec;
   writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Point every framework package a manifest declares at `packages`, and add the
 * framework peers they need, which npm would otherwise fetch from the registry,
 * to the block of the package that needs them, `dependencies` when a runtime
 * package does. Answers what it repointed.
 */
function repointFramework(manifestPath: string, packages: Map<string, string>): Map<string, string> {
   type Block = 'dependencies' | 'devDependencies';
   const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<Block, Record<string, string>>;
   const directories = new Map(packageDirs.map(directory => [packageName(directory), directory]));
   const declared = (name: string): Block | undefined =>
      name in manifest.dependencies ? 'dependencies' : name in manifest.devDependencies ? 'devDependencies' : undefined;
   const pending: Array<readonly [string, Block]> = (['dependencies', 'devDependencies'] as const).flatMap(block =>
      Object.keys(manifest[block])
         .filter(name => packages.has(name))
         .map(name => [name, block] as const)
   );
   const placed = new Map<string, Block>();
   for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [name, neededBy] = next;
      const block = declared(name) ?? neededBy;
      const directory = directories.get(name);
      if (placed.get(name) === 'dependencies' || placed.get(name) === block || directory === undefined) continue;
      placed.set(name, block);
      const peers = (
         JSON.parse(readFileSync(join(root, 'packages', directory, 'package.json'), 'utf8')) as {
            peerDependencies?: Record<string, string>;
         }
      ).peerDependencies;
      pending.push(
         ...Object.keys(peers ?? {})
            .filter(peer => packages.has(peer))
            .map(peer => [peer, block] as const)
      );
   }
   const repointed = new Map<string, string>();
   for (const [name, block] of placed) {
      const dependencySpec = packages.get(name)!;
      manifest[block][name] = dependencySpec;
      repointed.set(name, dependencySpec);
   }
   // Sorted as npm writes them, so the scaffold's own format check passes.
   for (const block of ['dependencies', 'devDependencies'] as const) {
      manifest[block] = Object.fromEntries(Object.entries(manifest[block]).sort(([left], [right]) => left.localeCompare(right, 'en')));
   }
   writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
   return repointed;
}

/**
 * Assert each framework package is a real directory, named as expected, and
 * came from where its specifier says: a `file:` tarball, or exactly the
 * published version from the registry. In a workspace, a package npm nested
 * beneath the `workspace` member is the one that member resolves.
 */
function assertInstalledFrom(packages: Map<string, string>, installRoot = consumer, workspace?: string): void {
   const lock = JSON.parse(readFileSync(join(installRoot, 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, { resolved?: string }>;
   };
   for (const [name, dependencySpec] of packages) {
      const nested = workspace === undefined ? undefined : `${workspace}/node_modules/${name}`;
      const location = nested !== undefined && existsSync(join(installRoot, nested)) ? nested : `node_modules/${name}`;
      const installedDir = join(installRoot, location);
      const manifest = join(installedDir, 'package.json');
      const resolved = String(lock.packages?.[location]?.resolved);
      const installed = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')) as InstalledManifest) : undefined;
      if (!installed || lstatSync(installedDir).isSymbolicLink() || installed.name !== name) {
         throw new Error(`consumer package ${name} is missing or installed through a symlink`);
      }
      if (dependencySpec.startsWith('file:')) {
         if (!resolved.startsWith('file:')) throw new Error(`packed package ${name} was not installed from a tarball`);
      } else if (installed.version !== dependencySpec || resolved.startsWith('file:')) {
         throw new Error(`published package ${name} resolved to ${installed.version}, expected ${dependencySpec}`);
      }
   }
}

function workspaceArgs(workspace: string | undefined): string[] {
   return workspace === undefined ? [] : ['-w', workspace];
}

const WIRE_STACK_PINS: ReadonlyArray<readonly [string, string]> = [
   ['langium', '4.5.0'],
   ['vscode-jsonrpc', '10.0.2'],
   ['vscode-languageserver-protocol', '3.18.7']
];

/**
 * Assert `pins` resolved at the top of the tree, and `singles` to one physical
 * copy each among `workspace`'s dependencies when one is named, since another
 * member can hold its own.
 */
function assertSingleCopies(
   singles: string[],
   pins: ReadonlyArray<readonly [string, string]> = WIRE_STACK_PINS,
   installRoot = consumer,
   lsEnv: NodeJS.ProcessEnv = env,
   workspace?: string
): void {
   for (const [name, version] of pins) {
      const installed = JSON.parse(readFileSync(join(installRoot, 'node_modules', name, 'package.json'), 'utf8')) as InstalledManifest;
      if (installed.version !== version) throw new Error(`${name} resolved to ${installed.version}, expected ${version}`);
   }
   const physical = execFileSync('npm', ['ls', ...singles, '--all', '--parseable', ...workspaceArgs(workspace)], {
      cwd: installRoot,
      env: lsEnv,
      encoding: 'utf8'
   })
      .trim()
      .split('\n');
   for (const name of singles) {
      const copies = physical.filter(path => path.endsWith(`/node_modules/${name}`));
      if (copies.length !== 1) throw new Error(`expected one physical ${name} install, found ${copies.length}`);
   }
}

/**
 * Assert one physical 10.x `vscode-jsonrpc`. A second leaves an LSP handler's
 * framework error without its code; the 8.x copies `@eclipse-glsp/*` nest are its own.
 */
function assertOneTransport(installRoot: string, lsEnv: NodeJS.ProcessEnv, workspace?: string): void {
   const copies = execFileSync('npm', ['ls', 'vscode-jsonrpc', '--all', '--parseable', ...workspaceArgs(workspace)], {
      cwd: installRoot,
      env: lsEnv,
      encoding: 'utf8'
   })
      .trim()
      .split('\n')
      .filter(path => path.endsWith('/node_modules/vscode-jsonrpc'))
      .filter(path => (JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as InstalledManifest).version?.startsWith('10.'));
   if (copies.length !== 1)
      throw new Error(`expected one physical 10.x vscode-jsonrpc install, found ${copies.length}: ${copies.join(', ')}`);
}

const install = ['install', '--strict-peer-deps', '--no-audit', '--no-fund'];

/** One scaffold the check installs, and how. */
interface ScaffoldShape {
   readonly label: string;
   readonly heads: string;
   /** Scaffold as a member of a fresh workspace. */
   readonly monorepo?: boolean;
   /** Use the generator-langium root `init`'s tests use instead, installed before `init` runs, as an adopter's is. */
   readonly yoRoot?: boolean;
   /** Reinstall with `--omit=dev` and smoke again, as a deployment does. */
   readonly production?: boolean;
   /** The npm that runs `init` and installs; {@link SCAFFOLD_NPM} by default. */
   readonly npm?: string;
   /** The `vitest` range `init` must emit. */
   readonly vitest: string;
   /** `--grammar` arguments; the smoke drives the first, so it keeps the `my-lang` language id. */
   readonly grammars?: readonly string[];
   /** `--hosts`; a host is built and its smoke test run, the browser and Theia browser ones' in Chromium, the VS Code one's in VS Code and the Theia Electron one's in Electron. */
   readonly hosts?: string;
}

// The first entry stays the four-host shape: CI's two scaffold legs slice this list at 1.
const SCAFFOLD_SHAPES: readonly ScaffoldShape[] = [
   {
      label: 'standalone, all heads',
      heads: 'lsp,data,glsp',
      hosts: 'browser,vscode,theia-browser,theia-electron',
      production: true,
      vitest: '~4.0.18'
   },
   {
      label: 'standalone, LSP and data, two grammars',
      heads: 'lsp,data',
      grammars: ['--grammar', 'MyLang', '--language-id', 'my-lang', '--grammar', 'Other'],
      vitest: '~4.0.18'
   },
   { label: 'standalone, LSP and GLSP', heads: 'lsp,glsp', vitest: '~4.0.18' },
   // No LSP head: main.ts serves the socket heads from a workspace path, and
   // the page mounts the diagram alone and saves through it.
   { label: 'standalone, data and GLSP', heads: 'data,glsp', hosts: 'browser', vitest: '~4.0.18' },
   { label: 'standalone, LSP only', heads: 'lsp', hosts: 'browser,vscode', vitest: '~4.0.18' },
   { label: 'workspace member, all heads', heads: 'lsp,data,glsp', hosts: 'browser', monorepo: true, vitest: '~4.0.18' },
   { label: 'workspace member under its root npm, LSP only', heads: 'lsp', monorepo: true, npm: WORKSPACE_NPM, vitest: '^4.0.0' },
   // npm 11.6 or later, because the root's own `vitest` 4.1 crashes an earlier
   // one. That root declares it, so `init` shares it rather than holding one.
   {
      label: 'workspace member of a generator-langium root, LSP only',
      heads: 'lsp',
      monorepo: true,
      yoRoot: true,
      npm: WORKSPACE_NPM,
      vitest: '^4.0.0'
   }
];

/** Make the root manifest changes `init --monorepo` printed, as an adopter following them does. */
function applyPrintedRootChanges(manifestPath: string, printed: string): void {
   const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { workspaces: string[]; devDependencies?: Record<string, string> };
   const entries = /Add (?:this|these) to "workspaces" in [^\n]*\n((?: {4}"[^"]+",?\n)+)/.exec(printed)?.[1];
   if (entries !== undefined) manifest.workspaces.push(...(JSON.parse(`[${entries}]`) as string[]));
   const pins = /Add these to "devDependencies" in [^\n]*\n((?: {4}"[^"]+": "[^"]+",?\n)+)/.exec(printed)?.[1];
   if (pins === undefined) throw new Error('init --monorepo printed no root pins');
   manifest.devDependencies = { ...manifest.devDependencies, ...(JSON.parse(`{${pins}}`) as Record<string, string>) };
   writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The packed CLI installed on its own, so `init` runs from what an adopter downloads, with its framework peers packed too. */
function installPackedCli(candidates: Map<string, string>): string {
   const runner = join(scratch, 'cli-runner');
   mkdirSync(runner);
   const manifestPath = join(runner, 'package.json');
   writeFileSync(
      manifestPath,
      `${JSON.stringify({ name: 'cli-runner', private: true, dependencies: { '@hydranium/cli': candidates.get('@hydranium/cli') }, devDependencies: {} }, null, 2)}\n`
   );
   const repointed = repointFramework(manifestPath, candidates);
   run('Packed CLI install', 'npm', install, runner);
   assertInstalledFrom(repointed, runner);
   return join(runner, 'node_modules/@hydranium/cli/bin/hydranium-cli.js');
}

/** Scaffold one shape with the packed CLI, install it with the floor npm, then build, test and smoke it. */
function checkScaffoldShape(shape: ScaffoldShape, index: number, cli: string, candidates: Map<string, string>): void {
   const installRoot = join(scratch, `scaffold-${index}`);
   const projectPath = shape.monorepo ? 'packages/my-lang' : undefined;
   const project = projectPath === undefined ? installRoot : join(installRoot, projectPath);
   // The package carrying the framework dependencies, the tests and the entries
   // the smoke starts, as a path in the workspace and on disk.
   const member = projectPath === undefined ? 'server' : `${projectPath}/server`;
   const server = join(installRoot, member);
   const init = [
      cli,
      'init',
      project,
      '--name',
      'MyLang',
      '--heads',
      shape.heads,
      ...(shape.hosts === undefined ? [] : ['--hosts', shape.hosts]),
      ...(shape.grammars ?? [])
   ];
   // Every shape is a workspace, a standalone one rooted at the project: it has
   // to see its members, which the inherited setting would hide, and npm
   // refuses it for any script run inside a member.
   const installEnv = { ...process.env, npm_config_workspaces: undefined };
   const npm = shape.npm ?? SCAFFOLD_NPM;
   const shapeInstall = (label: string, args = install) =>
      run(`${shape.label}: ${label} (npm ${npm})`, 'npx', ['--yes', `npm@${npm}`, ...args], installRoot, installEnv);
   // `init` as an adopter's `npx` under that npm runs it, whatever npm runs this check.
   const initEnv = { ...env, npm_config_user_agent: `npm/${npm} node/${process.version} ${process.platform} ${process.arch}` };

   if (shape.monorepo) {
      if (shape.yoRoot) {
         cpSync(join(root, 'packages/cli/test/fixtures/yo-langium-root'), installRoot, { recursive: true });
         // The adopter's own install, so not held to this check's strict peers.
         shapeInstall('root install before init', ['install', '--no-audit', '--no-fund']);
      } else {
         mkdirSync(installRoot);
         // A root declaring a newer npm than the one installing it, which npm does not enforce.
         writeFileSync(
            join(installRoot, 'package.json'),
            `{ "name": "scaffold-workspace", "private": true, "packageManager": "npm@${WORKSPACE_NPM}", "workspaces": ["packages/*"] }\n`
         );
      }
      // Captured rather than run, so the root changes it prints can be applied.
      const printed = execFileSync('node', [...init, '--monorepo'], {
         cwd: installRoot,
         env: initEnv,
         encoding: 'utf8',
         timeout: 10 * 60_000
      });
      process.stdout.write(printed);
      applyPrintedRootChanges(join(installRoot, 'package.json'), printed);
   } else {
      run(`${shape.label}: scaffold`, 'node', init, scratch, initEnv);
   }
   const vitest = (JSON.parse(readFileSync(join(server, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string> })
      .devDependencies?.vitest;
   if (vitest !== shape.vitest) throw new Error(`${shape.label}: init emitted vitest ${vitest}, expected ${shape.vitest}`);
   // Every member declaring a framework package, so none of them fetches it from the registry.
   const members = [
      'server',
      'client',
      'vscode-servers',
      'host-browser',
      'host-vscode',
      'theia',
      'host-theia-browser',
      'host-theia-electron'
   ]
      .map(name => (projectPath === undefined ? name : `${projectPath}/${name}`))
      .filter(path => existsSync(join(installRoot, path, 'package.json')));
   const repointedBy = new Map(members.map(path => [path, repointFramework(join(installRoot, path, 'package.json'), candidates)]));
   const repointed = new Map([...repointedBy.values()].flatMap(map => [...map]));
   cpSync(join(root, 'scripts/fixtures/packed-consumer/scaffold-smoke.mjs'), join(server, 'scaffold-smoke.mjs'));
   writeFileSync(join(server, 'test/decorated.test.ts'), DECORATED_TEST);

   shapeInstall('install');
   for (const [path, packages] of repointedBy) {
      assertInstalledFrom(packages, installRoot, path);
   }
   for (const name of candidates.keys()) {
      if (
         !repointed.has(name) &&
         [installRoot, project, ...members.map(path => join(installRoot, path))].some(directory =>
            existsSync(join(directory, 'node_modules', name))
         )
      ) {
         throw new Error(`${shape.label}: installed ${name}, which the scaffold does not declare`);
      }
   }
   // GLSP's server and graph pin their protocol exactly, so a second copy means something declared another release.
   const glspSingles = shape.heads.split(',').includes('glsp') ? ['@eclipse-glsp/protocol'] : [];
   // A generator-langium root is on the same Langium, so its members share the one chain too.
   const singleCopyScope = shape.yoRoot ? undefined : member;
   assertSingleCopies(
      ['langium', 'vscode-languageserver-protocol', ...glspSingles],
      [['langium', '4.5.0']],
      installRoot,
      installEnv,
      singleCopyScope
   );
   assertOneTransport(installRoot, installEnv, singleCopyScope);
   // A standalone project builds and tests through the root scripts it emits,
   // which an adopter runs; a workspace member's project has no root of its own.
   const scriptsDir = shape.monorepo ? server : project;
   run(`${shape.label}: build`, 'npm', ['run', 'build'], scriptsDir, installEnv);
   // A member's build reaches no sibling but protocol, so `init` prints a build
   // for each further member, which an adopter follows.
   if (shape.monorepo) {
      for (const path of members.filter(path => !path.endsWith('/server'))) {
         run(`${shape.label}: build ${path}`, 'npm', ['run', 'build'], join(installRoot, path), installEnv);
      }
   }
   // Every project of every member, each at the floor adopters are told it compiles from.
   const floorCompiles: ReadonlyArray<readonly [string, string, string]> = [
      ['protocol', 'tsconfig.json', TYPESCRIPT_FLOOR],
      ['server', 'tsconfig.json', TYPESCRIPT_FLOOR],
      ['client', 'tsconfig.json', CLIENT_TYPESCRIPT_FLOOR],
      ...['worker', 'page', 'e2e'].map(name => ['host-browser', `tsconfig.${name}.json`, TYPESCRIPT_FLOOR] as const),
      ['vscode-servers', 'tsconfig.json', CLIENT_TYPESCRIPT_FLOOR],
      ...['', '.webview', '.e2e'].map(name => ['host-vscode', `tsconfig${name}.json`, CLIENT_TYPESCRIPT_FLOOR] as const),
      ['theia', 'tsconfig.json', CLIENT_TYPESCRIPT_FLOOR],
      ['host-theia-browser', 'tsconfig.e2e.json', CLIENT_TYPESCRIPT_FLOOR],
      ['host-theia-electron', 'tsconfig.e2e.json', CLIENT_TYPESCRIPT_FLOOR]
   ];
   for (const [name, tsconfig, version] of floorCompiles) {
      const directory = join(installRoot, projectPath === undefined ? name : `${projectPath}/${name}`);
      if (existsSync(join(directory, tsconfig))) {
         run(
            `${shape.label}: compile ${name}/${tsconfig} with TypeScript ${version}`,
            'npx',
            ['--yes', '-p', `typescript@${version}`, 'tsc', '--noEmit', '-p', tsconfig],
            directory,
            installEnv
         );
      }
   }
   run(`${shape.label}: tests`, 'npm', ['test'], scriptsDir, installEnv);
   // The starter files are the one emission no test reads: they have to parse
   // and link against the starter grammar, the cross-file reference included.
   run(
      `${shape.label}: validate the starter workspace`,
      'npx',
      ['hydranium-cli', 'validate', join(project, 'workspace')],
      server,
      installEnv
   );
   if (!shape.monorepo) {
      run(`${shape.label}: reflect using root configuration`, 'npx', ['hydranium-cli', 'reflect', '--json'], project, installEnv);
   }
   run(`${shape.label}: smoke`, 'node', ['scaffold-smoke.mjs', shape.heads], server, env, SMOKE_TIMEOUT_MS);
   if (shape.hosts?.split(',').includes('browser')) {
      // The scaffold's own Playwright, whose range resolves its own Chromium.
      const host = join(project, 'host-browser');
      run(`${shape.label}: browser install`, 'npm', ['run', 'test:e2e:install'], host, installEnv);
      run(`${shape.label}: browser smoke`, 'npm', ['run', 'test:e2e'], host, installEnv);
   }
   if (shape.hosts?.split(',').includes('vscode')) {
      // Downloaded and driven the way the e2e-vscode job does, with a virtual display on a Linux without one.
      const host = join(project, 'host-vscode');
      run(`${shape.label}: VS Code install`, 'npm', ['run', 'test:e2e:install'], host, installEnv);
      const headless = process.platform === 'linux' && !process.env.DISPLAY;
      const [program, args] = headless ? ['xvfb-run', ['-a', 'npm', 'run', 'test:e2e']] : ['npm', ['run', 'test:e2e']];
      run(`${shape.label}: VS Code smoke`, program, args, host, installEnv);
   }
   if (shape.hosts?.split(',').includes('theia-electron')) {
      const host = join(project, 'host-theia-electron');
      // Theia opens its window at two thirds of the screen; at `xvfb-run`'s default screen the workbench is cramped.
      const headless = process.platform === 'linux' && !process.env.DISPLAY;
      const [program, args] = headless
         ? ['xvfb-run', ['-a', '-s', '-screen 0 1920x1080x24', 'npm', 'run', 'test:e2e']]
         : ['npm', ['run', 'test:e2e']];
      run(`${shape.label}: Theia Electron smoke`, program, args, host, installEnv);
   }
   if (shape.hosts?.split(',').includes('theia-browser')) {
      const host = join(project, 'host-theia-browser');
      run(`${shape.label}: Theia browser install`, 'npm', ['run', 'test:e2e:install'], host, installEnv);
      run(`${shape.label}: Theia smoke`, 'npm', ['run', 'test:e2e'], host, installEnv);
   }
   // Last, so every build and test output is in the tree, and an output no
   // ignore file lists fails here.
   if (!shape.monorepo) {
      run(`${shape.label}: lint`, 'npm', ['run', 'lint'], project, installEnv);
      run(`${shape.label}: format check`, 'npm', ['run', 'format:check'], project, installEnv);
   }
   if (shape.production) {
      rmSync(join(installRoot, 'node_modules'), { recursive: true, force: true });
      shapeInstall('production install', ['ci', '--omit=dev', '--no-audit', '--no-fund']);
      run(`${shape.label}: smoke after the production install`, 'node', ['scaffold-smoke.mjs', shape.heads], server, env, SMOKE_TIMEOUT_MS);
   }
   process.stdout.write(`init scaffold, ${shape.label}: passed.\n`);
}

/** The shapes `--shapes` selects, all of them without it, each with its index in {@link SCAFFOLD_SHAPES}. */
function selectedShapes(): [ScaffoldShape, number][] {
   const indexed = SCAFFOLD_SHAPES.map((shape, index): [ScaffoldShape, number] => [shape, index]);
   if (shapesArgument === undefined) return indexed;
   const range = /^(\d+):(\d*)$/.exec(shapesArgument);
   if (range === null) throw new Error(`--shapes takes <start>:<end>, got "${shapesArgument}"`);
   const selected = indexed.slice(Number(range[1]), range[2] === '' ? undefined : Number(range[2]));
   if (selected.length === 0) throw new Error(`--shapes=${shapesArgument} selects none of the ${SCAFFOLD_SHAPES.length} shapes`);
   return selected;
}

/** Every scaffold shape `--shapes` selects, each scaffolded by the packed CLI. */
function checkInitScaffold(): void {
   const shapes = selectedShapes();
   const candidates = packCandidates();
   const cli = installPackedCli(candidates);
   shapes.forEach(([shape, index]) => checkScaffoldShape(shape, index, cli, candidates));
}

/** Install the bookstore consumer, optionally from the published prerelease, then compile and smoke it. */
function checkBookstoreConsumer(): void {
   mkdirSync(consumer);
   const published =
      publishedPrerelease || upgradeFromPublished
         ? publishedBaseline(upgradeFromPublished ? process.env.HYDRANIUM_UPGRADE_FROM : undefined)
         : undefined;
   if (upgradeFromPublished) {
      process.stdout.write(`Upgrading from ${published} (set HYDRANIUM_UPGRADE_FROM to repeat this run).\n`);
   }
   const candidates = publishedPrerelease ? undefined : packCandidates();
   const first = new Map([
      ...packageDirs.map(directory => [packageName(directory), published ?? candidates!.get(packageName(directory))!] as const),
      packExampleProtocol()
   ]);

   const pinned = published ? publishedRanges(published) : new Map<string, string>();
   writeConsumer(new Map([...first, ...pinned]));
   run(published ? `Prerelease resolution (${published})` : 'Candidate resolution', 'npm', install, consumer);
   if (negativeMissingPackageFile) {
      // Control mode: prove the package-file assertion is load-bearing by
      // removing a required installed manifest before validation. The command
      // is expected to fail with the package-installation error below.
      rmSync(join(consumer, 'node_modules', '@hydranium/core', 'package.json'));
   }
   assertInstalledFrom(first);

   if (upgradeFromPublished) {
      repointConsumer(new Map([...candidates!, ...[...pinned.keys()].map(name => [name, bookstoreDependency(name)] as const)]));
      run('Candidate migration to tarballs', 'npm', install, consumer);
      assertInstalledFrom(candidates!);
   }

   // The single copies are the candidate's promise; a release from before it held them only
   // through this repository's overrides, which a consumer does not get.
   if (!publishedPrerelease) {
      assertSingleCopies(['langium', 'vscode-languageserver-protocol']);
      assertOneTransport(consumer, env);
   }
   run('Consumer compile', 'npm', ['exec', '--', 'tsc', '-p', 'tsconfig.json'], consumer);
   run('Consumer LSP and data smoke', 'node', ['smoke.mjs'], consumer);
   const subject = upgradeFromPublished
      ? `Prerelease upgrade from ${published} to candidate tarballs`
      : publishedPrerelease
        ? `Published prerelease ${published} consumer`
        : 'Packed consumer';
   process.stdout.write(`${subject}: compile, LSP and data requests passed.\n`);
}

try {
   mkdirSync(tarballs);
   if (initScaffold) {
      checkInitScaffold();
   } else {
      checkBookstoreConsumer();
   }
} finally {
   if (process.env.HYDRANIUM_KEEP_PACKED_CONSUMER) {
      process.stdout.write(`Packed consumer kept at ${scratch}\n`);
   } else {
      rmSync(scratch, { recursive: true, force: true });
   }
}
