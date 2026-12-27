# Requirements for a consuming project

What your project must satisfy before `@hydranium/*` installs and compiles.
The one that surprises people is the single physical copy of Langium.

## Node 22.22.2 or newer

The packages declare this floor in `engines.node`, the oldest Node Langium
supports. Above it, Langium supports only 24.15.0 or later on 24, and 26 or
newer, which a floor cannot express: avoid Node 23, 25 and 24 below 24.15.0.

## npm 11.6 or newer, or `vitest` below 4.1

npm before 11.6, including every npm a Node 22 release bundles, crashes on a
fresh install that includes `vitest` 4.1 or later, with `Cannot read
properties of null (reading 'edgesOut')`
([npm/cli#8261](https://github.com/npm/cli/issues/8261)). `init` holds the
scaffold's `vitest` at `~4.0.18`, unless it can tell that every npm installing
the project is 11.6 or later, or a package of your workspace already declares
`vitest` 4.1 or later. Raise the hold yourself once that is true.

## One physical copy of Langium, and the wire stack pinned under it

The files `langium-cli` generates import `langium` directly, so your project
declares `langium` as well as the framework. If your declaration resolves to a
different version from the one `@hydranium/langium` depends on, npm silently
installs a second copy. Your generated code then runs on one copy and the
framework on the other:

- `tsc` fails with errors that do not name the cause, such as
  `Types have separate declarations of a private property`.
- A cancelled validation check that imports `langium` reports
  `An error occurred during validation: Symbol(OperationCancelled)`.
- The server refuses to start when your AST reflection comes from another copy.

Declare these exact versions, as `init` does:

- `langium` `4.5.0`
- `vscode-languageserver` `11.0.2`
- `vscode-languageserver-protocol` `3.18.7`
- `vscode-jsonrpc` `10.0.2`
- `vscode-languageserver-types` `3.18.6`

The LSP stack is pinned with Langium because each
`vscode-languageserver-protocol` release pins its own `vscode-jsonrpc` and
`vscode-languageserver-types` exactly. Any protocol release other than `3.18.7`
brings a second copy of each beside the ones `vscode-languageserver@11.0.2`
uses. Bump `langium` and this stack together.

With a Theia host, also pin every `@theia/*` package at one exact version.
GLSP's Theia integration accepts any Theia from 1.66, so without a pin of your
own npm installs the newest Theia beside yours. Theia 1.74 pins
`vscode-languageserver-protocol` `3.17.5`, which pins
`vscode-languageserver-types` `3.17.5`; that copy takes the top of the tree
unless you pin `3.18.6`.

With a VS Code host, also pin `vscode-languageclient` `12.0.0`. Each release
pins `vscode-languageserver-protocol` exactly, and `12.0.0` pins `3.18.7`.
Its package exports `vscode-languageclient/node`, so an import of
`vscode-languageclient/node.js` no longer resolves.

The framework's peer ranges follow the same chain. `@hydranium/core` declares
`vscode-languageserver` at `~11.0.2` and `vscode-languageserver-protocol` at
`>=3.18.7 <3.18.8`, and every head declares `vscode-jsonrpc` at `^10.0.2`. The
protocol range admits one release because each release pins its own
`vscode-jsonrpc`. If you declare a version outside a range, npm refuses the
install with `ERESOLVE` and names the required and the found version.

Pins take effect only on a from-scratch install. Deleting the lockfile alone
leaves stale nested copies behind:

```bash
rm -rf node_modules package-lock.json
npm install
```

**In a workspace,** declare the same exact pins in the root's
`devDependencies` too, as `init --monorepo` prints. Do not put them in the
root's `overrides`, which would force them on every other member. npm installs
a root's own dependencies at the top of the tree. Without them, another
member's `langium` or LSP packages can take the top, and your package gets its
own copies beside the framework's, even of the same versions.

**With yarn 1,** also declare
`"resolutions": { "**/langium/vscode-languageserver-protocol": "3.18.7" }`.
npm settles Langium's `~3.18.7` on your declared `3.18.7`. Yarn 1 nests the
newest 3.18 under `langium` instead. Do not add a resolution for
`vscode-jsonrpc`: it would force GLSP's own copy onto 10.x, and GLSP fails at
startup.

## TypeScript 5.4 or newer

The declarations of Langium and its LSP stack use `NoInfer`, which TypeScript
5.4 introduced. `skipLibCheck`, which an `init` scaffold sets, hides the errors
an older compiler reports, but those types then resolve to an error type.
Nothing in your install enforces this floor.

The `client/` package `init` emits with a diagram, the two VS Code extensions
`--hosts vscode` emits, and the Theia extension `--hosts theia-browser` or
`--hosts theia-electron` emits, need TypeScript 5.8. They are CommonJS, the
client because GLSP's client is, and require the ES protocol package, which
TypeScript allows from 5.8 under `nodenext`.

## GLSP 2.7 or newer

The GLSP heads accept `@eclipse-glsp/*` from 2.7 within major version 2. npm
refuses an older version with `ERESOLVE`, and the heads' code references GLSP
API that 2.6 does not export.

GLSP 2.7: its client imports the `@vscode/codicons` stylesheet without
declaring the package, so a page that bundles a diagram declares it. GLSP 2.8
declares it itself.

## A resolver that reads `exports`

Every 10.x release of `vscode-jsonrpc` ships an `exports` map and no `main` or
`typings` field. Under classic `moduleResolution: "Node"`, TypeScript ignores
`exports`, so it fails with
`TS2307: Cannot find module 'vscode-jsonrpc'` before reaching any Hydranium
code. `vscode-jsonrpc/node` fails the same way. The framework cannot repair
this, because the packaging is `vscode-jsonrpc`'s own. Each `@hydranium/*`
subpath is also reachable only through `exports`.

Set one of:

- `module` and `moduleResolution` both to `"NodeNext"`;
- for bundled code, `moduleResolution: "Bundler"` with `module: "ESNext"`.

`"Node16"` reads `exports` too, but `module: "Node16"` rejects a CommonJS file
that imports an ES-module `@hydranium/*` package (TS1479).

### Tools that resolve imports their own way

Some tools resolve with their own settings rather than your `tsconfig.json`.
They miss every specifier reachable only through `exports`, which `tsc`
resolves: each `@hydranium/<pkg>/<name>` subpath, and `vscode-jsonrpc` even at
its root.

**ts-jest** cannot load TypeScript 7, the compiler `init` declares. Keep it for
`tsc` and give ts-jest TypeScript 6's API under the name `typescript`:

```json
{
  "devDependencies": {
    "@typescript/native": "npm:typescript@^7.0.2",
    "typescript": "npm:@typescript/typescript6@^6.0.2"
  }
}
```

ts-jest loads `typescript` from the directory Jest runs in first. In a
workspace whose root declares TypeScript 7, put the same pair in the root's
`devDependencies`, or run Jest from the member (`npm test -w <member>`).

On its CommonJS path, ts-jest replaces `Node16`, `NodeNext` and `Bundler`
with `Node10`, which ignores `exports`, unless it is 29.4.11 or later on
TypeScript 6 with `moduleResolution` set, as above. Otherwise its type-check
reports `TS2307` for each of them. Either:

- run ts-jest 29.4.11 or later on TypeScript 6, or on the pair above, with
  `moduleResolution` set;
- or set `diagnostics: false` in the ts-jest options and keep `tsc` as your
  type-check.

A Jest test on the CommonJS path also cannot load an ES-module package, which
is every `@hydranium/*` package except `@hydranium/protocol` and the Theia
client packages: it fails with `Must use import to load ES Module`. Run Jest
under `node --experimental-vm-modules`, and either:

- use Jest 30.4 or later on Node 24.9 or later;
- or switch Jest to its ESM mode, with `extensionsToTreatAsEsm: ['.ts']` and
  ts-jest's `useESM`. From Jest 30.4, ts-jest reports no type errors there.

**eslint-plugin-import** resolves through `eslint-import-resolver-node`, so
`import/no-unresolved` reports each of them with
`Unable to resolve path to module`. In your ESLint `settings`, either:

- install `eslint-import-resolver-typescript` and set
  `'import/resolver': { typescript: true }`, which reads `exports`;
- or set
  `'import/resolver': { node: { engines: false, exportsCategory: 'require-esm' } }`,
  the `exports` rules of the Node floor above. eslint-plugin-import brings
  `eslint-import-resolver-node` 0.3.10, the first release that reads them.
  0.4.0, which you install yourself
  (`npm i -D eslint-import-resolver-node@0.4.0`), needs no setting: it reads
  them from your `engines.node`, which `init` sets. On 0.4.0,
  `exportsCategory` without `engines: false` resolves nothing.

### Why `vscode-jsonrpc@8` is not a way out

Every protocol release in the Langium chain pins a 10.x exactly, so installing
`8.x` adds a copy beside Langium's rather than replacing it.

### Several copies of `vscode-jsonrpc` in one install

The pins above settle the copy at the top of your tree. They cannot remove
nested copies: `@eclipse-glsp/*` packages bring `vscode-jsonrpc@8.2.0`, and
each GLSP package can nest its own.

A typed message (a `RequestType` or `NotificationType`) built by one copy and
sent over a connection another copy created throws
`Unknown parameter structure auto`. The framework and `vscode-languageserver`
send by method name on the connections they create. A connection your code
creates or hands over is yours to cover:

- **Wherever you hand GLSP a connection,** wrap it with `sendByMethodName` from
  `@hydranium/protocol`. Its return type matches what the receiver expects, so
  you need no cast. For a GLSP client's `connectionProvider`, use
  `glspConnection` from `@hydranium/glsp-client`, which wraps it the same way:
  that option is a union, which older TypeScript versions cannot infer the
  wrapper's type from.
- **In VS Code,** override `createConnection` on GLSP's
  `SocketGlspVscodeServer`. Build the socket connection with
  `createMessageConnection(reader, writer, logger)` and return it wrapped in
  `sendByMethodName`, as the order-flow VS Code example does. The default
  creates the connection from GLSP's own copy and takes no logger.
- **Where you send a typed message over a raw connection,** such as the data
  socket, wrap the connection the same way or send by method string.

Errors also lose information across copies. A connection keeps a thrown
`ResponseError`'s code and data only when the error comes from its own copy;
any other reaches the caller as a generic `InternalError`, and one a handler
returns is sent as a successful result. The framework builds its data and GLSP
connections from its own copy. On the LSP connection, Langium's errors and your
handlers' `@hydranium/protocol` errors keep their codes only with the exact
pins above.

Recognise errors with `isResponseError` and the `is…Error` guards from
`@hydranium/protocol`, never with `instanceof`.

## Install Hydranium's LSP connection features

Create every LSP connection with `withHydraniumLspFeatures`:

```ts
import { createConnection, ProposedFeatures } from 'vscode-languageserver/node';
import { withHydraniumLspFeatures } from '@hydranium/core/lsp';

const connection = createConnection(withHydraniumLspFeatures(ProposedFeatures.all));
```

Without it, the console reports `Sending log message failed` during normal
teardown, when a peer has already disconnected. Unexpected logging failures
stay visible. `startLanguageServer` receives a connection already created, so
it cannot add the features for you.

## A C++ toolchain for the Theia Electron host

`--hosts theia-electron` adds `@theia/electron`, which depends on
`native-keymap`. That module ships no prebuilt binary, so `npm install`
compiles it with `node-gyp`, which needs Python and a C++ compiler. On Linux it
also needs the X11 and xkbfile development headers, `libx11-dev` and
`libxkbfile-dev` on Debian and Ubuntu.

## Coding-agent skill installer

The scaffold uses `skills@1.7.6`. For the manual installation and update
commands in [Work with coding-agent skills](../guides/coding-agent-skills.md),
set the same exact installer version:

```bash
export SKILLS_INSTALLER=skills@1.7.6
```

## Related

- [Status and limitations](status.md): what the exact pin costs you.
- [Troubleshooting a server you are building](troubleshooting.md): the
  symptoms a duplicated copy produces.
