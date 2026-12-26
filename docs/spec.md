# SGFEditor React Typescript Spec 

---

## 1) Goals & Scope

### Primary goals

* Edit and review SGF game records for Go with board markup and move comments.
* Support fast board-first workflows with keyboard navigation.
* Preserve SGF fidelity where practical, including unknown SGF properties.
* Run in the browser now; also run in an Electron desktop shell (via bridge abstractions) to support file activation and double-clicking SGF files
* Maintain deterministic model behavior across replay/unwind/branching/edit-mode actions.

### Out of scope (current)

* Engine analysis.
* Online play/collaboration.
* Cloud sync.

---

## 2) Architecture

### 2.1 Layers and direction

`UI (React) -> Provider/commands (AppGlobals) -> Game management -> Model (Game/Board/Move) -> SGF parser/writer`

Directional invariant:

* **UI layer (React):** board rendering, dialogs, tree visualization, keyboard wiring.
* **Provider/command layer (`AppGlobals`):** app-level state references, command routing, host bridges.
* **Game management (`game-management`):** game creation, current game selection, MRU ordering, and game removal, using provider-supplied state accessors and callbacks.
* **Model layer (`Game`, `Board`, `Move`):** game rules, capture logic, tree structure, SGF model semantics, signals UI through callbacks.
* **SGF parse/print layer:** parsed-node ingestion and SGF generation.

### 2.2 Major modules

* `src/models/Game.ts`: game-tree operations, replay/unwind, edit mode, SGF generation.
* `src/models/Board.ts`: board occupancy, Move objects, and stone graph helpers.
* `src/models/sgfparser.ts`: parse SGF into `ParsedGame` + `Move` graph with raw properties.
* `src/models/game-management.ts`: application-level game creation, switching, and removal; does not import AppGlobals.
* `src/models/AppGlobals.tsx`: provider wiring, command routing, hotkeys, autosave/open/save orchestration.
* `src/components/*`: board, tree, dialogs.

### 2.3 Host bridge abstraction

Provider-level bridge interfaces isolate host/platform behavior:

* **FileBridge (browser implementation)**

  * `open()`: read text via File Picker (or fallback to `<input type="file">`)
  * `save(handle?, dataFn)`: write via handle if present; else trigger picker; `dataFn` evaluated only on confirm
  * `saveAs(dataFn)`: force a picker; `dataFn` evaluated on confirm
  * `pickOpenFile()` / `pickSaveFile()`: return `{ handle?, filename? } | null`
  * `readText(handle)`: read contents when you have a handle
  * `canPickFiles`: feature detect File System Access API (FS Access/OPFS)

* **AppStorageBridge (autosave/user settings)**

  * Use **OPFS** (`navigator.storage.getDirectory()`) when available; fall back to `localStorage`.
  * Store autosaves (e.g., `autosave/<hash>.sgf`) and user preferences.

* **KeyBindingBridge (global shortcuts)**

  * Register/unregister handlers; expose `commonKeyBindingsHijacked` to hint browser vs Electron.
  * In Electron (`false`), use native menu/accelerators; in browser (`true`), avoid hijacked combos.


### 2.4 UI Components

* **GoBoard**: Pure render of the board SVG (grid, hoshi, coords, stones), handles board clicks, uses context to call model ops; responsive size.
  * **Always square, as large as possible** within the left pane.
  * The right pane uses flex with a **fixed min width** and max width; the board expands to fill remaining space.
* **Sidebar**: Command buttons, status lines, uncontrolled comment textarea (via `ref`).
* **Dialogs**: Portal-based modals (new game, game info, help, confirm/save, etc.).


### 2.5 Accessibility (a11y) Checklist

* `role="dialog"`, `aria-modal="true"`, initial focus on first field; return focus to `#app-focus-root` on close.
* Buttons have `aria-label`s mirroring visible text; keyboard access for all commands.
* Board has descriptive `aria-label` (e.g., “Go board 19 by 19; Black to play; move 48”).

### 2.6 Electron host integration (current)

Electron runs the same React renderer bundle, but adds:

* **Main process** (`electron/main.ts`): creates the window, enforces single-instance behavior,
  receives OS “open this file” events, and forwards them to the renderer.
* **Preload** (`electron/preload.ts`): a small `contextBridge` API surface exposed as `window.electron`,
  plus buffering so activation events that arrive early are not lost.
* **Renderer** (`src/models/AppGlobals.tsx`): subscribes to `window.electron.onOpenFile(...)` (preload exposes window.electron.onOpenFile(handler)) and
  routes activation into the normal dirty-check + open flow.

Key points / invariants:

* **Single-instance**: subsequent launches should focus the existing window and deliver the file path
  (Windows/Linux via `second-instance`; macOS via `open-file`).
* **Activation is by absolute path**: Electron provides an on-disk path; the renderer opens it without
  showing a file picker.
* **Bridge parity**: `FileBridge`, `AppStorageBridge`, and hotkey routing keep the UI/model code
  mostly host-agnostic (browser vs Electron).

IPC messages used today:

* `app:open-file` (main -> renderer): `{ path: string }` file activation request.
* `app:final-autosave` / `app:flush-done` (main <-> renderer): shutdown handshake so the renderer can
  finish a final autosave/write before the app exits.

Packaging / installer:

* Packaging uses **electron-builder**.
* Windows builds use **NSIS** so the installer can register the `.sgf` file association.
* macOS builds use **DMG/ZIP** targets. The `.sgf` file association is emitted into the app bundle
  metadata, and Finder double-click activation is handled by Electron's `open-file` event.
* The app identity is distinct from the legacy C# app (`SGFEditor`) to avoid Start Menu / uninstall / association conflicts:
  * `build.productName = "SGFEditorR"`
  * `build.appId` is unique (reverse-DNS style)
  * `build.executableName = "SGFEditorR"`
* Build commands (see `package.json` scripts):
  * `npm run dist:win` builds a Windows NSIS installer.
  * `npm run dist:mac` builds macOS DMG/ZIP artifacts.
  * `npm run dist:mac:dir` builds an unpacked macOS app for local testing.
  * Output artifacts are written under `dist/` (e.g. `dist/SGFEditorR-setup-<version>.exe`).
* Icons:
  * Windows app/installer/association icons use a multi-size `.ico` file (PNG is not sufficient for Windows associations).

---

## 3) App state model (React/provider)

### 3.1 AppGlobals (Context)

* A thin **UI-to-model boundary** that exposes:

  * `getGame() / setGame()`
  * `getGames() / setGames()` (MRU list semantics)
  * `getDefaultGame() / setDefaultGame()`
  * `getComment() / setComment()` (uncontrolled textarea bridge)
  * `version` + `bumpVersion()` (UI redraw token)
  * Commands: `openSgf()`, `saveSgf()`, `saveSgfAs()`
  * Bridges: `fileBridge`, `appStorageBridge`, `hotkeys` (internally wired)
* **GameProvider** owns this context and wires everything up once.

### 3.2 Current-game and game list references

The app keeps mutable non-visual state in refs (`games`, `defaultGame`, `gameRef`) so command
handlers always see current values synchronously and avoid unnecessary re-renders.

The app maintains `games` and `defaultGame` using **`useRef`** instead of `useState`.
Because no visible UI element depends directly on the number or list of open games, reactivity is unnecessary and was removed to prevent redundant re-renders.  Also, command logic needs to see immediate (synchronous) changes to properly manage the games list, whether there is a default game, etc., and avoid unnecessary re-renders.  Changes can't be UI version tick based, or commands don't see immediate changes.

```ts
const gamesRef = useRef<Game[]>([]);
const defaultGameRef = useRef<Game | null>(null);
```

Access is provided through helper lambdas rather than direct mutation:

```ts
const getGames = () => gamesRef.current;
const setDefaultGame = (g: Game | null) => { defaultGameRef.current = g; };
const getDefaultGame = () => defaultGameRef.current;
```

This design simplifies global state management and aligns with React best practices for mutable but non-visual state.


### 3.3 UI invalidation

Model->UI callbacks:

* `onChange` (general paint/model update)
* `onTreeLayoutChange` (topology/layout changes)
* `onTreeHighlightChange` (highlight/focus movement)

Provider maps these to version bumps (version tick):

  * `version` is a number in context; **increment** to invalidate memoized board/status.
  * Prefer a monotonic counter (don’t rely on toggling 0/1).
  * The model never sets state directly; it calls `game.onChange?.()`; the provider maps that to `bumpVersion`.

Uncontrolled comment textarea:

  * Use `const commentRef = useRef<HTMLTextAreaElement>(null)`.
  * `getComment = () => commentRef.current?.value ?? ""`
  * `setComment = (s) => { if (commentRef.current) commentRef.current.value = s }`
  * Reason: zero re-renders on keystrokes; model reads/writes comment **on demand**.

Avoid state mutation in place:

  * For React lists (games MRU), return **new arrays** from setters.
  * Keep `gameRef.current` for long-lived current game reference; only change via `setGame(g)`.

---

## 4) Data model and invariants

### 4.1 Overview

* **Game**: overall game state (board size, players, handicap, comments, tree).

  * `FirstMove`, `CurrentMove`, `Branches` at the root
  * `onChange?: () => void` (UI invalidation callback)
  * `message?: MessageOrQuery` (UI message/query bridge)
  * `getComments?(): string` and `setComments?(s: string)` (comment textarea bridge)
  * Main ops: `makeMove`, `unwindMove`, `replayMove`, `gotoStart`, `gotoLastMove`, **branching**, cut/paste subtree, etc.
* **Board**: 2D stones array & helpers (`add/remove/hasStone`, liberties/capture helpers).
* **Board coords**: Model uses **1-based** row/col for Go vernacular; board’s underlying array is **0-based**. Helpers convert.
* **Row labels**: UI displays rows **bottom (1) → top (19)**; internal math accounts for display orientation when needed.
* **Column labels**: UI skips the letter "I" for column labels, common in Go game move coordinates to avoid confusion with "L".
* **Move**: linked nodes; `Next`, optional `Branches`, `DeadStones`, `Comments`, `Rendered`.
* **SGF Parser** (`sgfparser.ts`): returns `ParsedGame / Move` trees; helpers to lift parse properties to `Move`s.

### 4.2 `Move`

A `Move` is the primary game-tree node type and board model content type, used for:

* normal B/W moves,
* setup/edit nodes (AB/AW/AE-only),
* unrendered parsed nodes (with `parsedProperties` and `rendered=false`).

Important fields:

* tree links: `previous`, `next`, `branches`
* identity: `row`, `column`, `color`, `isPass`, `number`
* captures: `deadStones`
* transient warning suppression: `dontRepeatMoveWarning` (not saved or copied on paste)
* review markup: `comment`, `adornments`
* parse lifecycle: `rendered`, `parsedProperties`
* edit/setup state: `isEditNode`, `addedBlackStones`, `addedWhiteStones`,
  `editDeletedStones`, `isEditNodeStone`, `editParent`
* manifestation lifecycle: `isLifted`

### 4.2.1 Move lifecycle / hygiene model

`Move` objects now have a three-stage lifecycle for SGF-derived state:

1. **Parsed (raw)**
   * `rendered === false`
   * `isLifted === false`
   * `parsedProperties` contains the SGF properties as parsed (non-null, possibly `{}`)
   * modeled fields (`row`, `column`, `color`, `isPass`, `comments`, `isEditNode`, etc.)
     are not yet authoritative

2. **Lifted (intermediate, not necessarily rendered)**
   * `rendered === false`
   * `isLifted === true`
   * modeled SGF properties have been moved into live `Move` fields
   * `parsedProperties` is no longer the source of truth for modeled properties
   * `parsedProperties` may still contain:
     * edit/setup payload not yet materialized into runtime lists (`AB` / `AW` / `AE`)
     * adornment payload not yet materialized into runtime adornments
     * unknown / pass-through SGF properties
   * `parsedProperties` may be `null` when empty

3. **Rendered**
   * `rendered === true`
   * `isLifted === true`
   * live `Move` fields are authoritative for all modeled properties
   * `parsedProperties` contains only unknown / pass-through properties, if any
   * `parsedProperties` may be `null`

Core invariant:

* Once `isLifted === true`, lifted SGF properties must be read from the live `Move`,
  not from `parsedProperties`.  For game-tree moves, `rendered` implies `isLifted`.
* Lifting has no recoverable parsed-node error result.  Actual occupied-point conflicts are
  checked at replay time; this does not mean malformed property values cannot throw.

### 4.3 Branch invariants

* `branches === null` when there are 0 or 1 next moves.
* If `branches !== null`, `next` points to the selected branch head.
* New ordinary sibling continuations must differ by coordinates or recorded color; imported
  siblings are preserved.  Opposite-color siblings are not a board occupancy conflict.

### 4.4 Numbering invariants

* Normal moves are numbered from 1 along depth in the game tree.
* Sibling variations (branches) share the same move number for that depth.
* Edit/setup nodes use sentinel `number = 0`.
* Parsed move numbering is established during parse bootstrap (`setupFirstParsedMove` + renumber).
* `readyForRendering` verifies numbering.

### 4.5 isEditNode Invariant

`move.isEditNode` is authoritative once `move.isLifted` is true.  Before lifting, absence of B and W in the non-null property bag identifies an edit node, including an empty node.  Code that traverses the game tree beyond lifted moves (tree view node display, `renumberMoves()`, etc.) should call `move.isEditNodeMaybeUnrendered()`.  Root state and synthetic board stones are not parsed game-tree nodes.

### 4.6 color Invariant

move.color is only valid to test after calling liftPropertiesToMove or testing that move.rendered is true.  Code that traverses the game tree beyond rendered moves (tree view node display) should call move.colorMaybeUnrendered().

### 4.7 row and column Invariant

move.row and move.column have 1-based indexes while the board class uses 0-based behind its interface.  Move model numbers reflect how users talk about moves, such as "a move at the 3,4" or "a move at the 3,3".  Pass moves and edit node moves have indexes of board.NoIndex because they don't occur on the board.  The TreeViewNode model has a sentinel faux Move object for the start or empty board, and its indexes are -1 and -1 to distinguish from board.NoIndex.

### 4.8 StoneColor

  ```ts
  // We keep a sentinel for “no color” to represent start/pass/edit/bad nodes in
  // the tree and for UI messaging/adornments.
  export type StoneColor = "black" | "white" | "nocolor";
  export const StoneColors = {
    Black: "black",
    White: "white",
    NoColor: "nocolor",
  } as const;
  ```
---

## 5) Parse model and SGF round-trip contract

### 5.1 Parse model

Current design:

* parser returns `ParsedGame` with root `properties`
* move tree is represented directly as `Move` objects
* each node carries `parsedProperties` for SGF fidelity and to lazily reify Move via `liftPropertiesToMove` and `readyForRendering`.

**Parser output invariant:** When a `Move` comes **directly from the parser**, it starts with `row = Board.NoIndex`, `column = Board.NoIndex`, `color = NoColor`, **`isPass = false`**, `rendered = false`, `isLifted = false`, and `parsedProperties` set to the raw SGF props (possibly empty). The parser **does not** decide pass/non-pass.  (This matches `parseNodeToMove` setting `move.isPass = false`.)

Parser syntax errors report the one-based line and column plus a zero-based UTF-16 file offset.
The parser remains permissive about property values; root-specific interpretation and restrictions
remain in game creation.  Source locations are not retained on Move objects for later replay.

### 5.2 Lift contract (parsed properties to Move properties)

Must call `liftPropertiesToMove` before first render/replay of parsed nodes (must be called before `readyForRendering`).

It maps SGF properties into `Move` fields:

* B/W -> normal move semantics
* No B or W -> edit node semantics (`isEditNode`, `NoColor`, `number = 0`, pass-like coordinates).  This includes setup, comment-only, adornment-only, unknown-property-only and empty nodes.

It also advances the node from **Parsed** to **Lifted** state:

* sets `move.isLifted = true` after lifting; each parsed move is lifted exactly once
* removes modeled properties from `parsedProperties` as they are lifted
* may leave `parsedProperties` containing only:
  * unknown SGF properties
  * not-yet-materialized edit payload
  * not-yet-materialized adornment payload
* may set `parsedProperties = null` when no properties remain

**Authoritative pass decision:** `liftPropertiesToMove(move)` computes coordinates from `B[...]` or `W[...]`. If those coordinates are empty (`""` → `NoIndex`), **it sets `move.isPass = true`**; otherwise the move becomes a normal point move with concrete `row/column` and color.

Edit nodes also use `isPass = true` internally to represent `NoIndex` coordinates, but they are not actual passes and do not consume a turn.

**Constructor vs parser:** The `Move` **constructor** keeps its current behavior for user-created moves: if you construct with `row/column = NoIndex`, the constructor sets `isPass = true`. This does **not** apply to parser-created moves because the parser immediately overrides `isPass` to `false` until `liftPropertiesToMove` runs.

**Rationale:** This avoids rendering an “empty-coords” parser node as a pass by accident (e.g., pasted subtrees), and ensures the board advances only after `liftPropertiesToMove` interprets `B`/`W` properly.

### 5.2.1 Hygiene rule for lifted nodes

After `liftPropertiesToMove(...)` has run:

* `parsedProperties` is preservation/pass-through storage only
* code must not assume known modeled properties (such as `B`, `W`, `C`, etc.) are still present
* callers must treat live `Move` fields as authoritative


### 5.3 Readiness contract (`readyForRendering`)

Preconditions:

* caller already ran `liftPropertiesToMove` on target move
* for an edit node, board state reflects the parent position on the current branch;
  no stone placement is required for normal-move readiness

Responsibilities:

* normal node: no capture computation during readiness; compute `deadStones` on actual
  stone placement during play or replay
* edit node: interpret AB/AW/AE as requested final point contents and initialize the effective
  edit lists (`addedBlackStones`, `addedWhiteStones`, `editDeletedStones`) against the parent
  board; consume the setup properties without changing the board.  A null property bag
  requires no setup work.
* convert parsed adornments, and lift next/branches for future replay steps
* mark `move.rendered = true`; readiness has no nullable result or delayed parsing error.
* For parsed setup, check duplicate/conflicting row and column indexes after existing coordinate
  conversion.  Keep one request per point, preferring AW over AB over AE for contradictory
  directives (permissive SGFEditor recovery, not an SGF ordering rule).  Prepend a warning listing
  ignored directives to the node comment and mark the game dirty.  No warning for legitimate
  redundant setup requests or replacements.
* Explain otherwise unsupported edit nodes in their editable comment while preserving unknown
  properties and existing user commentary.  Generated comments use CRLF and set dirty only
  when text is added; truly empty nodes need no explanation.

Rendered-state hygiene:

* after `readyForRendering(...)`, all modeled SGF properties must be available from the live
  `Move`; normal captures depend on the actual board context at each placement
* `parsedProperties` must not be consulted for modeled SGF semantics
* `parsedProperties` may still retain only unknown/pass-through properties
* if no such properties remain, `parsedProperties` may be `null`

Constraint: do not introduce unintended persistent board mutations beyond intended replay/readiness semantics.

### 5.4 SGF write/print contract

Build `PrintNode`s from the current `Move` snapshot.  For each output node:

* start from `copyProperties(move.parsedProperties)` when present
* overlay current runtime state (comment, adornments, etc.)
* preserve unknown properties unless intentionally removed
* recurse through `next`/`branches` to serialize

Serialization hygiene rule:

* if `move.isLifted === false`, `parsedProperties` is still the parsed/raw source
* if `move.isLifted === true`, modeled SGF properties must be regenerated from live `Move` fields
* `parsedProperties` contributes only preserved unknown/pass-through properties and any
  not-yet-rendered payload that is still intentionally stored there

Node writing rules:

* normal move -> `B` or `W`
* edit node -> `AB`/`AW`/`AE` as applicable, remove any `B`/`W`.  Preserve the node even if its property bag is empty; do not invent a pass or prune it.
* SGF FF[4] setup directives describe final point contents.  For rendered edit nodes, AB/AW
  describe added stones and AE describes deletions (including interactive edit captures of
  pre-existing stones) **except at points also receiving an addition**.  AB/AW overwrite the
  point, so emitting AE at a replacement point would be invalid.  Preserve the original
  deleted Move in the model for unwind; only omit its coordinate from the print/snapshot AE list.
  Setup properties still held by unrendered nodes are preserved as parsed.
* include comments/adornments per runtime state

Save Flipped builds the same independent print representation as ordinary Save, then flips
its B/W, AB/AW/AE, TR/SQ, LB and pass-through MA coordinates exactly once per print node.
This includes properties still held by unlifted or unrendered nodes.  Passes, label text,
comments, other properties and unhandled raw coordinate forms are preserved.  The live game
is not readied, replayed or modified by flipping.

Paste snapshot contract:

* when generating parser-output moves for either same-game or cross-game paste, synthetic parser-style moves
  must begin in the same **Parsed** lifecycle state as real parser output:
  * `rendered = false`
  * `isLifted = false`
  * `isPass = false` until a later `liftPropertiesToMove(...)` determines pass vs point move
  * `parsedProperties` contains the serialized node properties
* preserve branch order, but reset each copied branching node's `next` to `branches[0]`,
  independent of the source's selected continuation

Root setup contract:

* root AB/AW remain root setup state (not an edit node)
* root board setup edits update root setup lists directly

---

## 6) Replay, unwind, and navigation

### 6.1 Replay normal move

* place the recorded move stone unless it is a pass or the point is occupied by any earlier
  stone.  In the occupied case, retain the exact board Move and advance to the separate recorded
  Move.  The board highlights the actual stone's location and color; the tree retains the
  recorded color and move.  Do not replace or recolor either object.
* on each actual placement, recompute `deadStones` with `checkForKill` before removing those
  stones and updating prisoners.  Earlier root/ancestor edits or paste may change the actual
  captures even for a rendered move.  The list must refer to the actual removed Moves so unwind
  restores them, and the prisoner change must match this replay.  Passes and moves skipped over an
  occupied point have empty `deadStones` and do not update prisoners.
* after successful replay, increment `moveCount` and set `nextColor` opposite the recorded B/W color,
  including passes and replay over an occupied point.
* same-color occupied replay is silent.  First replay over a different color displays a warning
  after committing the current position, and sets `dontRepeatMoveWarning` when issuing the warning.
  This flag does not change comments, dirty state or SGF output.
* first-time parsed nodes get readied (`rendered` = true transition)

### 6.2 Replay edit/setup node

* do not place a normal move stone
* do not change `moveCount` or `nextColor`
* On first readiness and on subsequent forward replay, normalize the effective lists against
  the parent board before applying the delta.  An earlier edit or pasted subtree can change
  the board context even if the node was already rendered.
* apply edit node board delta in strict order:
  1) deletions first -- finesses case where user removed pre-existing stone and added different color stone
  2) additions second

### 6.3 Unwind normal move

* remove stone only if not pass and the board Move is the exact recorded Move being unwound.
  `Board.removeStone()` asserts that the caller supplies the actual board Move.
* restore captured stones from `deadStones` and reverse prisoner counts only if the recorded
  stone was placed; a skipped move leaves the earlier board stone intact.
* reverse the move counter update
* derive `nextColor` from the last preceding actual B/W move (skipping edit nodes), or from the starting-board color convention if none exists.  This also handles nonalternating imported moves.

### 6.4 Unwind edit/setup node

Inverse order is required (finesses case where user removed pre-existing stone and added different color stone):

  1) remove stones added by edit node
  2) restore stones recorded in `editDeletedStones`

Neither replay nor unwind of an edit node changes `moveCount`, `nextColor` or prisoner counts.

### 6.5 Navigation and edit mode

* most commands, including navigation commands, exit edit mode first
* navigating to an edit node does not auto-enter edit mode
* the status area shows the current played-move count, with `**EDIT**` for an edit node
  and `**PASS**` only for an actual pass
* The constructor, Home, normal unwind to a position before the first played move, and interactive starting-board edits use the same starting-board turn convention: white setup stones imply Black to play; otherwise black setup or a handicap implies White; otherwise Black.  Empty setup arrays alone do not change the color.
* End relies on replay to maintain move count and turn.  Tree paths use `treeDepth` rather than played-move number.
  Both stop at a newly warned different-color conflict (including replay of that move); publish
  its current pointer, comment and UI updates before the dialog.  Repeating the navigation passes
  through the previously warned move.  If the conflict is at the destination, do not say navigation
  stopped short.  There is no dialog queue or automatic continuation.
* New interactive edit nodes have depth one greater than their parent.  Pasted subtrees are renumbered from the destination game count, with zero for edit nodes and consecutive numbers for B/W nodes; depth counts every node.

---

## 7) Edit nodes / isEditNode / setup nodes (AB/AW/AE mid-tree)

### 7.1 Intent

* Represent all non-root SGF nodes without B or W as **edit nodes** in the model (`move.isEditNode === true`), distinct from normal play moves.  Setup properties `AB`, `AW`, `AE` may change stones; comment-only, adornment-only, unknown-property-only and empty nodes need not change stones.
* Interactive edit mode (F2 / Edit button) creates or modifies setup nodes as before.  Navigating to an edit node does not enter edit mode.

### 7.2 Invariants

* `move.isEditNode` marks a non-played node and is authoritative after lifting; use `isEditNodeMaybeUnrendered()` for parsed nodes.
* Added stones in an edit session are stored as `Move`s with:
  * `isEditNodeStone = true`
  * `editParent = <edit node>` (null if edit node is root board node / Game object)
* Root setup edits are not edit nodes; root-added stones have `editParent = null`.
* `move.editDeletedStones` stores pre-existing stones removed by edit actions/captures, using
  the exact actual board Move references needed for unwind.
* The three effective edit lists describe net changes relative to the current parent board,
  not an immutable recipe of past clicks or setup properties.  On forward replay in a changed
  context they may lose redundant entries, retain existing same-color parent stones, or replace
  the old deletion reference with the new actual occupant.  A discarded redundant request
  need not reappear after a subsequent change in context.
* `move.deadStones` remains for normal move captures, not edit-node bookkeeping.
* Edit nodes do not consume turn order:
  * they do **not** increment `moveCount`
  * they do **not** change `nextColor`

### 7.3 Ordering rules (replay vs unwind)

Ordering is critical for correctness when an edit node removes and re-adds at overlapping points.

* Replay/apply edit node:
  1. Before changing the board, normalize each requested point to the net effective change.
     A replacement's addition describes the desired color; its deletion is an undo reference,
     not a separate request for an empty point.  If the parent already has that color, drop
     both entries and retain the parent object.  Missing deletions are dropped, and occupied
     points being removed or replaced record their actual occupant.
  2. Process effective deletions (including captured pre-existing stones).
  3. Process effective additions.
* Unwind edit node:
  1. Remove added stones first
  2. Restore deleted stones after

### 7.4 Entering and exiting edit mode

* F2 toggles edit mode, and shift-F2 exits
* When in edit mode, most commands first exit edit mode
* Navigating to an edit node does not enter edit mode

### 7.5 Edit click semantics

In edit mode:

* empty click -> add stone (black default, shift for white)
  * a new black or white stone records the current edit node as its owner
  * if a matching pre-existing stone was deleted during this edit node, restore the original Move object and remove it from `editDeletedStones`.  Preserve its original `deadStones` list while checking captures in the edit context, so unwinding the original played move still restores its captures.
* occupied click:
  * if added by this edit node -> remove from added list
  * otherwise -> remove and record in `editDeletedStones`
* capture handling:
  * captured edit-session stones -> remove from added lists
  * captured pre-existing stones -> append to `editDeletedStones`
* illegal no-liberty-without-capture add is illegal with user message
* prisoner counts do not change in edit mode

Parsed and pasted setup directives follow SGF FF[4] (https://red-bean.com/sgf/properties.html):
AB/AW overwrite points and AE clears them, without calculating captures or applying liberty
checks.  Interactive editing can cause captures, and those effective removals are serialized
as AE unless replaced at the same point.  A pasted edit node may have different effective
changes in its new parent context, including no-op requests or positions with no-liberty
groups; this is not an input error.  There is no need for separate capture provenance or a
persistent original setup recipe.

### 7.6 Tree rendering

* edit node renders as `E`
* no color fill and no move number for edit nodes

---

## 8) Game tree operations

### 8.1 Branch selection and reordering

* up/down arrow selects active next branch when branches exist, without replaying
* ctrl+up/down arrow reorders branch list when at branch root node after confirmation
* layout/highlight callbacks fire appropriately
* a normal continuation matches a clicked move by both coordinates and color.  If it matches,
  replay the existing move; otherwise create a branch.  Actual passes match by color, not
  edit nodes that share their pass-like coordinates.  Edit nodes are distinct continuations.
  Opposite-color moves at the same location can be sibling branches (subject to normal play
  restrictions); they are not the same logical move.

### 8.2 Cut/paste subtree contract

* cut removes current subtree after confirmation.  Keybinding: `Ctrl+X` or `Delete`. Remove the current node from the tree, unwind the model (restore captured stones), and set `_cutMove` = cut_move only if cut_move.next !== null (if delete the very last move, do not overwrite the previous cut subtree). UI invalidation and tree-layout ticks fire.  If cutting a replayed move
  that did not place its stone, notify the user after the cut that the actual board stone remains
  because it belongs to an earlier move or edit node, regardless of any prior replay warning.
* same-game paste: keybinding `Ctrl+V`; if `canPaste()` is false, show a message.
* cross-game paste: keybinding `Ctrl+Shift+V`; choose the first other open game in MRU order
  that has a cut subtree.
* both paste operations validate subtree root turn color, board occupancy, and duplicate logical
  continuations (same matching rule as play in 8.1; edit nodes never match).  Generate a fresh
  parser-style Move subtree, and lift its head.  Check the copied
  head for self-capture (normal point moves only) before insertion.  Renumber once from the
  inserted node, then `replayMove()` to ready it for rendering and update board state; tick
  UI/layout.  Captures and edit bookkeeping are computed in the destination board context.
* successful same-game insertion consumes the cut buffer; cross-game paste leaves the source
  buffer available for another paste.  Rejected paste does not consume the cut buffer.
* moves after the subtree root move may conflict with pre-existing stones on the board.  They
  replay using the occupied-point policy in 6.1; the stricter subtree-head checks remain.

---

## 9) MRU Games & Last Command

* **MRU**: games array is ordered `[most-recent, ...]`. `setGame(g)` moves it to front.
* **Ctrl+W (cycle games):** however when browswers hijack ctrl+w, shift+w rotates through the MRU games list.

  * Use `lastCommand` `{ type: 'CycleGame', cursor: number }`.
  * On each invocation, increment `cursor`, clamp to array length, pick the target index, and `setGame(target)`, then rebuild MRU.
  * Command generally reset `lastCommand` to `CommandTypes.NoMatter`.  Prompting to open files and checking dirty save of current game uses `lastCommand`, but that is legacy code now.

### Switching games and dirty state

When opening or creating a game while the current game is dirty:

* User is prompted Save / Don’t Save.
* Successful Save → autosave cleanup attempted.
* Don’t Save or cancelled Save As → autosave retained.

### Difference from app close

* Switching games preserves unsaved games and their autosaves (user may return).
* App close deletes dirty games' autosaves only when the user explicitly discards changes;
  successful saves clean up their own autosaves.

---

## 10) Tree View (React/TypeScript)

Shows tree graph of all game moves and branches, layed out in a minimal visual depth (y axis) or minimal logial tree breadth.

It is React-first UI, and there are no imperative element cleanups.  It renders from model state.

---

### 10.1 Ownership & Responsibilities

* **`models/treeview.ts`** (pure model):

  * Computes the **layout matrix** (`treeViewModel: (TreeViewNode|null)[][]`) from the `Game`.
  * No UI concerns; **does not** build click maps or manage highlights.
  * Growth policy (spec): when inserting beyond bounds, **grow matrix by \~50%** (and grow `maxRows` in lockstep). (Implementation can be incremental; keep the policy here.)

* **`components/TreeView.tsx`** (view):

  * Builds an **identity map** `Map<Move | "start", TreeViewNode>` from the layout matrix (with a `"start"` key).
  * Renders **SVG** nodes/edges; handles **scroll-to-current**.
  * **LEGACY Registers a remapper** so the model can signal `ParsedNode → Move` swaps without recomputing layout.  NO LONGER USED because ParseNode no longer exists in code, but the remapper and callback are still wired up in the code.
  * Implements **highlights** (current, next-branch, comment) and **move labeling**.

* **`Game.ts`** (model):

  * Emits **layout** vs **paint** change signals:

    * `onTreeLayoutChange()` → topology changed (new/removed/reordered nodes) → recompute layout.
    * `onTreeHighlightChange()` → highlights/scroll only → do **not** recompute layout.
  * LEGACY Emits `onParsedNodeReified(parsed, move)` during replay to eagerly remap identity in the UI.  No longer needed now that ParseNode no longer exists.

* **`AppGlobals.tsx`** (provider):

  * **Single place** that wires callbacks on a `Game` **inside `setGame(g)`** (initial game and all new ones).
  * Exposes LEGACY `setTreeRemapper(fn)` to let `TreeView` register its remap function; forwards `onParsedNodeReified` to it.  NO LONGER NEEDED now that ParseNode no longer exists, but the remapper and callback are still wired up in the code.

---

### 10.2 Versioning & Re-renders

* **Layout token**: `treeLayoutVersion`
  `getGameTreeModel(game)` is memoized on this token → **recreates** the layout matrix when topology changes.

* **Paint token**: `treeHighlightVersion / bumpTreeHighlightVersion`
  Highlights/scrolling depend on this token → **do not** recreate the layout matrix.

**Result:** paint-only changes (navigate, select next branch, toggle comment) re-render a few SVG attributes but **do not** rebuild layout or the identity map.

---

### 10.3 Data Structures & Keys

* **`treeViewModel`**: matrix of `TreeViewNode | null`.

* **Identity Map** (UI-owned):
  `Map<Move | "start", TreeViewNode>`

  * Every placed node (including Start) is keys → node.
  * `"start"` maps to a TreeViewNode at `[0,0]` cell with a sentinel `new Move(-1, -1, StoneColors.NoColor)` for convenience.  It makes walking the TreeViewNode graph uniform (all Move objects), so there is no special empty / start board object type.

* **LEGACY Remapping** (two paths, NO LONGER NEEDED now that ParseNode no longer exists, but remapper and the callback are still wired up in the code.):

  1. **LEGACY Proactive**: `Game` calls `onParsedNodeReified(parsed, move)`. The UI deletes the `parsed` key, adds `move` key, and sets `node.node = move`.  
  2. **Lazy**: UI lookups use `lookupOrRemap(key)`; if `move` isn’t found but `move.parsedNode` is, UI swaps on the spot (C# parity).

---

### 10.4 Rendering Rules (SVG)

#### Edge drawing (lines)

* Traverse the **`TreeViewNode` graph**, not the grid:

  * For each node:

    * If it has `branches`: draw an edge to **each** branch child (covers “2nd/3rd branch” diagonals).
    * Else: draw an edge to `next`.
* Draw **center → center**; stones render **above** lines so tips are hidden.
* Use `strokeLinecap="round"` and `strokeLinejoin="round"` for pleasant diagonals.
* **Line bends**: no circle/marker at bend cells (just the lines touching).

#### Node drawing (order = z-index)

1. **Current move**: filled **fuchsia** rectangle *behind* the node (for Start too).
   *No extra bolding of circles for current.*
2. **Node shape**:

   * **Move**: filled circle (`#000` black or `#fff` white).
   * **Start**: **letter “S”** centered; **no circle**.
   * **Move is isEditNode**: **letter "E"** centered; **no circle**.
3. **Label**:

   * **Move number**: `Move.number` when available.
   * Text color: white on black stones; black on white stones.
4. **Comment**: green outline rectangle.
5. **Selected next branch**: fuchsia outline rectangle, drawn **last** so it sits on top of the green comment box.

---

### 10.5 Highlight Logic

* **Current**: if `current === null`, highlight `"start"`. Otherwise resolve via `lookupOrRemap(current)` so forward navigation highlights immediately even before eager remap fires.

* **Selected next branch** (outline):
  Derive from the **placed graph**: `currentCell.next ?? currentCell.branches?.[0]` (or same logic anchored at Start when `current === null`).
  Only show the outline when there’s actually a next/branch.

---

### 10.6 Scrolling Policy

* Only scroll when the **current cell’s rect is partially out of view**.
* **Horizontal**: bias left → place node near the **left** edge.
* **Vertical**:

  * If the node is **below**: bring it near the **bottom** (leave a bottom margin).
  * If **above**: bring it near the **top**.
* No “always-center” behavior (avoids jerky UI and preserves context ahead/behind).

---

### 10.7 Click Behavior (hit testing)

* You can either:

  * Use the **matrix** directly (`grid[row][col]`) for **O(1)** hit test; or
  * Scan the **map** (exact C# parity) if you prefer the dictionary-style hit test.
* Once you find the `TreeViewNode`, you compute a path and replay via `Game` (same flow as C#).

---

### 10.8 Wiring (AppGlobals)

* **Single wiring point**: inside `setGame(g)`
  Assign:

  * `g.onChange` → `bumpVersion`
  * `g.onTreeLayoutChange` → `bumpTreeLayoutVersion`
  * `g.onTreeHighlightChange` → `bumpTreeHighlightVersion`
  * `g.onParsedNodeReified` → forward to `treeRemapperRef.current(oldKey, newMove)`
* The initial `Game` is created via `useRef(new Game())`; on mount we call `setGame(g)` to make it current and **wire** callbacks the same way we do for any new/loaded game.

---

### 10.9 Invariants & Debugging Aids

* **Invariant**: `treeViewModel[0][0]` exists and is the Start cell.
* **Assertion** (UI): if `current` isn’t found in the identity map, it usually means a topology change happened without a `onTreeLayoutChange` bump.

---

### 10.10 Appearance Parity (summary)

* Start node = **“S”** (no circle).
* Comments = green **outline** (not filled).
* Current = **filled fuchsia** block; circle stroke **unchanged**.
* Selected next branch = **fuchsia outline**; only when branches exist.
* Moves show **numbers** inside stones (fallback to column for parsed nodes).
* Diagonals for 2nd/3rd… branches via **graph traversal**, not grid adjacency.
* No black dot at bend cells.

---

## 11) Hotkeys, focus, and command routing

### 11.1 Global key policy

Provider key handler routes commands; browser-host fallback bindings are used for browser-hijacked keys.

### 11.2 Focus policy

* modal open -> disable global key routes
* editable text target -> do not consume navigation keys
* escape focuses app root for immediate keyboard control
* Use a small, focusable, visually-hidden element (or portal root) to **return focus to the app**.
* Avoid `aria-hidden` on focused ancestors; use `inert` where appropriate to prevent background focus when modal is up.


### 13.3 Edit mode policy

Most commands, especially those that change position/tree/file/game, call `exitEditMode()` first to avoid it being sticky.

---

## 14) UI behavior summary

### 14.1 Go board

* responsive SVG board
* clicks route to move/adornment/edit handlers based on modifiers and mode
* board is always square and as large as possible within the left pane, while the right pane uses flex with a fixed min width and max width,and the board expands to fill 

### 14.2 Tree view

* renders start node, move nodes, edit nodes, line bends
* current/next/comment highlights
* scroll-to-visibility behavior for current selection

### 14.3 Dialogs

* message/confirm dialog, new-game, game-info, help
* dialog focus trap and ESC behavior

#### MessageDialog (confirm with optional in-click actions)
* API: `confirmMessage(text, opts?: { title?, primary?, secondary?, onConfirm?, onCancel? }) → Promise<boolean>`
* **Transient user activation**: If a native file picker must open as a consequence of the choice, run it **inside** the button’s onClick (`onConfirm`/`onCancel`) so the browser treats it as user-initiated. Avoid calling pickers after `await` returns (old checkDirtySave legacy code).
* Primary button autofocus; `Esc` invokes `onCancel` and resolves `false`.  Each request invokes at most one callback, rejects on callback failure, and does not close a subsequent message opened by that callback.

#### NewGameDialog
* Wrapped in a `<form>` so **Enter == Create**; `Esc` cancels.
* Validates handicap (integer 0–9). Focuses first field on open.

#### GameInfoDialog
* Updates fields only on actual change; sets `isDirty` accordingly.
* Normalizes UI `\n` to model `\r\n` for the root comment.
* Invariant: `miscGameInfo` stores SGF properties if game info dialog shown and thereafter supercedes parsed properties due to possible edits; preserves unknown keys.

#### Shutdown hooks (persistence)
* **Browser**: `pagehide` triggers a best-effort final autosave.
* **Electron**: main process requests a final save; renderer performs it and signals completion.


### 14.4 Buttons

Buttons (Prev/Next/Home/End) reflect enablement:

  * **Prev** and **Home** enabled if `CurrentMove != null`.
  * **Next** and **End** enabled if `CurrentMove == null && FirstMove != null` OR `CurrentMove?.Next != null`.
  * **Branches button** shows `Branches: 0` (no highlight) or `Branches: n/m` with soft highlight when branching exists (n is current branch number, m is branches count).

### 14.5 Messaging & Queries

**MessageOrQuery** interface:

  ```ts
  export interface MessageOrQuery {
    message (msg: string): Promise<void> | void;
    confirm? (msg: string): Promise<boolean> | boolean; // true = OK
  }
  ```

**Browser impl:** wraps `alert` / `confirm`. Always **`await`** in model code so future async UIs (custom modals) drop in.

---

## 15) File I/O, dirty state, autosave

### 15.1 Dirty model

Dirty includes structural edits, metadata changes, and comment edits.  The provider owns the dirty flag.

### 15.2 Open/save flow

* open: dirty check with user -> read file -> parse -> instantiate game
* save: serialize current game model -> write through bridge
* save-as: force destination selection through bridge

### 15.3 Autosave behavior

Provider orchestrates autosave with host storage bridge, including cleanup policy after successful
save:

  * Location: `appStorage/autosave/<gameId>.sgf` (OPFS when available; else `localStorage` with base64).
  * Timing:
    * Interval autosave every **45s** while editing.
    * Inactivity autosave after **~5s** pause.
  * Autosave filename policy:
    * Unnamed games: `unnamed-new-game-autosave.sgf`.
    * Named games: insert `-autosave` before the `.sgf` extension (case-insensitive).
  * Garbage collection: delete autosaves older than **7 days** (best-effort).
  * Cleanup: after successful **Save/Save As**, delete autosave for that game.

### Autosave identity invariant

Autosave identity is derived from **file base name only**, not full path:

* Named games:
  * `<filebase>-autosave.sgf`
* Unnamed games:
  * `unnamed-new-game-autosave.sgf`

This avoids platform-specific path issues (Electron full paths vs browser handles).

### Autosave lifecycle rules

* Autosave does **not** clear `isDirty`
* Autosave is a recovery mechanism only

Autosave must be deleted when:

* user successfully performs explicit Save / Save As (not Save Flipped)
* user closes a dirty game or the app and chooses Don’t Save

Cancellation or actual save failure does not delete recovery data.  A successful write updates the file identity and clears dirty before attempting autosave cleanup; cleanup failure is a separate warning.

Autosave may remain when:

* user switches games (open / MRU rotation)
* user declines save during game switch
* user recovers an autosave (keep it until successful explicit save or deliberate discard)
* loading recovery fails (leave the existing game and MRU intact, retain the recovery file)
* autosave fails (retain dirty state, warn in status area; shutdown autosave is best effort)

### Renderer ownership

Autosave creation and deletion are **renderer responsibilities**
via `AppStorageBridge`.

Main process never manipulates autosave files directly.

Open SGF file flow:

  1. `checkDirtySave` → optional Save/Don't Save prompt; await the save and run the continuation at most once (sync or async).  Cancelling Save As continues without saving.  Actual save failure reports an error; New/Open can proceed if the user chooses Continue without Saving, but Close Game must leave the game open.
  2. Picker/file selection.  If a matching autosave exists with newer or unknown timestamp, prompt whether to recover it.
  3. Read and parse the chosen contents, then initialize a detached Game.  Set the original file identity and, if recovering the autosave, mark **dirty**.  Only then register the Game and make it current.  Cancellation is a no-op; read, parse and initialization failures leave the existing game and MRU intact and are reported.
  4. Keep a recovered autosave; remove an unused matching autosave only after the original file opens successfully.  Startup unnamed recovery likewise initializes the unsaved Game before registration.

Save game/file flow:

  * `fileBridge.save(handle?, () => serialize(game))`; if no handle, run `saveAs`.
  * On success: clear dirty, cleanup autosave.
  * Save **Flipped**: build SGF with diagonally flipped coordinates (moves & adornments) and force a **Save As** path.


### 15.4 Electron file activation (open on launch / double-click)

Electron “file activation” means the OS tells the app “open this SGF file path”, typically from:

* Windows: double-click `.sgf` in Explorer
* macOS: Finder double-click / “Open With…”
* Linux: desktop environment file association

Flow (current implementation):

1. **Main process receives the activation path (OS → main)**  
   The operating system initiates file activation.  
   Main is the only layer that talks directly to the OS.

   **Initial launch (Windows/Linux)**  
   * OS launches the app with a file path in `process.argv`.  
   * `main.ts` calls `extractSgfPathFromArgv(process.argv)` during startup.  
   * If a valid `.sgf` path is found, it becomes `pendingOpenPath`.

   **Subsequent launch (Windows/Linux)**  
   * If the app is already running, Electron emits `app.on("second-instance", (event, argv))`.  
   * The new instance immediately exits (single-instance lock).  
   * The existing instance parses `argv` and extracts the SGF path.  
   * If found:
     * focus/restore the main window
     * set `pendingOpenPath` to the path

   At this stage **main owns the activation path**, but the renderer may not yet exist
   or be ready to receive IPC.

2. **Main → renderer handoff timing (main → renderer IPC)**  
   Main is responsible for delivering activation only when the renderer can receive it.

   Implementation pattern:
   * Main waits for `BrowserWindow` creation.
   * Main waits for `webContents.did-finish-load`.
   * Once ready:
     * if `pendingOpenPath` is non-null  
       → send IPC: `webContents.send("app:open-file", { path })`
     * clear `pendingOpenPath`.

   If activation arrives *after* renderer load:
   * Main immediately sends `app:open-file`.

   **Invariant:**  
   Main never assumes renderer listeners are attached yet — it simply emits IPC when ready.

3. **Preload buffering and API surface (IPC → preload → renderer)**  
   Preload acts as a stability layer between Electron IPC and React.

   Preload responsibilities:
   * Subscribes to `ipcRenderer.on("app:open-file")` -- preload calls ipcRenderer.on to supply a callback or hook for the IPC message, so that when main calls win.webContents.send("app:open-file", filePath), the preload callback does the next two things.
   * If renderer has already registered a handler:
     * immediately forward path to renderer handler
   * If renderer has NOT yet registered:
     * store path in `pendingOpenFile` buffer

   Preload exposes:
   ```ts
   window.electron.onOpenFile(handler)

   Behavior:
   * If `app:open-file` arrives before the renderer subscribes, preload buffers the path.
   * When the renderer later calls `onOpenFile(handler)`, preload immediately delivers the buffered path once.

Renderer policy:

* Activation should behave like “Open…” command, except it never shows a file picker.
* If a dirty game is open, the user gets the same Save/Discard/Cancel choice before switching files.

---

## 15.5 App close / shutdown lifecycle (Electron)

Closing the application (e.g., clicking the window close button) is mediated by the
main process and requires coordination with the renderer.

### Close handshake (main → preload → renderer → preload → main)

1. **Main intercepts window close**
   * `win.on("close", e)` always calls `e.preventDefault()` on first entry.
   * A re-entrancy guard (`isClosing`) prevents duplicate execution.
   * `isClosing` means main has taken ownership of the current close transaction.
 

2. **Main queries renderer state**
   * IPC: `app:query-close-state`
   * Renderer returns:
     ```ts
     { dirtyCount: number, dirtyFilenames: string[] }
   * `dirtyFilenames` contains display basenames, or `"unnamed"` for games without a saved filename.
 
     ```

3. **Main decides prompt behavior**

   * If `isDirty === 0`
     → proceed to close (no prompt)

   * If `isDirty === 1`
     → show native dialog:
       * Save
       * Don’t Save
       * Cancel

   * If `dirtyCount >= 2`
     → show native dialog:
       * Save All
       * Don’t Save
       * Cancel App Closing
       * The dialog may list the dirty game basenames for user context.

4. **User choice handling**

   * **Save / Save All**
     * IPC: `app:save-before-close`
     * Renderer recomputes dirty games and saves them sequentially
     * Games with an existing save target are saved first
     * Unnamed games are saved last so any Save As dialogs happen at the end
     * Each successful save cleans up that game's residual autosave
     * If save fails or user cancels Save As → abort close and keep autosaves for unsaved games
     * A missing/failed dirty-state query or unconfirmed save does not authorize closing.
       Repeated close events during the handshake are ignored until main approves closing.

   * **Don’t Save**
     * IPC: `app:discard-autosave-before-close`
     * Renderer deletes autosaves for open games being abandoned by app close
     * Close proceeds

   * **Cancel**
     * No autosave cleanup runs
     * Close is aborted (app remains open)

### Invariants

* App close is a batch operation over all open games.
* Main process **never mutates Game state directly**.
* Main owns native close interception and prompt policy.
* Renderer owns authoritative dirty detection, save ordering, save execution, and autosave cleanup.
* Preload acts only as a relay (no business logic).
* Close is only allowed after:
  * user decision is resolved
  * any required save or cleanup completes

### Re-entrancy rule

* `isClosing` must be set **after entering handler and before async work**
* Must be reset to `false` if close is aborted
* Must not be reset on the successful path before the final `win.close()`, because the second
  `close` event should fall through naturally

## 16) Ownership matrix (practical)

* **App shell**: top-level UI composition + dialog visibility, focus root (`#app-focus-root`), overlay wiring (for example, `openNewGameDialog`).  Calls GameProvider commands via context provider.
* **Provider/AppGlobals**: command orchestration (`openSgf`, `saveSgf`, `saveSgfAs`, `newGame`), host bridges, context / reactive snapshots, `gameRef` (live pointer), `version/bumpVersion`, global keybindings routing, dirty-check + autosave prechecks.  Calls bridges (`FileBridge`, `AppStorageBridge`, `KeyBindingBridge`), model methods via `gameRef.current`, `MessageOrQuery`.  Does not touch DOM or call UI components directly (only via callbacks).
* **Game management**: creates games and manages the provider-owned games list and current selection using callbacks.  Depends on the model, not the provider.
* **Model (`Game`,`Board`, `Move`, `Adornment`)**: rules, data / model transformations, invariants, callbacks (signals UI via `onChange()`, prompts via injected `message?: MessageOrQuery`).  Calls callbacks but does not touch browser APIs, React state, bridges directly.
* **Parser/writer**: SGF parse and serialization fidelity.
* **Components**: render and user interaction only.  Calls GameProvider commands, reads reactive snapshot.  Modal infrastructure calls App shell callbacks (onClose, onCreate).

---

## 17) Coding style and working constraints

### 17.1 TypeScript/React style

* strict typing preferred; avoid `any` in model paths.
* explicit null and undefined checks over implicit assumptions.
* preserve existing local style/comments when making targeted fixes.
* avoid broad renames/rewrites unless correctness requires it.

### 17.2 Working style

* prefer tight, behavior-focused diffs.
* make invariants explicit (comments/assertions/tests).
* update spec docs when semantics/invariants change.

---

## 18) Accuracy notes and legacy cleanup policy

### 18.1 Legacy notes

Historical references to "setup node converted to pass + adornments" are legacy implementation
notes and should not define current behavior.

checkDirtySave no longer relies on `lastCommand` to skip dirty save prompt in order to keep user-initiation context to show open dialog.

Tree view no longer needs a registered remapper because we erased ParseNode from the code and no longer hot swap a Move for a ParseNode in the game tree.  The remapper and callback are still wired up in the code but not called.

Historically, `parsedBadNodeMessage` was also a parser sentinel for nodes without B/W.  Classification now derives from the raw properties before lifting and `isEditNode` after lifting.  The field and the obsolete delayed error propagation were removed in Batch C.

### 18.2 ParsedNode terminology

If older comments/docs mention `ParsedNode`, treat that as legacy language. Current runtime model
uses `Move` + `parsedProperties` and `ParsedGame` root properties.

### 18.3 Documentation policy

When behavior changes, update this spec first-class sections and keep legacy notes quarantined to
avoid mixed models in active guidance.

---

## 19) Validation checklist for edit-node changes

1. Parse SGF with mid-tree AB/AW/AE -> node appears as edit node (`E`) and replays correctly.
2. Replay edit node applies delete-first/add-second ordering.
3. Unwind edit node applies inverse ordering.
4. Edit-mode captures split between added lists and `editDeletedStones` correctly.
5. Save SGF emits AB/AW/AE for edit nodes and omits B/W on those nodes.
6. Root setup edit behavior remains root-level and does not create edit node artifacts.
7. Move numbering remains stable for normal moves, with edit nodes at sentinel 0.

---

## 20) Future cleanup backlog (non-blocking)

* Add focused regression tests.
* Review setup point-list consistency during setup-node reconstruction and destination normalization.
