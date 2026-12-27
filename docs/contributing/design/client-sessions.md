# Client sessions

The full contract of a client session, head by head. The adopter's view is in
[How it works](../../concepts/how-it-works.md#documents-sessions-and-saves) and
[Connect a data client](../../guides/connect-a-data-client.md); how the store
and the manager underneath share one document is in
[Model coordination](model-coordination.md).

A client session is one participant working on documents: a form, a property
view, a diagram, a script. It is identified by one client id, and that id is at
once the author label on its writes, the key it recognises its own echoes by,
and the owner of every document it has open. A session opens what it works on,
writes only what it has open, and ending it closes everything it has open.

Every open and every write through `ModelService` goes through a session; the
service itself has no open, update or save.
The editor behind the LSP head is the one participant without a session: it
opens and edits over its connection under the reserved id `language-client`.

## Starting a session

An id is unique in the process while its session is live. `createSession`
refuses, with `DuplicateClientIdError`, an id another live session holds or one
a client that is not a session has documents open under, and refuses, with
`ReservedClientIdError`, the ids in `RESERVED_CLIENT_IDS`, which the framework
keeps for its own participants. Opens are keyed by id, so two holders of one id
would share their opens, and either one's close would close the other's
documents. An ended session's id is free again; a reserved id never is. The one
way to take a live id is its resume token (see
[Over the data head](#over-the-data-head)).

Every disk write a session makes goes through `DefaultClientSession`'s
protected `persistDocument`: a `save`, a `persist`, and a diagram's save,
whichever head asked; an editor's own save and an integrity repair written
straight to disk do not. A `delete` goes through the protected
`deleteDocument` (see [Deletion](#deletion)). An override of `persistDocument`
that awaits before calling the base lets a diagram save take its documents'
texts at different moments, and a diagram that ends during the await fails the
documents not yet taken with `DocumentNotOpenError`. An override that writes
the text elsewhere instead of calling the base announces the save itself,
through `TextDocuments.notifyDidSaveTextDocument` with the text it wrote: the
disk baseline, and with it the dirty state, follows that announcement.

## Open and close

A session has a URI open once, without reference counting: a repeat open
changes nothing and keeps the first open's options, and one `close` ends it, so
two participants that each need a document open use two sessions.

## Writes need an open

`update`, `save`, `persist` and `delete` never open a document. Each fails
with `DocumentNotOpenError` unless the session has the URI open in the
synchronous step that applies or takes the text, or marks the document for
deletion, and the `baseVersion` gate, which fails with `ConflictError`, runs in
that same step. A check an await separates from the apply lets a write land on
a document the session closed meanwhile, and two writes based on one version
both apply. So a write either lands while the document is open or fails, and a
document is never reopened behind a write.

A write of a model also fails, with `DocumentSyntaxError`, when the last
build of its document has lexer or parser errors, checked in the same steps.
The model is serialized over the whole text, and a model read from such a build
lacks what the parser skipped. Blank text has nothing to lose and takes the
write. `hasSkippedText` decides this for every write check, the diagram's
too, where an undo's collision also refuses a root replaced since it was
read. The check reads the last build, not the text, so text an editor
changed since that build is judged by the build before it. A write marked
`restore` is not checked, see below. A save is never a `restore`.

A write answers with the document once it is validated, in whichever build
carried it: its update event names the writer, so a client that drops its own
echo gets the diagnostics only from the answer. `written.version` names the
version the write's text took; an answer at a later version also holds a later
edit. The first event for a version is `changed` and names its author; a later
one is `rebuilt` and names `UNKNOWN_CLIENT_ID`, since a rebuild caused by a
referenced document is news to every client.
`AstDocumentManager.attributeUpdate` decides this for every head, and
`TransferDocumentUpdateReason` names the cases that fall back.

There is one shared text per document. A save writes the session's model and
then persists the shared text, other participants' unsaved edits included; a
persist writes that text as it is, so their formatting survives. Once the text
is taken, the write completes even if the session closes the document or ends.
Writes land between a save's build and its take, so a client that marks a
version saved takes `persisted.version`, not the answered model's. Another
client's write or an integrity repair can land between a create and the read
its answer carries, so a client that writes what it created bases the write
on `created.version`, and the write conflicts instead of carrying that text
as its own. The session counts a created document as its own unsaved text
only while the create's answer and a reconnect's re-open hold the text it last
saw, and not once an event turned the document clean, or another client
changed it, while the create was out. An answer without text leaves that
count as it was. The data head's persist request waits for the build after
the write, so it can fail with the text already on disk.

The data head's updates, saves and persists, and a diagram's save, answer only
once `ModelService.settleLanguageClient` has seen the language client answer
the push of the text, or its bound passed, so a client acting on the answer
does not race that push; a session ending meanwhile does not fail them. While
the client has not answered a push a settle gave up on, later settles of the
document do not wait for it, so saves queued behind a silent client do not
each add the bound. An adopter's own save path that answers a client calls it
after the save too.

## `updateAll`

`updateAll` is all or none: every model is serialised first, then every open
check and gate runs and every text applies in one synchronous step. That relies
on `AstDocumentManager.update` applying its text before its first await; an
override that awaits first lets another write land inside the set.

## Over the data head

A data-server connection registers sessions with `createSession`, refused for a
reserved id and for one live anywhere in the server process. The exception is
`resumeToken`: a registration carrying the token an earlier registration of the
same id carried ends that session, as its connection closing would, and
registers the id afresh, so a client whose connection dropped can register
again before the server has noticed the drop. The token guards against
colliding with that session; it is not a secret, since the wire carries no
authentication, and a takeover ends the old session even when its connection
is still alive. `ModelService.createSession` takes the same token in process.

The session belongs to the connection. Every document request acts as the
session its client id names, and an id not registered on that connection fails
with the `SessionClosedError` code rather than opening anything, so a head that
serves the data protocol implements sessions. Watching needs no session.
`closeSession` ends a session as closed; the connection closing, or a takeover,
ends it as lost, which lets each document it was the last to hold wait out the
release grace (see [Last close and release](#last-close-and-release)).

## `DataSession`

`DataSession` is the client side of such a session. `closeDocument`,
`deleteDocument` and `dispose` first wait for its calls in flight, up to
`settleBeforeCloseMs`, so a save sent just before a close reaches the server
first; a client without it that closes without awaiting its save gets the
`DocumentNotOpenError` code. An open or create of a URI called while a close or
delete of it is under way is sent once that has answered, so the server takes
them in the order they were called; sent at once, an open called after a close
could reach the server first, and the document would end closed. An open
watches the document in the same request, so no event falls between the two.
A close called while the open is out may reach the server first, so the
session closes again once the open answered. A deletion event arriving while
the open is out is decided once it answers. One the server sent before it
began the open, by the answer's `sequence`, ended nothing the open made. A
later one may be of the file the open found, so the open is sent again, as
often as the protected `sendsAgain` allows. A create is not sent again: it
fails with `DocumentNotOpenError`, since sent again it would bring back the
document the other client deleted. A participant that only follows a
document uses `connection.watchDocument`, since an open would hold the
document for as long as it follows.

A deletion of a document's file closes every session's open of it, and the
session forgets the document at once, its unsaved writes with it, and unwatches
it. It does not wait for its calls in flight, as a close does: a restore in that
wait would re-open the file that is gone. It unwatches rather than closes,
because the server keeps the watch of a deleted file, and a close could end a
re-open of a re-created file still in flight. The connection hears the deletion
only when its client binds `onDocumentDeleted`. Unsaved text the document took
with it is logged, since the client hears the deletion too. A document the
session created and never saved is reported as well when the deletion names no
session: it has no file a watcher could see removed, so the deletion can only
be the release of the text a drop left behind.

A document that went while the connection was down, deleted or released with no
file behind it, reaches the session as no deletion: its restore finds the
re-open failing and a read of it answering without a model, forgets it the same
way, and tells the connection's client of the deletion under the unknown
client, naming the URI the open answered with. The server cannot: it sends a
deletion only over a live connection, and a restarted server has no memory of
what was deleted. A document the session created and never saved went because
the drop released it, not because anyone deleted it, so it also goes into the
`DATA_SESSION_UNSAVED_LOST` report.

A watch of `watchDocument` learns whether its document exists from the answer
to `watchModelDocument`: the key the server's events name the document by, and
whether one exists, taken once the watch is in place and the document loaded.
An event can still go out between the server taking the answer and sending
it, so every update, deletion and dirty event carries its position among
them, and the answer the position of the last one sent as of the moment it
was taken.
An event heard while the watch was in flight wins over the answer where its
position is past the answer's; otherwise the answer wins, as it must over a
deletion that was sent before the watch was placed and whose document was then
re-created with no update, since an update goes out only to a placed watch. A
read of the client's own would not be ordered against the watch's events.

Only a missing document answers that none exists: one that fails to load
otherwise is there all the same, and a reconnect tells no deletion of it. A
reconnect whose watch answers that no document exists tells the client of a
deletion only where the client last heard one did, so a watch of a document
not created yet tells nothing; a document created while it watches counts as
heard only through an `onDocumentUpdated` the client binds.

Under `RealpathDocumentUriPolicy` a file reached through a link keys by the
link's target whether the target is there or not, so a watch made through a
link to nothing hears the target created and is told of its deletion.

A deletion found this way goes to the client alone. The sessions do not hear
it: each finds its own losses in its own restore, which a deletion arriving
part-way through would otherwise change under it. The connection tells each
URI once per reconnect, however many sessions and watches follow it. A
document the connection follows through no session and no watch is not told,
although a live connection hears every deletion: nothing records what the
client knew of it. A client that binds no `onDocumentDeleted` is told nothing
either; a restore then reports the unsaved text a gone document took with it
(`DATA_SESSION_UNSAVED_LOST`), since nothing else tells of the loss.

The session's own `deleteDocument` ends the same way: the server sends the
deletion before it answers, and the session forgets the document on hearing
it, or on the answer when its client binds no `onDocumentDeleted`. It neither
unwatches, since the server released its watch with the delete, nor logs the
unsaved text as dropped, since its caller chose to drop it. A delete the server
refuses leaves the document open, records and all. A delete whose answer a drop
lost is unknown to the session, so its restore treats the document as any
document gone while the connection was down.

An answer counts only for the open its call was sent under. One that arrives
after a close or a deletion ended that open records nothing, even when the
document is open again by then: a check that the document is open would take
an edit made before a deletion as unsaved text of the re-created file.

After a reconnect the connection registers each session again under its id and
resume token, and the session re-opens and watches each document in one
request, under the options the server had opened it under, and puts back what
it wrote since each document's last save. It decides by text, not version: a
revert moves the version on and a restarted server numbers versions afresh, so
a version never tells whether the server still holds a write. Every document
the data head sends that it holds carries a `text.hash` of the text alone. For
each document written since its last save, the session keeps the hash its
first unsaved write was based on, and its last write with that write's answer.
After the re-open:

- A document that holds the last write needs nothing.
- A document back at the text the first unsaved write was based on, reverted
  after the grace or by a restart, gets the last write again, based on the
  re-opened version. It is an ordinary write, so an edit that lands between
  the re-open and the write makes it conflict. It is marked `restore`, so the
  server writes a model even over text that does not parse: the server took
  that model over text that parsed, so it lacks nothing, while the text it
  was based on may be lost with the restart.
- Any other document was changed by another client, and nothing is written.

Documents last written by one `updateDocuments` are written again by one, and
only when every one of them can be. No caller waits on a restore, so it reports
rather than throws or retries. What cannot be put back, a conflicting write
included, is reported once through the connection's error sink
(`DATA_SESSION_UNSAVED_LOST`) and forgotten, since a retry would overwrite
another client's edit. A document that cannot be re-opened is reported with
`DATA_SESSION_RESTORE_FAILED` and forgotten, and nothing of its set is written
again; a write that fails for another reason is reported the same way but kept,
so the next restore decides again. A write based on `'any'` has no base, so it
is reported rather than written again. The session drops a document's record
on its own save, a close, the deletion of its file, the document turning clean,
and another client writing over it while the connection holds, so the report
covers only what the drop cost. A document closed or deleted while a restore
runs is neither restored nor reported. A document another client deleted
blocks its set, as one that cannot be re-opened does, whenever its deletion
arrived: written again without it, the set would no longer be the one its
caller wrote together.

No update event tells of a change made while the connection was down, so the
session fires `onDidRestoreDocument` for each document it opened again, with
what the restore read, which is missing when that read failed, and with
`reopened: false` for one it could not open again and did not find deleted. A
client that keeps a document or its version takes them from the event. A
restarted server's numbering can match a version from before by chance, so a
version names text only with the server's epoch. The registration answers it,
every document carries it, and a write, save, persist or delete gated on a
version sends it as `baseEpoch`. The server refuses one whose epoch is not its
own with a `ConflictError`, whenever the call was made, so a version kept from
before a restart never lands on text its caller never saw. A reconnect to the
same server keeps the epoch, so a brief drop refuses nothing the server's
version gate would take. Refusing on the server rather than in the session
lets the session gate a version wherever it came from. A version from before a
restart is refused even where the restarted server holds the same text at it.
A `WorkingCopy` reconciles that refusal as it does any conflict, and a caller
of the session gets the `ConflictError` and takes the version from
`onDidRestoreDocument`. The session tells `onDidRegister` each registration's
epoch, and whether a reconnect reached another one, before any restore event,
so a client with no document open learns of a restart too.

### In Theia

`bindDataConnection` has `DataSessionStopContribution` dispose every session
when the page stops, so the server ends them as closed and releases their
documents at once, rather than ending them as lost when Theia finally drops the
connection. A session with a call in flight at the stop closes too late, and
the page's last frames can be lost under load, so the close is best effort.
The adopter's side is in
[Connect a data client](../../guides/connect-a-data-client.md#in-theia).

### `WorkingCopy`

`WorkingCopy` holds one document over a `DataSession` for a part of the UI that
edits it, such as a form. Its class doc lists what it does. This section holds
the contracts behind it.

**An edit is applied once.** Each write a session sends carries a number, taken
as it is sent, after every wait, so a write sent later numbers higher. The copy
learns its write's number through `onWrite`. Every document the server sends
names in `heldWrites` the highest number of each session's writes its model
holds. The copy writes one batch at a time and a batch lands one write at most,
so a document holds the batch out once its entry reaches the batch's first
number. The copy takes every document with `heldWrites` at once, unless it is
older than the one it shows, and applies the batch's edits on top only while the
document does not hold it. Another client's change then shows while the copy's
write is out, and an edit made on a document that holds the write is based on it
without a reread. A reconnect forgets the number before the restore runs. A
conflict's reread may wait for it while the batch is out, and the restore writes
above the refused number. A document without `heldWrites` comes from a server
that reports no writes, and may hold the write out. The copy holds such
documents while a request is out, as before `heldWrites`, and takes the newest
once a request answers with no write out, or once the first has waited
`settleWritesMs`. While a write is out, it leaves its own echo from such a
server, and an edit made on another document from it is reconciled rather than
sent. While a request is out, a dirty flag decided on older text is skipped, so
an answer built before another client's save does not mark the copy unsaved
again.

**An edit typed during the copy's own write does not conflict with it**, since
it is measured against that write as the server answered it, normalized or not.
An answer built past its `written` version holds a later write too, so unless
its model is the one the copy sent, the edit is reconciled against it.

**A dropped edit is not carried.** An edit typed during a write that a conflict
dropped edits from, or whose writes ran out, is reconciled against the server.
An edit of a field a conflict dropped conflicts, one that restates the dropped
value or reverts to the value before it included, since the server keeps the
other client's. An edit of a field the write merged does not, nor one of a
field whose writes ran out, since no other value won there.

**A write never lands on text the copy has not seen.** A restarted server
numbers versions afresh in another epoch, so it refuses a write based on a
version from before, which the copy then reconciles against the restarted
server's document. A field changed while the connection was down then reports
a conflict. The restored document carries its problems. A session that
restores without them leaves the copy the problems from before until it reads
the document again.

**A save persists only text the copy has shown**, that is taken and announced
through `onDidChange`. Whether anyone looked at it is the host's call:
`canPersist` is asked before each persist. The persist is gated on the copy's
version and epoch, and the server may answer a conflict before the push that
moved the text reaches the copy. The copy then reads the document again, takes
and announces it, and saves once more. A second conflict rejects. A disposed
copy announces nothing, so a save under way then rejects before it persists.

**A write that raced nobody reports `applied`.** A write refused and then
written again, by the server or by the copy itself on an unconfirmed base,
reports `merged` when the document it read in between differs from the one the
edit was made on, or when the write was not gated on that read. The two are
compared as models, so another client's change to the text alone, such as a
comment, counts as none, as does a change undone before the read. A write the
copy refused unsent does not count against its write limit, up to as many as
the limit.

**A change is the copy's own only when the copy can prove it.** `onDidChange`
reports `written` for the answer to a batch's write only when all of these hold:

- The write was gated on the version of the snapshot its first edit was made
  on, or of the answer to the copy's write before.
- It went through on its first attempt.
- The answer's model is at its `written` version.
- The copy then shows that answer.

An answer skipped as older, or one a held document follows, is `changed`, as is
every other answer, push and read, since an answer can be the only event that
carries another client's write. The copy's own echo of the write out is held
until the answer, since only the answer can tell it `written`. Taken at once, it
would show a value the server computes, or another client's value a merged write
brings, as `changed` first or with the next edit. The answer, as new as the echo
or newer, replaces it, and a write that fails takes it as `changed`. It waits
for the answer however long that takes, since a `settleWritesMs` bound would
announce it as `changed` after all. An echo that also holds a later write of the
copy's session, which it names as the session's highest, shows at once, since
that write is not the copy's. A batch whose edits change nothing fires only when
the root or the diagnostics changed, so a form that renders on `changed` keeps
input it has not committed yet. A form that mirrors the root then takes a
`written` root as its own edit. Comparing the root with the edit instead fails
where the server computes values. A write that fails makes the edits queued
behind it reconcile against the root before it. Once its echo or another
client's update shows that it landed, or with neither a read before their write
does, they reconcile against the root they were made on, which holds it, so a
revert of it is written. The copy takes that read as it takes any answer, so it
shows what the server holds even when their write sends nothing. When the read
fails, their edits reject with its error and nothing is written, since nothing
tells what they would replace. A field another client wrote meanwhile
conflicts. So does a field whose value the server normalized, since nothing
such a document carries tells the two apart.

**An ended open stays ended.** A close, a deletion, a restore that could not
open the document again, a failed second read of the open, a read that finds
the file gone or the end of the session ends it. Edits not yet written settle
as `unavailable`, and a late answer neither brings the document back nor undoes
an open made later. A close is final.

## Over the GLSP head

Each GLSP client session is one client session. `HydraniumGlspStorage`
registers the GLSP client id as its id when the diagram loads and hands the
session to the diagram's state as `modelSession`; GLSP's placeholder client,
`TEMPORARY_CLIENT_ID`, registers nothing. The diagram opens its source document
and each document of its write set through the session, and ending the storage
ends the session, which closes everything it has open. A document that leaves
the write set stays open until the next save, which saves and then closes it,
so leaving never reverts the diagram's unsaved edits to it.

Hydranium's Theia diagram manager keeps a diagram's client id across a reload
and a reconnect of its window, and the load carries the window's resume token
(`RESUME_TOKEN_ARG`), so a reloaded diagram takes the old session over, ending
it as lost, and reopens on its unsaved text. The window claims its id and token
as its frontend starts and hands them on only as it leaves, so a duplicated tab
resumes nothing of the original's. The adopter's side is in
[Host in Theia](../../guides/host-in-theia.md#unsaved-diagrams-and-reloads).

A load without a token whose id is held waits up to `sessionWaitMs` for the
holder to end; a load whose token does not match is not kept waiting. When the
id is still held, the diagram does not load (`DIAGRAM_SESSION_REFUSED`). Taking
the id without the token would end another participant's session, and working
beside it would share its opens, so its close would close the diagram's
documents too.

`ReconcilingMultiDocumentGlspState` writes the changed documents of the write
set in one `updateAll`, so a conflict on any of them leaves every one as it
was, and the conflict resolver handles the set as a whole; a conflict whose
refetch is unavailable fails rather than forcing the write. Session writes open
nothing, so the state opens each document through `openForWrite` first, and
every state refuses to write without a session.

A diagram save persists every document the session has open at `'any'`, since
the store already holds every client's writes; a document only another client
has open is not saved. Each save takes its texts in one step, which an
awaiting `persistDocument` override breaks (see
[Starting a session](#starting-a-session)).

## Disk writes

Every disk access of a file the framework makes on the server goes through one
queue per file, `FileSystemTaskQueue`, whichever session, head or service makes
it. Each save takes its text when it is called and writes in the order it was
called, so the file ends with the newest saved text; two writes that bypass the
queue can land in either order. Files do not wait for one another, and updates
do not wait for the queue. A build waits only for its own repair write, which
queues behind earlier saves of that file.

Code that writes a file the framework also saves runs its write through
`FileSystemTaskQueue.enqueue`. The task must not await a build, a save,
another queued task, or an open of a document no client has open, for the same
file: what it waits for queues behind it, and the file's queue stops for good.

With `coalesceSaves`, a save still waiting behind another is skipped when a
newer save of the same file queues behind it; it announces nothing and takes
the newer save's outcome.

## Editor saves

An editor behind the LSP head writes the file itself, and the server joins
that save to the file's disk queue: the answer to `willSaveWaitUntil` waits
for `settleLanguageClient`, as the other heads' saves do (see
[Writes need an open](#writes-need-an-open)), so the editor's save does not
race the push of the server's text, then for the server's writes already
queued, so the editor writes after them. The settle runs before the save
joins the queue, since it waits on a build, and a debounced change of the
document is built at once, or the settle would wait out the debounce. Past the
cap the save joins the queue while the settle still runs, so a write its build
queues waits behind the save. Server writes queued after the editor's save
wait for its `didSave`, so they land after the editor's write.
`willSaveGateMs` caps the answer and the hold each, and the answer never fails,
since VS Code stops asking for the rest of the session after repeated
timed-out or failed answers.

On `didSave` the store reads the file back through its disk queue and fires
`onDidSave` under `language-client` only when the file holds the document's
current text. The editor saves its own buffer, which lags the store while
another client's edit is on its way to it; the file, not the editor, tells
whether the shared document is on disk.

## Dirty state

`TextDocuments.isDirty(uri)` answers whether a document's text differs from its
disk baseline, the text the server last knew the file to hold. The baseline
moves only where the server reads or writes the file: a first open, a server
save, an editor save (the file as read back), a watched-file change the server
did not write, and an integrity repair written to a file some client holds. A
document from `create`, or opened on content the integrity service staged, is
therefore dirty from the start. Code that writes a file itself records it with
`setDiskBaseline`, or announces the save through `notifyDidSaveTextDocument`.

A released document is not dirty. A dirty one announces the change once the
`DocumentReleaseHandler`'s promise settles, so the announcement carries the
text the build then holds, or none when the build removed the document, failed,
or was skipped because the connection or the workspace went away.

Over the data head, a flip for an edit is sent to watchers when the text
changes, before the build that follows, so its `text.version` can be ahead of
the `model.version` a client holds; see
[Comparing the two versions](../../concepts/document-layers.md#comparing-the-two-versions).
After a reconnect, a `DataSession` takes each restored document from its
re-open, which holds a flip made while the connection was down. It reads the
document again once a write is sent again, so a document written again does
not flash clean first, and when the re-open is not the latest it knows of: a
flip or update arrived while the restore ran, the answer carries no text, or
the host passes on no flips or no updates. A diagram's dirty state is the same
answer over every document its session has open. An editor keeps a dirty flag
of its own, since LSP has none to send it.

`EditorDiskSync` exists because a server save breaks Theia's incremental save.
A server save of a document an editor shows unsaved writes the editor's text,
and Theia keeps the editor dirty; its next save applies the pending edits to
that file a second time, since its check that the file is unchanged passes
when the size is. Before each editor save, `EditorDiskSync` reads the file and,
when it holds the editor's text, drops the pending edits, so the save writes
only what changed after. `HydraniumFileService` covers the save it leaves
alone, where the file holds neither the editor's text nor the text it read: it
refuses an incremental save once the file's mtime is past the one the editor
read, and the editor writes its whole text. `bindEditorDiskSync` binds both.

## Last close and release

A close belongs to one client: it ends that client's open of the document, and
another client's open is untouched. A release belongs to the text store: it
drops the shared text it has owned since the first open, once no client holds
the document. The two coincide at the last close, unless that close came from
a lost connection: a data connection that closed, a GLSP connection that closed
under a diagram, or a session a reconnecting client took over with its resume
token. Then the release waits out `releaseGraceMs`, and meanwhile the document
is open for no client and `TextDocuments.isReleaseDeferred(uri)` answers
`true`.

Only the lost client may reclaim the text, and only within the grace of its own
loss: an open under its id in that time cancels the release. An open under any
other id, a reloaded page's new session or an editor attaching over the LSP
head included, releases the document first and then opens it as a first open
does; so does an open under a lost id whose own grace has run out. Otherwise a
client would inherit unsaved text written after it was lost. A `create` of the
URI is refused while the document waits, and the integrity service treats it
as open, so none of its unsaved text reaches disk. A close the client makes
itself, `closeSession`, and a session's `dispose()` release at once, whatever
the grace.

At the release the store drops the document's text, keeping only its version
sequence, and fires `onDidReleaseDocument` before it hands the document to the
`DocumentReleaseHandler`, so listeners act before any build the handler runs.
The default handler rebuilds the document from the file-system provider, or
removes it, discarding its last client's unsaved edits. It reads the file once
the file's disk queue has drained, so a save issued before the close is not
reverted past, and reverts under the workspace write lock, which checks again
that no client holds the document. The provider's `exists` decides, for any
scheme: an `untitled:` buffer or a `file:` document never saved is removed,
while a `virtual:` document, served from the index, survives with its edits,
so keeping it read-only is the client's job. How the provider dispatches by
scheme is in [Service placement](service-placement.md).

## Deletion

When a build reports a file deleted, every open of that file closes, except the
editor's: an editor keeps the buffer of a deleted file and goes on sending
changes for it. A session that writes the file afterwards gets
`DocumentNotOpenError`. A document waiting out the release grace is released at
once: the lost client's re-open would otherwise take its text back, and the
document would live on with no file behind it.

A session's `delete` takes that same path: it removes the file in the file's
disk queue, then has a build remove the document, and resolves once that build
has run. The open check and the `baseVersion` gate run in the step that marks
the document for deletion, and from then until the delete settles every
session's write of the document fails as not open. Without the mark, a write
landing before the build would be lost with the document, a persist queued
behind the removal would write the file back, and an update before the build
starts would turn the deletion into a change, leaving the document and every
open of it. A file that cannot be removed fails the delete and changes nothing;
a build that fails after the removal is logged, since the document is gone. The
deletion names the deleting session, and every other deletion the unknown
client. A document no build has reached yet is built first, since a build
removes only a document it has. The file removed is the one the store keys the
document by, so under `RealpathDocumentUriPolicy` a delete through a symlink
removes its target and leaves the link, which still keys by the target.

The mark refuses session writes only. A change the editor, a file watcher or a
recovery build requests before the build starts merges over the deletion, and
the document lives on with every open but the deleting session's, which the
delete closes, since its client takes the document as gone. A delete from
inside a holder of the write lock fails with `ReentrantWriteLockError` whatever
`ModelServiceOptions.allowReentrantBuilds` says, since its builds take that
lock and would wait for the holder. On Node, one from inside a request's lock
read rejects with `ReadLockWaitError` once its deletion build has waited past
the lock's grace period. The deleting session's open ends at the refusal, so
an open it makes afterwards stays. The build runs once the read ends, and the
mark lasts until that build ends.

A file watcher reports a deletion late, the server's own included, so a
report applies only where the disk agrees: the file is gone, and the document
at the URI is not one created from a session's text whose file the store has
not seen since. Otherwise it would remove a document created again at the URI,
closing every open of it. A missing disk baseline cannot stand in for that
mark, since a report that finds the file gone clears the baseline too.

A subclass calling `TextDocuments.delete(uri)` closes every open of the URI, the
editor's included, before the document is removed.

## One LSP connection per server process

The LSP head is one participant with the fixed id `language-client`, which is
why no session can take that id. It is not a session: its opens come over the
LSP connection, and an LSP disconnect ends the server process. A head in a
worker outlives its connection, and a `MessagePort` itself reports no close:
the port transport's in-band close signal does, and on it the host calls
`TextDocuments.closeLanguageClientDocuments()`, which closes the language
client's documents as a `didClose` for each would. Langium binds one LSP
connection to a shared-services tree, and the language-client state the text
store keeps is keyed by URI alone, so a server process serves one LSP
connection.

The language client's close is not a lost one, so when a page disposes both
its data connection and its worker's language client, their order decides what
a document open in both keeps. If the data connection closes last, its sessions
end as lost, and the document keeps its unsaved text for the release grace; if
the language client closes last, the document reverts at once. An editor's
`didClose` that closes a document last reverts it at once too.

## Known limits

The limits an adopter meets are in
[Status and limitations](../../adopting/status.md#unsaved-edits-are-kept-only-so-far).
These concern the editor-save gate and the disk baseline:

- A server write of a file queued before the editor's save always lands
  first, so the editor then saves over a file newer than its buffer, which VS
  Code reports as a newer file on disk and Theia as out of sync. The gate only
  makes that order certain: the conflict follows whenever the server's write
  lands first.
- The disk baseline moves only when the server reads or writes the file, or a
  watcher reports a change, so it trails a write by another process until the
  watcher's report; a server without an LSP head has no watcher. The integrity
  service reads the file before its repair write for that reason.
- `EditorDiskSync` takes the editor's text as the save calls its will-save
  listeners. Theia runs its save participants one after another, each behind
  an await, and its first one awaits before it edits, so none has changed the
  buffer by then. A participant ordered ahead of it that edits before its first
  await makes the save apply every pending edit again, unless
  `HydraniumFileService` is bound, as `bindEditorDiskSync` does, which has the
  save write the whole text, or ask when the file's size changed.
