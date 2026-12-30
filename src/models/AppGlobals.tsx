/// This file should be renamed.  It is app globals in a sense, but is more so is an abstraction
/// to isolate UI code from model code.  This file is ostensibly UI/React side of the fence, but
/// it will have a lot of code for app-level commands and keybindings, such as add and remove games, 
/// manage the games list, saving games, etc.  The model code just knows about a game, a board, 
/// moves, and related logic.  While a list of games feels like app domain, not UI domain, there is 
/// nothing more to the list of games than the list, so the UI code is in control and calls on the 
/// model for each game and its state changes.
///
/// GameProvider has several little functions that enable command code to be invoked from UI
/// components and keybindings, and they trampoline to the actual implementations (newgame, opensgf,
/// savesgf, etc.). These may do some preliminary work, such as calling checkDirtySave.
///
/// It also handles global keybindings, handleKeyPress, which ignores input when dialogs are up, or
/// commentBox has focus.

import React, { useMemo, useRef, useState, useEffect, useLayoutEffect, useCallback } from "react";
import { Game, copyProperties } from "./Game";
import { createGameFromParsedGame, addOrGotoGame, gotoNextGameCmd, removeGame,
         CommandTypes, type LastCommand } from "./game-management";
import type { MessageOrQuery } from "./Game";
//import { StoneColors, Board, Move, parsedToModelCoordinates } from './Board';
// vscode flags the next line as cannot resolve references, but it compiles and runs fine.
import { browserFileBridge, browserAppStorageBridge, browserKeybindings } from "../platforms/browser-bridges";
import { fileBridgeElectron, keyBindingBridgeElectron } from '../platforms/electron-bridges';
import type { AppStorageBridge, FileBridge, KeyBindingBridge } from "../platforms/bridges";
import { SGFError, parseFileToMoves} from "./sgfparser";
import { debugAssert } from "../debug-assert";
import { Board, AdornmentKinds, modelCoordinateToDisplayLetter, type Move } from "./Board";
import type { ConfirmOptions } from "../components/MessageDialog";

///
//// Define types for passing global state to React and command state handlers.
///

/// AppGlobals is the shape of values bundled together and provided as GameContext to UI handlers.
///
export type AppGlobals = {
  game: Game; // snapshot of current game (from gameRef.current), set each render by GameProvider.
  getGame: () => Game; // accessor to the live ref
  setGame: (g: Game) => void; // replace current game and trigger redraw because calls bumpVersion.
  getGames: () => Game[];
  setGames: (gs: Game[]) => void;
  getDefaultGame: () => Game | null;
  setDefaultGame: (g: Game | null) => void;
  getComment: () => string;
  setComment: (text: string) => void;
  // Global render tick that increments whenever the model changes
  version: number;
  autoSaveWarning: string | null; // last autosave failure, cleared on successful retry
  // Manually force a redraw from any UI or model code
  bumpVersion: () => void;
  // Tree rendering control (layout recompute vs. highlight-only re-render)
  treeLayoutVersion: number;
  treeHighlightVersion: number;
  bumpTreeLayoutVersion: () => void;
  bumpTreeHighlightVersion: () => void;
  // UI layer (TreeView) can register a remapper to swap a ParsedNode for its new Move during replay
  // NO LONGER USED
  setTreeRemapper: (fn: ((oldKey: /* ParsedNode */ any, newMove: Move) => void) | null) => void;


  // UI commands exposed to components:
  //
  showHelp: () => Promise<void>;
  showGameInfo: () => Promise<void>; // ask App.tsx to open the Game Info dialog
  // File I/O provided by src/platforms/bridges.ts declarations
  // Promise<void> is style choice because it feels like a command, not a query, and the caller
  // doesn't need the file contents because the openSGF handler creates the new game and model state.
  showMessage: ProviderProps["openMessageDialog"];
  // Independent UI commands acquire ownership here; their internal helpers do not acquire again.
  runCommand: (work: () => void | Promise<void>) => Promise<void>;
  openSgf: () => Promise<void>;
  saveSgf: () => Promise<void>;
  saveSgfAs: () => Promise<void>;
  // Central entry point for starting the New Game flow (runs prechecks, then asks UI to show modal).
  newGame: () => Promise<void>;
  getLastCommand(): LastCommand;
  setLastCommand(lc: LastCommand): void;
};
///
/// TAGS: gameref vs appglobals.game, gameref explained, useref vs usestate
///
/// A bit about appGlobals vs gameref, why two acessors and what about management:
///    * appGlobals.game is a reactive snapshot used for rendering (it is state/context, so React
/// will re-render when it changes).
///    * gameRef.current: a live pointer used for logic/handlers (stable across renders; never 
/// causes re-renders on its own; never goes stale in async code).
///
/// You need the snapshot to paint the UI, and you need the live pointer so long-lived callbacks 
/// (handleKeyPressed, async operations, timers) always see the current game even if the user 
/// switches games while that callback is still mounted or referred to.
///
/// Render code should use appGlobals.game, and anything in .jsx files that should re-render when
/// the game changes.
/// Use gameref in command handler functions, async flows, and gpt5's explanation sounds like the
/// closure around gameref, but when the closure is not recomputed, gameref.current is always the
/// current game.  But setting gameref.current causes no re-rendering.
///
/// A basic pattern (note, I realized I needed to use useRef so that current game updated
/// immediately and not after a render when useState updates):
///     const [game, setGame] = useState<Game>(initialGame); // state for selected game (drives UI)
///     const gameRef = useRef<Game>(game); // ref pointing always to the current for commands/logic
///
///     // keep ref in sync when the selected game changes, or a version tick can be added
///     useEffect(() => { gameRef.current = game; }, [game]); // reassigns ref when game changes
/// Can expose getgame too in appglobals as optional accessor.
/// You never set gameRef directly from the UI. You set appGlobals.game, and the provider keeps 
/// gameRef.current in sync with it.
///
/// My code (gpt5 code :-)), but there is dependencies to update on game, version, bumpversion, etc.
///    // Expose both the snapshot (for rendering) and the ref (for handlers)
///    const api = useMemo<AppGlobals>(() => ({
///        game,              // snapshot for JSX
///        setGame,           // call this to switch games
///    // Optionally pass the ref to command deps if you use a command layer
///    const deps = useMemo<CmdDependencies>(() => ({
///        gameRef, b...
/// So when do you set things?
///     To change the selected game (open file, new game, switch tabs, MRU, etc.):
///        call setGame(newGame) (from a button, a command, or open-file flow).
///        The useEffect([game]) will run and update gameRef.current = game automatically.
///     To mutate the current game’s model (makeMove, unwind, replay):
///        Use gameRef.current inside handlers/commands (hotkeys, async ops), then call 
///        bumpVersion() to repaint.
///
export const GameContext = React.createContext<AppGlobals | null>(null);

/// CmdDependencies collects arguments that command implementations need.  Typescript / React style
/// here is to use these property bags to pass things "commonly" used, and implementations can
/// name what they use for clarity and destructured binding.  GameProvider assembles this object
/// because it can reference appGlobals while rendering and save references into dependencies obj
/// that gets passed to commands on input events.
///
type CmdDependencies = {
  // MutableRefObject is deprecated, but it is the type returned by useRef.
  // Could pass a closure (defined in GameProvider) that returns game
  // Then change cmd implementers to getGame: () => Game instead of gameref param
  gameRef: React.MutableRefObject<Game>; 
  bumpVersion: () => void;
  bumpTreeLayoutVersion: () => void;
  bumpTreeHighlightVersion: () => void;
  commonKeyBindingsHijacked: boolean; // true in browser, false in Electron
  fileBridge: FileBridge;
  appStorageBridge: AppStorageBridge;
  getPendingAutoSave: GetPendingAutoSave;
  //size: number;
  getGames: () => Game[];
  setGames: (gs: Game[]) => void;
  setGame: (g: Game) => void;
  getDefaultGame: () => Game | null;
  setDefaultGame: (g: Game | null) => void;
  getLastCommand: () => LastCommand;
  setLastCommand: (c: LastCommand) => void;
  isCommandInProgress: () => boolean;
  runCommand: AppGlobals["runCommand"];
  startNewGameFlow: () => Promise<void>;
  showHelp: () => Promise<void>;
  showGameInfo: () => Promise<void>;
  showMessage: ShowMessageDialogSig;
};

/// ProviderProps just describes the args to GameProvider function.
///
type ProviderProps = {
  children: React.ReactNode;
  // Get/Set the current comment text from App (uncontrolled textarea, rendering leave alone)
  getComment: () => string;
  setComment: (text: string) => void;
  // Let the provider ask the shell UI (App) to show the New Game dialog (portal lives in App.tsx)
  // App provides these as callbacks to the provider.  The promises settle when the dialog's
  // user action and associated model changes complete, not when its visibility is set.
  openNewGameDialog: () => Promise<void>;
  openHelpDialog: () => Promise<void>;
  openGameInfoDialog: () => Promise<void>;
  openMessageDialog: ShowMessageDialogSig;
};

type ShowMessageDialogSig = (text: string, opts?: ConfirmOptions) => Promise<boolean>;
// Fetch the live Promise at recovery-file access/cleanup, not at command entry.
type GetPendingAutoSave = () => Promise<boolean> | null;

///
//// GameProvider (HUGE function that gathers all state, passes it to children, and loads up
/// CmdDependencies for command handlers).
///

/// GameProvider is the big lift here.  It collects all the global state, callbacks for the model
/// layer, etc., and makes this available to UI content below <GameProvider> under <App>.
///
export function GameProvider ({ children, getComment, setComment, openNewGameDialog: openNewGameDialog,
                                openHelpDialog: openHelpDialog, openGameInfoDialog,
                                openMessageDialog }: ProviderProps) {
  //
  // SETUP LOTS OF GLOBAL STATE
  //
  //const size = DEFAULT_BOARD_SIZE;
  //
  // GAMES
  // Wrap the default game, current game, and games list in a useRef so that this value is not
  // re-executed/evaluated on each render, which would replace game and all the move state.  Also,
  // we need these values updated immediately when set so that later command code executing within
  // the same UI version tick sees the updated value immediately.  This holds it's value across ticks.
  const defaultGameRef = useRef<Game | null>(null);
  const getDefaultGame = () => defaultGameRef.current;
  const setDefaultGame = (g: Game | null) => { defaultGameRef.current = g; };
  // This is global.currentgame essentially, any new games set this to be current for commands to ref.
  // useRef exeucutes during first render only.  setGame() defined later as useCallback.
  const gameRef = useRef<Game>(new Game()); // not yet current, in games, and defaultGame.
  // Must always call setgames before you call setgame because setgame removes the defaultgame if it
  // is not dirty, and if you setgames to a list that included the default game after calling setgame
  // you would just restore it
  const gamesRef = useRef<Game[]>([]);
  const getGames = () => gamesRef.current;
  const setGames = (gs: Game[]) => { gamesRef.current = gs; };
  //
  // COMMENTS AND MESSAGING from the model
  // Enable first game to access comments and messaging/confirming UI.
  // These execute every render but store the same functions every time.
  gameRef.current.getComments = getComment;
  gameRef.current.setComments = setComment;
  gameRef.current.message = browserMessageOrQuery;
  //
  // VERSIONING RENDERING
  // game.onchange = bumpVersion wired up below in a useEffect, same with setting defaultGame and games
  // useState initial value used first render, same value every time unless call setter.
  // The model defines game.onChange callback, and AppGlobals UI / React code sets it to bumpVersion.
  // This way the model and UI are isolated, but the model can signal model changes for re-rendering
  // by signalling the game changed.
  const [version, setVersion] = useState(0); 
  const bumpVersion = useCallback(() => setVersion(v => v + 1), []); // always same function, no deps
  const [treeLayoutVersion, setTreeLayoutVersion] = useState(0);
  const bumpTreeLayoutVersion = useCallback(() => setTreeLayoutVersion(v => v + 1), []);
  const [treeHighlightVersion, setTreeHighlightVersion] = useState(0);
  const bumpTreeHighlightVersion    = useCallback(() => setTreeHighlightVersion(v => v + 1), []);
  //
  // TREEVIEW MAP
  // Holds a function that TreeView will provide to swap a new Move for a ParsedNode
  // NO LONGER USED -- PARSEDNODES ARE GONE
  const treeRemapperRef = useRef<((oldKey: /* ParsedNode */ any, newMove: Move) => void) | null>(null);
  const setTreeRemapper = useCallback((fn: ((oldKey: /* ParsedNode */ any, newMove: Move) => void) | null) => {
    treeRemapperRef.current = fn;
  }, []);
  //
  // STABLE ACCESSORS for the current game, getGame never changes, setGame updates with version
  const getGame = useCallback(() => gameRef.current, []);
  // SETGAME -- Callers must call this after setGames if there is a command flow within one render
  //            cycle that calls both so that any computed games list doesn't put back defaultgame
  // Need to call this for new games, don't just set gameRef.current because the new game won't get
  // the callbacks for comments, version ticks, etc.
  const setGame = useCallback((g: Game) => {
    g.message = gameRef.current?.message ?? browserMessageOrQuery;
    gameRef.current = g;
    // g may have already existed and been wired up, but need to set for new games.
    g.onChange = bumpVersion;
    g.onTreeLayoutChange = bumpTreeLayoutVersion;
    g.onTreeHighlightChange  = bumpTreeHighlightVersion;
    g.onParsedNodeReified = (oldKey, newMove) => {
      // calls into TreeView to delete(oldKey) and set(newMove, node).
      // onParsedNodeReified -- NO LONGER CALLED after erasing ParsedNodes as AST from parser.
      treeRemapperRef.current?.(oldKey, newMove); 
    };
    g.getComments = getComment;
    g.setComments = setComment;    
    bumpVersion();
  }, [bumpVersion, bumpTreeLayoutVersion, bumpTreeHighlightVersion, getComment, setComment]);
  // Retain the absolute file path of a subsequent OS file-open request delivered by preload.
  // The initial launch path is supplied separately by initStartupFileActivation below.
  // Retain a subsequent path if startup or another command is executing, so we can open it later.
  // Keep the path bound while executing the file-open command as well, so we can ignore
  // additional/multiple OS file-open requests without needing another flag.  Null means no OS
  // file-open request is waiting or executing.
  const pendingFileActivationRef = useRef<string | null>(null);
  // Changing a ref doesn't cause React to render, so use bumpActivationVersion to request a
  // render.  We don't need to read the state value, so omit the first destructuring binding.
  // Incrementing the state requests a render, which gives the file activation effect another
  // opportunity to execute the pending file-open command.  runCommand also requests a render
  // when it finishes if there is a pending file-open request.
  const [, bumpActivationVersion] = useState(0);
  //
  // Autosave is background work, NOT a foreground command.  Its Promise tells us both
  // whether a writer is pending and when it has finished, without making the UI inert.
  const pendingAutoSaveRef = useRef<Promise<boolean> | null>(null);
  const getPendingAutoSave = useCallback<GetPendingAutoSave>(() => pendingAutoSaveRef.current, []);
  //
  // PLATFORM BRIDGES
  //const isElectron = !!(window as any)?.process?.versions?.electron;
  const isElectron = typeof window !== 'undefined' && !!window.electron;
  const fileBridge = isElectron ? fileBridgeElectron : browserFileBridge;
  //const fileBridge: FileBridge = browserFileBridge;
  const appStorageBridge: AppStorageBridge = browserAppStorageBridge;
  // useEffect(() => {
  //   console.log("[env]", isElectron ? "Electron" : "Web");
  //   console.log("[autosave] using", "OPFS via browserAppStorageBridge");
  // }, [isElectron]);
  //const hotkeys: KeyBindingBridge = browserKeybindings;
  const hotkeys: KeyBindingBridge = isElectron ? keyBindingBridgeElectron : browserKeybindings;
  const commonKeyBindingsHijacked = hotkeys.commonKeyBindingsHijacked; //!isElectron; 
  //
  // LAST CMD AND browswerMessageORQuery dialog opener
  const lastCommandRef = React.useRef<LastCommand>({ type: CommandTypes.NoMatter });
  const getLastCommand = React.useCallback(() => lastCommandRef.current, []);
  const setLastCommand = React.useCallback((c: LastCommand) => { lastCommandRef.current = c; }, []);
  //
  // FOREGROUND COMMAND EXECUTION uses a live ref, not React render useState, because another event
  // can arrive during a file write await, after a picker closes, or before React has rendered a
  // dialog.  Ordinary user commands set this via runCommand to ensure only one runs at a time,
  // without queuing event handlers.
  //
  // Other entry points into app code below:
  //   AUTO SAVE -- interval, inactivity and pagehide handlers call startAutoSave, which skips
  //   if this flag is set or another autosave is pending.  Ordinary commands may start while an
  //   autosave is pending, but wait for its write before accessing or deleting recovery files.
  //   OS FILE ACTIVATION -- Electron's onOpenFile callback retains one subsequent path, and a
  //   useEffect below invokes runCommand when the app is ready for another command.
  //   STARTUP -- initially reserve the flag for the startup layout effect, which sets up the
  //   default game, obtains launch intent from Electron, garbage collects old autosaves, and
  //   opens the launch file or checks for unnamed recovery as part of default initialization.
  //   ELECTRON APP CLOSE -- onAppCloseRequest runs the entire close command under runCommand.
  //   Ignore close if a foreground command is executing.  Once admitted, await any pending
  //   autosave and keep the foreground reservation through all save decisions and file work.
  const commandInProgressRef = useRef(true); // initially reserved for startup
  const isCommandInProgress = useCallback(() => commandInProgressRef.current, []);
  //
  // runCommand command helper for before/after boilerplate
  //
  // runCommand is called by UI command event handlers -- keyboard commands, toolbar buttons, board
  // clicks, and game tree clicks -- and by the Electron application close callback.  If another
  // command is still executing (or an app modal dialog is displayed), ignore the new command rather
  // than queueing it for later.  The OS file activation effect retains its pending file path if
  // runCommand refuses to execute its lambda, and tries again after another render.
  // Foreground commands await their dialogs, and commandInProgressRef covers them even before
  // React renders a requested dialog.  This includes startup, OS file activation, and app close.
  //
  // The DOM test catches our New Game, Game Info, Help, and MessageDialog dialogs because we put
  // those attributes on them, but it does not detect native browser or Electron file pickers, nor
  // requested dialogs that React has not rendered yet.  It can also temporarily reject a command
  // if React has not yet removed a completed dialog from the DOM.
  //
  // Functions called as part of executing a command must NOT call runCommand again.  For example,
  // Open may prompt the user to save the current game before opening another game.  Saving,
  // responding to dialogs, reading the new file, and installing the new game are all part of
  // executing the Open command.  The original invocation of runCommand remains in progress
  // throughout these operations.  Similarly, clicking Create in the New Game dialog continues
  // executing the New Game command rather than initiating another command.
  //
  // Set LastCommand to NoMatter before running the new command, but not when we ignore a command.
  // Commands that need the previous LastCommand, such as rotating through games in MRU order,
  // fetch it before calling runCommand.  Any new LastCommand value set while executing work
  // persists after the command finishes.
  //
  // All asynchronous work initiated by a command, including messages displayed by model
  // functions, must be awaited or returned through its callers to runCommand.  A model function
  // returning before its message is dismissed would let another command run too soon.
  //
  // Ordinary typing, native text editing in the comment box, and unrecognized keys do not call
  // runCommand.  The browser handles ordinary text editing directly.
  //
  // When a command finishes, return focus to app-focus-root so all application keybindings work.
  // We deliberately do not restore focus to the comment box or to whichever toolbar button
  // initiated the command.
  //
  // Only the startup layout effect passes noCheck = true because startup has already reserved
  // commandInProgressRef.  Do not use it to bypass an executing command.  The public AppGlobals
  // and CmdDependencies types expose only the single-argument form of runCommand.
  const runCommand = useCallback(async (work: () => void | Promise<void>,
                                       noCheck = false): Promise<void> => {
    // Ignore a new command if another command is executing or a modal dialog is displayed.
    // The ref covers foreground commands including startup, OS activation, and app close, even
    // while awaiting a native picker or before React renders a requested dialog.  Retain the DOM
    // test as a defensive check for displayed app modals, including completed dialogs that React
    // has not yet removed.
    if (! noCheck &&
        (commandInProgressRef.current ||
         document.querySelector('[role="dialog"][aria-modal="true"]') !== null))
      return;
    commandInProgressRef.current = true;
    // Testing commandInProgressRef in command handlers prevents another app command from executing,
    // but it does not prevent the browser itself from processing ordinary input.  For example, the
    // user could continue editing in the uncontrolled comment textarea while Save is awaiting a
    // file write, after Save already captured the comment and generated the SGF.
    //
    // The browser's inert property can temporarily disable user interaction with the entire
    // app-command-content DOM element defined in App.tsx.  This includes the board, toolbar,
    // comment textarea, and game tree.  Code can still modify these elements, and React can
    // still render updates to them.
    //
    // The app-focus-root element is a sibling of app-command-content under root, and dialogs are
    // rendered through portals into document.body (root and modal overlay's parent).  The focus
    // root and modal portal are not affected by setting inert on app-command-content.  Focusing
    // app-focus-root does not allow another command to execute while this command is in progress.
    // The keyboard dispatcher and runCommand test commandInProgressRef separately to prevent that.
    //
    // Synchronous commands that do not display a dialog execute to completion before the browser
    // can dispatch another ordinary user input event, so there is no need to make the UI inert for
    // those commands.
    //
    // Remember which DOM element we made inert so we can enable input again when the command
    // finishes.  Null means we haven't disabled input for this command.
    let protectedShell: HTMLElement | null = null;
    // We may call protectInput more than once during a command, for example when an asynchronous
    // command subsequently displays an informational message.  
    const protectInput = () => {
      if (protectedShell !== null) return; // Only disable input the first time.
      const shell = document.getElementById("app-command-content");
      debugAssert(shell !== null, "Command content must be mounted before accepting input.");
      protectedShell = shell;
      // If an element within the content has keyboard focus, move focus to the root before making
      // the content inert.  If the comment textarea has focus, this also invokes its existing
      // onBlur handler to capture the comment.  Do not move focus if it is already outside the
      // content, since a dialog opened by the executing command might have focus.
      if (shell.contains(document.activeElement))
        focusOnRoot();
      // Set inert directly on the DOM element so input is disabled immediately, without waiting for
      // React to render.
      shell.inert = true;
    };
    // OK, run the command ...
    try {
      setLastCommand({ type: CommandTypes.NoMatter });
      // Invoke work within the original keyboard or mouse event handler context.  Browser file
      // pickers require user activation, so do not put an await, timer, or scheduled callback
      // before invoking work.  No other ordinary user input event can execute between invoking work
      // and getting its return value here.
      const result = work();
      // If work() returns a Promise as an async function, disable background input before we await
      // it to prevent other UI events.
      if (result !== undefined) {
        protectInput();
        await result;
      }
    } catch (err) {
      // Most expected errors, such as failing to read or write a file, are
      // handled by the command implementations with more specific messages.
      // This catches unexpected exceptions that escape those implementations.
      console.error(err);
      protectInput();
      try {
        await openMessageDialog(`Could not complete the command.\n\n${errorDetail(err)}`);
      } catch (dialogErr) {
        console.error(dialogErr);
      }
    } finally { // run command work()
      // Re-enable background input if we disabled it while executing the command.  Typescript does
      // not track assignments to protectedShell within protectInput.  Assert its declared type
      // before testing whether we disabled background input.
      const shell = protectedShell as HTMLElement | null;
      if (shell !== null)
        shell.inert = false;
      // The command has finished, including its asynchronous work, dialogs, and dialog
      // continuations.  Allow the next input event to execute its command.  Do NOT reset
      // LastCommand here.
      commandInProgressRef.current = false;
      // Always return focus to the root after executing an app command so all keybindings work.  We
      // deliberately do not restore previous focus, such as to the comment box.
      focusOnRoot();
      // A deferred OS activation needs another effect after this command finishes, even if the
      // command made no React state changes (e.g., cancelling a native file picker).
      if (pendingFileActivationRef.current !== null)
        bumpActivationVersion(v => v + 1);
    }
  }, [openMessageDialog, setLastCommand]);
  // Keep the top-level opener function in sync with what App.tsx provided.  Makes dialog opener
  // available to browserMessageOrQuery, which chooses bootstrap, old, native message/confirm, or it
  // chooses openMessageDialog(msg).  Can't substitute game.message.confirm for openMessageDialog 
  // when need a continuation to run in the button click's user activation context.
  useEffect(() => {
    setMessageDialogOpener(openMessageDialog ?? null);
    return () => setMessageDialogOpener(null);
  }, [openMessageDialog]);
  //
  // START NEW GAME FLOW command helper
  //
  // One place to kick off the New (cmd) Game flow (pre-check dirty, ask UI to open modal)
  const startNewGameFlow = useCallback(async () => {
    // Return the New Game dialog's promise from the dirty prompt continuation.  Opening the form
    // isn't completion; creating a game or cancelling the form is what finishes this command.
    await checkDirtySave(gameRef.current, fileBridge, appStorageBridge, getPendingAutoSave,
                         getDefaultGame, setDefaultGame, false, // don't delete autosave if no save
                         openMessageDialog, openNewGameDialog);
  }, [fileBridge, openNewGameDialog, openMessageDialog, appStorageBridge, getPendingAutoSave]);
  //
  // Electron file activation (by absolute path).  Same dirty-check flow as Open Cmd, but skips file
  // picking.
  const openFileFromActivationPath = useCallback(async (filePath: string) => {
    // Invoked under runCommand, just like the toolbar Open command, not directly from IPC.
    gameRef.current.exitEditMode();
    // Continuation to pass to checkDirtySave to maintain user activation (which doesn't matter here)
    const doOpenContinuation = async () => {
      const games: Game[] = getGames();
      const openidx = games.findIndex(g => g.filename === filePath);
      if (openidx !== -1) {
        addOrGotoGame({ idx: openidx }, gameRef.current, games, setGame, setGames,
                      getDefaultGame, setDefaultGame);
      } else {
        await doOpenGetFileGame(filePath, filePath, "", fileBridge, gameRef, appStorageBridge,
                                getPendingAutoSave, openMessageDialog!,
                                { setGame, getGames, setGames, getDefaultGame, setDefaultGame });
        bumpVersion();
        bumpTreeLayoutVersion();
      }
      focusOnRoot();
    };
    // Maybe save current dirty game, continue to open file game
    await checkDirtySave(gameRef.current, fileBridge, appStorageBridge, getPendingAutoSave,
                         getDefaultGame, setDefaultGame, false, // don't delete autosave if no save
                         openMessageDialog!, doOpenContinuation);
  }, [getGames, setGames, setGame, fileBridge, appStorageBridge, getPendingAutoSave,
      openMessageDialog,
      getDefaultGame, setDefaultGame, bumpVersion, bumpTreeLayoutVersion]);
  //
  // Unlike a keyboard command, an OS file-open activation can be deferred because the file path is
  // already supplied and no browser user activation is needed.  This effect executes after every
  // committed render of GameProvider.  If runCommand refuses to execute the command, the lambda
  // never runs and the pending file path remains non-null.  runCommand requests another render on
  // completion if a path is pending.  A dialog close also causes a render if React had not yet
  // removed the preceding modal.  Keep the path bound during activation work to ignore additional
  // OS file-open requests.  If React renders again while opening the file (e.g., displaying a save
  // confirmation dialog), runCommand's foreground command flag prevents executing our lambda again
  // when this useEffect runs again.
  useEffect(() => {
    const path = pendingFileActivationRef.current;
    if (path === null) return;
    void runCommand(async () => {
      try {
        await openFileFromActivationPath(path);
      } finally {
        pendingFileActivationRef.current = null;
      }
    });
  });
  //
  // STARTUP -- set up the default game and reserve the UI until initialization finishes.
  // A layout effect runs after React mounts the DOM but before the browser paints it.  Make
  // the content inert here so the user cannot type into the comment textarea before startup
  // starts.  runCommand will remember this same element and clear inert on completion.
  useLayoutEffect(() => {
    const shell = document.getElementById("app-command-content");
    debugAssert(shell !== null, "Command content must be mounted for startup.");
    shell.inert = true;
    if (getGames().length === 0 ) {
      const g = gameRef.current;
      setGames([g]);
      setGame(g);
      setDefaultGame(g); 
    }
    // Register for subsequent OS file opens before telling main we are ready.  The callback
    // only accesses a ref and a stable React setter.  Main retains a path until we initialize
    // file activation, and preload just relays its app:open-file notifications.
    const off = window.electron?.onOpenFile((path) => {
      if (pendingFileActivationRef.current !== null) return;
      pendingFileActivationRef.current = path;
      bumpActivationVersion(v => v + 1);
    });
    // Each setup has its own cancelled binding, set by the cleanup lambda below.  StrictMode
    // runs setup, cleanup, then setup again in development before our startup microtasks run.
    // Only the surviving setup may consume the initial launch path from main.  Actual effect
    // teardown also stops unnamed recovery at the cancellation checks after its awaits.
    let cancelled = false;

    const initializeApp = async () => {
      // Main knows whether an SGF file launched the application before creating the window.
      // The IPC response transfers that path once (null means default initialization) and
      // tells main our subsequent file-open callback is installed.  Browser startup has no IPC.
      const startupFilePath = window.electron !== undefined
        ? await window.electron.initStartupFileActivation()
        : null;
      if (cancelled) return;

      // GC must settle before inspecting either named or unnamed recovery files.  The startup
      // command excludes foreground commands and autosave writers throughout initialization.
      await gcOldAutoSaves(appStorageBridge);
      if (cancelled) return;

      // A launch file replaces the unused default board using the ordinary file-open logic,
      // including recovery for that named SGF.  Preserve any unnamed autosave (subject to GC).
      // On failure, report the error and leave the current default board, without offering
      // unnamed recovery.  A subsequent activation waits for startup rather than aborting it.
      if (startupFilePath !== null)
        await openFileFromActivationPath(startupFilePath);
      else
        await maybeRecoverUnnamedAutoSave();
    };

    // Default initialization includes checking for work left on an unnamed board.  Once we
    // offer recovery, honor the user's decision even if a subsequent file activation arrives.
    const maybeRecoverUnnamedAutoSave = async () => {
      try {
        // If the user noodled on the defaut board, maybe they want to get that back.
        const unnamedExists = await appStorageBridge.exists(UNNAMED_AUTOSAVE);
        if (! unnamedExists || cancelled) return;
        const autoSaveTime = await appStorageBridge.timestamp(UNNAMED_AUTOSAVE);
        if (cancelled) return;
        if (autoSaveTime !== null &&
            Date.now() - autoSaveTime > UNNAMED_AUTOSAVE_TIMEOUT_HOURS * 60 * 60 * 1000) {
          const warning = await tryDeleteAutoSave(appStorageBridge, UNNAMED_AUTOSAVE);
          if (warning !== null && ! cancelled)
            await openMessageDialog(warning);
          return;
        }
        const useAutoSave = await openMessageDialog("Found an unnamed auto saved game.",
                                                    { title: "Open unnamed autosave ?",
                                                      primary: "Open autosave",
                                                      secondary: "Start empty board" } );
        // Effect teardown is the only cancellation condition, not another file-open request.
        if (cancelled) return;
        if (useAutoSave) {
          const data = await appStorageBridge.readText(UNNAMED_AUTOSAVE);
          if (cancelled) return;
          if (data === null) throw new Error("Could not read the unnamed autosave.");
          const g = await parseAndCreateGame(null, "", fileBridge, data);
          // Parsing and initialization leave the new game detached.  Recheck effect cancellation
          // before registering it in the games list and making it current.
          if (cancelled) return;
          // Treat as unsaved content with no file association (the constructor's initial state).
          g.isDirty = true;
          addOrGotoGame({g}, gameRef.current, getGames(), setGame, setGames,
                        getDefaultGame, setDefaultGame);
          // Keep the recovery file until the recovered game is saved or deliberately discarded.
        } else {
          const warning = await tryDeleteAutoSave(appStorageBridge, UNNAMED_AUTOSAVE);
          if (warning !== null && ! cancelled)
            await openMessageDialog(warning);
        }
      } catch (err) {
        // Do not delete the recovery file when reading or creating the game failed.
        if (! cancelled)
          await openMessageDialog(`Could not recover the unnamed autosave.\nThe recovery file has not been deleted.\n\n${errorDetail(err)}`);
      }
    };
    // Startup owns the flag from its initial value.  Queue a microtask so React can finish the
    // StrictMode setup/cleanup/setup cycle before we consume the initial launch path.  This is
    // not a delay intended to give incoming IPC messages an opportunity to execute.
    queueMicrotask(() => {
      if (! cancelled) void runCommand(initializeApp, true);
    });
    return () => {
      cancelled = true;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  //
  // AUTO SAVE
  const autosavedbgstop = false;
  const [autoSaveWarning, setAutoSaveWarning] = useState<string | null>(null);
  // need useRef for stability of value across renders to avoid the interval timer trying to cancel
  // an old inactivity timer ID it closed over any number of version ticks prior
  const lastSaveAtRef = useRef<number>(Date.now());
  // timer ID for the inactive timer that's reset on every model change
  const idleTidRef    = useRef<number | null>(null);

  // Skip quietly if a foreground command or an earlier autosave is in progress.  Do not
  // acquire the foreground flag or move focus: ordinary edits may continue during the write.
  // maybeAutoSave captures the current game's comment and SGF before its first write await.
  // Javascript calls it immediately and returns its Promise before another event can run.
  // Store the Promise through settlement, including updating the last successful save time.
  // A skipped/failed/clean-game attempt does not advance that time.
  const startAutoSave = useCallback((reportWarning?: (warning: string | null) => void) => {
    if (commandInProgressRef.current || pendingAutoSaveRef.current !== null) return null;
    const pending = maybeAutoSave(gameRef.current, appStorageBridge, reportWarning)
      .then(saved => {
        if (saved) lastSaveAtRef.current = Date.now();
        return saved;
      }).catch(err => {
        // maybeAutoSave reports expected failures.  Do not propagate an unexpected rejection
        // to a foreground operation waiting for recovery-file ordering.
        console.error(err);
        return false;
      }).finally(() => { pendingAutoSaveRef.current = null; });
    pendingAutoSaveRef.current = pending;
    return pending;
  }, [appStorageBridge]);
  // INTERVAL TIMER -- If user actively editing for "long time" then auto save
  useEffect(() => { if (autosavedbgstop) return;
    const id = window.setInterval(() => {
      // todo hmmmm, never walk games list for unsaved games, just do current
      const pending = startAutoSave(setAutoSaveWarning);
      if (pending === null) return; // skipped; leave the inactivity timer alone
      // cancel inactivity timer because we're saving now, it will start again on next model change
      if (idleTidRef.current !== null) {
        window.clearTimeout(idleTidRef.current);
        idleTidRef.current = null; }
    }, AUTOSAVE_INTERVAL);
    return () => window.clearInterval(id);
  }, [startAutoSave]); // mount/unmount only
  // INACTIVE TIMER -- if user inactive for a few seconds, save their last edits.
  useEffect(() => { if (autosavedbgstop) return;
    if (idleTidRef.current != null) clearTimeout(idleTidRef.current);
    idleTidRef.current = window.setTimeout(() => {
      // This timer has fired.  Clear its ID BEFORE starting async work; a model change may
      // schedule a new timer during the write, and this callback must not erase the new ID.
      idleTidRef.current = null;
      // conservative check to avoid timer jitter, event loop lag, etc.
      if (Date.now() - (lastSaveAtRef.current ?? 0) < 1_000) return;
      void startAutoSave(setAutoSaveWarning);
    }, AUTOSAVE_INACTIVITY_INTERVAL);
    return () => {
      if (idleTidRef.current != null) {
        clearTimeout(idleTidRef.current);
        idleTidRef.current = null;
      }
    }
  }, [version, startAutoSave]); // reset on each model change (version)
  // BROWSER SHUTDOWN -- save on possible browser shutdown
  useEffect(() => {
    const finalAutoSave = () => {
      if (window.electron?.isElectron) return; // Electon has final saving, this is browswer only
      // void fire-and-forget, browsers may ignore long async work here.
      void startAutoSave(); // skip if foreground/another autosave is pending
    };
    window.addEventListener("pagehide", finalAutoSave);
    // Docs say onVisibility is simply alt-tab, c-tab, etc.  App is still running.
    // const onVisibility = () => {
    //   if (document.visibilityState === "hidden") finalAutoSave();
    // };
    // window.addEventListener("visibilitychange", onVisibility);
    return () => {
      //window.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", finalAutoSave);
    };
  }, [startAutoSave]);
  // ELECTRON APP CLOSE -- main requests one foreground command, not separate dirty-state, save,
  // and discard callbacks.  The command owns all confirmation dialogs and file work.  Return
  // false if runCommand refuses to execute the lambda, or the command is cancelled or fails.
  useEffect(() => {
    const electron = window.electron;
    if (electron === undefined) return;
    return electron.onAppCloseRequest(async () => {
      let approved = false;
      await runCommand(async () => {
        try {
          approved = await doAppCloseCmd(gameRef.current, getGames(), fileBridge, appStorageBridge,
                                         getPendingAutoSave, getDefaultGame, setDefaultGame,
                                         electron.confirmAppClose);
          // A successful close takes precedence over a previously deferred file activation.
          // If close is cancelled, leave the path bound so runCommand can schedule its retry.
          if (approved) pendingFileActivationRef.current = null;
        } finally {
          bumpVersion();
        }
      });
      // runCommand has restored normal input before we reply to main.  We deliberately accept
      // that short handoff interval rather than adding a separate close reservation.
      return approved;
    });
  }, [gameRef, fileBridge, appStorageBridge, getGames, getDefaultGame, setDefaultGame, bumpVersion,
      getPendingAutoSave, runCommand]);
  //
  // CMDDEPENDENCIES -- One object to pass to top-level commands that updates if dependencies change.
  // React takes functions anywhere it takes a value and invokes it to get the value if types match.
  const deps = useMemo<CmdDependencies>(
      () => ({gameRef, bumpVersion, bumpTreeLayoutVersion: bumpTreeLayoutVersion, 
              bumpTreeHighlightVersion: bumpTreeHighlightVersion,
              commonKeyBindingsHijacked, fileBridge, appStorageBridge, getPendingAutoSave,
              getGames, setGames, setGame, getDefaultGame,
              setDefaultGame,
              getLastCommand, setLastCommand, isCommandInProgress, runCommand, startNewGameFlow,
              showHelp: openHelpDialog,
              showGameInfo: openGameInfoDialog,
              showMessage: openMessageDialog,
             }), 
             [gameRef, bumpVersion, bumpTreeLayoutVersion, bumpTreeHighlightVersion,
              fileBridge, appStorageBridge, getPendingAutoSave, commonKeyBindingsHijacked,
              runCommand, isCommandInProgress,
              startNewGameFlow, openHelpDialog, openGameInfoDialog, openMessageDialog]);
  //
  // COMMANDS that UI components can call to thunk into actual handlers.  These callbacks exit edit
  // mode rather than having the toolbar button handlers do so.  Exiting edit mode changes the game
  // model, so we must first let runCommand check whether another command is in progress.  The
  // keyboard dispatcher invokes the same underlying command functions inside its own calls to
  // runCommand.  It does not call these callbacks since that would invoke runCommand twice for the
  // same command.
  const openSgf = useCallback(() => runCommand(() => {
    gameRef.current.exitEditMode();
    return doOpenButtonCmd(deps);
  }), [deps, runCommand]);
  const saveSgf = useCallback(() => runCommand(() => {
    gameRef.current.exitEditMode();
    return doWriteGameCmd(deps);
  }), [deps, runCommand]);
  const saveSgfAs = useCallback(() => runCommand(() => {
    gameRef.current.exitEditMode();
    return saveAsCommand(deps);
  }), [deps, runCommand]);
  const newGame = useCallback(() => runCommand(() => {
    gameRef.current.exitEditMode();
    return startNewGameFlow();
  }), [startNewGameFlow, runCommand]);
  // Need to await handler that is calling bumpVersion, otherwise UI updates before model is done.
  const onKey     = useCallback( 
    // listeners and event systems don't await handlers, so don't async the lambda and await
    // handlekeypressed, just use void decl to say we ignore the promise from handleKeyPress.
    (e: KeyboardEvent) => void handleKeyPressed(deps, e), [deps]);
  //
  // KEYBINDINGS
  useEffect(() => {
    hotkeys.on(onKey);
    return () => hotkeys.off(onKey);
  }, [hotkeys, onKey]);
  // useEffect(() => {
  //   // Dev-only logging (optional)
  //   if (import.meta.env.MODE !== "development") return;
  //   const h = (ev: KeyboardEvent) => logKey(ev);
  //   window.addEventListener("keydown", h, { capture: true }); // capture = early
  //   return () => window.removeEventListener("keydown", h, { capture: true });
  // }, []);
  //
  // APPGLOBALS for UI code, mimic CmdDependencies for commands, passed down from GameProvider
  // Why gameRef and getGame()?  app.game is a React snapshot that GameProvider resets every render.
  // React re-renders when app.game changes.  getGame returns the live gameRef.current ref that is
  // stable across renders, best used in command handlers, timers, async, etc.
  const api: AppGlobals = useMemo(
    () => ({game: gameRef.current, getGame, setGame, getGames, setGames,
            getDefaultGame, setDefaultGame,
            getComment, setComment,
            version, bumpVersion, autoSaveWarning,
            treeLayoutVersion, bumpTreeLayoutVersion, treeHighlightVersion, bumpTreeHighlightVersion,
            setTreeRemapper,
            showHelp: () => runCommand(() => {
              gameRef.current.exitEditMode();
              return openHelpDialog();
            }),
            showGameInfo: () => runCommand(() => {
              gameRef.current.exitEditMode();
              return gameInfoCmd(gameRef.current, openGameInfoDialog);
            }),
            // Cmd handlers used CmdDependencies.showMessage and didn't need this wired up for
            // UI code, but after making it non-optional, we needed to supply it.
            showMessage: openMessageDialog,
            openSgf, saveSgf, saveSgfAs, newGame, runCommand,
            getLastCommand, setLastCommand,}),
    [version, bumpVersion, autoSaveWarning, getComment, setComment, openSgf, saveSgf, saveSgfAs, newGame,
     setGames, getGame, setGame, treeLayoutVersion, bumpTreeLayoutVersion, treeHighlightVersion,
     bumpTreeHighlightVersion, setTreeRemapper, openHelpDialog, openGameInfoDialog, 
     openMessageDialog, runCommand]
  );
  // Instead of the following line that requires this file be a .tsx file, I could have used this
  // commented out code:
  //return React.createElement(GameContext.Provider, { value: api }, children);
  return <GameContext.Provider value={api}>{children}</GameContext.Provider>;
} // GameProvider function 


///
//// Keybindings
///

/// Debugging telemetry.  See the following code in
///   useEffect(() => {
///     const h = (ev: KeyboardEvent) => logKey(ev);
///     window.addEventListener("keydown", h, { capture: true });
///     return () => window.removeEventListener("keydown", h, { capture: true });
///   }, []);
// function logKey(e: KeyboardEvent) {
//   console.log({
//     key: e.key, code: e.code, which: (e as any).which,
//     ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey,
//     getCtrl: e.getModifierState("Control"),
//     getShift: e.getModifierState("Shift"),
//     getCaps: e.getModifierState("CapsLock"),
//     repeat: e.repeat, target: (e.target as HTMLElement)?.tagName,
//   });
// }

/// handleKeyPressed recognizes keys before calling runCommand, leaving ordinary text editing and
/// unhandled keys alone.  Prevent default browser actions BEFORE awaiting command work.  The event
/// system ignores our promise, but runCommand must await the work and any owned dialogs.
///
async function handleKeyPressed (deps: CmdDependencies, e: KeyboardEvent) {
  // console.log(`saw key:, ${ e.key}, code: e.code, ctrl: ${e.ctrlKey}, meta: ${e.metaKey}, 
  //                          shift: ${e.shiftKey}, target: ${e.target }}`);
  // NOTE: order matters unless testing the state of every modifier.  If not, then test for keys
  // with more modifiers constraints first.
  //
  // Let the current modal handle its keys (including editing, Enter, Escape and Tab).  While
  // waiting for a picker or a file write there may be no modal, and focus can be on the root
  // outside the inert shell.  Suppress background keys there rather than invoking browser defaults
  // (see e.preventDefault and e.stopPropagation).
  const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  if (dialogs.length !== 0) {
    const dialog = dialogs[dialogs.length - 1];
    if ((e.target instanceof Node && dialog.contains(e.target)) ||
        e.key === "Escape" || e.key === "Tab") return;
  }
  if (deps.isCommandInProgress() || dialogs.length !== 0) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  // Need game in various places.  No suspension between this live read and command admission.
  const curgame = deps.gameRef.current;
  // Collect some modifiers and letter we repeatedly look at
  const lower = e.key.toLowerCase();
  // ctrl is king on pc, capslock === ctrl, on mac cmd is key, capslock === cmd, so ...
  // const control = e.getModifierState("Control") || e.ctrlKey ||
  //                 (window.electron?.platform === "darwin" &&
  //                  (e.getModifierState("Meta") || e.metaKey)); // command key on mac
  const mac = window.electron?.platform === "darwin" ||
              navigator.platform.startsWith("Mac");
  const maccmd = mac && (e.getModifierState("Meta") || e.metaKey);
  const control = e.getModifierState("Control") || e.ctrlKey || maccmd;
  const shift = e.getModifierState("Shift") || e.shiftKey;
  const alt = e.getModifierState("Alt") || e.altKey; // opt key on mac
  // browser steals common keybindings, no way to hook them, so we test for alternate bindings
  const browser = deps.commonKeyBindingsHijacked;
  // Handle keys that don't depend on any other UI having focus ...
  // ESC: alway move focus to root so all keybindings work.
  if (lower === "escape" || e.code === "Escape") {
    e.preventDefault();
    // Move focus to a safe, focusable container so arrows work immediately.
    // Don't exit edit move mode because esc useful to exit comment box, don't need more convenience.
    return deps.runCommand(focusOnRoot);
  // SAVE AS 
  } else if (browser && control && alt && e.code === "KeyS" || //lower === "s") ||
             ! browser && control && shift && e.code === "KeyS") {
    e.preventDefault();
    e.stopPropagation();
    (e as any).stopImmediatePropagation?.(); // stop any addins from granning keys
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return saveAsCommand(deps);
    });
  // SAVE FILE
  } else if (control && ! shift && e.code === "KeyS") { //lower === "s"
    e.preventDefault();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return doWriteGameCmd(deps);
    });
  // WRITE FLIPPED
  } else if (control && shift && alt && e.code === "KeyF") {
    e.preventDefault();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return doWriteGameCmd(deps, true); // true = flipped
    });
  // OPEN FILE
  } else if (control && ! e.shiftKey && lower === "o") {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return doOpenButtonCmd(deps);
    });
  // GAME INFO
  } else if ( control && lower === "i") {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return gameInfoCmd(curgame, deps.showGameInfo);
    });
  // NEW GAME -- browsers refuse to stop c-n for "new window" – use Alt+N for New Game.
  } else if ((browser && ! e.ctrlKey && ! e.shiftKey && ! e.metaKey && e.altKey && lower === "n") ||
             (! browser && control && lower === "n")) {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return deps.startNewGameFlow();
    });
  // ROTATE GAMES MRU
  } else if (! e.ctrlKey && e.shiftKey && ! e.altKey && lower === "w") {
    e.preventDefault();
    //e.stopPropagation(); Can't stop chrome from taking c-w, so using s-w
    // Fetch LastCommand before runCommand resets it.  gotoNextGameCmd installs the new cookie.
    const last = deps.getLastCommand();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return gotoNextGameCmd(deps, last);
    });
  // F1: HELP
  } else if (! control && ! shift && ! alt && (e.code === "F1" || lower === "f1")) {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return deps.showHelp();
    });
  // F2: TOGGLE EDIT MODE (shift+F2 exits)
  } else if (! control && ! alt && (e.code === "F2" || lower === "f2")) {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => {
      if (shift) curgame.exitEditMode();
      else curgame.toggleEditMode();
    });
  // c-F4: CLOSE GAME
  } else if ((control && (e.code === "F4" || lower === "f4")) ||
             (browser && control && alt && (e.code === "F4" || lower === "f4"))) {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return closeGameCmd(curgame, deps);
    });
  // PASS MOVE
  } else if (control && lower === "p") {
    e.preventDefault(); // prevent c-p from invoking printing.
    return deps.runCommand(async () => {
      const m = await curgame.makeMove(Board.NoIndex, Board.NoIndex);
      if (m !== null) {
        deps.bumpVersion();
        deps.bumpTreeLayoutVersion();
        deps.bumpTreeHighlightVersion();
      }
    });
  // Common editing command -- delete entire comment.
  } else if (e.code === "KeyK" && control) {
    e.preventDefault();
    e.stopPropagation();
    // This also works in the comment textarea, but runCommand returns focus to the root.
    return deps.runCommand(() => updateCurrentComment("", curgame));
  // Common editing command -- delete line 1 or 2 or .. 5.
  }
  else if (control && ! shift && e.key >= "1" && e.key <= "5") {
    e.preventDefault();
    e.stopPropagation();
    const num = Number(e.key); // "Digit3" -> 3
    return deps.runCommand(() => deleteCommentLine(num, curgame));
  // Common editing command -- replace the current moves indexes in the comment with "this"
  }
    else if (control && !shift && !alt && e.code === "KeyT") {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => replaceIndexedMoveRef(curgame, deps));
  // Common editing command -- replace adornment indexed refs with "marked stone"
  }
    else if (control && alt && e.code === "KeyM")  {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(() => replaceIndexedMarkedRef(curgame));
  }
  //
  // ********** The following depend on what other UI has focus ... **********
  //
  // If the user is editing text (e.g., the comment textarea), don't further process the following.
  if (isEditingTarget(e.target)) {
    return; // let the content-editable elt handle cursor movement
  }
  // Unwinding moves
  if (lower === "arrowleft" && curgame.canUnwindMove()) {
    e.preventDefault(); // prevent browser handling
    return deps.runCommand(() => {
      curgame.exitEditMode();
      if (control) {
        // setup for loop so do not stop on current move if it has branches
        let move = curgame.unwindMove();
        let curmove = curgame.currentMove;
        // find previous move with branches
        while (curmove !== null && curmove.branches === null) {
          move = curgame.unwindMove();
          curmove = move.previous;
        }
        //focusOnRoot(); see if I need this as ubiquitously as in dontnet.
      } else {
        curgame.unwindMove(); // model fires onChange → provider bumps version
      }
    });
  }
  if (lower === "arrowright" && ! maccmd && curgame.canReplayMove()) {
    e.preventDefault();
    return deps.runCommand(async () => {
      curgame.exitEditMode();
      await curgame.replayMove();
      deps.bumpVersion();
      deps.bumpTreeHighlightVersion();
    });
  }
  if (lower === "arrowup" && ! control) {
    e.preventDefault();
    return deps.runCommand(() => {
    //curgame.exitEditMode();
    // Calls onchange if needed.  Return the Promise so runCommand awaits completion, including
    // dismissal of any message.
      return curgame.selectBranchUp(); // Calls onchange if needed; await any message.
    });
  }
  if (lower === "arrowdown" && ! control && curgame.canReplayMove()) {
    e.preventDefault();
    return deps.runCommand(() => {
    // Calls onchange if needed.  Return the Promise so runCommand awaits completion, including
    // dismissal of any message.
      return curgame.selectBranchDown(); // Calls onchange if needed; await any message.
    });
  }
  if (control && ! shift && ! alt && lower === "arrowup") {
    e.preventDefault(); // called before await so browser scrolling etc blocked immediately.
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return curgame.moveBranchUp();   // or curgame.()
    });
  }

  if (control && ! shift && ! alt && lower === "arrowdown") {
    e.preventDefault();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return curgame.moveBranchDown(); // or curgame.moveBranchOrderDown()
    });
  }

  if (lower === "home" && curgame.canUnwindMove()) {
    e.preventDefault();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      curgame.gotoStart(); // signals onchange
    });
  }
  if ((lower === "end" || (maccmd && lower === "arrowright")) && curgame.canReplayMove()) {
    e.preventDefault();
    return deps.runCommand(() => {
      curgame.exitEditMode();
      return curgame.gotoLastMove(); // signals onchange
    });
  }
  // CUT MOVE
  if ((control && e.code === "KeyX") || (e.code === "Delete") || e.code === "Backspace") {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(async () => {
      if (curgame.canUnwindMove() &&
          await curgame.message.confirm(
            "Cut current move from game tree?  OK, is yes.  Escape/Cancel is no.")) {
        curgame.exitEditMode();
        await curgame.cutMove(); // signals UI to update and awaits any message
      }
    });
  }
  // PASTE MOVE
  if (control && !shift && e.code === "KeyV") { // "v"
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(async () => {
      if (curgame.canPaste()) {
        await curgame.pasteMoveSameGame();
        curgame.exitEditMode();
      }
      else
        await curgame.message?.message("No cut move to paste at this time.");
    });
  }
  // PASTE MOVE ANOTHER GAME
  if (control && shift && e.code === "KeyV") {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(async () => {
      const games = deps.getGames();
      if (games.length >= 2) {
        const other = games.findIndex( (g) => curgame !== g && g.canPaste() );
        if (other !== -1) {
          await curgame.pasteMoveOtherGame(games[other]);
          curgame.exitEditMode();
        }
        else
          await curgame.message?.message("No other game has a cut move at this time.");
      } else
          await curgame.message?.message("No other game has a cut move at this time.");
    });
  }
  // COPY PATHNAME
  else if (! shift && ! alt && control && e.code === "KeyC") {
    e.preventDefault();
    e.stopPropagation();
    return deps.runCommand(async () => {
      // filename is full path in Electron; filebase in browser
      const text = curgame.filename ?? curgame.filebase ?? "";
      if (text === "") {
        await deps.showMessage("No file is associated with the current game.");
        return;
      }
      // web clipboard API (works in Electron too)
      try {
        await navigator.clipboard.writeText(text);
        // await deps.showMessage(`Copied: ${text}`);
      } catch {
        // If the browser disallows it (e.g., not a secure context), let the user know.
        await deps.showMessage("Copy failed (clipboard permissions).");
      }
    });
  } // copy file name

} // handlekeypress()

/// isEditingTarget return true if the element that sourced the event has user editable content,
/// as text boxes, <p>'s where iscontenteditable=true is set, <div>'s, etc.
///
function isEditingTarget (t: EventTarget | null): boolean {
  const elt = t as HTMLElement | null;
  if (!elt) return false; // default is not editing target
  if (elt.isContentEditable) return true;
  const tag = elt.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return true;
  // if (tag === "TEXTAREA") return true;
  // if (tag === "INPUT") {
  //   const type = (elt as HTMLInputElement).type?.toLowerCase?.() ?? "text";
  //   // Common text inputs are editable, but gpt5 generated this list, likely don't need a lot of it.
  //   return ["text", "search", "url", "tel", "password", "email", "number"].includes(type);
  // }
  return false;
}

///
//// Open Command
///

/// This could take getGame: () => Game instead of gameref to avoid MutuableRefObject warning
/// Needs to handle all errors and message to user, which it should anyway, but callers don't
/// await here due to event propagation and whatnot, meaning errors don't appear appropriately to users.
///
/// Typescript evolving code function signature chanage that keeps current callers type compliant ...
/// Change the function signature to essentially an optional argument to avoid having to change call
/// sites:
///    ..., setDefaultGame, confirmMessage}: CmdDependencies & 
///                                          { confirmMessage?: ProviderProps["confirmMessage"] }
/// The & intersection means the single arg to the function must be assignable to both CmdDependencies
/// and { confirmMessage? ...} types.  Because confirmMessage is optional, anything that satisfies
/// CmdDependencies also satisfies the intersection op's right operand.
///
/// I chose to update CmdDependencies because two call sites aren't a burden to update since there is
/// no update if I add the message dialog to CmdDependencies the one place I create them.
///
async function doOpenButtonCmd (
    {gameRef, bumpVersion, fileBridge, getGames, setGames, setGame, getDefaultGame,
     setDefaultGame, bumpTreeLayoutVersion, showMessage, appStorageBridge,
     getPendingAutoSave}: CmdDependencies) :
        Promise<void> {
  //
  // TRYING WEIRD IMPL THAT MAKES THE ENTIRE BODY BE A CONTINUATION PASSED TO checkDirtySave SO THAT
  // BROWSER DOESN'T DENY OPENING FILE DUE TO AWAITING FILE SAVE, DIALOG CLICK KEEPS USER ACTIVATION.
  //
  // doOpenContinuation is main work of doOpenButtonCmd, but it must be invoked from the click
  // handler of the file save prompt in checkDirtySave to avoid the browser denying file open prompt
  // down in doOpenGetFileGame.
  const doOpenContinuation = async () => {
    let fileHandle = null;
    let filename = "";
    let data = "";
    try {
      if (fileBridge.canPickFiles()) { // Normal path
        const res = await fileBridge.pickOpenFile();
        if (res === null) return;  // User aborted.
        fileHandle = res.cookie;
        filename = res.filename;
      } else {
        // Can't just get file info, prompt user and open file, not normal path, defensive programming.
        const res = await fileBridge.open();
        if (res === null) return; // User aborted.
        filename = res.path!; // res !== null, path has value.
        data = res.data;  // Don't bind cookie, we know it is null because can't pick files.
      }
    } catch (err) {
      await showMessage(`Could not choose or read a file to open.\n\n${errorDetail(err)}`);
      return;
    }
    // Now fileHandle is non-null, or data should have contents.  filename is a path or filebase.
    // Check if file already open and in Games
    const games: Game[] = getGames();
    const openidx = games.findIndex(g => g.filename === filename);
    if (openidx !== -1) {
      // Show existing game, updating games MRU and current game.
      addOrGotoGame({idx: openidx}, gameRef.current, games, setGame, setGames, getDefaultGame, setDefaultGame);
    } else {
      await doOpenGetFileGame(fileHandle, filename, data, fileBridge, gameRef, appStorageBridge,
                              getPendingAutoSave, showMessage!, {setGame, getGames, setGames,
                                                                getDefaultGame,
                                             setDefaultGame});
      bumpVersion();
      bumpTreeLayoutVersion();
    }
    focusOnRoot();
  }; // whole body as doOpenContinuation
  // 
  await checkDirtySave(gameRef.current, fileBridge, appStorageBridge, getPendingAutoSave,
                       getDefaultGame, setDefaultGame, false, // don't delete autosave if no save
                       showMessage!, doOpenContinuation);
  //
  // WORKING VERSION WITH LAST CMD HACK TO AVOID BROWSER REFUSING TO OPEN FILES, before all the
  // continuations passed down through checkDirtySave to MessageDialog.
  //
  // const lastCmd = getLastCommand();
  // setLastCommand({ type: CommandTypes.NoMatter }); 
  // await checkDirtySave (gameRef.current, fileBridge, lastCmd, setLastCommand);
  // // Get file info from user
  // let fileHandle = null;
  // let filename = "";
  // let data = "";
  // if (fileBridge.canPickFiles()) { // Normal path
  //   const res = await fileBridge.pickOpenFile();
  //   if (res === null) return;  // User aborted.
  //   fileHandle = res.cookie;
  //   filename = res.filename;
  // } else {
  //   // Can't just get file info, prompt user and open file, not normal path, defensive programming.
  //   const res = await fileBridge.open();
  //   if (res === null) return; // User aborted.
  //   filename = res.path!; // res !== null, path has value.
  //   data = res.data;  // Don't bind cookie, we know it is null because can't pick files.
  // }
  // // Now fileHandle is non-null, or data should have contents.  filename is a path or filebase.
  // // Check if file already open and in Games
  // const games: Game[] = getGames();
  // const openidx = games.findIndex(g => g.filename === filename);
  // if (openidx !== -1) {
  //   // Show existing game, updating games MRU and current game.
  //   addOrGotoGame({idx: openidx}, gameRef.current, games, setGame, setGames, getDefaultGame, setDefaultGame);
  // } else {
  //   await doOpenGetFileGame(fileHandle, filename, data, fileBridge, gameRef, appStorageBridge,
  //                          showMessage!,
  //                          {setGame, getGames, setGames, getDefaultGame, setDefaultGame});
  //   // drawgametree
  //   // focus on stones
  //   bumpVersion();
  // }
  // focusOnRoot();
} // doOpenButtonCmd()

/// CheckDirtySave prompts whether to save the game if it is dirty.  If saving, then it uses the
/// game filename, or prompts for one if it is null.  New/Open can leave the current game dirty with
/// an autosave for safety.  When closing is true, delete the autosave on Don't Save, but do not run
/// the continuation on a real save failure.  The continuation may be synchronous or asynchronous
/// and runs at most once.
///
/// MAJOR BROWSER / REACT issue:
/// There is a browser (and maybe electron shell) issue with “transient user activation” rule where
/// some things are only valid when the web stack can prove a user wanted it to happen.  As soon as
/// you await anything (or even run window.confirm/alert), you often lose the original user-gesture,
/// and then calls like showOpenFilePicker / showSaveFilePicker may be ignored or blocked, so the 
/// Open dialog (and sometimes your New Game modal timing) never shows.
///
async function checkDirtySave (g: Game, fileBridge: FileBridge, appStorage: AppStorageBridge,
                               getPendingAutoSave: GetPendingAutoSave,
                               getDefaultGame: () => Game | null,
                               setDefaultGame: (g: Game | null) => void,
                               closing: boolean,
                               message: ShowMessageDialogSig,
                               continuation: () => void | Promise<void>): Promise<void> {
  // A continuation can be synchronous or async (New Game, Open, Close).  Await either.  Continue
  // on successful save, Don't Save, or cancelled Save As.  Do not automatically continue after a
  // failed save.
  try {
    // Save the current comment back into the model before checking dirty.
    if (g.saveCurrentComment()) g.onChange();
    if (! g.isDirty) {
      await continuation();
      return;
    }
    await message("Game is unsaved.  Confirm saving game.",
      { title: "Confirm Saving Game", primary: "Save", secondary: "Don’t Save",
        onConfirm: async () => {
          let warning: string | null = null;
          try {
            const result = await saveGameToFile(g, fileBridge, appStorage, getPendingAutoSave,
                                                getDefaultGame, setDefaultGame,
                                                g.saveCookie === null ? "game01.sgf" : 
                                                  g.filename!, g.saveCookie === null);
            if (result !== null) warning = result.cleanupWarning;
          } catch (err) {
            const detail = `Could not save ${exhaustiveGameBasename(g)}.  ` +
                           `Your game is still open and unsaved.\n\n${errorDetail(err)}`;
            if (closing) {
              await message(detail);
            } else {
              // New/Open does not close the dirty game.  Use a fresh click for the continuation
              // so the user can still launch a browser file picker after seeing the error.
              await message(detail, {primary: "Continue without Saving", secondary: "Cancel",
                                     onConfirm: continuation});
            }
            return;
          }
          // Cancellation of Save As is not a save failure.  Continue, without clearing dirty or
          // deleting recovery data.  A cleanup warning after a successful write is not a save error.
          if (warning !== null)
            await message(warning, {primary: "Continue", secondary: "Cancel",
                                    onConfirm: continuation});
          else
            await continuation();
        },
        onCancel: async () => {
          // Close game means user is done and chose not to save, so no need to keep auto save.
          if (closing) {
            const warning = await tryDeleteAutoSave(appStorage, getAutoSaveName(g.filebase),
                                                    getPendingAutoSave);
            if (warning !== null) await message(warning);
          }
          await continuation();
        },
      });
  } catch (err) {
    // A continuation that throws must not be retried after the dialog resolves.
    await message(`Could not complete the command.\n\n${errorDetail(err)}`);
  }
} // checkDirtySave()

/// doOpenGetFileGame calls getFileGameCheckingAutoSave wrapped in try/catch and error handling.
/// If fileHandle is null, then data must have file contents of the file the user chose to open;
/// otherwise, use fileHandle.  Reading, parsing and initialization complete before registering the
/// new Game, so failure during any of these steps leaves the current game and MRU list intact.
///
async function doOpenGetFileGame (
    fileHandle: unknown, filename: string, data: string, fileBridge: FileBridge,
    gameref: React.MutableRefObject<Game>, appStorage: AppStorageBridge,
    getPendingAutoSave: GetPendingAutoSave, showMessage: ShowMessageDialogSig,
    gamemgt: {setGame: (g: Game) => void, getGames: () => Game[], setGames: (gs: Game[]) => void,
              getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void}) {
  let warning: string | null = null;
  try {
    warning = await getFileGameCheckingAutoSave // THIS IS THE ESSENCE OF THIS FUNCTION
      (fileHandle, filename, fileBridge, data, appStorage, getPendingAutoSave, showMessage,
       {gameRef: gameref, ...gamemgt});
  } catch (err: unknown) {
    const kind = err instanceof SGFError ? "IO/SGF Error" : "Error";
    console.error(err);
    await gameref.current.message!.message(
      `${kind} opening or reading ${filename}.\n\n${errorDetail(err)}`);
    return;
  }
  // A failure deleting an autosave is not a failure opening the game.
  if (warning !== null) await showMessage(warning);
} //doOpenGetFileGame()

/// GetFileGameCheckingAutoSave checks the auto save file and prompts user whether to use it.  If we
/// use the auto save file, then we need to mark game dirty since the file is not up to date.  Keep
/// that recovery file until the game is saved or discarded.  If opening the older file, delete the
/// autosave only after successful creation.  Return any cleanup warning separately from game
/// creation errors.  If fileHandle is null, data must not be "".
///
async function getFileGameCheckingAutoSave 
    (fileHandle: unknown, filename: string, fileBridge: FileBridge, data: string,
     appStorage: AppStorageBridge, getPendingAutoSave: GetPendingAutoSave, showMessage: ShowMessageDialogSig,
     gamemgt: {gameRef: React.MutableRefObject<Game>, setGame: (g: Game) => void,
               getGames: () => Game[], setGames: (gs: Game[]) => void,
               getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void}):
     Promise<string | null> {
  // Check auto save file exisitence and ask user which to use.
  const autoSaveName = getAutoSaveName(filename); // autosave name based on filebase
  let recoveryExists = false;
  let warning: string | null = null;
  try {
    // Open's picker has already returned.  Wait here, before inspecting recovery existence/date
    // or reading/deleting the file, not before requesting the picker.  With foreground
    // execution reserved, no new autosave can start while we do this work.
    const pending = getPendingAutoSave();
    if (pending !== null) await pending;
    recoveryExists = await appStorage.exists(autoSaveName);
  } catch (err) {
    // App storage may be unavailable even when ordinary file IO is working.  Keep Open usable.
    warning = `Could not check autosave ${autoSaveName}.  ` +
              `Opened the selected file instead.\n\n${errorDetail(err)}`;
    console.warn(warning);
  }
  let useAutoSave = false;
  if (recoveryExists) {
    const autosSaveTime = await appStorage.timestamp(autoSaveName); 
    const filebase = filename.split(/[/\\]/).pop() ?? filename;
    useAutoSave = (autosSaveTime === null ||
                   autosSaveTime > (await fileBridge.getWriteDate(fileHandle) ?? 0)) &&
                  await showMessage(autosSaveTime === null ?
                                    `Found auto saved file for ${filebase} with unknown date.` :
                                    `Found more recent auto saved file for ${filebase}.`,
                                    {title: "Confirm Opening Autosave", primary: "Open Autosave",
                                     secondary: "Open Older File"});
  }
  let g: Game;
  if (useAutoSave) {
    const autodata = await appStorage.readText(autoSaveName);
    if (autodata === null)
      throw new Error("Auto save file existed, user chose to open it, but App Storage had no data.");
    g = await parseAndCreateGame(null, autoSaveName, fileBridge, autodata);
    g.isDirty = true; // autosave is newer than the on-disk file and "not saved"
  } else {
    g = await parseAndCreateGame(fileHandle, filename, fileBridge, data);
  }
  // Use the original file identity even when opening its autosave.  Set identity and dirty state
  // before publishing, so registration and UI callbacks see a fully initialized Game.
  g.saveGameFileInfo(fileHandle, filename);
  // Use the live current game and games list at publication, after the asynchronous read.
  addOrGotoGame({g}, gamemgt.gameRef.current, gamemgt.getGames(), gamemgt.setGame, gamemgt.setGames,
                gamemgt.getDefaultGame, gamemgt.setDefaultGame);
  // Keep the recovery file if used or if creation failed.  Delete an unused autosave only after
  // the original file was successfully opened.
  if (recoveryExists && ! useAutoSave) return await tryDeleteAutoSave(appStorage, autoSaveName);
  return warning;
} // getFileGameCheckingAutoSave()

/// parseAndCreateGame parses the SGF contents and creates a new, detached Game.  If fileHandle is
/// non-null, read the contents from the file; otherwise, use data.  Browsers without filehandle
/// support return the contents as a string, and autosave recovery from app storage receives the
/// contents as a string; hence data.  Callers must handle exceptions from reading, parsing, or
/// creating the Game, and set its file identity and dirty state before registering it.
///
async function parseAndCreateGame (fileHandle: unknown, filename: string, fileBridge: FileBridge,
                                   data: string): Promise<Game> {
  if (fileHandle !== null) {
    debugAssert(data === "", "If fileHandle non-null, then data should not have contents yet???");
    const tmp = await fileBridge.readText(fileHandle);
    if (tmp !== null)
      data = tmp;
    else {
      throw new Error(`Can't read file: ${filename}`);
    }
  } else if (data === "") {
    throw new Error(`File has no data: ${filename || "unnamed game"}`);
  }
  const pg = parseFileToMoves(data);
  return createGameFromParsedGame(pg);
} // parseAndCreateGame()

///
//// Save Commands
///

async function doWriteGameCmd ({ gameRef, bumpVersion, fileBridge, getDefaultGame,
                                 setDefaultGame, appStorageBridge, getPendingAutoSave, showMessage }: CmdDependencies,
                                 flipped = false): Promise<void> {
  const g = gameRef.current;
  try {
    g.saveCurrentComment();
    const result = await saveGameToFile(g, fileBridge, appStorageBridge, getPendingAutoSave,
                                        getDefaultGame, setDefaultGame, flipped ? "flipped-game-view.sgf" :
                                                                  (g.filename ?? "game.sgf"),
                                        false, flipped);
    if (result !== null && result.cleanupWarning !== null)
      await showMessage(result.cleanupWarning);
  } catch (err) {
    await showMessage(`Could not ${flipped ? "save flipped view of" : "save"} ` +
                      `${exhaustiveGameBasename(g)}.\n\n${errorDetail(err)}`);
  } finally {
    bumpVersion();
    focusOnRoot();
  }
} // doWriteGameCmd()

async function saveAsCommand ({ gameRef, bumpVersion, fileBridge, getDefaultGame,
                                setDefaultGame, appStorageBridge, getPendingAutoSave, showMessage }: CmdDependencies):
    Promise<void> {
  const g = gameRef.current;
  try {
    g.saveCurrentComment();
    const result = await saveGameToFile(g, fileBridge, appStorageBridge, getPendingAutoSave,
                                       getDefaultGame, setDefaultGame, g.filename ?? "game.sgf", true);
    if (result !== null && result.cleanupWarning !== null)
      await showMessage(result.cleanupWarning);
  } catch (err) {
    await showMessage(`Could not Save As for ${exhaustiveGameBasename(g)}.\n\n${errorDetail(err)}`);
  } finally {
    bumpVersion();
    focusOnRoot();
  }
} // saveAsCommand()


/// saveGameToFile shares serialization, writing, and successful-save bookkeeping across the Save
/// commands, the dirty-game prompt, and saving games before application close.  The caller must
/// save the current comment first if g is the current Game.  Returns null if the user cancels
/// saving, and throws if serialization or writing fails.  On success, returns an object whose
/// cleanupWarning property is non-null if removing the autosave failed.  suggestedName is the
/// suggested filename, saveAs forces choosing a destination, and flipped saves an exported view
/// without changing the Game's file association or dirty state.
///
async function saveGameToFile (
    g: Game, fileBridge: FileBridge, appStorage: AppStorageBridge,
    getPendingAutoSave: GetPendingAutoSave,
    getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void,
    suggestedName: string, saveAs: boolean, flipped = false):
    Promise<{cleanupWarning: string | null} | null> {
  const autoSaveName = getAutoSaveName(g.filebase);
  const data = flipped ? g.buildSGFStringFlipped() : g.buildSGFString();
  const result = saveAs ? await fileBridge.saveAs(suggestedName, data) :
                 await fileBridge.save(flipped ? null : g.saveCookie, suggestedName, data);
  if (result === null) return null;
  if (flipped) return {cleanupWarning: null};
  // Publish the successful write before attempting recovery-file cleanup.
  g.saveGameFileInfo(result.cookie, result.filename);
  g.isDirty = false;
  if (g === getDefaultGame()) setDefaultGame(null);
  g.onChange();
  // Wait for an earlier recovery writer only now, after the user-file picker/write succeeds.
  // Otherwise that writer could recreate the recovery file after we delete it.  Flipped export
  // and cancelled/failed saves return or throw above without deleting recovery.
  return {cleanupWarning: await tryDeleteAutoSave(appStorage, autoSaveName, getPendingAutoSave)};
}

///
//// App Closing Saving and Cleanups
///

/// doAppCloseCmd runs under runCommand.  Main owns the native close event and supplies the native
/// confirmation dialog.  The renderer owns the decisions, save order, and recovery cleanup.
/// Return true only after all dirty games have been handled.  A cancelled close leaves all games
/// open; successful saves and explicit Don't Save decisions take effect as we process each game.
///
async function doAppCloseCmd (curGame: Game, games: Game[], fileBridge: FileBridge,
                              appStorageBridge: AppStorageBridge, getPendingAutoSave: GetPendingAutoSave,
                              getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void,
                              confirmAppClose: NonNullable<Window["electron"]>["confirmAppClose"]):
    Promise<boolean> {
  // Capture only the displayed game's uncontrolled comment textarea before inspecting dirty state.
  curGame.saveCurrentComment();
  // No new background autosave can start under the foreground reservation.  Wait for any
  // previous writer before deleting recovery files, including when there are no dirty games.
  const pending = getPendingAutoSave();
  if (pending !== null) await pending;

  const dirtyGames = getDirtyGamesForAppClose(games);
  if (dirtyGames.length === 0) return true;

  // Prompt for Each is the default action; Save All avoids individual confirmations but still
  // opens Save As for games without a file association.  A single dirty game needs no overview.
  let saveAll = false;
  if (dirtyGames.length > 1) {
    const choice = await confirmAppClose(dirtyGames.map(g => exhaustiveGameBasename(g)));
    if (choice !== "promptEach" && choice !== "saveAll") return false;
    saveAll = choice === "saveAll";
  }

  for (const g of dirtyGames) {
    const choice = saveAll ? "save" : await confirmAppClose([exhaustiveGameBasename(g)]);
    if (choice === "save") {
      // Save As cancellation or a failed write aborts close.  Earlier successful saves stand.
      if (! await saveGameBeforeClose(g, fileBridge, appStorageBridge, getPendingAutoSave,
                                      getDefaultGame, setDefaultGame)) return false;
    } else if (choice === "discard") {
      // The user explicitly chose Don't Save.  Delete this game's autosave now, not after the
      // remaining prompts.  Keep the game dirty in case a later prompt cancels application close.
      // A cleanup failure is logged by tryDeleteAutoSave but does not interrupt closing.
      await tryDeleteAutoSave(appStorageBridge, getAutoSaveName(g.filebase));
    } else {
      return false; // Cancel Close (or an unexpected response) leaves the application open.
    }
  }
  return true;
}

/// exhaustiveGameBasename returns the basename to be shown in the native close prompt.  This tries
/// extra hard, ignoring invariants, and testing heavily.  It uses "unnamed" for games without
/// file names.
///
function exhaustiveGameBasename (g: Game): string {
  if (g.filebase !== null && g.filebase !== undefined && g.filebase !== "") return g.filebase;
  if (g.filename !== null && g.filename !== undefined && g.filename !== "") {
    const parts = g.filename.split(/[/\\]/);
    const base = parts[parts.length - 1];
    if (base !== undefined && base !== "") return base;
    return g.filename;
  }
  return "unnamed";
}

/// getDirtyGamesForClose returns dirty games, with games that have filenames/filehandles first and
/// unnamed games last for SaveAs prompting.
///
function getDirtyGamesForAppClose (games: Game[]): Game[] {
  const namedDirtyGames: Game[] = [];
  const unnamedDirtyGames: Game[] = [];
  for (const g of games) {
    if (! g.isDirty) continue;
    if (g.saveCookie !== null && g.filename !== null && g.filename !== "") {
      namedDirtyGames.push(g);
    } else {
      unnamedDirtyGames.push(g);
    }
  }
  return [...namedDirtyGames, ...unnamedDirtyGames];
}

/// saveGameBeforeClose reuses the normal renderer save behavior for one game during app close.
/// It returns false when Save As is cancelled or when the save fails, which tells main to keep
/// the app open.
/// NOTE, we don't use DoWriteGameCommand because it affects lastCommandKind, saves the current
/// comment edit box to the model, and does some other cleanup not needed here.
///
async function saveGameBeforeClose (
    g: Game, fileBridge: FileBridge, appStorageBridge: AppStorageBridge,
    getPendingAutoSave: GetPendingAutoSave,
    getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void):
    Promise<boolean> {
  try {
    const saveAs = g.saveCookie === null || g.filename === null || g.filename === "";
    const suggestedName = g.filename !== null && g.filename !== "" ? g.filename : "game01.sgf";
    const result = await saveGameToFile(g, fileBridge, appStorageBridge, getPendingAutoSave,
                                       getDefaultGame, setDefaultGame, suggestedName, saveAs);
    // Cleanup warnings were logged; they do not prevent closing after a successful write.
    return result !== null;
  } catch (err) {
    const detail = `Could not save ${exhaustiveGameBasename(g)}.  ` +
                   `The application will remain open.\n\n${errorDetail(err)}`;
    console.error(detail);
    // The close command owns this error dialog, just like other foreground commands.
    await g.message!.message(detail);
    return false;
  }
}

///
//// Pet Commands for Common Editing
///

/// ReplaceIndexedMarkedRef is a common command that replaces an indexed reference to a 
/// location (d4) with "marked stone" for a triangle adornment at that location or 
/// "marked square stone".  This confirms index has an adornment marking it.  This also searches
/// all adornments for the first reference occurring in the comment rather than just take the first
/// adornment that matches.
///
/// For some reason the convention on computer go board displays is to count rows from the bottom
/// to the top, and SGF for some reason records moves as col,row pairs instead of row,col.
/// Hence, we build moveRef backwards with column first and flipping row from bottom of board.
///
async function replaceIndexedMarkedRef (curgame: Game): Promise<void> {
  const s = curgame.getComments();
  const adornments = curgame.currentMove === null ? curgame.startAdornments
                                                  : curgame.currentMove.adornments;
  if (adornments.length === 0) {
    await curgame.message.message("There are no marked stones or points on the current board.");
    return;
  }
  // Don't need to escape board SGF indexes (<letter><digits>).
  // const escapeRegex = (text: string): string => 
  //   {return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");}
  let firstMatchIdx = -1;
  let firstMatchLen = 0;
  let firstReplaceText = "";
  for (const a of adornments) {
    const moveRef = String(modelCoordinateToDisplayLetter(a.column)) +
                    String(curgame.board.size + 1 - a.row);
    const re = new RegExp(`\\b${moveRef}\\b`); // ...`\\b${escapeRegex(moveRef)}\\b`);
    const relower = new RegExp(`\\b${moveRef.toLowerCase()}\\b`); // escapeRegex(moveRef.tolower...)
    let m = re.exec(s);
    if (m === null) {
      m = relower.exec(s);
      if (m === null) continue;
    }
    let replaceText: string;
    if (a.kind === AdornmentKinds.Triangle) replaceText = "marked stone";
    else if (a.kind === AdornmentKinds.Square) replaceText = "square marked stone";
    else replaceText = a.letter;
    // We have a match, but because we're looping the adornments and not the comment characters,
    // see if we found the first such reference so that the comment updates are more obvious.
    if (firstMatchIdx === -1 || m.index < firstMatchIdx) {
      firstMatchIdx = m.index;
      firstMatchLen = m[0].length;
      firstReplaceText = replaceText;
    }
  } // loop adornments
  if (firstMatchIdx === -1) {
    await curgame.message.message("There is no marked location reference in the current comment.");
  } else {
    await updateCurrentComment(s.substring(0, firstMatchIdx) + firstReplaceText + 
                               s.substring(firstMatchIdx + firstMatchLen),
                               curgame);
  }
} // replaceIndexedMarkedRef

/// ReplaceIndexedMoveRef is a common editing commant that replaces an indexed reference to a move,
/// like d4 with the word "this".  This confirms index is for the current move.
///
/// For some reason the convention on computer go board displays is to count rows from the bottom
/// to the top, and SGF for some reason records moves as col,row pairs instead of row,col, and
/// it counts the rows from the top to the bottom.
/// Hence, we build moveRef backwards with column first and flipping row from bottom of board.
///
async function replaceIndexedMoveRef (curgame: Game, deps: CmdDependencies): Promise<void> {
  const move = curgame.currentMove;
  if (move === null) {
    await curgame.message.message("No current move, no move ref to search for.");
    return;
  }
  const moveRef = String(modelCoordinateToDisplayLetter(move.column)) +
                  String(curgame.board.size + 1 - move.row);
  let re = new RegExp(`\\b${moveRef}\\b`);
  const s = curgame.getComments();
  let m = re.exec(s);
  if (m === null) {
    re = new RegExp(`\\b${moveRef.toLowerCase()}\\b`);
    m = re.exec(s);
  }
  if (m !== null) {
    const newComment = s.substring(0, m.index) + "this" + s.substring(m.index + moveRef.length);
    await updateCurrentComment(newComment, curgame);
  } else {
    await deps.showMessage(`No reference to ${moveRef} found.`);
  }
} // replaceIndexedMoveRef

/// deleteCommentLine is common editing command that deletes the 1-based line in the comment.
///
async function deleteCommentLine (num: number, curgame: Game): Promise<void> {
  debugAssert(num > 0, `Must call deleteCommentLine with num > 0, not ${num}.`)
  const s = curgame.getComments();
  const lines = s.split("\n"); // preserves trailing newline with "" last element
  if (num > lines.length || (lines.length === 1 && lines[0] === "")) {
    await curgame.message.message(`There is no line number ${num}`);
    return;
  }
  lines.splice(num - 1, 1);
  await updateCurrentComment(lines.join("\n"), curgame); // \n between every element
} // deleteCommentLine()

/// updateCurrentComment sets the current comment to the string and pushes the change to the model.
/// It save the previous comment on the system clipboard.
///
async function updateCurrentComment(s: string, curgame: Game): Promise<void> {
  // Get old for system clipboard.
  const old = curgame.getComments() ?? "";
  if (old !== "") { 
    // Clipboard APIs may throw if unavailable or denied.  Windows/.NET throws null deref if "".
    try {
      await navigator.clipboard.writeText(old);
    } catch { 
      await curgame.message.message("Storing the deleted comment on the system clipboard failed.");
    }
  }
  curgame.setComments(s); // Update UI
  curgame.saveCurrentComment(); // Update model

  // Trigger re-render / dirty bit updates.
  curgame.onChange();
  curgame.onTreeHighlightChange();
} // updateCurrentComment()

///
//// Games and Setup Helpers
///

/// gameInfoCmd saves the game comment if shown currently, lifts any parsed game properties to
/// game.miscGameInfo, and launches the dialog.  The command owns it until confirmation or cancel.
///
function gameInfoCmd (curgame: Game, showGameInfo: () => Promise<void>): Promise<void> {
  // in case we're on the empty board state and comment is modified.
  curgame.saveCurrentComment(); 
  // Lift parsed game properties to .miscGameInfo if it isn't already superceding game properties.
  if (curgame.parsedGame !== null) {
    if (curgame.miscGameInfo === null) {
      // If misc properties still in parsed structure, capture them all to pass them through
      // if user saves file.  When miscGameInfo non-null, it supercedes parsed structure.
      curgame.miscGameInfo = copyProperties(curgame.parsedGame.properties);
    }
  } else if (curgame.miscGameInfo === null)
    curgame.miscGameInfo = {};
  // Launch dialog and return its lifetime to runCommand.
  return showGameInfo();
}

/// closeGameCmd handles swapping out current game if necessary, checking dirty save, 
/// creating default game if need be, etc.
/// Overly general code here due to legacy C# app that handled arbitrary games in a dialog.  If no
/// dialog in this version, can simplify, and if dialog need to pass all the dependencies.
///
async function closeGameCmd (game: Game, deps: CmdDependencies): Promise<void> {
  // checkDirtySave will set default game to null if we save the default game, but if we're saving
  // default game here, then we're about to close it and set it to null anyway.  If we need a new
  // one, then blow we make and set it.
  await checkDirtySave(game, deps.fileBridge, deps.appStorageBridge, deps.getPendingAutoSave,
                       deps.getDefaultGame, deps.setDefaultGame,
                       true, // closing; a real save failure must leave the game open
                       deps.showMessage!,
                       () => removeGame(deps, game)); // only remove if continuation runs
}

///
//// Messaging for Model
///

/// Keeping old browserMessageOrQuery (was just two lines when bootstrapping) and new MessageDialog.
/// USE_MESSAGE_DIALOG lets me flip between the bootstrapping equivalent (alert/confirm) and 
/// MessageDialog, but it is always true for consistent UI.  Maybe MessageDialog is the only way in 
/// Electron shell, but I want to keep this.  I ended up using browserMessageOrQuery in places 
/// rather than MessageDialog for a simpler API when I don't need a response or user context for a 
/// continuation dialog prompt.
///
let USE_MESSAGE_DIALOG = true;
/// Need GameProvider to set this when it gets openMessageDialog so that we have access to it.  See
/// setMessageDialogOpener.
let messageDialogOpener: | ShowMessageDialogSig | null 
    = null;

/// Turn MessageDialog usage on/off at runtime (leave false to use alert/confirm).  Don't really
/// need this, vestigial only.
export function setUseMessageDialog(flag: boolean) {
  USE_MESSAGE_DIALOG = !!flag;
}

// Provider wires this with App.tsx's openMessageDialog when available.
export function setMessageDialogOpener(
  fn: ShowMessageDialogSig | null
) {
  messageDialogOpener = fn;
}

/// Quick and dirty messaging and confirming with user for model code used in early development
/// time, but now we have MessageDialog.  Updated this code to use a global flag to either do the
/// old bootstrapping behavior, or use the new MessageDialog so that I can play with that.  Two
/// things to NOTE:
///  * using game.message.confirm still has the old behavior of only showing OK/Cancel and needs
///    messages to be clear what each button means
///  * using this confirm doesn't leverage the MessageDialog continuation to solve the user 
///    activation issue when asking to save a dirty game and then trying to open a file
///
const browserMessageOrQuery: MessageOrQuery = {
  // bootstrapping implementation
  //  message: (msg) => alert(msg),
  //  confirm: async (msg) => window.confirm(msg),
  message: (msg: string) => {
    if (USE_MESSAGE_DIALOG && messageDialogOpener) {
      // MessageDialog returns Promise<boolean>; discard result to match Promise<void>.
      return messageDialogOpener(msg).then(() => {});
    }
    alert(msg);                 // synchronous
    return Promise.resolve();   // present async surface (acts like I declared the lambda with async)

  },
  confirm: (msg: string) => {
    if (USE_MESSAGE_DIALOG && messageDialogOpener) {
      // For confirm we keep the boolean result.
      return messageDialogOpener(msg); // return the Promise, caller decides whether to await
    }
    const ok = window.confirm(msg);        // synchronous
    return Promise.resolve(ok);            // present async surface
  },
};

// gpt5 showed me this equivalent impl by way of explaining async/await in typescript.  It is
// equivalent to what I have, and my usage sites appropriately await.  In typescript, you can return
// a Promise without using the async keyword, and async is only required on a function if you await
// inside it.
//
// const browserMessageOrQuery: MessageOrQuery = {
//   message: async (msg: string) => {
//     if (USE_MESSAGE_DIALOG && messageDialogOpener) {
//       await messageDialogOpener(msg); // discard result
//       return;
//     }
//     alert(msg);
//   },
//   confirm: async (msg: string) => {
//     if (USE_MESSAGE_DIALOG && messageDialogOpener) {
//       return await messageDialogOpener(msg);
//     }
//     return window.confirm(msg);
//   },
// };

///
//// Autosave
///

const AUTOSAVE_INTERVAL = 45_000;
const AUTOSAVE_INACTIVITY_INTERVAL = 5_000;
const UNNAMED_AUTOSAVE = "unnamed-new-game-autosave.sgf";
const UNNAMED_AUTOSAVE_TIMEOUT_HOURS = 12;
const AUTOSAVE_APPSTORAGE_GC_DAYS = 7;  // 3?

/// maybeAutoSave saves the current comment to the model, builds the SGF string, and writes it to
/// the app storage.  Returns true only when a recovery file was written.  Leaves the game dirty
/// and reports failures without throwing out of a timer or shutdown callback.
///
async function maybeAutoSave (g: Game, appStorageBridge: AppStorageBridge,
                              reportWarning?: (warning: string | null) => void): Promise<boolean> {
  const name = getAutoSaveName(g.filebase);
  try {
    if (g.saveCurrentComment()) g.onChange();
    if (! g.isDirty) return false;
    const data = g.buildSGFString();
    // Don't set isDirty to false because we did not save the user's file.
    await appStorageBridge.writeText(name, data); // OPFS or fallback (localStorage)
    reportWarning?.(null);
    return true;
  } catch (err) {
    const detail = `Autosave failed for ${exhaustiveGameBasename(g)}.  Save your game manually.\n${errorDetail(err)}`;
    console.error(detail);
    // Persistent status warning, not a repeated modal that interrupts editing or file picking.
    // Shutdown callers omit the callback; their final autosave is best effort.
    reportWarning?.(detail);
    return false;
  }
}

/// tryDeleteAutoSave handles recovery-file cleanup separately from the operation that prompted it.
/// Failure is a warning, never a reason to undo an otherwise successful file write or open.
/// Save and Close pass getPendingAutoSave to wait for an earlier writer before deletion.
/// Startup already excludes autosave, and Open already waited before inspecting recovery.
///
async function tryDeleteAutoSave (appStorage: AppStorageBridge, name: string,
                                  getPendingAutoSave?: GetPendingAutoSave): Promise<string | null> {
  try {
    const pending = getPendingAutoSave?.() ?? null;
    if (pending !== null) await pending;
    if (await appStorage.exists(name) && ! await appStorage.delete(name))
      throw new Error("Could not delete the recovery file.");
    return null;
  } catch (err) {
    const warning = `Could not remove autosave ${name}.\n\n${errorDetail(err)}`;
    console.warn(warning);
    return warning;
  }
}

function errorDetail (err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/// getAutoSaveName:
///  - If there is no file info, use "unnamed-new-game-autosave.sgf"
///  - Else take game.filebase (e.g., "foo.sgf") and produce "foo-autosave.sgf"
function getAutoSaveName(name: string | null): string {
  if (name === null) return UNNAMED_AUTOSAVE;
  const parts = name.split(/[/\\]/);
  name = parts[parts.length - 1] || name;
  // Insert "-autosave" before the .sgf extension; if no .sgf, just append it.
  const m = name.match(/^(.*?)(\.sgf)$/i);
  return m ? `${m[1]}-autosave${m[2]}` : `${name}-autosave.sgf`;
}

/// looksLikeAutoSave makes sure it is a file SGF Editor saved based on our naming convention and
/// file extension.
///
function looksLikeAutoSave(name: string): boolean {
  // match both unnamed and named autosave convention.  Regexp /.../, escape period to make it
  // literal (no match single char), $ ties to end of string, i is case-insensitive.
  return name === UNNAMED_AUTOSAVE || /-autosave\.sgf$/i.test(name);
}

/// gcOldAutosaves makes sure we're not monotonically accumulating autosave files.
///
async function gcOldAutoSaves (appStorage: AppStorageBridge): Promise<void> {
  const cutoff = Date.now() - AUTOSAVE_APPSTORAGE_GC_DAYS * 24 * 60 * 60 * 1000; //milliseconds
  let names: string[] = [];
  try {
    names = await appStorage.list();
  } catch {
    // If listing fails on some platform, just bail quietly.
    return;
  }
  for (const name of names) {
    if (! looksLikeAutoSave(name)) continue;
    try {
      const ts = await appStorage.timestamp(name);
      if (ts !== null && ts < cutoff) {
        await appStorage.delete(name);
        // console.log(`[autosave.gc] deleted ${name}`);
      }
    } catch {
      // best-effort cleanup; ignore individual errors
    }
  }
} // gcOldAutoSaves()

///
//// Keeping UI focused for keybindings
///


/// focusOnRoot called from input handling on esc to make sure all keybindings work.
/// May need to call this if, for example, user uses c-s in comment box, that is, command impls
/// may need to call at end to ensure all keys are working.
///
export function focusOnRoot () {
  const root = document.getElementById("app-focus-root");
  root?.focus();
}

