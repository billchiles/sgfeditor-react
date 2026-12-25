  import { debugAssert } from '../debug-assert';
import { addOrGotoGame } from './AppGlobals';
import { Board, Move, StoneColors, oppositeColor, parsedToModelCoordinates,
         parsedLabelModelCoordinates, modelCoordinateToDisplayLetter,
         getParsedCoordinates, flipParsedCoordinates } from './Board';
import { type StoneColor, type Adornment, type AdornmentKind, AdornmentKinds} from './Board';
import { ParsedGame } from './sgfparser';
import { PrintNode } from './sgfparser';
import { SGFError } from './sgfparser';

export const DEFAULT_BOARD_SIZE = 19;

/// Temporary setup request for one point, not part of the Move's stored state.  NoColor requests
/// an empty point.  For replay of a rendered edit node, addedStone is the existing addition object
/// that we can reuse if the parent board still needs that addition.
type EditStoneRequest = {
  row: number;
  column: number;
  color: StoneColor;
  addedStone: Move | null;
};

///
//// Game
///

export class Game {
  firstMove: Move | null; // if there is any move, this points to a first move
  currentMove: Move | null; // this is null when at the game start or empty board
  size: number;
  board: Board;
  nextColor: StoneColor;
  moveCount: number; // starts at zero, add one when making new moves
  branches: Move[] | null; // null if only one next move
  komi: string;
  handicap!: number; // bang because constructor -> initHandicap
  handicapMoves!: Move[] | null; // bang because constructor -> initHandicap
  allWhiteMoves: Move[] | null;
  filename: string | null; // fullpath if platform provides it
  filebase: string | null; // <name>.<ext>
  saveCookie: unknown | null; // fileHandle if platforms supports it, otherwise string token
  parsedGame: ParsedGame | null; // if from file if game started with file open
  isDirty: boolean;
  playerBlack: string;
  playerWhite: string;
  blackPrisoners: number; // number of white stones captured by black
  whitePrisoners: number; // number of black stones captured by white
  // Comments holds any initial board state comments for the game.  Opening a file sets this.
  comments: string;
  // Adornments that live on the starting board.
  startAdornments: Adornment[] = [];
  miscGameInfo: Record<string, string[]> | null;
  private _cutMove: Move | null = null;
  editMode: boolean; // global edit move mode (F2) for placing/removing setup stones (AB/AW/AE)
  // This starts at a random 32-bit seed and increments every time we make a white Move.
  randomSeedCounter: number;
  


  // This model code exposes this call back that GameProvider in AppGlobals (React Land / UI) sets
  // to bumpVersion(), keeping model / UI isolation.
  // These all have ! on the name to indicate we know the are definitely assigned before use.
  //
  onChange!: () => void; // GameProvider wires this up to bumpVersion, so model can signal UI
  onTreeLayoutChange!: () => void; // full re-render, layout/topolgy change
  onTreeHighlightChange!: () => void; // just highlights or scrolling changes possible
  message!: MessageOrQuery; // optional sink (alert/confirm etc.)
  // NO LONGER USED -- When a move is reified from a ParsedNode during replay/rendering, need to 
  // tell the UI layer the mapping from moves to view models needs updating.
  onParsedNodeReified?: (oldKey: /* ParsedNode */ any, newMove: Move) => void;
  getComments!: () => string; // read current comment from UI, explicitly controlled element
  setComments!: (text: string) => void; // set current comment


  constructor (size : number = 19, handicap : number = 0, komi : string = "6.5", 
               handicapStones: Move[] | null = null, allWhite : Move[] | null = null) {
    this.size = size;
    this.board = new Board(size);
    this.firstMove = null;
    this.currentMove = null;
    this.moveCount = 0;
    this.initHandicap(handicap, handicapStones);
    this.allWhiteMoves = null;
    if (allWhite !== null)
      // Don't set this.allWhiteMoves = allWhite because makeWhiteEditStone pushes the stone again
      allWhite.forEach(m => {this.board.addStone(m); this.makeWhiteEditStone(m, null);});
    this.nextColor = this.rootNextColor();
    this.filename = null;
    this.filebase = null;
    this.saveCookie = null;
    this.branches = null;
    this.parsedGame = null;
    //this.nextColor = StoneColors.Black;
    this.moveCount = 0;
    this.komi = komi;
    this.isDirty = false;
    this.playerBlack = "";
    this.playerWhite = "";
    this.blackPrisoners = 0;
    this.whitePrisoners = 0;
    this.comments = "";
    this.startAdornments = [];
    this.miscGameInfo = null; // Invariant: only set if showing info dialog, then supercedes parsed
    this.editMode = false;
    // Seed per game instance so each game gets different stone-variant patterns.
    this.randomSeedCounter = makeSeed32();

  }

  static readonly DefaultKomi = "6.5";


  /// initHandicap sets up black stones on the starting board.  If there is a handicap, the
  /// moves may be specified in a parsed game; otherwise, this fills in traditional locations.
  ///
  private initHandicap (handicap: number, handicapStones: Move[] | null): void {
    this.handicap = handicap;
    if (handicap === 0) {
      // Even if no handicap, could have All Black (AB) property in game root, which we model as
      // handicap.
      if (handicapStones !== null)
        for (const m of handicapStones) this.board.addStone(m);
      this.handicapMoves = handicapStones;
      return;
    }
    // handicap > 0
    this.handicapMoves = [];
    // Make all the standard handicap stones based on count
    // Do not mark as isEditStone, we should get conflict dialogs if replaying a conflicting move
    const makeMove = (row: number, col: number) => {
      const m = new Move(row, col, "black");
      this.handicapMoves!.push(m);
      this.board.addStone(m);
    };
    // Handicap stones accumulate from two in opposing corners, to a third in a third corner,
    // to four corners, then a fifth in the center. Six handicap stones is three along two
    // sides, and seven has one in the center. Eight handicaps is one in each corner and one
    // in the middle of each side. Nine has adds one in the center.
    if (handicap >= 2) { makeMove(4,16); makeMove(16,4); }
    if (handicap >= 3) { makeMove(16,16); }
    if (handicap >= 4) { makeMove(4,4); }
    // There is only a center stone for 5, 7, and 9 handicaps.
    if (handicap === 5) { makeMove(10,10); }
    if (handicap >= 6) { makeMove(10,4); makeMove(10,16); }
    if (handicap === 7) { makeMove(10,10); }
    if (handicap >= 8) { makeMove(4,10); makeMove(16,10); }
    if (handicap === 9) { makeMove(10,10); }
    // After complying with the handicap number, see if any other AB stones were added to the board.
    // NOTE: If user edited root to remove handicap stones, SGF Editor still makes the number of
    // handicap stones.  Even if user edited the HA number in the SGF, we make them by pattern of
    // count.  Really we should check if AB exists, and if it does, don't add standard handicap loc
    // stones if their indexes are not in the array of indexes for AB.
    if (handicapStones !== null)
      for (const m of handicapStones) {
        if (this.board.moveAt(m.row, m.column)) continue;
        this.handicapMoves.push(m);
        this.board.addStone(m);
    }
  } // initHandicap

  /// rootNextColor returns the starting color using the existing handicap/setup convention.  White
  /// setup stones take precedence over black setup or handicap (copied KGS behavior).  An empty
  /// setup list does not by itself change the starting color.  SGF root PL is not supported.
  ///
  private rootNextColor (): StoneColor {
    if (this.allWhiteMoves !== null && this.allWhiteMoves.length > 0)
      return StoneColors.Black;
    if (this.handicap > 0 || (this.handicapMoves !== null && this.handicapMoves.length > 0))
      return StoneColors.White;
    return StoneColors.Black;
  }

  ///
  //// Making Moves
  ///


  /// makeMove -- command entry point.
  /// Adds a move in sequence to the game and board at row, col. Row, col index from the
  /// top left corner (1-based so that Moves look like we talk about Go boards). This handles
  /// clicking and adding moves to a game (UI code applies the current move adornment based on
  /// Game.currentMove). This handles branching if the current move already has next moves and
  /// displays a message if the row, col already has a move at that location. If this is the first
  /// move, this function sets Game.firstMove, and updates moveCount, nextColor, etc. This returns
  /// the new move (or an existing move of the same color at the clicked location on another branch
  /// following the current move, including an actual pass).  This returns null if there are any problems
  /// playing at this location or rendering a pre-existing found move here. This assumes it was
  /// called because the user clicked. Passing in Board's NoIndex for row and col creates a pass
  /// move.
  ///
  async makeMove (row: number, col: number) : Promise<Move | null> {
    const curMove = this.currentMove;
    const maybeBranching = (curMove !== null && curMove.next !== null) ||
                           (curMove === null && this.firstMove !== null);
    // Construct the candidate move at the click location (pass if NoIndex), may replace this below
    const move = new Move(row, col, this.nextColor);
    if (! move.isPass && this.board.hasStone(row, col)) {
      await this.message?.message("Can't play where there already is a stone.");
    return null;
    }
    // Check self capture or collect captures if this move would capture stones.
    if (! move.isPass && this.checkSelfCaptureNoKill(move)) {
      await this.message?.message("You cannot make a move that removes a group's last liberty.");
      return null;
    }
    // Can check new moves captures now, so can check for ko.
    if (curMove !== null && curMove.deadStones.length === 1 && move.deadStones.length === 1 &&
        // curMove and move capture one stone, are they capturing each other ...
        move.deadStones[0] === curMove && 
        curMove.deadStones[0].row === move.row && curMove.deadStones[0].column === move.column) {
      await this.message?.message("KO !!  Can't take back the ko.");
      return null;
    }
    // Assign white stone display variant for newly created user moves.
    if (move.color === StoneColors.White && ! move.isPass) {
      move.whiteIndex = this.nextWhiteIndex();
    }
    // Now check if we really are branching or choosing a branch already existing.
    // If we're branching, makeBranchingMove handles empty board branches, first move, next/prev, etc.
    if (maybeBranching) {
      const retMove = this.makeBranchingMove(curMove, move);
      // If retMove is move, we added a new move, so mark dirty.
      if (retMove === move) {
        this.isDirty = true;
      } else {
        // Found the same logical move in branches: replay for capture effects, etc.
        // Don't need to check ReplayMove wrt board model, we know the board loc is empty.
        return await this.replayMove(); 
      }
    } else {
      // We know we're not branching, so need to set firstmove or next.
      if (curMove === null) {
        // So, we know there is no first move already (or would have branched or replayed it)
        this.firstMove = move;
      } else {
        curMove.next = move;
        move.previous = curMove;
      }
      this.isDirty = true;
    } //else maybeBranching
    // Move is new, regardless of branching, did not find pre-existing move where user clicked to advance to.
    this.saveAndUpdateComments(curMove, move);
    if (!move.isPass) this.board.addStone(move);
    this.currentMove = move;
    move.number = this.moveCount + 1;
    move.treeDepth = curMove === null ? 1 : curMove.treeDepth + 1;
    this.moveCount++;
    this.nextColor = oppositeColor(this.nextColor);
    // Captures: CheckSelfCaptureNoKill already computed move.deadStones for move.
    if (!move.isPass && move.deadStones.length > 0) {
      //this.removeStones(move.deadStones); OLD XAML UI cleanup, not needed in react/ts.
      for (const m of move.deadStones) this.board.removeStone(m);
      this.updatePrisoners(move.color, move.deadStones.length);
    }
    return move;
  } // makeMove()
  
  /// checkSelfCaptureNoKill returns true if move removes the last liberty of its group
  /// without killing an opponent group. This function needs to temporarily add the move to
  /// the board, then remove it. We don't need a try..finally since any error is unexpected
  /// and unrecoverable.
  ///
  private checkSelfCaptureNoKill (move: Move): boolean {
    this.board.addStone(move);
    const killed = this.checkForKill(move);       // computes move.deadStones
    const noKill = killed.length === 0;
    const noLiberty = ! this.findLiberty(move.row, move.column, move.color);
    this.board.removeStone(move);
    return noLiberty && noKill;
  }

  /// makeBranchingMove sets up cur_move to have more than one next move, that is, branches.  
  /// If the new move, move, has the same location and color as a normal next move of cur_move,
  /// this function dumps move in lieu of the existing next move.  This includes actual passes,
  /// but not edit nodes.  This also sets up any next and prev pointers
  /// as appropriate and updates the branches combo.  This returns the selected or new move.
  ///
  private makeBranchingMove (curMove: Move | null, move: Move): Move {
    if (curMove === null) {
      // branching at empty board
      const [m, branches] = this.makeBranchingMoveBranches(this.branches, this.firstMove, move);
      move = m;
      this.firstMove = move;
      this.branches = branches ?? null;
    } else {
      const [m, branches] = this.makeBranchingMoveBranches(curMove.branches, curMove.next, move);
      move = m;
      curMove.next = move;
      move.previous = curMove;
      curMove.branches = branches ?? null;
    }
    //this.onChange?.(); only called from makeMove which manages return value to signal UI
    return move;
  }

  /// makeBranchingMoveBranches takes the current move's or empty board's branches, the current
  /// next move, and a move representing where the user clicked.  If there are no branches yet,
  /// then see if newMove is logically the same move as next and toss newMove in this case, which
  /// also means there are still no branches yet.  This returns the selected or new move,
  /// and the branches (in case they are new).
  ///
  private makeBranchingMoveBranches (branches: Move[] | null, next: Move | null, newMove: Move):
      [Move, Move[] | null] {
    if (branches === null) {
      // Use a temporary branches list for matching against the single continuation.
      branches = next !== null ? [next] : []; // Must pass non-null branches.
      const move = this.maybeUpdateBranches(branches, newMove);
      if (move === next) {
        // maybeUpdateBranches found the same logical move, which is the next object in branches.
        // Since we just created branches, and only single next move, next, return null for branches.
        return [next, null];
      } else {
        // new_move and next are not the same, so keep branches since there are two next moves now.
        return [move, branches];
      }
    } else {
      const move = this.maybeUpdateBranches(branches, newMove);
      return [move, branches];
    }
  }

  /// maybeUpdateBranches takes a branches list and a next move.  Branches must not be null.
  /// It returns a pre-existing move if the second argument represents the same logical move
  /// (location and color); otherwise, this function returns the second argument as a new next
  /// move.  If this is a new next move, we add it to branches.  
  ///
  private maybeUpdateBranches (branches: Move[], move: Move): Move {
    debugAssert(branches !== null, "Branches can't be null.");
    const idx = branches.findIndex(m => sameLogicalMove(m, move));
    if (idx !== -1) {
      // Do not ready the move here since its stone is not yet on the board.
      // When we return to makeMove, we immediately call replayMove which handles readyForRendering
      return branches[idx];
    } else {
      branches.push(move);
      return move;
    }
  }


  /// checkForKill checks if the move kills any stones on the board and returns a list of move
  /// objects that were killed after storing them in the Move object. We use findLiberty and
  /// collectStones rather than trying to build the list as we go to simplify code. In the worst
  /// case, we recurse all the stones twice, but it doesn't impact observed performance.
  ///
  /// We do not create a visited matrix to pass to each FindLiberty call since each call is
  /// independent and the overhead of allocating a new matrix is negligible for typical board
  /// sizes. This avoids sharing state between recursive calls and keeps the logic simpler.
  ///
  private checkForKill (move: Move): Move[] {
    const row = move.row;
    const col = move.column;
    const opp = oppositeColor(move.color);
    // Visited is 0-based
    const visited: boolean[][] = Array.from({ length: this.board.size }, () =>
      Array<boolean>(this.board.size).fill(false));
    const dead: Move[] = [];
    if (this.board.hasStoneColorLeft(row, col, opp) && !this.findLiberty(row, col - 1, opp)) {
      this.collectStones(row, col - 1, opp, dead, visited);
    }
    if (this.board.hasStoneColorUp(row, col, opp) && !this.findLiberty(row - 1, col, opp)) {
      this.collectStones(row - 1, col, opp, dead, visited);
    }
    if (this.board.hasStoneColorRight(row, col, opp) && !this.findLiberty(row, col + 1, opp)) {
      this.collectStones(row, col + 1, opp, dead, visited);
    }
    if (this.board.hasStoneColorDown(row, col, opp) && !this.findLiberty(row + 1, col, opp)) {
      this.collectStones(row + 1, col, opp, dead, visited);
    }
    move.deadStones = dead;
    return dead;
  }

  /// findLiberty starts at row, col traversing all stones with the supplied color to see if any
  /// stone has a liberty.  It returns true if it finds a liberty.  If we've already been here,
  /// then its search is still pending (and other stones it connects with should be searched).
  /// See comment for check_for_kill.  Visited can be null if you just want to check if a single
  /// stone/group has any liberties, say, to see if a move was a self capture.
  ///
  private findLiberty (row: number, col: number, color: StoneColor, visited?: boolean[][]): boolean {
    // lazily allocate visited matrix when not provided
    if (! visited) {
      visited = Array.from({ length: this.board.size }, () => Array<boolean>(this.board.size).fill(false));
    }
    if (visited[row - 1][col - 1]) return false;
    // Immediate liberties around (breadth-first)
    if (col !== 1 && !this.board.hasStone(row, col - 1)) return true;
    if (row !== 1 && !this.board.hasStone(row - 1, col)) return true;
    if (col !== this.board.size && !this.board.hasStone(row, col + 1)) return true;
    if (row !== this.board.size && !this.board.hasStone(row + 1, col)) return true;
    // No immediate liberties, so keep looking DFS ...
    visited[row - 1][col - 1] = true;
    if (this.board.hasStoneColorLeft(row, col, color) && this.findLiberty(row, col - 1, color, visited)) return true;
    if (this.board.hasStoneColorUp(row, col, color) && this.findLiberty(row - 1, col, color, visited)) return true;
    if (this.board.hasStoneColorRight(row, col, color) && this.findLiberty(row, col + 1, color, visited)) return true;
    if (this.board.hasStoneColorDown(row, col, color) && this.findLiberty(row + 1, col, color, visited)) return true;
    return false;
  }

  /// CollectStones gathers all the stones at (row, col) of the given color and adds them
  /// to the dead_stones list. This does not update the board model by removing the stones.
  /// checkForKill uses this to collect stones, but neither function removes stones from the board.
  ///
  private collectStones(row: number, col: number, color: StoneColor, deadStones: Move[],
                        visited: boolean[][]): void {
    if (!visited) throw new Error("collectStones requires an initialized visited matrix.");
    if (!visited[row - 1][col - 1]) { //visited is 0-based, so checking if we visited row,col before.
      const m = this.board.moveAt(row, col);
      if (m) deadStones.push(m);
    } else {
      // Already collected, already descended recursive from here (or pending unwind).
      return;
    }
    visited[row - 1][col - 1] = true;
    if (this.board.hasStoneColorLeft(row, col, color) && !visited[row - 1][col - 2]) {
      this.collectStones(row, col - 1, color, deadStones, visited);
    }
    if (this.board.hasStoneColorUp(row, col, color) && !visited[row - 2][col - 1]) {
      this.collectStones(row - 1, col, color, deadStones, visited);
    }
    if (this.board.hasStoneColorRight(row, col, color) && !visited[row - 1][col]) {
      this.collectStones(row, col + 1, color, deadStones, visited);
    }
    if (this.board.hasStoneColorDown(row, col, color) && !visited[row][col - 1]) {
      this.collectStones(row + 1, col, color, deadStones, visited);
    }
  }


  /// UpdatePrisoners takes a positive (just captured) or negative (unwinding)
  /// count of prisoners and updates the appropriate counter for the color.
  ///
  private updatePrisoners (capturingColor: StoneColor, count: number): void {
    if (capturingColor === StoneColors.Black) 
      this.blackPrisoners += count;
    else 
      this.whitePrisoners += count;
  }

  ///
  //// Unwinding Moves and Goign to Start
  ///

  /// unwindMove -- command entry point.  Move the current pointer one step *back* along the main 
  /// line.  Returns the move that was unwound, or undefined if at the beginning.  this.currentMove
  /// must be non-null.
  ///
  unwindMove (): Move {
    const current = this.currentMove;
    debugAssert(current !== null, "Prev button should be disabled if there is no current move.")
    const previous = current.previous;
    // Clean up board for removing move
    if (current.isEditNode) {
      // Remove any stones added by this edit node and restore any stones it removed.
      for (const m of current.addedBlackStones) this.board.removeStone(m);
      for (const m of current.addedWhiteStones) this.board.removeStone(m);
      // Add deletions last in case the edit node removed a stone and then added a different color
      // to the same location.  Adding first means the later removeStone would not restore the board
      // to the pre-existing state.
      for (const m of current.editDeletedStones) this.board.addStone(m);
      // Edit nodes do not affect moveCount or nextColor.
    } else {
      // A normal move can be "replayed" onto a point occupied by an earlier move or edit node
      // stone.  We leave that stone on the board, so unwinding this move must not remove the
      // other Move object or restore captures/prisoners that were never applied.
      const moveStoneWasPlaced = current.isPass ? false : 
                                   (this.board.moveAt(current.row, current.column) === current);
      if (moveStoneWasPlaced) {
        this.board.removeStone(current);
        // Restore previously captured stones
        current.deadStones.forEach((m) => this.board.addStone(m));
        this.updatePrisoners(current.color, - current.deadStones.length);
      }
      this.moveCount -= 1;
      // Games can contain consecutive moves of the same color (parsed or pasted nodes).  The turn
      // at the previous position depends on the last played move there, not the move we just
      // unwound.
      let lastPlayed = previous;
      while (lastPlayed !== null && lastPlayed.isEditNode) lastPlayed = lastPlayed.previous;
      this.nextColor = lastPlayed === null ? this.rootNextColor() : oppositeColor(lastPlayed.color);
    }
    // Update model and signal UI
    // save current comment into current (origin), then display dest
    this.saveAndUpdateComments(current, previous);
    this.currentMove = previous;
    debugAssert(this.onChange !== null, "What?! We're running code after startup, how is this nul?!");
    this.onChange(); // call this because captured stones changes board.
    this.onTreeHighlightChange();
    return current;
  }

  /// canUnwindMove -- Entry Point
  ///
  canUnwindMove(): boolean {
    return this.currentMove !== null;
  }

/// gotoStart -- command entry point.
/// Resets the model to the initial board state before any moves have been played, and then resets
/// the UI.  This assumes the game has started, but throws an exception to ensure code is consistent
/// on that.
///
gotoStart (): void {
  debugAssert(this.currentMove !== null, "Home button shouldn't be active if not current move!");
  this.saveAndUpdateComments(this.currentMove, null); // empty board is null move.
  this.board.gotoStart(); 
  if (this.handicapMoves !== null) {
    for (const m of this.handicapMoves) this.board.addStone(m);
  }
  if (this.allWhiteMoves !== null) this.allWhiteMoves.forEach(m => {this.board.addStone(m)});
  this.nextColor = this.rootNextColor();
  this.currentMove = null;
  this.moveCount = 0;
  this.blackPrisoners = 0;
  this.whitePrisoners = 0;
  this.onChange(); // Signal re-render
  this.onTreeHighlightChange();
}

  ///
  //// Replaying Moves, Goto Last, readyForRendering, Applying Edit Nodes
  ///


  /// replayMove -- command entry point.

 /// Adds the next move that follows the current move.  Move made (see make_move).  Other than
  /// marking the next move as the current move with a UI adornment, this handles replaying game
  /// moves.  The next move is always move.next, which points to the selected branch if there is
  /// more than one next move.  If the game hasn't started, or there's no next move, this signals an
  /// error.  Returns the replayed move, even if a pre-existing stone prevented its placement.
  ///
  async replayMove (): Promise<Move> {
    const previous = this.currentMove;
    const next = previous === null ? this.firstMove : previous.next;
    debugAssert(next !== null, "Next button should be disabled if no next move.");
    const needsWarning = this.replayMoveUpdateModel(next) && ! next.dontRepeatMoveWarning;
    this.currentMove = next;
    this.saveAndUpdateComments(previous, next);
    if (needsWarning) {
      // Show the new position while the dialog is open, not after the UI caller resumes.
      this.onChange();
      this.onTreeHighlightChange();
      await this.displayReplayWarning(next, false);
    }
    return next;
  }

  /// canReplayMove -- Entry Point
  ///
  canReplayMove (): boolean {
    return ((this.currentMove !== null && this.currentMove.next !== null) ||
            (this.currentMove === null && this.firstMove !== null));
  }

  /// gotoLastMove -- command entry point.  Handles jumping to the end of the game record 
  /// following all the currently selected branches.  This handles all game/board model.
  ///
  async gotoLastMove (): Promise<void> {
    const origin = this.currentMove;
    let current = origin;
    let next = current === null ? this.firstMove : current.next;
    let warningMove: Move | null = null;
    while (next !== null) {
      const needsWarning = this.replayMoveUpdateModel(next) && ! next.dontRepeatMoveWarning;
      current = next;  // Replay succeeded even if the move's stone could not be placed.
      if (needsWarning) {
        warningMove = current;
        break;
      }
      next = current.next;
    }
    // Replay maintains counters and turn order, including when the last node is an edit node.
    // Publish the position of the last replayed move before displaying a warning dialog.
    if (current !== null) {
      this.currentMove = current;
      this.saveAndUpdateComments(origin, current);
      this.onChange();
      this.onTreeHighlightChange();
    }
    if (warningMove !== null) await this.displayReplayWarning(warningMove, warningMove.next !== null);
  }


  /// replayMoveUpdateModel updates the board model, next move color, etc., when replaying a move in
  /// the game record.  This also handles rendering a move that has only been read from a file and
  /// never displayed in the UI.  Rendering here just means its state will be as if it had been
  /// rendered before.  We must lift the next Move or all branch heads so that code elsewhere can
  /// use their modeled properties.  Returns true if this replay has a warning situation (for now,
  /// pre-existing board stone with different color).  The caller advances the current pointer and
  /// updates comments and the UI before showing the warning, even if it stops advancing at this
  /// move.
  ///
  private replayMoveUpdateModel (move: Move): boolean {
    // Edit/setup nodes do not place a move stone and do not change nextColor or moveCount.
    if (move.isEditNode) {
      if (! move.rendered) {
        // Parsed setup directives establish a board position, without calculating captures.
        // readyForRendering() initializes the effective setup lists against the parent board.
        this.readyForRendering(move);
      } else {
        // An earlier edit (or paste) may have changed the parent board since we last rendered.
        this.normalizeRenderedEditNode(move);
      }
      this.applyEditNodeToBoard(move);
      return false;
    }
    // Normally the point is empty, but pasted descendants or changing an earlier edit node may
    // cause a conflict.  Keep the pre-existing board stone on the board, even if its color matches
    // the recorded move.  The Move in the game tree view node is distinct and determines the move
    // count and next color.
    const existing = move.isPass ? null : this.board.moveAt(move.row, move.column);
    if (! move.isPass && existing === null) {
      this.board.addStone(move);
    }
    // We've added a stone for move or ignored due to a conflicting stone, now check if first time
    // we've seen this move and need to ready it for rendering.
    if (! move.rendered) {
      // Move just has parsedProperties and has never been displayed.
      this.readyForRendering(move);
    }
    // Ensure parsed (or legacy) white moves get a variant when first displayed.
    if (move.whiteIndex < 0 && move.color === StoneColors.White && ! move.isPass) {
      move.whiteIndex = this.nextWhiteIndex();
    }
    // Advance the turn/color and count for the recorded move, even if we did not place its stone.
    this.nextColor = oppositeColor(move.color);
    this.moveCount += 1;
    // Recompute captures every time we replay a stone because initial board editing or an earlier
    // edit node update can change the captures.  Unwind needs references to the actual stones
    // removed in this replay, not references from a previous board position.
    if (! move.isPass && existing === null) {
      this.checkForKill(move);
      for (const m of move.deadStones) this.board.removeStone(m);
      this.updatePrisoners(move.color, move.deadStones.length);
    } else {
      // Passes and moves that were not placed have no captures, including for a subsequent ko check.
      move.deadStones = [];
    }
    // Same-color conflicts are generally invisible to the user.  Warn only about a different
    // color existing stone.
    return existing !== null && existing.color !== move.color;
  } //replayMoveUpdateModel()

  /// displayReplayWarning explains why the board stone and game tree move (objects) differ.  The
  /// caller must have committed the replayed position.  Paused is true only if navigating to a
  /// later destination.
  ///
  public async displayReplayWarning (move: Move, paused: boolean): Promise<void> {
    const existing = this.board.moveAt(move.row, move.column);
    debugAssert(this.currentMove === move && existing !== null && existing.color !== move.color,
                "Must display warning at the replayed move with a conflicting board stone.");
    const col = modelCoordinateToDisplayLetter(move.column);
    const row = this.size + 1 - move.row;
    const recordedColor = move.color === StoneColors.Black ? "Black" : "White";
    const boardColor = existing.color === StoneColors.Black ? "Black" : "White";
    let msg = `Move ${move.number} is ${recordedColor} at ${col}${row}, but the point is already ` +
              `occupied by a ${boardColor} stone.  SGFEditor has left the existing stone on the ` +
              `board and marked its location as the current move.  The game tree retains the ` +
              `${recordedColor} move.`;
    if (paused) {
      msg += "\n\nNavigation paused to show you this situation.  You can continue navigating, " +
             "and this warning will not be repeated for this move.";
    }
    // Flag the live Move when actually issuing the warning, not while computing board changes.
    move.dontRepeatMoveWarning = true;
    await this.message.message(msg);
  }

  
  makeWhiteEditStone (stone: Move, parent: Move | null): Move {
    stone.isEditNodeStone = true;
    stone.editParent = parent;
    // Assign white stone display variant for newly created user moves.
    stone.whiteIndex = this.nextWhiteIndex();
    if (parent === null) {
      if (this.allWhiteMoves === null) this.allWhiteMoves = [];
      this.allWhiteMoves.push(stone);
    }
    else parent.addedWhiteStones.push(stone);
    return stone;
  }

  // any given build has a fixed number of white .png files, 5 for now
  private static readonly WHITE_STONE_PNG_COUNT = 5; 
  previousWhiteIndex = -1;
  /// nextWhiteIndex returns a deterministic pseudo-random index in [0, count).  This uses
  /// randomSeedCounter as a monotonic counter seeded randomly per game.  Public because called by
  /// Game helpers not in class.
  ///
  nextWhiteIndex () : number { 
    this.randomSeedCounter = (this.randomSeedCounter + 1) >>> 0; //>>> 0 idiom forces unsigned 32bit
    const mixed = mix32(this.randomSeedCounter);
    let res = mixed % Game.WHITE_STONE_PNG_COUNT
    if (res === this.previousWhiteIndex)
      res = (res + 1) % Game.WHITE_STONE_PNG_COUNT;
    this.previousWhiteIndex = res;
    return res;
  }


  /// applyEditNodeToBoard applies an edit/setup node's effective stone changes to the board model.
  /// The caller must first initialize or normalize the lists against the current parent board, so
  /// every reply (parsed or fully manifested move) must call normalizeRenderedEditNode() first.
  ///
  private applyEditNodeToBoard (move: Move): void {
    debugAssert(move.isEditNode, "applyEditNodeToBoard requires an edit node.");
    // Delete stones first on replay to handle an edit move session where the user, for example,
    // removed a black stone and then clicked to add a white stone at the same location.  Unwind
    // uses the inverse order so it removes the white stone before restoring the exact original
    // black Move.
    for (const m of move.editDeletedStones) this.board.removeStone(m);
    for (const m of move.addedBlackStones) this.board.addStone(m);
    for (const m of move.addedWhiteStones) this.board.addStone(m);
  }

  /// normalizeRenderedEditNode treats the existing effective lists as requests for final board
  /// contents, just as we interpret parsed AB/AW/AE.  The lists may be stale after editing an
  /// earlier position or pasting a subtree, so recompute the effective changes and undo references
  /// before replay.  This does not change the board.
  ///
  private normalizeRenderedEditNode (move: Move): void {
    const requests = new Map<string, EditStoneRequest>();
    for (const m of move.editDeletedStones)
      requests.set(`${m.row},${m.column}`, 
                   {row: m.row, column: m.column, color: StoneColors.NoColor, addedStone: null});
    // Gather additions next so they supersede deletion requests at the same point.  When both lists
    // contain the same point, the addition specifies the desired stone, and the deletion reflects a
    // previous replacement.  normalizeEditStoneLists() records any displaced Move for unwind,
    // rather than an independent request to empty the point.  
    for (const m of [...move.addedBlackStones, ...move.addedWhiteStones])
      requests.set(`${m.row},${m.column}`, 
                   {row: m.row, column: m.column, color: m.color, addedStone: m});
    this.normalizeEditStoneLists(move, requests.values());
  }


  /// readyForRendering puts move in a state as if it had been displayed on the screen before.
  /// Moves from parsed nodes need to be lifted from parsed properties when their previous move is 
  /// actually displayed (being readied) on the board so that there is a next Move object in the 
  /// game tree with its object properties filled in for consistency with the rest of model. 
  /// Getting ready to be displayed includes initializing edit stone lists, converting adornments,
  /// and lifting properties for the next move or its branches.  Normal move captures are computed
  /// when the stone is played or replayed, independently of this one-time move readying.
  ///
  /// Callers must ensure calling liftPropertiesToMove on move before calling readyForRendering.
  /// For edit nodes the board must be at the parent position; no stone placement is required
  /// for normal moves.
  ///
  private readyForRendering (move: Move): void {
    debugAssert(move.isLifted && ! move.rendered,
                "Only call readyForRendering on unrendered moves after liftPropertiesToMove().");
    if (move.isEditNode) { // isEditNode has been lifted from properties though move is unrendered
      // Initialize effective edit node stone lists from parsed properties without changing the board.
      this.readyUnrenderedEditNode(move);
    }
    // Now lift parsed properties of any branches/next nodes.
    if (move.branches !== null) {
      for (const m of move.branches) {
        liftPropertiesToMove(m);
        // Move numbering now happens right after parsing in setupFirstParsedMove. This is just some
        // integrity and model checking against previous model for managing move numbers.
        // For normal move nodes, next move number is current move number + 1.  Because m is one
        // move past current, and this.moveCount is one behind move during rendering for replay,
        // we normally add 2.  Edit nodes do not increase moveCount, so next move is + 1 in this case.
        const expectedNumber = this.moveCount + (move.isEditNode ? 1 : 2);
        debugAssert(m.isEditNode ? m.number === 0 : m.number === expectedNumber,
                    `readyForRendering move numbering mismatch. expected ${expectedNumber}, got ${m.number}`);
      }
    } else if (move.next !== null) {
      liftPropertiesToMove(move.next);
      const expectedNumber = this.moveCount + (move.isEditNode ? 1 : 2);
      debugAssert(move.next.isEditNode ? move.next.number === 0 : move.next.number === expectedNumber,
                  `readyForRendering move numbering mismatch. expected ${expectedNumber}, ` +
                  `got ${move.next.number}`);
    }
    this.readyUnrenderedAdornments(move);
    // move.number = this.moveCount + 1;
    move.rendered = true;
  } // readyForRendering()

  /// readyUnrenderedEditNode is just a helper for readyForRendering.  It interprets the parsed
  /// setup directives and fills in move's effective edit lists so later we can apply them.
  ///
  private readyUnrenderedEditNode (move: Move): void {
    const props = move.parsedProperties;
    // Empty and comment-only edit nodes may have no properties left after lifting.
    if (props === null) return;
    // Use a Map for keyed lookup with explicit undefined for missing entries, and direct iteration
    // over the retained requests with values().
    const requests = new Map<string, EditStoneRequest>();
    const warnings: string[] = [];
    // SGF specifies unique points across AB/AW/AE for a given node, independent of property order.
    // Recover from conflicting directives by preferring additions over AE, and AW over AB.  Process
    // in that precedence order so the first request for a point is the one we keep.  as const
    // changes type from string[][] to readonly [ readonly ["AW", "white"] ...]  and "white" is
    // known to be StoneColor.
    const setupProperties = [["AW", StoneColors.White], ["AB", StoneColors.Black], 
                             ["AE", StoneColors.NoColor]] as const;
    for (const [directive, color] of setupProperties) {
      const coords = props[directive];
      if (coords === undefined) continue;
      const usedCoords = new Set<string>();
      for (const coord of coords) {
        const [r, c] = parsedToModelCoordinates(coord);
        const key = `${r},${c}`;
        const prior = requests.get(key);
        // Check for a duplicate within this directive or a conflict with an earlier directive.
        if (usedCoords.has(key) || prior !== undefined) {
          // SGF counts rows from the top, but goban display counts from bottom.
          const location = `${modelCoordinateToDisplayLetter(c)}${this.size + 1 - r}`;
          if (usedCoords.has(key)) {
            // This directive already specified this point which is bad SGF
            warnings.push(`Duplicate ${directive} at ${location}.`);
          } else if (prior !== undefined) {
            // AE is processed last, so a conflicting prior request must be preferred AW or AB.
            const retained = prior.color === StoneColors.White ? "AW" : "AB";
            warnings.push(`${directive} at ${location} (conflicts with retained ${retained}).`);
          }
        } else {
          requests.set(key, {row: r, column: c, color, addedStone: null});
        }
        usedCoords.add(key);
      }
    }
    this.normalizeEditStoneLists(move, requests.values());
    // Unlike interactive edit clicks, parsed setup does not calculate captures.  AE includes
    // removals due to earlier interactive captures; the setup directives specify board contents.
    // Remove for general hygiene, but nothing should look at these now.
    delete props["AB"];
    delete props["AW"];
    delete props["AE"];
    const remaining = Object.keys(props);
    if (remaining.length === 0) move.parsedProperties = null;
    // Preserve useful diagnostic information in the user's editable comment.  No warning for
    // legitimate no-op setup changes or replacements; those can occur when pasting a subtree.
    let diagnostic = "";
    if (warnings.length > 0) {
      diagnostic = "WARNING: SGF AB/AW/AE in a single node must specify unique board locations.  " +
                   "SGFEditor ignored the following directives:\r\n" + warnings.join("\r\n");
    } else if (requests.size === 0 && remaining.length > 0 &&
               ! ("TR" in props || "SQ" in props || "LB" in props)) {
      // Explain why this otherwise unsupported edit node may not change the displayed board.
      diagnostic = `SGFEditor does not interpret these node properties: ${remaining.join(", ")}.  ` +
                   "They are preserved when saving the game.";
    }
    if (diagnostic !== "" && move.comments !== diagnostic &&
        ! move.comments.startsWith(diagnostic + "\r\n\r\n")) {
      // Use the same CRLF convention as parsed comments so comparison with the UI is consistent.
      move.comments = move.comments === "" ? diagnostic : diagnostic + "\r\n\r\n" + move.comments;
      this.isDirty = true;
    }
  }

  /// normalizeEditStoneLists rebuilds the effective addition/deletion lists for unique setup
  /// requests against the parent board, without changing that board.  Each deletion must refer to
  /// the actual Move on the board so unwind restores exactly what replay removed.  Requests that
  /// would not change the board become no-ops.  Existing addition objects are reused if needed.
  ///
  private normalizeEditStoneLists (move: Move, requests: Iterable<EditStoneRequest>): void {
    move.editDeletedStones = [];
    move.addedBlackStones = [];
    move.addedWhiteStones = [];
    for (const request of requests) {
      const existing = this.board.moveAt(request.row, request.column);
      const existingColor = existing === null ? StoneColors.NoColor : existing.color;
      if (existingColor === request.color) continue; // no-op
      // An AE or opposite-color addition removes the actual parent stone, not an old reference
      // saved from a previous board context.  Inspect all points before applying any deletions.
      if (existing !== null) move.editDeletedStones.push(existing);
      if (request.color === StoneColors.NoColor) continue; // we just removed it, moving on ...
      const stone = request.addedStone === null ?
                    new Move(request.row, request.column, request.color) : request.addedStone;
      if (request.color === StoneColors.White) {
        if (request.addedStone === null) this.makeWhiteEditStone(stone, move);
        else move.addedWhiteStones.push(stone);
      } else {
        stone.isEditNodeStone = true;
        stone.editParent = move;
        move.addedBlackStones.push(stone);
      }
    }
  }

/// readyUnrenderedAdornments is just a helper for readyForRendering.  This assumes parsed
/// coordinates and adornment kind are valid from parsed file.
///
readyUnrenderedAdornments (move: Move): void {
    const props = move.parsedProperties;
    if (props === null) return; // liftPropertiesToMove found no more properties and set to null.
    if (props["TR"]) { // Triangles: TR[aa][bb]...
      for (const coord of props["TR"]) {
        const [row, col] = parsedToModelCoordinates(coord);
        move.addAdornment({ kind: AdornmentKinds.Triangle, row, column: col });
      }
    }
    if (props["SQ"]) { // Squares: SQ[aa]...
      for (const coord of props["SQ"]) {
        const [row, col] = parsedToModelCoordinates(coord);
        move.addAdornment({ kind: AdornmentKinds.Square, row, column: col });
      }
    }
    if (props["LB"]) { // Labels: LB[aa:A]...
      for (const token of props["LB"]) {
        const [row, col, char] = parsedLabelModelCoordinates(token);
        move.addAdornment({ kind: AdornmentKinds.Letter, row, column: col, letter: char });
      }
    }
    // Remove for general hygiene, but nothing should look at these now.
    delete props["TR"];
    delete props["SQ"];
    delete props["LB"];
    if (Object.keys(props).length === 0) move.parsedProperties = null;
  }
  
  ///
  //// Edit Move Mode (setup/edit nodes for AB/AW/AE)
  ///

  toggleEditMode (): void {
    // Do not create an edit node until the user adds/removes a stone.
    this.editMode = ! this.editMode;
    this.onChange(); // Need UI to update Edit button highlight
  }

  exitEditMode (): void {
    const changed = this.editMode;
    this.editMode = false;
    if (changed) this.onChange(); // Need UI to update Edit button highlight if mode changed
  }

  /// editStoneClick -- Entry point used by GoBoard when in edit move mode.
  /// The current move may not be an isEditNode even if game.isEditMode is true.  Left click adds
  /// a black stone, left-shift-click adds a white stone.  Clicking a stone removes the stone.
  ///
  async editStoneClick (row: number, col: number, color: StoneColor): Promise<void> {
    if (this.currentMove === null) {
      // Editing starting board
      await this.editRootStoneClick(row, col, color);
      this.nextColor = this.rootNextColor();
      this.isDirty = true;
      this.onChange();
      //this.onTreeLayoutChange();
      return;
    }
    // Check if we already have an edit node move.
    let editMove: Move = this.currentMove;
    if (! editMove.isEditNode) {
      // Lazy-create edit node on first stone change.
      editMove = this.insertNewEditNode(editMove);
    }
    await this.applyEditStoneChange(editMove, row, col, color);
    this.isDirty = true;
    this.onChange();
    this.onTreeHighlightChange();
  }

  private async editRootStoneClick (row: number, col: number, color: StoneColor): Promise<void> {
    const existing = this.board.moveAt(row, col);
    if (existing !== null) {
      // Remove stone from root setup lists.
      this.board.removeStone(existing);
      if (existing.color === StoneColors.Black && this.handicapMoves !== null) {
        this.handicapMoves = this.handicapMoves.filter((m) => ! (m.row === row && m.column === col));
      } else if (existing.color === StoneColors.White && this.allWhiteMoves !== null) {
        this.allWhiteMoves = this.allWhiteMoves.filter((m) => ! (m.row === row && m.column === col));
      }
      return;
    }
    // Add new stone to root setup and remove any captured stones or warn of filling last liberty
    const m = new Move(row, col, color); // m.iseditNodeStone = true; ... ignored for root edit stones
    this.board.addStone(m);
    const captured = this.checkForKill(m); // populates m.deadStones
    const noLiberty = ! this.findLiberty(m.row, m.column, m.color);
    if (captured.length === 0 && noLiberty) {
      // Added stone filled last liberty of a group.  Revert.
      this.board.removeStone(m);
      await this.message?.message("You cannot make a move that removes a group's last liberty.");
      return;
    }
    // Now add stone to list since it stayed on the board (didn't fill its last liberty)
    if (color === StoneColors.Black) {
      if (this.handicapMoves === null) this.handicapMoves = [];
      this.handicapMoves.push(m);
    } else {
      this.makeWhiteEditStone(m, null);
    }
    // Remove "captured stones" appropriately.
    for (const c of captured) {
      this.board.removeStone(c);
      if (c.color === StoneColors.Black && this.handicapMoves !== null)
        this.handicapMoves = this.handicapMoves.filter((s) => s !== c);
      // Need to test for color white in case the 'if' failed on handicapMoves being null
      else if (c.color === StoneColors.White && this.allWhiteMoves !== null)
        this.allWhiteMoves = this.allWhiteMoves.filter((s) => s !== c);
    }
  } // editRootStoneClick()

  /// insertNewEditNode adds an isEditNode move after the current move.  We do this on the first
  /// stone add or delete, and any adornment changes before the first stone change modify the
  /// current move.  After the first stone change, adornment changes go to the isEditNode.
  ///
  private insertNewEditNode (curMove: Move): Move {
    const editMove = new Move(Board.NoIndex, Board.NoIndex, StoneColors.NoColor);
    // Keep isPass true (NoIndex) so replay logic does not try to add a stone for this node.
    editMove.isEditNode = true;
    editMove.rendered = true;
    editMove.previous = curMove;
    editMove.treeDepth = curMove.treeDepth + 1;
    // If there is any next move (including an edit node), always create a new next sibling branch.
    if (curMove.next !== null) {
      if (curMove.branches !== null) {
        curMove.branches.push(editMove);
      } else {
        curMove.branches = [ curMove.next, editMove];
      }
    }
    curMove.next = editMove;
    this.currentMove = editMove;
    // editStoneClick calls this.onChange() and this.onTreeHighlightChange(), and sets this.isDirty
    this.onTreeLayoutChange();
    return editMove;
  }

  private async applyEditStoneChange (editMove: Move, row: number, col: number, 
                                      color: StoneColor):  Promise<void> {
    debugAssert(editMove.isEditNode, "applyEditStoneChange requires an edit node move.");
    const existing = this.board.moveAt(row, col);
    // If stone was added during this edit node, remove it from the added list.  Otherwise, treat
    // as deleting a pre-existing stone and remember it for undo/navigation.
    if (existing !== null) {
      if (existing.isEditNodeStone && existing.editParent === editMove) {
        this.board.removeStone(existing);
        if (existing.color === StoneColors.Black) {
          editMove.addedBlackStones = editMove.addedBlackStones.filter((m) => m !== existing);
        } else {
          editMove.addedWhiteStones = editMove.addedWhiteStones.filter((m) => m !== existing);
        }
      } else {
        this.board.removeStone(existing);
        if (! editMove.editDeletedStones.includes(existing))
          editMove.editDeletedStones.push(existing);
      }
      return;
    }
    // Adding a stone ...
    // Check for a pre-existing matching stone that was deleted and restore it.
    const match = editMove.editDeletedStones.find(
                    (m) => m.row === row && m.column === col && m.color === color);
    const stone = (match !== undefined) ? match : new Move(row, col, color);
    if (stone === match) {
      editMove.editDeletedStones = editMove.editDeletedStones.filter((m) => m !== match);                    
    }
    else if (color === StoneColors.White) {
      // Assign white stone display variant for newly created user moves.
      this.makeWhiteEditStone(stone, editMove);
    } else {
      // Black additions need the same ownership information as white additions so later edit
      // actions can distinguish them from stones that were on the board before this edit node.
      stone.isEditNodeStone = true;
      stone.editParent = editMove;
      editMove.addedBlackStones.push(stone);
    }
    // Add stone and apply captures/illegality checks similar to makeMove, but do not update prisoners.
    this.board.addStone(stone);
    const previousDeadStones = stone.deadStones;
    const captured = this.checkForKill(stone);
    // Restoring a deleted stone must not overwrite captures computed in its original context.
    // Those references may still be needed when unwinding the move that placed the stone.
    if (stone === match) stone.deadStones = previousDeadStones;
    const noLiberty = ! this.findLiberty(stone.row, stone.column, stone.color);
    if (captured.length === 0 && noLiberty) {
      // Added stone filled last liberty of a group.  Revert.
      this.board.removeStone(stone);
      if (stone.isEditNodeStone && stone.editParent === editMove) {
        if (stone.color === StoneColors.Black)
          editMove.addedBlackStones = editMove.addedBlackStones.filter((m) => m !== stone);
        else 
          editMove.addedWhiteStones = editMove.addedWhiteStones.filter((m) => m !== stone);
        //stone.iseditNodeStone = false;
        stone.editParent = null; // Throwing it away, but clean up the pointer for good measure.
      } else {
        // It was a restored-from-deleted stone; put it back in deleted list.
        editMove.editDeletedStones.push(stone);
      }
      await this.message?.message("You cannot make a move that removes a group's last liberty.");
      return;
    }
    // Remove "captured stones" appropriately.
    for (const m of captured) {
      this.board.removeStone(m);
      if (m.isEditNodeStone && m.editParent === editMove) {
        // Captured an edit-session stone: remove it from added lists.
        if (m.color === StoneColors.Black)
          editMove.addedBlackStones = editMove.addedBlackStones.filter((s) => s !== m);
        else 
          editMove.addedWhiteStones = editMove.addedWhiteStones.filter((s) => s !== m);
      } else {
        // Remember previously existing moves so that unwinding restores them to the board.
        if (! editMove.editDeletedStones.includes(m))
          editMove.editDeletedStones.push(m);
      }
    }
  } // applyEditStoneChange()
  
  ///
  //// Generating SGF Representation of Games
  ///

  /// SaveGameFileInfo updates the games storage object and filename properties.
  /// This is public since it is called from MainWindow.xaml.cs and App.xaml.cs.
  ///
  saveGameFileInfo (fileHandle: unknown, path: string) {
    this.saveCookie = fileHandle;
    this.filename = path;
    const parts = path.split(/[/\\]/); 
    this.filebase = parts[parts.length - 1];
  }

  /// buildSGFString returns SGF representation of the current game.  Call from the command layer to write a file.
  /// 
  /// TODO: Callers need to handle if the write fails, which can happen if the user deletes the
  /// file after opening the file or since the last save.  Callers need to save sf, path, and base filename
  /// in the this Game in case this is from a SaveAs call.  Caller needs to check for an autosave
  /// file based on sf's name and deletes it if found since user explicitly saved.
  ///
  buildSGFString (): string {
    const pg = this.genPrintGameFromGame();
    return pg.toString();
  }

  /// buildSGFStringFlipped represents all the game moves as a diagonal mirror image.
  /// You can share a game you recorded with your opponents, and they can see
  /// it from their points of view.  (Properties to modify: AB, AW, AE, B, W, LB,
  /// SQ, TR, MA.)  Flip the ordinary print representation as a second pass.
  /// This does NOT update the view or the game to track the
  /// flipped file.  This does NOT set this.isDirty to false since the tracked
  /// file may be out of date with the state of the game.
  ///
  buildSGFStringFlipped (): string {
    const pg = this.genPrintGameFromGame();
    flipPrintNodes(pg.printNodes, this.size);
    return pg.toString();
  }

  /// genPrintGameFromGame generates a new ParsedGame with a list of PrintNodes, which are minimal
  /// representations of the game -- properties, next ptr, branches.  They own their property bags
  /// and arrays (including copied parsed properties), so buildSGFStringFlipped can transform the
  /// print representation without changing any live game state.
  /// NOTE NOTE NOTE -- this may be called from auto save timer, so any await or UI moment could
  /// re-enter here; nodes not re-rendered still have accurate parsed node properties hanging from
  /// them that were read from the file.
  ///
  private genPrintGameFromGame (): ParsedGame {
    const pgame = new ParsedGame();
    const root = this.genPrintGameRootNode();
    pgame.printNodes = root;
    // Handle bracnches
    if (this.branches === null) {
      if (this.firstMove !== null) {
        root.next = genPrintNodes(this.firstMove);
      }
    } else {
      const branches: PrintNode[] = [];
      for (const m of this.branches) {
        const nodes = genPrintNodes(m);
        branches.push(nodes);
      }
      root.branches = branches;
      root.next = branches[0];
    }
    return pgame;
  } // genPrintGameFromGame()

  private genPrintGameRootNode (): PrintNode {
    let props: Record<string, string[]>;
    // Reuse existing root properties to preserve unknown tags from parsed files
    if (this.miscGameInfo !== null)
      props = copyProperties(this.miscGameInfo);
    else if (this.parsedGame !== null)
      props = copyProperties(this.parsedGame.properties); 
    else
      props = {};
    const res = new PrintNode(props);
    // App name and game size.
    props["AP"] = ["SGFEditor v2"];
    props["SZ"] = [String(this.size)];
    // Game.comments go in GC, not C, and we already merged any errant C text.
    delete props["C"];
    if (this.comments !== "") {
      props["GC"] = [this.comments];
    } else {
      delete props["GC"];
    }
    // Komi
    props["KM"] = [this.komi];
    // Handicap, AB, AW
    this.genPrintGameInitialStones(props);
    // Player names
    props["PB"] = [this.playerBlack !== "" ? this.playerBlack : "Black"];
    props["PW"] = [this.playerWhite !== "" ? this.playerWhite : "White"];
    // Root adornments (TR/SQ/LB) for the starting board.
    genAdornmentProps(this.startAdornments, props);
    // Collected all properties, so finish up ...
    return res;
  }

  /// genPrintGameInitialStones handles AB/AW for the root node.  It is always rendered so ignore
  /// parsed properties and just use internal live movel.  AE is not a thing on the root because
  /// there are no prior stones to remove; if stones are removed, then remove them from AB/AW.
  ///
  private genPrintGameInitialStones (props: Record<string, string[]>): void {
    // HA
    if (this.handicap !== 0) {
      props["HA"] = [String(this.handicap)];
    } else {
      delete props["HA"];
    }
    // AB 
    if (this.handicapMoves !== null && this.handicapMoves.length > 0) {
      props["AB"] = this.handicapMoves.map((m) => getParsedCoordinates(m));
    } else {
      delete props["AB"];
    }
    // AW 
    if (this.allWhiteMoves !== null && this.allWhiteMoves.length > 0) {
      props["AW"] = this.allWhiteMoves.map((m) => getParsedCoordinates(m));
    } else {
      delete props["AW"];
    }    
  } // genPrintGameInitialStones()


  ///
  //// Saving Comments
  ///

  /// saveCurrentComment makes sure the current comment is persisted in the model.  UI code calls
  /// this for many commands, even escape, to make sure we have the comment, or before saving a file
  /// to make sure the model is up to date.  This returns whether it modified the model.
  ///
  saveCurrentComment(): boolean {
    return this.saveComment(this.currentMove);
  }

  /// saveAndUpdateComments ensures the model captures any comment for the origin and
  /// displays dest's comments.  Dest may be a new move, and its empty string comment clears
  /// the textbox.  Dest may also be the previous move of origin if we're unwinding a move
  /// right now.  Dest and origin may not be contiguous when jumping to the end or start of
  /// the game.  If either origin or dest is None, then it represents the intial board state.
  /// If the captured comment has changed, mark game as dirty.
  ///
  private saveAndUpdateComments (origin: Move | null, dest: Move | null): void {
    this.saveComment(origin);
    if (dest !== null)
      this.setComments(dest.comments);
    else
      this.setComments(this.comments);
  }

  /// saveComment takes a move to update with the current comment from the UI.
  /// If move is null, the comment belongs to the game start or empty board.
  /// React fucks with strings and modifies them to change line endings randomly, so need to
  /// compare them specially.  This returns if the model updated.
  ///
  private saveComment (move: Move | null = null): boolean {
    const curComment = this.getComments() ?? "";
    if (move !== null) {
      const [same, newStr] = this.compareComments(move.comments, curComment);
      if (! same) {
        move.comments = newStr!;
        this.isDirty = true;
        return true;
      }
    } else {
      const [same, newStr] = this.compareComments(this.comments, curComment);
      if (! same) {
        this.comments = newStr!;
        this.isDirty = true;
        return true;
      }
    }
    return false;
  }

  /// compareComments compares the string ignoring line endings and if different returns a repaired
  /// uiStr to save in the model.
  ///
  private compareComments (modelStr: string, uiStr: string): [boolean, string | null] {
    // Convert UI text to CRLF (handles bare LF and already-CRLF safely)
    const uiCRLF = uiStr.replace(/\r?\n/g, "\r\n");
    if (modelStr === uiCRLF) {
      return [true, null]; 
    }
    return [false, uiCRLF];
  }

  ///
  //// Branching Helpers
  ///

  /// selectBranchUp -- Command Entry Point makes one branch higher/earlier in the branches array 
  /// the current branch and fixes curmove's next pointer.
  ///
  selectBranchUp () {
    const curmove = this.currentMove;
    let branches = null;
    let next = null;
    if (curmove !== null) {
      branches = curmove.branches;
      next = curmove.next;
    } else {
      branches = this.branches
      next = this.firstMove;
    }
    if (branches === null) return;
    const idx = branches.findIndex(m => m === next);
    debugAssert(idx !== -1, "WTF, next move must be in branches.");
    if (idx > 0) {
      if (curmove !== null)
        curmove.next = branches[idx - 1];
      else
        this.firstMove = branches[idx - 1]
      this.onChange();
      this.onTreeHighlightChange()
    } else {
      this.message!.message("Already on highest branch.");
    }
    return;
  } // selectBranchUp()

  /// selectBranchDown -- Command Entry Point makes one branch lower/later in the branches array the
  /// current branch and fixes curmove's next pointer.
  ///
  selectBranchDown () {
    const curmove = this.currentMove;
    let branches = null;
    let next = null;
    if (curmove !== null) {
      branches = curmove.branches;
      next = curmove.next;
    } else {
      branches = this.branches
      next = this.firstMove;
    }
    if (branches === null) return;
    const idx = branches.findIndex(m => m === next);
    debugAssert(idx !== -1, "WTF, next move must be in branches.");
    if (idx < branches.length - 1) {
      if (curmove !== null)
        curmove.next = branches[idx + 1];
      else
        this.firstMove = branches[idx + 1]
      this.onChange();
      this.onTreeHighlightChange();
    } else {
      this.message!.message("Already on lowest branch.");
    }
    return;
  } // selectBranchDown()
  

  /// moveBranchUpp and moveBranchDown -- command entry points
  /// Move the current move (if it follows a move or initial board state with branching) to be 
  /// higher or lower in the previous branches list.  If the game hasn't started, or the conditions
  /// aren't met, this informs the user.
  ///
  async moveBranchUp (): Promise<void> {
    const res = await this.branchesForMoving();
    if (res === null) return;
    const [branches, curIndex] = res;
    await this.moveBranch(branches, curIndex, -1);
    this.isDirty = true;
    this.onChange(); 
    this.onTreeLayoutChange();
  }
  ///
  async moveBranchDown (): Promise<void> {
    const res = await this.branchesForMoving();
    if (res === null) return;
    const [branches, curIndex] = res;
    await this.moveBranch(branches, curIndex, +1);
    this.isDirty = true;
    this.onChange();
    this.onTreeLayoutChange();
  }

  /// branchesForMoving returns the branches list (from previous move or
  /// initial board state) and the index in that list of the current move.
  /// This does user interaction for moveBranchUp and moveBranchDown.
  ///
  private async branchesForMoving (): Promise<[Move[], number] | null> {
    const current = this.currentMove;
    if (current === null) {
      await this.message?.message("Must be on the first move of a branch to move it.");
      return null;
    }
    // Get appropriate branches
    const prev = current.previous;
    let branches: Move[] | null;
    if (prev === null) {
      branches = this.branches;
    } else {
      branches = prev.branches;
    }
    // Any branches?
    if (branches === null) {
      await this.message?.message("Must be on the first move of a branch to move it.");
      return null;
    }
    // Get index of current move in branches
    let curIndex = -1;
    if (prev === null) {
      // Reordering among root branches; current should equal firstMove
      curIndex = branches.indexOf(this.firstMove as Move);
    } else {
      // Reordering among prev.branches; current should be prev.next
      curIndex = branches.indexOf(prev.next as Move);
    }
    debugAssert(curIndex !== -1, "Current move must be a member of the branch list.");
    return [branches, curIndex];
  }

  /// moveBranch takes a list of branches and the index of a branch to move
  /// up or down, depending on delta.  This provides feedback to the user on
  /// the result.
  /// 
  private async moveBranch (branches: Move[], curIndex: number, delta: 1 | -1): Promise<void> {
    debugAssert(delta === 1 || delta === -1, "Branch moving delta must be 1 or -1 for now.");
    const swap = () => {
      const tmp = branches[curIndex];
      branches[curIndex] = branches[curIndex + delta];
      branches[curIndex + delta] = tmp;
    };
    if (delta < 0) {
      // moving up and current is not top ...
      if (curIndex > 0) {
        swap();
        await this.message?.message("Branch moved up.");
      } else {
        await this.message?.message("This branch is the main branch.");
      }
    } else {
      // moving down and current is not last ...
      if (curIndex < branches.length - 1) {
        swap();
        await this.message?.message("Branch moved down.");
      } else {
        await this.message?.message("This branch is the last branch.");
      }
    }
  }

  ///
  //// Adornments
  ///

  /// toggleAdornment -- command entry point.  Adds or removes an adornment to the current board 
  /// state.  It removes an adornment of kind kind at row,col if one already exisits there.  
  /// Otherwise, it adds the new adornment.  If the kind is letter, and all letters A..Z have been 
  /// used, then this informs the user.
  ///
  toggleAdornment (kind: AdornmentKind, row: number, col: number): void {
    const move = this.currentMove;
    const arr = this.adornmentsFor(move);
    const i = arr.findIndex(a => a.row === row && a.column === col && a.kind === kind);
    if (i >= 0) {
      // Remove existing adornment
      arr.splice(i, 1);
      this.isDirty = true;
      this.onChange();
      return;
    }
    // Add (for letters, A..Z with reuse semantics)
    const a = this.addAdornment(move, row, col, kind, null);
    if (a === null) { //&& kind === AdornmentKinds.Letter) {
      // ASYNC MODEL / REACT STYLE vs C#/XAML
      // gpt5 wants this void to declare we are ignoring the promise explicitly.  fire and forget.
      // gpt5 wants the model code purely synchronous, but ok if need to confirm an action.
      // Need to ensure no useful work occurs after an await if the caller 1) does not await and
      // continues executing when the promise comes back and 2) the caller relies on all work in the
      // callee to be done.  We had one example that typescript didn't flag: I think gotoLastMove's
      // event handler caller didn't await, and more model state changed after the message box.
      // You can void foo() in typescript to fire and forget, as well as foo().catch(() => {}) in
      // case it could have an error to avoid unhandled rejected promises.
      void this.message.message("All 26 letters (A–Z) are already used on this node.");
    } else {
      this.isDirty = true;
      this.onChange();
    }
  } //toggleAdornment()

  addAdornment (move: Move | null, row: number, col: number, kind: AdornmentKind, 
                data?: string | null): Adornment | null {
    const adornments = this.adornmentsFor(move);
    const a = this.makeAdornment(adornments, row, col, kind, data);
    if (a === null) return null;
    if (move) move.addAdornment(a);
    else this.startAdornments.push(a);
    return a;
  }

  /// makeAdornment returns a new adornment or null (for example, running out of letters).
  /// todo remove data from signature
  ///
  private makeAdornment (adornments: Adornment[], row: number, col: number, kind: AdornmentKind, 
                         data: string | null = null): Adornment | null {
    if (kind === AdornmentKinds.Letter) {
      if (data === null) {
        const letter = this.chooseLetterAdornment(adornments);
        if (letter === null) return null;
        return { kind: AdornmentKinds.Letter, row, column: col, letter };
      }
      return { kind, row, column: col, letter: data };
    }
    if (kind === AdornmentKinds.Triangle) return { kind, row, column: col };
    if (kind === AdornmentKinds.Square) return { kind, row, column: col };
    // all paths return, but typescript can't analyze that and thinks this may return undefined
    // because typescript doesn't return void or null when you fall off the end.
    return null; 
  }
  

  private adornmentsFor (move: Move | null): Adornment[] {
    return move ? move.adornments : this.startAdornments;
  }

  // private indexOfAdornment (arr: Adornment[], row: number, col: number, kind: AdornmentKind): number {
  //   return arr.findIndex(a => a.row === row && a.column === col && a.kind === kind);
  // }

  /// chooseLetterAdornment looks at existing letter adornments and chooses the first unused letter.
  ///
  private chooseLetterAdornment (arr: Adornment[]): string | null {
      // Collect letter adornments for this node only
      const used = new Set(
        //arr.filter(a => a.kind === AdornmentKinds.Letter).map(a => (a as any).letter as string)
        // gpt5 decided it liked the next line better later on, so I learned about Extract affordance
        // the former looks a lot more straightforward and less ceremony over essence
        arr.filter((a): a is Extract<Adornment, {kind: typeof AdornmentKinds.Letter}> => 
                   a.kind === AdornmentKinds.Letter)
           .map(a => a.letter)
      );
      for (let code = "A".charCodeAt(0); code <= "Z".charCodeAt(0); code++) {
        const c = String.fromCharCode(code);
        if (!used.has(c)) return c;
      }
      return null; // all 26 in use
  }

  ///
  //// Game Tree Nav Helpers
  ///

  public TheEmptyMovePath: Array<[number, number]> = [[0, -1]];

  /// getPathToMove returns a list of tuples, the first int of which is a move's tree depth
  /// to advance to, and the second int for what branch to take at that depth.  The last
  /// move (the argument) has a sentinel -1 branch int.  Only moves that take a branch that is 
  /// not branch zero are in the result path.  This assumes move is in the game and on the board. 
  /// The 0,-1 tuple indicates the empty initial board state, or the empty path.
  ///
  public getPathToMove (move: Move): Array<[number, number]> {
    // if (! move.rendered) return this.getPathToUnnumberedMove(move); 
    debugAssert(move !== null, "Must call with non-null move.");
    let parent = move.previous;
    const res: Array<[number, number]> = [[move.treeDepth, -1]];
    while (parent !== null) {
      if (parent.branches !== null && parent.branches[0] !== move) {
        const loc = parent.branches.indexOf(move);
        debugAssert(loc !== -1, "Move must be in game.");
        res.push([parent.treeDepth, loc]);
      }
      move = parent;
      parent = move.previous;
    }
    if (this.branches !== null && this.branches[0] !== move) {
      const loc = this.branches.indexOf(move);
      debugAssert(loc !== -1, "Move must be in game.");
      res.push([0, loc]);
    }
    return res.reverse();
  }
  
  /// advanceToMovePath takes a path, where each tuple is a move depth (from root) and the branch
  /// index to take at that depth.  The branch is -1 for the destination.  Returns the replayed
  /// Move at which to warn about a board placement conflict, or null if no warning is needed.
  /// The caller displays the current move's comment and updates the UI before any warning.
  ///
  public advanceToMovePath (path: Array<[number, number]>): Move | null {
    debugAssert(this.currentMove === null, "Must be at beginning of empty game board.");
    debugAssert(this.firstMove !== null || path === this.TheEmptyMovePath,
                "If first move is null, then path must be the empty path.");
    if (this.firstMove === null) return null;
    // Setup for loop ...
    if (path[0][0] === 0) {// taking not main branch from game start
      this.setCurrentBranch(path[0][1]);
      path.splice(0, 1);
    }
    else if (this.branches !== null && this.firstMove !== this.branches[0]) {
      // taking main branch from start, but it is not current branch right now
      this.setCurrentBranch(0);
    }
    let curMove = this.firstMove!; // Set after possible call to SetCurrentBranch.
    let needsWarning = this.replayMoveUpdateModel(curMove) && ! curMove.dontRepeatMoveWarning;
    this.currentMove = curMove;
    // Leave the model at the conflicting move itself, not the preceding move.
    if (needsWarning) return curMove;
    let next = curMove.next;
    // Walk to last move on path ...
    for (const n of path) {
      const target = n[0];
      // Play moves with no branches or all taking default zero branch ...
      while (curMove.treeDepth !== target) {
        if (curMove.branches !== null && curMove.branches[0] !== next) {
          this.setCurrentBranch(0);
          next = curMove.next; // Update next, now that curMove is updated.
        }
        needsWarning = this.replayMoveUpdateModel(next!) && ! next!.dontRepeatMoveWarning;
        curMove = next!;
        this.currentMove = curMove;
        if (needsWarning) return curMove;
        next = curMove.next;
      }
      // Select next moves branch correctly ...
      const branch = n[1];
      if (branch === -1) break;
      debugAssert(curMove.branches !== null && branch > 0 && branch < curMove.branches.length,
                  "Move path does not match game's tree.");
      this.setCurrentBranch(branch);
      next = curMove.next; // Update next, now that curMove is updated.
      needsWarning = this.replayMoveUpdateModel(next!) && ! next!.dontRepeatMoveWarning;
      curMove = next!; // until we get to the end, there is always a next
      this.currentMove = curMove;
      if (needsWarning) return curMove;
      next = curMove.next;
    }
    return null;
  } // advanceToMovePath()

  /// setCurrentBranch is a helper for UI that changes which branch to take
  /// following the current move.  Cur is the index of the selected item in
  /// the branches combo box, which maps to the branches list for the current
  /// move.
  ///
  public setCurrentBranch (cur : number) : void {
      if (this.currentMove === null)
          this.firstMove = this.branches![cur];
      else
        this.currentMove.next = this.currentMove.branches![cur];
  }

  ///
  //// Cutting and Pasting Sub Trees
  ///
 
  /// canPaste -- Command Entry Point
  /// returns whether there is a cut sub tree, but it does not check whether the cut tree can
  /// actually be pasted at the current move.  pasteMoveFromGame checks whether the first move can
  /// be pasted (for example, not pasting two moves of the same color adjacently), but does not
  /// check if every move will now occupy an open position on the board.
  ///
  public canPaste (): boolean {
    return this._cutMove !== null;
  }

  /// cutMove -- Command Entry Point
  /// must be invoked on a current move.  It leaves the game state with the previous move 
  /// or initial board as the current state.
  ///
  public cutMove (): void {
    const cut_move = this.currentMove;
    debugAssert(cut_move !== null,
                "Must cut current move, so cannot be initial board state.");
    // If this game tree move was not placed, unwind will leave the pre-existing stone in place.
    // Remember that situation before unwinding so we can explain why the stone remains.
    const existing = cut_move.isPass || cut_move.isEditNode ? null :
                       this.board.moveAt(cut_move.row, cut_move.column);
    // Unwind move with all game model updates (and saves comments).
    this.unwindMove();
    const prev_move = this.currentMove;
    // Detach cut subtree root from its previous and clear transient kill list.
    cut_move!.previous = null;
    cut_move!.deadStones = [];
    // Cutting a first move or other move?
    if (prev_move === null) {
      // Handle initial board state.
      this.cutFirstMove(cut_move!);
    } else {
      // Handle regular move. 
      this.cutNextMove(prev_move, cut_move!);
    }
    // Only save for pasting if more interesting than last move
    if (cut_move!.next !== null) this._cutMove = cut_move!;
    // Mark dirty and signal UI to update
    this.isDirty = true;
    this.onChange();
    this.onTreeLayoutChange();
    this.onTreeHighlightChange(); // not really needed, but for good measure
    // This explains the cut itself, regardless of whether replay previously warned.
    if (existing !== null && existing !== cut_move) {
      const col = modelCoordinateToDisplayLetter(cut_move.column);
      const row = this.size + 1 - cut_move.row;
      void this.message?.message(`The move was removed from the game tree, but the stone at ` +
                                `${col}${row} remains on the board because it belongs to a ` +
                                "pre-existing move or edit node.");
    }
  } // cutMove()

  /// cutFirstMove takes a Move that is a first move of the game.  This function cleans up next 
  /// pointers and branches lists appropriately for the move.
  ///
  private cutFirstMove (cut_move: Move): void {
    // Handle initial board state, cannot reuse cutNextMove due to firstMove/branches shape
    const branches = this.branches;
    if (branches === null) {
      this.firstMove = null;
    } else {
      const cutIndex = branches.indexOf(cut_move);
      branches.splice(cutIndex, 1);
      this.firstMove = branches[0];
      if (branches.length === 1)
        this.branches = null; 
    }
  } // cutFirstMove()

  /// CutNextMove takes a Move that is the previous move of the second argument, and the move being 
  /// cut.  This function cleans up next pointers and branches lists appropriately for the move. 
  ///
  private cutNextMove (move: Move, cut_move: Move): void {
    const branches = move.branches;
    if (branches === null) {
      move.next = null;
    } else {
      const cutIndex = branches.indexOf(cut_move);
      branches.splice(cutIndex, 1);
      move.next = branches[0];
      if (branches.length === 1) move.branches = null;
    }
  }

  /// pasteMoveSameGame -- Command Entry Point
  /// Pastes this game's cut sub tree after the current move.
  ///
  public async pasteMoveSameGame (): Promise<void> {
    await this.pasteMoveFromGame(this);
  }

  /// pasteMoveOtherGame -- Command Entry Point
  /// Pastes from another open game, choosing first in MRU with a cut move.
  ///
  public async pasteMoveOtherGame (other: Game): Promise<void> {
    await this.pasteMoveFromGame(other);
  }

  /// pasteMoveFromGame checks whether the first cut move can be pasted (open board position,
  /// opposite color of current move, etc), and inserts a fresh parser-style copy of the sub tree.
  /// This does not check if all moves in the sub tree occur at open board positions since that
  /// would involve replaying them all.
  ///
  private async pasteMoveFromGame (sourceGame: Game): Promise<void> {
    const cutmove = sourceGame._cutMove;
    debugAssert(cutmove !== null, "There is no cut sub tree to paste.");
    if (! cutmove.isEditNode && cutmove.color !== this.nextColor) {
      await this.message?.message("Cannot paste cut move that is same color as current move.");
      return;
    }
    // Need to ensure first cut move doesn't conflict, else checking self capture throws in
    // PasteMoveInsert.
    if (! cutmove.isPass && this.board.hasStone(cutmove.row, cutmove.column)) {
      await this.message?.message("Cannot paste cut move that is at same location as another stone.");
      return;
    }
    if (await this.pasteMoveNextConflict(cutmove)) return;
    // "Serialize" the cut sub tree to parser-output Moves, even within the same game, so we do not
    // reuse its Move objects or board-context-dependent capture stones and edit node bookkeeping
    // lists.
    const head = genParserOutputMoves(cutmove);
    liftPropertiesToMove(head); // Need the head's Move properties for insertion.
    await this.pasteMoveInsert(head, sourceGame === this);
  }

  /// pasteMoveNextConflict takes a move representing a cut move and checks that it does not 
  /// conflict with a next move.  Some later moves in the pasted branch may be in conflict, but we 
  /// catch those as we replay moves.  This check prevents pasting different sub trees starting
  /// with the same logical normal move.  Edit nodes are never duplicates based on their coordinates.
  ///
  private async pasteMoveNextConflict (new_move: Move): Promise<boolean> {
    const curmove = this.currentMove;
    const branches = curmove !== null ? curmove.branches : this.branches;
    let error = false;
    if (branches !== null) { // check if a branch starts with the same logical move
      error = branches.some(m => sameLogicalMove(m, new_move));
    } else if (curmove !== null) { // check if current move's next move is the same logical move
      error = curmove.next !== null && sameLogicalMove(curmove.next, new_move);
    } else
      error = this.firstMove !== null && sameLogicalMove(this.firstMove, new_move);
    if (error) {
      await this.message?.message(
        "You pasted a move that conflicts with a next move of the current move.");
      return true;
    }
    return false;
  }

  /// pasteMoveInsert takes the copied head of a cut sub tree and inserts it into the game model.
  /// This assumes new_move is not in conflict with a move on the board, which is necessary;
  /// otherwise, checkSelfCaptureNoKill throws.  new_move must be lifted but not yet readied for
  /// rendering.  sameGame indicates whether to clear this game's cut buffer on insertion.
  ///
  private async pasteMoveInsert (new_move: Move, sameGame: boolean): Promise<void> {
    // Check self-capture before inserting the sub tree.  Replay computes the actual captures
    // again when placing the stone.
    if (! new_move.isPass && this.checkSelfCaptureNoKill(new_move)) {
      await this.message?.message("You cannot make a move that removes a group's last liberty");
      return;
    }
    const cur_move = this.currentMove;
    if (cur_move !== null)
      pasteNextMove(cur_move, new_move);
    else if (this.firstMove !== null) {
      // branching initial board state
      if (this.branches === null)
        this.branches = [ this.firstMove, new_move ];
      else
        this.branches.push(new_move);
      this.firstMove = new_move;
    } else {
      // If we had a move to cut, then clearly there are moves in the game.  If there is no first
      // move, then user must have cut the only first move there was and is now pasting it back.
      // There is no branching initial board state if there was no first move.
      this.firstMove = new_move;
    }
    new_move.previous = cur_move;  // stores null appropriately when no current
    // The inserted node determines whether it bumps the move counter.  The parent may be an edit
    // node with number zero, so use the game count rather than the parent's number.
    new_move.number = new_move.isEditNode ? 0 : this.moveCount + 1;
    new_move.treeDepth = cur_move === null ? 1 : cur_move.treeDepth + 1;
    this.isDirty = true;
    renumberMoves(new_move, new_move.isEditNode ? this.moveCount : null);
    // If pasting this game's cut move, then set to null so that UI disables pasting.
    // Cross-game paste leaves the source game's cut buffer available for another paste.
    if (sameGame) this._cutMove = null;
    await this.replayMove();
    this.onChange(); // replayMove normally doesn't signal change, but here we've changed things.
    this.onTreeLayoutChange();
  } // pasteMoveInsert()


} // Game class


///
//// Game Class Ends
///

///
//// Enable model to signal UI to interact with user
///

/// MessageOrQuery is a type for conveying payload to the UI for alerting the user or confirming a
/// choice.  The signatures are Promise | void (boolean) to allow for future development where I may
/// use a dialog or other UI that requires awaiting.  AppGlobals.tsx uses alert/confirm which are
/// not async, but using await in typescript is ok on non-async calls and has no impact.
///
/// ASYNC MODEL / REACT STYLE vs C#/XAML
/// gpt5 wants this void to declare we are ignoring the promise explicitly.  fire and forget.
/// gpt5 wants the model code purely synchronous, but ok if need to confirm an action.
/// Need to ensure no useful work occurs after an await if the caller 1) does not await and
/// continues executing when the promise comes back and 2) the caller relies on all work in the
/// callee to be done.  We had one example that typescript didn't flag: I think gotoLastMove's
/// event handler caller didn't await, and more model state changed after the message box.
/// You can void foo() in typescript to fire and forget, as well as foo().catch(() => {}) in
/// case it could have an error to avoid unhandled rejected promises.
///
export interface MessageOrQuery {
  message (msg: string): Promise<void>;
  // true if OK, false if Cancel/Escape
  confirm (msg: string): Promise<boolean>; 
};


///
//// Mapping Games to ParsedGames with PrintNodes (for printing)
///

/// copyProperties copies parsed node properties down to leaves, exported for commands in AppGlobals.
///
export function copyProperties(src: Record<string, string[]>): Record<string, string[]> {
  const res: Record<string, string[]> = {};
  for (const k of Object.keys(src)) res[k] = [...src[k]];
  return res;
}

/// genPrintNodes iterates down Move lists and recurses on moves with branches to generate a
/// snapshot of state as PrintNodes, used for error messages and printing.
///
function genPrintNodes (move: Move): PrintNode {
  let curnode = genPrintNode(move);
  const res = curnode;
  let mmove : Move | null = move;
  if (mmove.branches === null) {
    mmove = mmove.next;
    while (mmove !== null) {
      curnode.next = genPrintNode(mmove);
      if (mmove.branches === null) {
          curnode = curnode.next;
          mmove = mmove.next;
      }
      else {
          curnode = curnode.next;
          break;
      }
  }
}
// Only get here when move is null, or we're recursing on branches.
if (mmove !== null) {
  curnode.branches = [];
  for (const m of mmove.branches!) {
      const bn = genPrintNodes(m);
      curnode.branches.push(bn);
  }
  curnode.next = curnode.branches[0];
}
  return res;
} // genPrintNodes()

function genPrintNode (move: Move): PrintNode {
  // Grab parsedProperties to preserve any properties we ignored from opening the file.
  const props: Record<string, string[]> = move.parsedProperties !== null
                                            ? copyProperties(move.parsedProperties!) 
                                            : {}
  if (move.isLifted) { // B/W/pass/comments/isEditNode in Move
    if (move.isEditNode) {
      if (move.rendered) {
        genPrintNodeEditStones(move, props);
      }
      // Unrendered setup properties remain in props.  An empty bag still prints an edit node.
      delete props["B"]; // really shouldn't be in props, but just in case
      delete props["W"]; // ditto
    } else {
      const key = move.color === StoneColors.Black ? "B" : "W";
      props[key] = [getParsedCoordinates(move)];
      delete props[key === "B" ? "W" : "B"];
      delete props["AB"]; // really shouldn't be in props, but just in case
      delete props["AW"]; // ditto
      delete props["AE"]; // ditto
    }
    if (move.comments !== "") props["C"] = [move.comments];
    else delete props["C"]; // could have parsed C that user deleted, so delete
    if (move.rendered) {
      genAdornmentProps(move.adornments, props);
    }
  } // if isLifted?
  return new PrintNode(props);
} // genPrintNode()


/// flipPrintNodes flips coordinate properties in a fresh print representation.  This applies
/// equally to properties generated from Moves and those still copied from parsedProperties.
/// MA is passed through from an SGF file, and we know how to flip its coordinates even though
/// we do not render X marks.  Leave other properties (including comments) unchanged.
///
function flipPrintNodes (node: PrintNode | null, size: number): void {
  const pointProperties = ["B", "W", "AB", "AW", "AE", "TR", "SQ", "MA"];
  while (node !== null) {
    const props = node.properties;
    for (const key of pointProperties) {
      if (key in props) props[key] = flipCoordinates(props[key], size);
    }
    if ("LB" in props) props["LB"] = flipCoordinates(props["LB"], size, true);
    // At a branch point, next aliases branches[0].  Recurse on all branches so each
    // print node is visited (and flipped) exactly once.
    if (node.branches !== null) {
      for (const branch of node.branches) flipPrintNodes(branch, size);
      return;
    }
    node = node.next;
  }
}

/// flipCoordinates takes a list of parsed coordinate strings and returns the
/// same kind of list (<letter><letter> or <letter><letter>:<label>) with the coordinates
/// diagonally flipped (see buildSGFStringFlipped).  This takes the game board size for computing
/// the diagonally flipped index.
///
export function flipCoordinates (coords: string[], size: number, labels: boolean = false): string[] {
  if (labels) {
    // Preserve all of the label text in the print representation, not just the first character.
    return coords.map((c) => flipParsedCoordinates(c.substring(0, 2), size) + c.substring(2));
  } else {
    return coords.map((c) => flipParsedCoordinates(c, size));
  }
}


///
//// Game Creation and Consumption Helpers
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


/// setupFirstParsedMove ensures the parsed game's first move (and all first moves of any branches)
/// is ready for readyForRendering to be called on it.  move is the first move of the game
/// (or first branch's first move), not a fake first parsed artifact to hold game properties.
/// 
///
function setupFirstParsedMove (g : Game, move : Move) : Move {
  if ("B" in g.parsedGame!.properties || "W" in g.parsedGame!.properties)
    throw new SGFError ("Unexpected move in root parsed node.");
  if ("PL" in g.parsedGame!.properties)
    throw new SGFError("Do not support player-to-play for changing start color.");
  // var m : Move | null;
  if (g.parsedGame!.branches !== null) {
    // Game starts with branches; build Move objects for each branch head.
    // const moves: Move[] = [];
    for (const mv of g.parsedGame!.branches) { 
      liftPropertiesToMove(mv);
      // Note, do not incr g.move_count since first move has not been rendered,
      // so if user clicks on the board, that should be number 1 too.
      if (! mv.isEditNode) mv.number = g.moveCount + 1;
      mv.treeDepth = 1;
      renumberMoves(mv, mv.isEditNode ? g.moveCount : null);
      // Don't set previous point because these are first moves, so prev is null.
    }
    g.branches = g.parsedGame!.branches;
    debugAssert(g.branches[0] === move, "What?!  How did parsed moves not set next to branches[0]"); 
  } else {
    if (move !== null) {
      liftPropertiesToMove(move);
      // Note, do not incr g.move_count since first move has not been rendered,
      // so if user clicks, that should be number 1 too.
      if (! move.isEditNode) move.number = g.moveCount + 1;
      move.treeDepth = 1;
      renumberMoves(move, move.isEditNode ? g.moveCount : null);
    }
  }
  g.firstMove = move;
  return move;
} //setupFirstParsedMove()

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


/// liftPropertiesToMove initializes a parsed move's properties, coordinates, color, and comment.  A
/// node without B or W is an edit node, including empty and annotation-only nodes.  Later
/// readyForRendering fills in other Move properties (AB, AW, AE, adornments, etc).  Call
/// this only once per parsed or parser-style Move, before readyForRendering.
///
export function liftPropertiesToMove (move: Move): void {
  debugAssert(! move.isLifted, "Can only lift a move once.");
  debugAssert(move.parsedProperties !== null, "Unlifted move should still have parsedProperties.");
  if ("B" in move.parsedProperties!) {
    move.color = StoneColors.Black;
    [move.row, move.column] = parsedToModelCoordinates(move.parsedProperties!["B"][0]);
    delete move.parsedProperties!["B"]; // general hygiene, but nothing should look at this now
    if (move.row === Board.NoIndex && move.column === Board.NoIndex)
      move.isPass = true;
  } else if ("W" in move.parsedProperties!) {
    move.color = StoneColors.White;
    [move.row, move.column] = parsedToModelCoordinates(move.parsedProperties!["W"][0]);
    delete move.parsedProperties!["W"]; // general hygiene, but nothing should look at this now
    if (move.row === Board.NoIndex && move.column === Board.NoIndex)
      move.isPass = true;
  } else {
    // Non-move nodes use pass-like coordinates so replay does not place a stone on the board.
    // isEditNode true distinguishes this move from a true Pass move (changes nextColor).
    move.isEditNode = true;
    move.isPass = true;
    move.color = StoneColors.NoColor;
    move.number = 0;
  }
  if ("C" in move.parsedProperties!) {
      move.comments = move.parsedProperties!["C"][0];
      // Remove in case user deletes comment, game tree rendering still looks for parsed "C" prop
      delete move.parsedProperties!["C"];
  }
  // general hygiene, set to null if empty
  if (Object.keys(move.parsedProperties!).length === 0)
    move.parsedProperties = null;
  move.isLifted = true;
} //liftPropertiesToMove()

///
//// Random Numbers for Choosing White Stone Images
///

// --- Deterministic per-game pseudo-random helpers (no SGF persistence) ---
/// makeSeed32 generates a random number seed randomly within 32 bits.  readyForRendering bumps this
/// each time we make a white Move and calls mix32 to get an index into one of the white stone .png
/// files.
///
function makeSeed32(): number {
  try {
    const a = new Uint32Array(1);
    // Works in browser/Electron renderer.  If unavailable, fall back below.
    (globalThis as any).crypto?.getRandomValues?.(a);
    const v = a[0] >>> 0;
    // Avoid the (rare) zero seed just to keep patterns from being too boring.
    return v === 0 ? 0x6d2b79f5 : v;
  } catch {
    // Fallback (less ideal, but fine for visual-only randomness).
    return ((Math.random() * 0x100000000) >>> 0) || 0x6d2b79f5;
  }
}
/// 32-bit mixing function (hash finalizer). Good distribution for seed/counter pseudo-random.
/// This is a SplitMix32-style finalizer (32-bit bit mixer) / MurmurHash3 finalizers.  Common public
/// domain from Steele et al splitmix64 paper, and MurmurHash3 finalizer by Austin Appleby.
///
function mix32(x: number): number {
  x >>>= 0; // forces to be unsigned 32 bits (aleady comes in this way, so defensive)
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x >>> 0;
}

///
//// Branching and Cut / Paste Helpers
///

/// sameLogicalMove compares lifted or newly created moves when matching continuations for play
/// or paste.  Actual passes share Board.NoIndex coordinates, but must have the same color.
/// Edit nodes also use pass-like coordinates; they are distinct continuations and do not match.
///
function sameLogicalMove (a: Move, b: Move): boolean {
  return ! a.isEditNode && ! b.isEditNode && a.color === b.color &&
         a.row === b.row && a.column === b.column;
}

/// pasteNextMove takes a Move that is the current move to which pasteNextMove adds cutMove as the 
/// next move.  This sets up next pointers and the branches list appropriately for the move.
///
function pasteNextMove (move: Move, cutMove: Move): void {
  if (move.next !== null) {
    if (move.branches === null) {
      // need branches
      move.branches = [ move.next, cutMove ];
    } else {
      move.branches.push(cutMove);
    }
    move.next = cutMove; // make cutMove the active branch
  } else {
    move.next = cutMove;
  }
  cutMove.previous = move;
  // pasteMoveInsert assigns numbering and depth for the entire inserted subtree.
}

/// renumberMoves takes a move with the correct number assignment (or an countOverride number
/// because move is an edit node with number === 0).  The move must have a correct treeDepth
/// property.  This function walks the sub tree of moves to reassign new numbers and treeDepths to
/// Moves.  setupFirstParsedMove calls this so that parsed-state Move objects have a number for tree
/// view display and clicking in the tree view.  game.pasteMoveInsert also calls this to fix move
/// numbers and treeDepths to their new locations.
///
function renumberMoves (move: Move, countOverride: number | null = null): void {
  let count = (countOverride !== null) ? countOverride : move.number;
  let depth = move.treeDepth;
  // I use this recursing pattern elsewhere, but here I start iterating on move.next.
  // If move arg is already branching, need to jump past the while loop for move, not curmove.
  let branchNode: Move | null = (move.branches !== null) ? move : null;
  let curmove: Move | null = move.next;
  if (branchNode === null) {
    while (curmove !== null) {
      depth += 1;
      curmove.treeDepth = depth;
      if (curmove.isEditNodeMaybeUnrendered()) {
        curmove.number = 0;
      } else {
        curmove.number = count + 1;
        count += 1;
      }
      if (curmove.branches === null)
        curmove = curmove.next;
      else {
        branchNode = curmove;
        break;
      }
    }
  }
  // Only get here when curmove is null after while loop, or we're recursing on branches.
  if (branchNode !== null) {
    depth += 1; //const childDepth = branchNode.treeDepth + 1;
    for (const m of branchNode.branches!) {
      m.treeDepth = depth;
      if (m.isEditNodeMaybeUnrendered()) {
        m.number = 0;
        renumberMoves(m, count);
      } else {
        m.number = count + 1;
        renumberMoves(m);
      }
    }
  }
} // renumberMoves()


///
//// Generating Print and Parser-mimicking Moves
///

/// genParserOutputMoves renders src as parser-style Moves as a functional snapshot of game state 
/// for copying moves within or across games.
///
function genParserOutputMoves (src: Move): Move {
  // This is the result
  const head = genParserOutputMove(src);
  // Walk linear chain until we hit the end or branches
  let curSrc: Move | null = src;
  let curRes: Move = head;
  if (curSrc.branches === null) {
    curSrc = curSrc.next;
    while (curSrc !== null) {
      const pomove = genParserOutputMove(curSrc);
      curRes.next = pomove; 
      pomove.previous = curRes;
      curRes = pomove;
      if (curSrc.branches !== null) { 
        break;
      }
      curSrc = curSrc.next;
    }
  }
  // Only get here when curSrc is null, or we're recursing on branches.
  if (curSrc !== null) {
    curRes.branches = [];
    for (const b of curSrc.branches!) {
      const br = genParserOutputMoves(b);
      br.previous = curRes;
      curRes.branches.push(br);
    }
    // Reset navigation to the first branch, as with parser output.
    curRes.next = curRes.branches[0];
  }
  return head;
} // genParserOutputMoves()

/// genParserOutputMove renders one move as a parser-output style move.  If move is rendered,
/// prefer state from move; otherwise, use the parsed info as-is.
///
function genParserOutputMove (move: Move): Move {
  // Start from any existing parsed props (preserve unknown tags), else empty.
  const props: Record<string, string[]> = move.parsedProperties !== null 
                                          ? copyProperties(move.parsedProperties) : {};
  // Result is parser-style Move (row/col don’t matter when rendered=false; parsedProperties rule)
  const res = new Move(Board.NoIndex, Board.NoIndex, StoneColors.NoColor);
  res.isPass = false;  // Override the constructor until lifting determines the node kind.
  res.rendered = false; // Match parser output.
  res.isLifted = false;
  res.parsedProperties = props;
  if (move.isLifted) { // B/W/pass/comments/isEditNode in Move
    if (move.isEditNode) {
      if (move.rendered) {
        genPrintNodeEditStones(move, props);
      }
      // if not rendered, then AB/AW/AE in props and user couldn't have edited them
      delete props["B"]; // really shouldn't be in props, but just in case
      delete props["W"]; // ditto
    } else {
      const key = move.color === StoneColors.Black ? "B" : "W";
      props[key] = [getParsedCoordinates(move)];
      delete props[key === "B" ? "W" : "B"];
      delete props["AB"]; // really shouldn't be in props, but just in case
      delete props["AW"]; // ditto
      delete props["AE"]; // ditto
    }
    // If not lifted, any "C" is in props, for lifted, need to put it back
    if (move.comments !== "") props["C"] = [move.comments];
    if (move.rendered) {
      // if not rendered, then any adornments are in props and user couldn't have edited them
      genAdornmentProps(move.adornments, props);
    }
  } // if isLIfted
  return res;
} // genParserOutputMove()

/// genAdornmentProps updates props from adornments, clearing any previous state.  Building print
/// nodes and parser-like Moves.
///
function genAdornmentProps (adornments: Adornment[], props: Record<string, string[]>) : Record<string, string[]> {
  delete props["TR"];
  delete props["SQ"];
  delete props["LB"];
  for (const a of adornments) {
    const coords = getParsedCoordinates(a);
    if (a.kind === AdornmentKinds.Triangle) {
      if ("TR" in props) props["TR"].push(coords);
      else props["TR"] = [coords];
    } else if (a.kind === AdornmentKinds.Square) {
      if ("SQ" in props) props["SQ"].push(coords);
      else props["SQ"] = [coords];
    } else if (a.kind === AdornmentKinds.Letter) {
      const data = `${coords}:${a.letter}`;
      if ("LB" in props) props["LB"].push(data);
      else props["LB"] = [data];
    }
  }
  return props;
} // genAdornmentProps()

/// genPrintNodeEditStones updates props to be like parser output Moves for genPrintNodes and 
/// genParserOutputMoves.
///
function genPrintNodeEditStones (move: Move, props: Record<string, string[]>) {
  delete props["B"]; // Shouldn't need these deletes, but just in case
  delete props["W"];
  if (move.addedBlackStones.length > 0) {
    props["AB"] = move.addedBlackStones.map((m) => getParsedCoordinates(m));
  } else {
    delete props["AB"]; // could have parsed AB, so delete if no move.addedBlackStones
  }
  if (move.addedWhiteStones.length > 0) {
    props["AW"] = move.addedWhiteStones.map((m) => getParsedCoordinates(m));
  } else {
    delete props["AW"];
  }
  // AB/AW overwrite the point in SGF; AE is only for points that end up empty.  Keep the
  // displaced original Move in editDeletedStones for unwind, but do not print AE for that point.
  // Compare the generated coordinates since SGF setup points must be unique.  Flipping, if any,
  // happens afterward on the completed print representation.
  const additions = new Set([...(props["AB"] ?? []), ...(props["AW"] ?? [])]);
  const deletions = move.editDeletedStones.map((m) => getParsedCoordinates(m))
                        .filter((coord) => ! additions.has(coord));
  if (deletions.length > 0) {
    props["AE"] = deletions;
  } else {
    delete props["AE"];
  }
}

