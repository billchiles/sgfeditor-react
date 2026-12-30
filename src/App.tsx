/// App.tsx owns app UI state and composition.
/// It owns dialog visibility, where dialogs appear in the tree.
///    Holds the boolean that shows/hides each dialog (e.g., showNewGameDlg).
///    Exposes a capability to open dialogs to the provider 
///       (e.g., openNewGameDialog={() => setShowNewGameDlg(true)}).
///    Renders NewGameOverlay alongside AppContent so dialog portals sits above everything visually.
/// It renders #app-focus-root (a hidden, focusable div) so we can snap focus and global key
///    bindings work.
///
/// NewGameOverlay bridges dialog results to the model and implements the dialog’s onCreate to make
/// the new game and update current game and games MRU.
///
import { useMemo, useRef, useContext, useCallback, useState } from "react";
import GoBoard from "./components/GoBoard";
import styles from "./App.module.css";
import { GameProvider, GameContext } from "./models/AppGlobals";
import { addOrGotoGame } from "./models/game-management";
import NewGameDialog from "./components/NewGameDialog";
import MessageDialog, { type MessageRequest, type ConfirmOptions }  from "./components/MessageDialog";
import { Game } from "./models/Game";
import HelpDialog from "./components/HelpDialog";
import { HELP_TEXT } from "./components/helpText";
import GameInfoDialog from "./components/GameInfoDialog";
import TreeView from "./components/TreeView";
import { getGameTreeModel, type TreeViewNode } from "./models/treeview";
import { debugAssert } from "./debug-assert";


/// App function only provides context from GameProvider, and AppContent function spews all the UI
/// from within the context of GameContext where appGlobals is bound and available.
///
export default function App() {
  // CommentBox is what React calls an uncontrolled or unmanaged component.  The DOM holds its state.
  // You access it via commentRef.current.value.  React keeps the ref stable across renders.
  const commentRef = useRef<HTMLTextAreaElement | null>(null);
  const getComment = useCallback(() => commentRef.current?.value ?? "", []);
  // Why not this?  gpt5 says then def never updates, then setGame never updates, commentRef never
  // changes gpt5 says because it is 
  // const setComment = useCallback((s: string) => {if (commentRef.current) 
  //                                                 commentRef.current.value = s;}, []);
  const setComment = (text: string) => {
    if (commentRef.current) commentRef.current.value = text;
  };
  // New Game, Help and Game Info are foreground dialogs.  Visibility is React state, but the
  // owning command must await a promise until the dialog has finished its work or cancelled.
  // Claim the live request before applying changes so repeated Create/OK/Escape can't complete
  // it twice.  Validation that leaves a form open does not complete the request.
  type FormDialog = "new" | "help" | "info";
  const [formDialog, setFormDialog] = useState<FormDialog | null>(null);
  const formRequestRef = useRef<{ kind: FormDialog; resolve: () => void;
                                  reject: (err: unknown) => void } | null>(null);
  function openFormDialog (kind: FormDialog): Promise<void> {
    debugAssert(formRequestRef.current === null, "Only one foreground form dialog at a time.");
    return new Promise<void>((resolve, reject) => {
      formRequestRef.current = { kind, resolve, reject };
      setFormDialog(kind);
    });
  }
  function finishFormDialog (kind: FormDialog, work?: () => void): void {
    const req = formRequestRef.current;
    if (req === null || req.kind !== kind) return;
    formRequestRef.current = null;
    setFormDialog(null);
    try {
      // This is the continuation of the command that opened the form, not a new command.
      // Keep ownership until Create/OK has actually applied changes.  Reject on errors so the
      // owning command can report them and release its input barrier normally.
      if (work !== undefined) work();
      req.resolve();
    } catch (err) { req.reject(err); }
    finally { document.getElementById("app-focus-root")?.focus(); }
  }
  const [msgReq, setMsgReq] = useState<MessageRequest | null>(null);
  // This message function is what GameProvider makes available as openMessageDialog.  The
  // request holds the Promise's resolve/reject callbacks.  A button continuation may open another
  // message (e.g., an autosave prompt); closing the original request must not close the newer one.
  function message (text: string, opts?: ConfirmOptions): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => { setMsgReq({ text, opts, resolve, reject }); });
  }
  return (<GameProvider getComment={getComment} setComment={setComment}
                        openNewGameDialog={() => openFormDialog("new")}
                        openHelpDialog={() => openFormDialog("help")}
                        openGameInfoDialog={() => openFormDialog("info")}
                        openMessageDialog={message} >
            <AppContent commentRef={commentRef} />
            <NewGameOverlay open={formDialog === "new"}
                            onComplete={work => finishFormDialog("new", work)}
                            message={(t) => message(t).then(() => {})} />
            <HelpOverlay open={formDialog === "help"} onClose={() => finishFormDialog("help")}/>
            <GameInfoOverlay open={formDialog === "info"}
                             onComplete={work => finishFormDialog("info", work)} />
            <MessageDialog open={msgReq !== null} message={msgReq}
                           // Close only this request, not a newer one opened by its continuation.
                           onClose={() => setMsgReq(req => req === msgReq ? null : req)} />
          </GameProvider>
  );
} // App function


/// AppContent provides the UI within App function after App has called useContext, and appGlobals
/// is bound.  The beginning of the function is a "desctructured" shorthand for the following:
///   interface AppContentProps {
///     commentRef: React.RefObject<HTMLTextAreaElement>;
///   }
///   function AppContent(props: AppContentProps) {
///     const { commentRef } = props;
///   }
/// The App function binds commentRef, so don't need to write props.commentRef.
///
function AppContent({
  commentRef,
}: {
  // If I knew I would never reference commentRef/getComment before the UI first renders, then I
  // could write this: <AppContent commentRef={commentRef as React.RefObject<HTMLTextAreaElement>} />
  commentRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const appGlobals = useContext(GameContext);
  // Game status area definition and updating
  const g = appGlobals?.game;
  const treeViewLayout: (TreeViewNode | null)[][] =
    useMemo(() => getGameTreeModel(g as Game), [g, appGlobals!.treeLayoutVersion]);
  // useMemo's run on first render and when dependencies change.
  const statusTop = 
    useMemo(() => {
              if (!g) return "SGF Editor --"; // First render this is undefined.
              const filebase = g.filebase;
              return `SGF Editor -- ${g.isDirty ? "[*] " : ""}${filebase !== null ? filebase : ""}`;
            }, 
            [appGlobals?.version]); // narrow memo dependencies from all refs used to version tick
  const statusBottom = 
    useMemo(() => {
            // First render g is undefined.
            if (!g) return "Move 0   Black capturs: 0   White captures: 0";
            const curMove = g!.currentMove;
            // Edit nodes use pass-like coordinates and number zero, but do not consume a turn.
            let moveStr = "";
            if (curMove !== null) {
              if (curMove.isEditNode) moveStr = "**EDIT**";
              else if (curMove.isPass) moveStr = "**PASS**";
            }
            return `Move ${g.moveCount} ${moveStr}  Black captures: ${g.blackPrisoners}   ` +
                   `White captures: ${g.whitePrisoners}`;
            }, 
            [appGlobals?.version] // narrow memo dependencies from all refs used to version tick
  );
  //
  // Rendering ...
  return (
    <>
      {/* Focus target used when pressing Esc to ensure all keybindings are working.
          I could add to GoBoard tabIndex={-1} and an id instead of this div.
          Tabindex -1 programmatically sets focus but user can't tab-nav to it.
          Keep this outside the inert command content so a command can return focus here even
          before its async work completes.  The global key handler blocks keys while busy. */}
      <div
        id="app-focus-root"
        tabIndex={-1}
        style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", outline: "none" }}
        aria-hidden={undefined}
      />
    <div id="app-command-content" className={styles.appShell}>
      {/* Go Board */}
      <div className={styles.leftPane}>
        <GoBoard responsive useStonesAndGrain /> 
      </div>

      {/* RIGHT: Sidebar */}
      {/* Make sidebar a flex column and allow inner scroll areas to size properly */}
      <aside className={styles.rightPane} style={{ display: "flex", flexDirection: "column", 
                        minHeight: 0, minWidth: 0 }}>
        {/* 1) Command buttons panel */}
        <div className={styles.panel}>
          <div className={styles.buttonRow}>
            <button className={styles.btn} 
                    onClick={() => { void appGlobals?.newGame(); }}
                    title="Alt-n">
              New
            </button>
            <button
              className={styles.btn}
              onClick={() => { void appGlobals?.openSgf(); }}
            >
              Open
            </button>
            <button
              className={styles.btn}
              onClick={() => { void appGlobals?.saveSgf(); }}
              title="c-s"
            >
              Save
            </button>
            <button
              className={styles.btn}
              onClick={() => { void appGlobals?.saveSgfAs(); }} // calls saveAsCommand via provider
              title="c-shift-s"
            >
              Save As…
            </button>
            {/* <button
              className={styles.btn}
              onClick={() => { appGlobals?.showGameInfo?.(); }}
              title="c-i"
            >
              Game Info…
            </button> */}
            <button
              className={styles.btn}
              onClick={() => { void appGlobals?.showHelp(); }}
              title="F1"
            >
              Help
            </button>
            <button
              className={`${styles.btn} ${g && g.editMode ? styles.btnBranchActive : ""}`}
              title="Toggle edit move mode (F2)"
              onClick={() => {
                if (appGlobals === null) return;
                void appGlobals.runCommand(() => appGlobals.getGame().toggleEditMode());
              }}>
              AB/AW
            </button>
          </div>
          <div className={styles.buttonRow}>
            <MoveNavCommandButtons/>
          </div>
        </div>

        {/* 2) Two-line status (file name on line 1; move/captures on line 2) */}
        <div className={styles.panel}>
          <div className={styles.status}>
            <div className={styles.statusTop} title={statusTop}>{statusTop}</div>
            <div className={styles.statusBottom}>{statusBottom}</div>
            {appGlobals?.autoSaveWarning != null &&
              <div role="status" style={{color: "#a33"}} title={appGlobals.autoSaveWarning}>
                {appGlobals.autoSaveWarning.split("\n")[0]}
              </div>}
          </div>
        </div>

        {/* 3+4) Comment + Tree grouped so we can control their relative heights */}
        <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column", gap: 8 }}>
          {/* 3) Comment editor — ~40% of the available sidebar height */}
          <div
            className={styles.panel}
            style={{ display: "flex", minHeight: 0, minWidth: 0, padding: 0, flex: "0 0 40%" }}
          >
            <textarea
              className={styles.commentBox}
              ref={commentRef}
              placeholder="Add a comment for the current move…"
              defaultValue=""
              style={{
                flex: 1,
                width: "100%",
                maxWidth: "100%",
                minWidth: 0,
                minHeight: 0,
                boxSizing: "border-box",
                resize: "vertical"
              }}
              onBlur={() => {
                // Capture the live displayed game, not the render-time game.  A command may
                // explicitly blur this textarea to protect it during an async operation.
                if (appGlobals === null) return;
                const current = appGlobals.getGame();
                if (current.saveCurrentComment()) {
                  current.onChange();
                  current.onTreeHighlightChange();
                }
              }}
            />
          </div>

          {/* 4) Game tree — remaining ~60% */}
          <div
            className={styles.panel}
            style={{ flex: "1 1 60%", minHeight: 0, minWidth: 0, padding: 0, display: "flex" }}
          >
            <TreeView treeViewModel={treeViewLayout} current={g!.currentMove} />
          </div>
        </div>
      </aside>
      {/* Portal-based modal dialogs live outside normal stacking/context.  Dialog owns its state. */}
      {/* Ended up moving Dialog to <App/> so provider can open it via openNewGameDialog) */}
    </div>
    </>
  );
} // AppContent()

///
//// Dialog Overlays to 

/// Renders the New Game dialog inside the game provider's context.  onComplete claims the
/// dialog request before running Create's model changes, and resolves the owning command after.
function NewGameOverlay ({ open, onComplete, message, }:
                         { open: boolean; onComplete: (work?: () => void) => void;
                           message: (text: string) => Promise<void>; }) {
  const appGlobals = useContext(GameContext);
  if (appGlobals === null) return null;
  return (
    <NewGameDialog
      open={open}
      onClose={() => onComplete()}
      onCreate={({ white, black, handicap, komi }) => onComplete(() => {
        const g = new Game(19, handicap, komi.trim());
        g.playerWhite = white;
        g.playerBlack = black;
        addOrGotoGame({ g }, appGlobals.getGame(), appGlobals.getGames(), appGlobals.setGame,
                      appGlobals.setGames, appGlobals.getDefaultGame, appGlobals.setDefaultGame);
      })}
      defaults={{
        handicap: 0, //appGlobals.getGame().handicap ?? 0,
        komi: appGlobals.getGame().komi ?? "6.5",
      }}
      message={message}
    />
  );
}

/// Renders Help dialog inside gameprovider's context.
function HelpOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <HelpDialog open={open} onClose={onClose} text={HELP_TEXT} />;
}

/// Renders the Game Info dialog inside the provider's context and applies line-by-line diffs like C#.
function GameInfoOverlay({ open, onComplete }:
                        { open: boolean; onComplete: (work?: () => void) => void }) {
  const app = useContext(GameContext);
  if (app === null) return null;
  const g = app.game;
  if (!g) return null;
  return (
    <GameInfoDialog
      open={open}
      onClose={() => onComplete()}
      game={g}
      onConfirm={(dlgFields) => onComplete(() => {
        // The command owns the form until the user confirms or cancels.  Use the live accessor
        // for the handler; the render-time game above is for painting the form.
        const g = app.getGame();
        // See what changed and save to model.
        if (dlgFields.playerBlack !== g.playerBlack) 
          { g.playerBlack = dlgFields.playerBlack; g.isDirty = true; }
        if (dlgFields.playerWhite !== g.playerWhite) 
          { g.playerWhite = dlgFields.playerWhite; g.isDirty = true; }
        if (dlgFields.komi !== g.komi) { g.komi = dlgFields.komi; g.isDirty = true; }
        // React randomly changed text line endings, so normalize them, and display if board start
        const uiCRLF = dlgFields.comments.replace(/\r?\n/g, "\r\n");
        if (uiCRLF !== g.comments) {
          g.comments = uiCRLF;
          g.isDirty = true;
          if (g.currentMove === null) app!.setComment(uiCRLF);
        }
        // Misc SGF props we pass through -- BR/WR/BT/WT/RU/DT/TM/EV/PC/GN/ON/RE
        const props: Record<string, string[]> = g.miscGameInfo!; // Filled in on dialog launch.
        const saveOrDelete = (k: string, dlgValue: string) => {
          if (k in props) { // if k had a value in g.miscGameInfo ...
            if (dlgValue !== props[k][0]) { // If dialog different, keep its value.
              if (dlgValue === "") 
                delete props[k]; // However, if user deleted it, then remove it from model.
              else
                props[k] = [dlgValue];
              g.isDirty = true;
            }
          } else if (dlgValue !== "") { // No value in game model, and dialog has value, so keep it.
            props[k] = [dlgValue];
            g.isDirty = true;
          }
          //if (v && v.trim() !== "") props[k] = [v.trim()]; else delete props[k];
        };
        saveOrDelete("BR", dlgFields.BR); saveOrDelete("WR", dlgFields.WR);
        saveOrDelete("BT", dlgFields.BT); saveOrDelete("WT", dlgFields.WT);
        saveOrDelete("RU", dlgFields.RU); saveOrDelete("DT", dlgFields.DT); 
        saveOrDelete("TM", dlgFields.TM);
        saveOrDelete("EV", dlgFields.EV); saveOrDelete("PC", dlgFields.PC);
        saveOrDelete("GN", dlgFields.GN); saveOrDelete("ON", dlgFields.ON); 
        saveOrDelete("RE", dlgFields.RE); // should confirm form is b+2, b+2.5, b+resign, etc. format.
        // Signal UI updates in case some edit is visible, like game comment or future proofing.
        g.onChange();
      })}
    />
  );
} // GameInfoOverlay() 

function MoveNavCommandButtons() {
  const app = useContext(GameContext);
  debugAssert(app !== null, "Anytime MoveNavCommandButtons() runs, GameContext is initialized?!!");
  // Use app.game to determine button availability when rendering.  React re-renders this component
  // when the game or version changes.  The command callbacks use app.getGame() to fetch the live
  // game from gameRef.current.  This closes over a ref rather than a value in React code because
  // the ref's current property can change independently of React rendering and recreating closures
  // (possible race condition).  Recheck whether navigation is possible using the live game after
  // runCommand accepts the command, since button availability was determined using the game state
  // at the time of the last render.
  const game = app.game;
  const canPrev = game.canUnwindMove(); // !!game?.canUnwindMove(); -> excessively defensive gpt5
  const canNext = game.canReplayMove();
  // home, prev, next, end buttons
  const onHome = useCallback(() => {
    void app.runCommand(() => {
      const game = app.getGame();
      if (! game.canUnwindMove()) return;
      if (game.editMode) game.exitEditMode();
      game.gotoStart(); // signals onchange
    });
  }, [app]);
  const onPrev = useCallback(() => {
    void app.runCommand(() => {
      const game = app.getGame();
      if (! game.canUnwindMove()) return;
      if (game.editMode) game.exitEditMode();
      game.unwindMove(); // unwindmove call onchange and always returns a move
    });
  }, [app]);
  const onNext = useCallback(() => {
    void app.runCommand(async () => {
      const game = app.getGame();
      if (! game.canReplayMove()) return;
      if (game.editMode) game.exitEditMode();
      await game.replayMove();
      app.bumpVersion(); // call this because captured stones changes board.
      app.bumpTreeHighlightVersion();
    });
  }, [app]);
  const onEnd = useCallback(() => {
    void app.runCommand(() => {
      const game = app.getGame();
      if (! game.canReplayMove()) return;
      if (game.editMode) game.exitEditMode();
      return game.gotoLastMove(); // signals onchange
    });
  }, [app]);
  // Branches reporting button
  // Need to declare next two vars so they are in scope for branchesLabel computation.
  let branchesCount = 0;
  let currentIndex = 0; // 1-based when present for end user model
  if (game) {
    const startBoard = game.currentMove === null;
    const branches = startBoard ? game.branches : game.currentMove!.branches;
    if (branches !== null) {
      branchesCount = branches.length;
      const selectedNext = startBoard ? game.firstMove : game.currentMove!.next;
      const idx = branches.findIndex((b) => b === selectedNext);
      currentIndex = idx + 1;
    }
  }
  const hasBranches = branchesCount >= 2; // branches var is not in scope now.
  const branchesLabel = hasBranches ? `Branches: ${currentIndex}/${branchesCount}` : "Branches: 0";
  return (
    <>
      <button className={styles.btn} onClick={onHome} disabled={!canPrev}>Home</button>
      <button className={styles.btn} onClick={onPrev} disabled={!canPrev}>Prev</button>
      <button className={styles.btn} onClick={onNext} disabled={!canNext}>Next</button>
      <button className={styles.btn} onClick={onEnd} disabled={!canNext}>End</button>
      <button
        className={`${styles.btn} ${hasBranches ? styles.btnBranchActive : ""}`}
        title={hasBranches ? "Current branch position / total branches" : "No branches"}
      >
        {branchesLabel}
      </button>
    </>
  );
}
