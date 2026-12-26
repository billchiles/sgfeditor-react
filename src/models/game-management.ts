/// Application-level game creation and management.  The provider owns the games list, current
/// game, and command state.  These helpers operate on that state through supplied callbacks.
/// Game.ts deals with individual games and does not depend on the provider or these helpers.

import type { MutableRefObject } from "react";
import { debugAssert } from "../debug-assert";
import { Board, Move, StoneColors, AdornmentKinds, parsedToModelCoordinates,
         parsedLabelModelCoordinates } from "./Board";
import { Game, setupFirstParsedMove } from "./Game";
import { SGFError, type ParsedGame } from "./sgfparser";

///
/// Command state for repeating commands (just need to know was last command, no other state).
///

export const CommandTypes = {
  NoMatter: "inconsequential-command",
  GotoNextGame: "goto-next-game",
  SavePromptHack: "browser-does-not-open-new-after-prompt",
} as const;

export type CommandType = typeof CommandTypes[keyof typeof CommandTypes];

export type LastCommand =
  | { type: typeof CommandTypes.NoMatter }
  | { type: typeof CommandTypes.GotoNextGame; cookie: {idx: number} }
  | { type: typeof CommandTypes.SavePromptHack; cookie: {dirtyGame: Game} } ;

///
//// Game Creation Helpers
///

/// create_parsed_game takes a ParsedGame and the current game (for messaging and poaching UI
/// callbacks for the new game).  It creates a new Game (which cleans up the current game) and sets
/// up the first moves so that the user can start advancing through the moves.
///
export async function createGameFromParsedGame
    (pgame: ParsedGame, curGame: Game, setGame: (g: Game) => void,
    setLastCreatedGame: (g: Game | null) => void, getGames: () => Game[],
     setGames: (gs: Game[]) => void, getDefaultGame: () => Game | null,
     setDefaultGame: (g: Game | null) => void):
    Promise<Game> {
  const props = pgame.properties;
  // Handicap and empty board handicap / all black stones.  Technically, and to be defensive, HA and
  // AB do not need to agree, and they don't if a user edited the empty board with AB/AW.
  const handicap = ("HA" in props) ? parseInt(props["HA"][0], 10) : 0;
  const allBlack: Move[] | null = ("AB" in props) ? createGameFromParsedAB(props) : null;
  // Get root AW -- NOTE, must set move.whiteIndex after making game object below
  const allWhite: Move[] | null = ("AW" in props) ? createGameFromParsedAW(props) : null;
  // Board size (default 19 with info message; enforce only 19)
  let size = ("SZ" in props) ? parseInt(props["SZ"][0], 10) : Board.MaxSize;
    // await curGame.message!.message(`"No SZ, size, property in .sgf.  Default is 19x19"`);
  if (size !== Board.MaxSize) {
    // TODO: should be user msg and cleanup, this isn't programming error, so no throw
    throw new SGFError(`Only work with size 19 currently, got ${size}.`);
  }
  // Komi
  const komi = "KM" in props ? props["KM"][0] : (handicap === 0 ? Game.DefaultKomi : "0.5");
  //
  // Create new game and clean up current game (throws after this point require model cleanup)
  const g = createGame(size, handicap, komi, allBlack, allWhite,
                       {curGame, setGame, getGames, setGames, getDefaultGame, setDefaultGame});
  // Assign white stone display variant for newly created user moves.
  // general hygiene, delete stuff, shouldn't look here again
  delete props["HA"];
  delete props["AB"];
  delete props["AW"];
  delete props["SZ"];
  delete props["KM"];
  setLastCreatedGame(g); // for catch in doOpenGetFile
  // Players
  if ("PB" in props) g.playerBlack = props["PB"][0];
  if ("PW" in props) g.playerWhite = props["PW"][0];
  // Root comments: C and GC, some apps use C when they should use GC, just grab both.
  if ("C" in props) g.comments = props["C"][0];
  if ("GC" in props) g.comments = props["GC"][0] + g.comments;
  // Initial board adornments (TR/SQ/LB) ...
  if (props["TR"]) for (const coord of props["TR"]) {
    const [r, c] = parsedToModelCoordinates(coord);
    g.startAdornments.push({ kind: AdornmentKinds.Triangle, row: r, column: c });
  }
  if (props["SQ"]) for (const coord of props["SQ"]) {
    const [r, c] = parsedToModelCoordinates(coord);
    g.startAdornments.push({ kind: AdornmentKinds.Square, row: r, column: c });
  }
  if (props["LB"]) for (const token of props["LB"]) {
    const [r, c, ch] = parsedLabelModelCoordinates(token);
    g.startAdornments.push({ kind: AdornmentKinds.Letter, row: r, column: c, letter: ch });
  }
  // general hygiene, delete stuff, shouldn't look here again
  delete props["PB"];
  delete props["PW"];
  delete props["C"];
  delete props["GC"];
  delete props["TR"];
  delete props["SQ"];
  delete props["LB"];
  // Setup remaining model for first moves, comment, etc.
  g.parsedGame = pgame;
  if (pgame.moves !== null) setupFirstParsedMove(g, pgame.moves);
  pgame.moves = null; // should never need this pointer again, and encountering it is a bug
  g.setComments(g.comments);
  return g;
} //createGameFromParsedGame()


/// Assumes "AB" exists.
function createGameFromParsedAB(props: Record<string, string[]>): Move[] {
  const handicapStandardLocs = ["dd", "jd", "pd", "dj", "jj", "pj", "dp", "jp", "pp"];
  return props["AB"].map((coords) => {
    const [row, col] = parsedToModelCoordinates(coords);
    const m = new Move(row, col, StoneColors.Black);
    if (! handicapStandardLocs.includes(coords)) {
      // If not handicap loc, mark as an AB stone that could (not)conflict with a replayed move.
      m.isEditNodeStone = true;
      m.editParent = null;
    }
    m.rendered = false; // setting these two is kind of meaningless, no code should look at them
    m.isLifted = false;
    return m;
  });
}
/// Assume "AW" exists.  Does not set m.whiteIndex because no game access, caller sets after making
/// the game object.
///
function createGameFromParsedAW(props: Record<string, string[]>): Move[] {
  return props["AW"].map((coords) => {
    const [row, col] = parsedToModelCoordinates(coords);
    const m = new Move(row, col, StoneColors.White);
    m.rendered = false; // setting these two is kind of meaningless, no code should look at them
    m.isLifted = false;
    return m;
  });
}

/// createGame makes the game and makes it current game.  The constructor adds handicap stones to
/// the board.
///
export function createGame (size : number, handicap : number, komi : string,
                            handicapStones: Move[] | null = null, all_white : Move[] | null = null,
                            gamemgt: {curGame: Game, setGame: (g: Game) => void,
                                      getGames: () => Game[], setGames: (gs: Game[]) => void,
                                      getDefaultGame: () => Game | null,
                                      setDefaultGame: (g: Game | null) => void}): Game {
    const g = new Game(size, handicap, komi, handicapStones, all_white);
    addOrGotoGame({g}, gamemgt.curGame, gamemgt.getGames(), gamemgt.setGame, gamemgt.setGames,
                  gamemgt.getDefaultGame, gamemgt.setDefaultGame);
    return g;
}

///
//// Game List and Selection Helpers
///

/// removeGame used in closeGameCmd and doOpenGetFileGame for cleanup.
///
export async function removeGame
    (deps : {gameRef: MutableRefObject<Game>,
             setGame: (g: Game) => void, getGames: () => Game[], setGames: (gs: Game[]) => void,
             /*getLastCommand: () => LastCommand,*/ setLastCommand: (c: LastCommand) => void,
             getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void,
             // When invoked as a cmd, these exist, but from removeGame, they don't exist
             bumpVersion?: () => void, bumpTreeLayoutVersion?: () => void },
     game: Game): Promise<void> {
  const curgame = deps.gameRef.current;
  let games = deps.getGames();
  if (game === curgame) {
    if (games.length > 1) { // Rotate game out of current position, use NoMatter since closing cmd
      await gotoNextGameCmd(deps, { type: CommandTypes.NoMatter });
    } else { // No games left, need a default game
      const newg = createGame(Board.MaxSize, 0, "6.5", null, null,
        {
          curGame: curgame, setGame: deps.setGame, getGames: deps.getGames,
          setGames: deps.setGames, getDefaultGame: deps.getDefaultGame,
          setDefaultGame: deps.setDefaultGame
        });
      // Mark this as a default, so if not used, can toss it.
      deps.setDefaultGame(newg); // we're closing the only game, so the new game is a default game
    }
  }
  // Either game is not current (no MRU fuss), or we just set up current game and games list.
  games = deps.getGames();
  const idx = games.indexOf(game);
  if (idx !== -1) deps.setGames(games.slice(0, idx).concat(games.slice(idx + 1)));
}

/// gotoNextGameCmd -- Command Entry Point, called from handleKeyPress and removeGame
///
export async function gotoNextGameCmd
    (deps : {gameRef: MutableRefObject<Game>,
             setGame: (g: Game) => void, getGames: () => Game[], setGames: (gs: Game[]) => void,
             /* getLastCommand: () => LastCommand,*/ setLastCommand: (c: LastCommand) => void,
             getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void,
             // When invoked as a cmd, these exist, but from removeGame, they don't exist
             bumpVersion?: () => void, bumpTreeLayoutVersion?: () => void },
     last: LastCommand): Promise<void> {
  const games = deps.getGames();
  if (games.length < 2) {
    deps.gameRef.current.message?.message("Only one game open currently.  Can't switch games.");
    deps.setLastCommand( { type: CommandTypes.NoMatter });
    return;
  }
  let idx = 1;
  if (last.type === CommandTypes.GotoNextGame) {
    idx = last.cookie.idx;
    debugAssert(idx < games.length, "Eh?! Consecutive GotoNextGame should never reduce games len.");
    idx++;
    // If we rotated through all games, then the games list is completely reversed from when the
    // user started repeatedly invoking this command.  Now if we promote the last game every time
    // the user sees each game in order of most recently visited at the time they started the cmd.
    idx = idx === games.length ? idx - 1 : idx;
  }
  deps.gameRef.current.saveCurrentComment();
  addOrGotoGame({idx}, deps.gameRef.current, games, deps.setGame, deps.setGames,
                deps.getDefaultGame, deps.setDefaultGame);
  deps.setLastCommand({ type: CommandTypes.GotoNextGame, cookie: { idx } })
  deps.bumpVersion?.(); // When invoked as a cmd, these exist, but from removeGame, they don't exist
  deps.bumpTreeLayoutVersion?.();
}

/// addOrGotoGame adds g to the front of the MRU and makes it the current game, or it moves game at
/// idx to the front of thr MRU and makes it the current game.
///
export function addOrGotoGame (arg: { g: Game } | { idx: number }, curGame: Game, games: Game[],
                               setGame: (g: Game) => void, setGames: (gs: Game[]) => void,
                               getDefaultGame: () => Game | null, setDefaultGame: (g: Game | null) => void
                              ): void {
  // Remove default game if unused
  const defaultGame = getDefaultGame();
  let newGames: Game[] | null = games;
  let idx: number = "idx" in arg ? arg.idx : 0;
  if (curGame === defaultGame && ! defaultGame.isDirty) {
    const defaultIdx = games.indexOf(defaultGame); // if curGame, must be at position 0
    if (idx > defaultIdx)
      idx --; // if arg.idx, then game to move is one location less now
    newGames = games.slice(0, defaultIdx).concat(games.slice(defaultIdx + 1));
    setDefaultGame(null);
  }
  newGames = "idx" in arg ? moveGameToMRU(newGames, idx) : [arg.g, ...newGames];
  setGames(newGames);
  setGame(newGames[0]);
  newGames[0].setComments(newGames[0].comments);
  const newCurrent = newGames[0];
  newCurrent.setComments(newCurrent.currentMove !== null ? newCurrent.currentMove.comments :
                                                           newCurrent.comments);
}

/// moveGameToMRU moves an existing game from idx to the front (MRU).
///
function moveGameToMRU (games: Game[], idx: number /*, setGame: (g: Game) => void,
                       setGames: (gs: Game[]) => void */): Game[] {
  if (idx < 0 || idx >= games.length) throw new Error("Must call with valid index.");
  const target = games[idx];
  const rest = games.slice(0, idx).concat(games.slice(idx + 1));
  const newGames = [target, ...rest];
  return newGames;
}
