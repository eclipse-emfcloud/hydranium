# `@hydranium/example-order-flow-client`

The **host-agnostic** half of the order-flow web client. Nothing here imports a
host package, so one diagram implementation is mounted by every shell:

```
order-flow-client        diagram definition + the properties model
      | over @hydranium/protocol/client (port, session, events,
      |      both halves of the post-message hop)
      | adapter
Theia   -> @hydranium/glsp-client-theia / data-client-theia / client-theia
VS Code -> @eclipse-glsp/vscode-integration + @hydranium/glsp-client,
           plus a hand-rolled data hop
Browser -> MessagePorts to heads in a web worker + @hydranium/glsp-client,
           no host framework
      |
order-flow-theia / order-flow-vscode / order-flow-browser   thin shells
```

Three shells mount this package — `order-flow-theia`, `order-flow-vscode` and
`order-flow-browser` — which is the claim the split exists to make. Each
mounts both halves, the diagram definition and the properties form, verbatim.
The browser shell is what shows them surviving a host with no extension model
and no widget framework under it.

The two heads reach their transport differently, and only one of them needs a
port. The **diagram** binds nothing transport-related: a GLSP diagram's
transport is GLSP's own `GLSPClient`, and
`IDiagramOptions.glspClientProvider` is a required field every shell already
supplies where it composes the container — the Theia and VS Code integrations
through `containerConfiguration`, the browser page directly. The **data head**
does need one, because in a VS Code webview there is no way to reach the
extension host's connection — so the port abstracts the transport hop, not
merely the protocol.

This split is a requirement, not an implementation detail. `glsp-client-theia`
is not a diagram — it is the Theia _mounting_ of one. Folding the diagram
definition into a Theia extension is the cheap path and it would leave the
framework's client tier with no adopter coverage, as well as making diagrams
look Theia-only.

## What is here

- [`src/diagram/order-flow-process-diagram-module.ts`](src/diagram/order-flow-process-diagram-module.ts)
  — the diagram definition: GLSP's default model elements plus one model/view
  registration per element type the server stamps, and
  `initializeOrderFlowProcessDiagramContainer` for a host to compose its own
  modules into.
- [`src/diagram/order-flow-process-views.ts`](src/diagram/order-flow-process-views.ts)
  and
  [`src/diagram/order-flow-process-model.ts`](src/diagram/order-flow-process-model.ts)
  — the transition arrowhead and the gateway's diamond anchoring.
- [`src/diagram/order-flow-process-tool-palette.ts`](src/diagram/order-flow-process-tool-palette.ts)
  — withdraws the palette's collapse toggle with the palette on a read-only
  canvas.
- [`src/data/order-flow-properties-model.ts`](src/data/order-flow-properties-model.ts)
  — `OrderFlowPropertiesModel`, a document-scoped properties panel minus the
  drawing. It is the framework's `WorkingCopy` plus a **policy**, which fields
  are editable, and the policy is why it lives here.
- [`src/properties/properties-form.ts`](src/properties/properties-form.ts) —
  `PropertiesForm`, the drawing half: plain DOM over the model's `fields`,
  mounted unchanged by the Theia widget, the VS Code webview and the browser
  panel alike. It is the only file here that touches the DOM. A write goes out
  on `change` — Enter or leaving the field — rather than per keystroke,
  because each write sends the whole document root (see
  [The properties model](#the-properties-model)). Until it goes, the field
  carries `data-pending` and reveals its `.field-hint`; each host styles those
  two, and a host that styles neither still gets a hidden hint rather than a
  note that never clears. **Pending means the input differs from what this form
  last WROTE into it, not from the model** — `setFields` refuses to overwrite a
  focused input, so comparing against the model would mark a field that someone
  else changed and the reader never touched.
- [`src/properties/properties-documents.ts`](src/properties/properties-documents.ts)
  — `PropertiesDocuments`, which document the panel shows: one model per
  document, the one before closed and disposed, and a document still closing
  opened only once that close has settled. All three hosts switch documents
  through it.
- [`src/properties/properties-messages.ts`](src/properties/properties-messages.ts)
  — the panel's own user-facing messages, declared once for all three hosts with
  `defineMessage`. The codes are `order-flow/<area>/<name>`, because
  `hydranium/` is reserved for the framework. A failure is resolved where it is
  raised and handed to the host, which owns the surface it lands on. A label
  the form draws is rendered through the `renderMessage` the host passes in
  `PropertiesFormOptions`, and in English when it passes none. A diagnostic
  arrives already rendered by the server, so the form draws its `message` as it
  came. Translating the rest of your language is in
  [Translate your language](../../../docs/guides/translate-your-language.md).

The palette's entries are defined on the server, in `order-flow-server`'s
[`order-flow-tool-palette-item-provider.ts`](../server/src/glsp/order-flow-tool-palette-item-provider.ts),
beside the operation handlers behind them.

Everything host-neutral and grammar-free this package stands on, from
`DataPort` to both halves of the post-message hop, is
`@hydranium/protocol/client`; how to use it is in
[Connect a data client](../../../docs/guides/connect-a-data-client.md).
`test/order-flow-post-message-transport.test.ts` drives a real data server
through `structuredClone` in both directions, including a server-initiated
push and a conflict reconcile, so `createRpcProxy` is shown to run unchanged
across a webview hop.

## The properties model

`OrderFlowPropertiesModel` is a properties panel with the drawing removed: it
loads a document, presents its editable top-level fields, writes one back, and
follows the document as it changes. A host renders `fields` and calls
`setField`, and supplies no policy. It is a `WorkingCopy` from
`@hydranium/protocol`, so an edit goes out at once, and the edits made while a
write is out go out after it as one write.

<!-- snippet-preamble
import { DataConnectionWithEvents, type DataPort } from '@hydranium/protocol';
import { OrderFlowPropertiesModel, type PropertyField } from '@hydranium/example-order-flow-client';
import type { DomainModel, LayoutModel, ProcessModel } from '@hydranium/example-order-flow-protocol';
declare const port: DataPort;
declare const uri: string;
declare const render: (fields: readonly PropertyField[]) => void;
-->

```ts
// The union of every grammar's transfer root, from the generated transfer
// model — the same union the server's `main.ts` hands the data server.
type OrderFlowTransferRoot = DomainModel | LayoutModel | ProcessModel;

const connection = new DataConnectionWithEvents<OrderFlowTransferRoot>(port);
const session = connection.createSession('order-flow-properties');
const model = new OrderFlowPropertiesModel<OrderFlowTransferRoot>(session, connection.events, uri);

await model.open();
model.onDidChange(() => render(model.fields));
const outcome = await model.setField('name', 'Fulfilment');
```

**Document-scoped, not selection-scoped**, and that is a decision. Nothing in
the framework bridges GLSP selection to a host widget, so selection is
shell-owned glue; and a transfer element carries only `$type` — no id — so the
only cross-rebuild address is a positional path, which a foreign insert
invalidates.

**Fields are derived, not declared**: every own property of the root whose value
is a string, minus `$`- and `_`-prefixed ones. So no grammar and no property
name appears in the source. The cost is that a cross-reference is presented like
any other string, because its transfer form _is_ its reference text.

`setField` sends the **whole root**, because `TransferUpdateDocumentArgs.model`
is the document root and there is no path-scoped variant — the encoder is
AST→transfer only and the parser is the decoder. So a field edit is
read-modify-write, and what keeps it from clobbering a concurrent writer is
`baseVersion` plus `reconcileWrite`, the same loop the GLSP state writes
through. A host renders each outcome differently, which is why `setField`
returns a status rather than `void`:

| Outcome       | Meaning                                                                                                                                                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `applied`     | Landed against an unchanged document.                                                                                                                                                                                                                                                                           |
| `merged`      | Raced foreign edits to _different_ fields; both intents survive.                                                                                                                                                                                                                                                |
| `conflict`    | Raced a foreign edit of the _same_ field to a different value, and was dropped while the other edits of its write still landed. Or set a field an earlier edit lost that way, a revert to the value before it included. The panel then shows the server's value. When reading it fails, the edit fails instead. |
| `ran-out`     | Each write conflicted with a foreign edit until its writes ran out, and the whole write was dropped. The panel then shows the server's values. When reading them fails, the edit fails instead.                                                                                                                 |
| `unchanged`   | Nothing was written: the panel's value already matched, or the server turned out to hold it.                                                                                                                                                                                                                    |
| `unavailable` | Nothing was written: the document was closed or deleted, a restore could not open it again, or its open's second read failed, before a write carried the edit.                                                                                                                                                  |

The panel reports a `conflict`, a `ran-out` or an `unavailable` of a document it
no longer shows through its error sink, naming the field and the document,
since its status line belongs to the next one.

The panel also warns when a field that holds a draft changes underneath it, in
[`properties-form.ts`](src/properties/properties-form.ts). When the copy
announces a change as `changed` and it moves such a field, the field carries
`data-changed` and shows its `.field-changed` note until the draft is applied,
an edit of the panel's moves the field, or the input shows the model again,
since applying the draft replaces that value. A draft that already holds the new
value warns of nothing. The note names no author, since a write of the panel's
that answers after a switch back to the document arrives as `changed` too. A
`changed` that moves a field from an edit of the panel's back to the value
drawn waits for the outcome of the panel's write. It is the panel's own when
the write fails, and another client's, which warns, when the write lands. A
`written` answer neither sets nor clears the note, so a value the server
computes for another field of the panel's write does not warn. A redraw for a
field added or removed keeps every draft, written or not.

## The contract with the server

The diagram type and the element type ids come from
[`order-flow-protocol`](../protocol/), which the server imports too, so there
is one copy to drift from. The registration table in the diagram module is
keyed by the protocol's element-type union, so an id without a model class and
a view does not compile. Both failures would otherwise be silent: an unknown
element type id renders a `MissingView` placeholder with only a browser-console
warning, and an unknown diagram type makes GLSP drop the request.
