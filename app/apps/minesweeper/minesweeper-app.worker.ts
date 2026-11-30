/**
 * Minesweeper app worker. One singleton window holds the whole game: a fixed
 * 12×9 board with a difficulty setting that varies the mine count. Mines are
 * placed on the first reveal (never under or adjacent to it), and the clock
 * runs only while the game is live, foreground, and the screen is on.
 *
 * Controls (in play) are a two-layer selection. Row-select: scroll picks a
 * row, click switches to column-select, double-click pauses. Column-select:
 * scroll moves along the row, click reveals (or chords a satisfied number),
 * long-press toggles a flag, double-click returns to row-select.
 * Watch swipes skip the two-layer scheme and move the cell cursor in four
 * directions; a watch double-click pauses directly. Tap-then-hold opens the
 * window menu in any phase, pausing a live game first.
 * Paused/won/lost: click resumes or starts a new game, double-click yields
 * focus. Losing input focus mid-game (a shell overlay such as the system
 * menu or a notification, focus to the sidebar) pauses, as does
 * backgrounding or screen-off. The difficulty setting persists across
 * launches.
 */
import "@nativescript/core/globals";
import { finishWorkerShutdown } from "../../ui/shell/worker-lifecycle";
import { GrayImage } from "../../graphics/image";
import { flattenPlanesWithDraws, planesFingerprint, type Plane } from "../../graphics/plane";
import { prepareFrameDraws } from "../../graphics/glyph-wire";
import { getFont } from "../../graphics/bdffont";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { getStringSetting, setStringSetting } from "../../native/settings-store";
import * as frameTimings from "../../native/frame-timings";
import { playWorkerBuzzerSequence } from "../../native/worker-buzzer";
import { getActiveDisplay } from "../../native/active-display";
import { buildSoundSequencePayload, type Step } from "../../ui/sound-effects";
import { loadSoundEnabled, saveSoundEnabled } from "../../ui/sound-setting";
import { type MenuItem } from "../../ui/menu";
import { WindowMenu } from "../../ui/window-menu";
import type { WorkerAppMessage, WorkerAppReply } from "../../ui/shell/worker-window";
import type { Viewport } from "../../ui/viewport";
import {
  directionalFallback,
  GESTURE_CLICK,
  GESTURE_DOUBLE_CLICK,
  GESTURE_LONG_PRESS,
  GESTURE_SCROLL,
  isWatchInput,
  type InputEvent,
} from "../../ui/gestures";
import { clamp } from "../../util/numeric-util";
import { BOARD_FRAME, cellSize, COLS, panelLayout, ROWS, scaled, STAT_VALUE_OFFSET } from "./board-layout";

declare const global: any;

const largeFont = getFont("terminus32");
const mediumFont = getFont("terminus24");
const smallFont = getDefaultSmallFont();

/** Gap between the board's cells and the panel to their right. */
const PANEL_GAP = 28;
/** Fonts for a cell's count, largest first: the first whose line fits the cell is used. */
const COUNT_FONTS = [mediumFont, getFont("terminus16"), getFont("terminus12")];

const DIFFICULTIES = [
  { name: "Easy", mines: 14 },
  { name: "Medium", mines: 20 },
  { name: "Hard", mines: 26 },
] as const;
/** Persisted difficulty, stored by name so a reordering can't misfile it. */
const DIFFICULTY_KEY = "minesweeper.difficulty";

/** Number glyph shades by adjacent-mine count; higher counts read brighter. */
const COUNT_SHADES = [0, 140, 170, 200, 220, 235, 245, 250, 250];

const CELL_HIDDEN = 0;
const CELL_REVEALED = 1;
const CELL_FLAGGED = 2;

/** Buzzer effects, tuned soft like the Blocks ones (shared piezo). */
const SFX_REVEAL: Step[] = [{ freq: 660, duty: 40, ms: 15 }];
const SFX_FLAG: Step[] = [{ freq: 880, duty: 40, ms: 30 }];
const SFX_UNFLAG: Step[] = [{ freq: 550, duty: 40, ms: 30 }];
const SFX_BOOM: Step[] = [
  { freq: 220, duty: 55, ms: 80 },
  { freq: 140, duty: 55, ms: 120 },
  { freq: 90, duty: 60, ms: 320 },
];
const SFX_WIN: Step[] = [
  { freq: 1047, ms: 55 },
  { freq: 1319, ms: 55 },
  { freq: 1568, ms: 55 },
  { freq: 2093, ms: 70 },
  { freq: 1, duty: 0, ms: 30 },
  { freq: 2093, ms: 160 },
];
const SFX_PAUSE: Step[] = [
  { freq: 1319, duty: 40, ms: 60 },
  { freq: 880, duty: 40, ms: 110 },
];
/** Also the new-game and sound-toggled-on confirmation. */
const SFX_RESUME: Step[] = [
  { freq: 880, duty: 40, ms: 60 },
  { freq: 1319, duty: 40, ms: 110 },
];

type GamePhase = "playing" | "paused" | "won" | "lost";

type MinesweeperWindow = {
  windowId: string;
  surfaceId: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
  /**
   * The viewport as the shell last sent it: besides the size above, what each
   * edge touches and the padding suggested there, which places the board
   * (see boardOrigin).
   */
  viewport: Viewport;
  foreground: boolean;
  /** Whether this window is the shell's input target (pushed with each message). */
  focused: boolean;
  /** Tap-then-hold window menu; created on first open. */
  menu: WindowMenu | null;
  phase: GamePhase;
  difficultyIndex: number;
  /** 1 = mine at this cell; empty until the first reveal places the mines. */
  mines: Uint8Array;
  /** Adjacent-mine counts, precomputed at placement. */
  counts: Uint8Array;
  /** Per-cell CELL_HIDDEN / CELL_REVEALED / CELL_FLAGGED. */
  cellState: Uint8Array;
  minesPlaced: boolean;
  cursorX: number;
  cursorY: number;
  /** Two-layer selection: pick a row first, then a cell along it. */
  selectMode: "row" | "column";
  flagCount: number;
  revealedCount: number;
  /** The mine that ended the game, painted highlighted; -1 otherwise. */
  explodedIndex: number;
  /** Clock: accumulated play time plus the live segment since runningSinceMs. */
  elapsedMs: number;
  runningSinceMs: number | null;
  tickTimer: ReturnType<typeof setInterval> | null;
  soundOn: boolean;
  lastSubmittedFingerprint: string;
};

const windows = new Map<string, MinesweeperWindow>();
let screenOn = true;

function post(message: WorkerAppReply): void {
  global.postMessage(message);
}

// The host queues messages until this arrives: posts to a worker whose bundle
// is still evaluating can be silently dropped (see WorkerAppHost). Top-level
// evaluation is synchronous, so the handler below is installed before any
// queued message can be delivered.
post({ type: "worker-ready" });

global.onmessage = (event: { data: WorkerAppMessage }) => {
  const message = event.data;
  switch (message.type) {
    case "check-idle":
      post({ type: "worker-idle" });
      break;
    case "shutdown":
      finishWorkerShutdown();
      break;
    case "open-window": {
      const window: MinesweeperWindow = {
        windowId: message.windowId,
        surfaceId: message.surfaceId,
        title: message.title,
        viewportWidth: message.viewport.width,
        viewportHeight: message.viewport.height,
        viewport: message.viewport,
        foreground: false,
        focused: false,
        menu: null,
        phase: "playing",
        difficultyIndex: loadDifficultyIndex(),
        mines: new Uint8Array(COLS * ROWS),
        counts: new Uint8Array(COLS * ROWS),
        cellState: new Uint8Array(COLS * ROWS),
        minesPlaced: false,
        cursorX: Math.floor(COLS / 2),
        cursorY: Math.floor(ROWS / 2),
        selectMode: "row",
        flagCount: 0,
        revealedCount: 0,
        explodedIndex: -1,
        elapsedMs: 0,
        runningSinceMs: null,
        tickTimer: null,
        soundOn: loadSoundEnabled("minesweeper"),
        lastSubmittedFingerprint: "",
      };
      windows.set(message.windowId, window);
      break;
    }
    case "close-window": {
      const window = windows.get(message.windowId);
      if (window?.tickTimer) clearInterval(window.tickTimer);
      windows.delete(message.windowId);
      break;
    }
    case "input": {
      const window = windows.get(message.windowId);
      if (!window) {
        frameTimings.finishFrame(message.frameId, "discarded: unknown minesweeper window");
        break;
      }
      window.focused = message.focused;
      inferForeground(window, message.focused);
      // Marks the main-thread -> worker hop, which is otherwise an
      // unexplained gap inside the shell's handle-input span.
      frameTimings.logFrame(message.frameId, `input received in ${message.windowId} worker`);
      handleInput(window, message.event as InputEvent, message.frameId);
      break;
    }
    case "render": {
      const window = windows.get(message.windowId);
      if (!window) break;
      window.focused = message.focused;
      inferForeground(window, message.focused);
      renderAndSubmit(window, 0);
      break;
    }
    case "foreground": {
      const window = windows.get(message.windowId);
      if (!window) break;
      window.foreground = message.foreground;
      window.focused = message.focused;
      // The player can't see the board while backgrounded, so don't let the
      // clock keep running.
      if (!window.foreground && window.phase === "playing") window.phase = "paused";
      syncClock(window);
      if (window.foreground) renderAndSubmit(window, 0);
      break;
    }
    case "input-focus": {
      const window = windows.get(message.windowId);
      if (!window) break;
      // Anything that takes input away (the system menu, a notification
      // modal, the voice dialog, focus back to the sidebar) pauses, so the
      // clock stops and the board is hidden while the player can't act.
      if (!message.focused && window.phase === "playing") {
        window.phase = "paused";
        syncClock(window);
        if (window.foreground) renderAndSubmit(window, 0);
      }
      break;
    }
    case "screen":
      screenOn = message.on;
      for (const window of windows.values()) {
        if (!screenOn && window.phase === "playing") window.phase = "paused";
        syncClock(window);
      }
      break;
    case "resize-window": {
      const window = windows.get(message.windowId);
      if (!window) break;
      window.viewportWidth = message.viewport.width;
      window.viewportHeight = message.viewport.height;
      window.viewport = message.viewport;
      window.menu?.resize(message.viewport);
      window.lastSubmittedFingerprint = "";
      if (window.foreground) renderAndSubmit(window, 0);
      break;
    }
    case "navigation-sensors":
    case "text-input":
    case "key":
    case "tool-call":
      break;
  }
};

/**
 * Input and render messages only ever target the shell's foreground window,
 * so a focused message proves this window is foreground. This backstops the
 * "foreground" message itself, which can be lost while a freshly spawned
 * worker is still evaluating its bundle (see the Blocks worker).
 */
function inferForeground(window: MinesweeperWindow, focused: boolean): void {
  if (!focused || window.foreground) return;
  window.foreground = true;
  syncClock(window);
}

function loadDifficultyIndex(): number {
  try {
    const name = getStringSetting(DIFFICULTY_KEY, "");
    const index = DIFFICULTIES.findIndex((difficulty) => difficulty.name === name);
    return index >= 0 ? index : 0;
  } catch {
    return 0;
  }
}

function saveDifficultyIndex(window: MinesweeperWindow): void {
  try {
    setStringSetting(DIFFICULTY_KEY, DIFFICULTIES[window.difficultyIndex]!.name);
  } catch (error) {
    console.warn(`minesweeper difficulty save failed: ${error}`);
  }
}

/**
 * Fire a buzzer effect. Non-blocking: the firmware's sequencer plays the
 * steps on its own timer; the platform bridge routes it from the worker.
 */
function playSfx(window: MinesweeperWindow, steps: Step[]): void {
  if (!window.soundOn || steps.length === 0) return;
  try {
    playWorkerBuzzerSequence(buildSoundSequencePayload(steps));
  } catch (error) {
    console.warn(`minesweeper sfx failed: ${error}`);
  }
}

/** The window's context menu (game actions). Tap-then-hold reaches it in any phase; playing keeps long-press for flagging. */
function windowMenuItems(window: MinesweeperWindow): MenuItem[] {
  const nextDifficulty = DIFFICULTIES[(window.difficultyIndex + 1) % DIFFICULTIES.length]!;
  return [
    {
      label: "New game",
      onSelect: (ctx) => {
        ctx.stack.pop();
        resetGame(window);
        playSfx(window, SFX_RESUME);
      },
    },
    {
      label: `Difficulty: ${DIFFICULTIES[window.difficultyIndex]!.name} → ${nextDifficulty.name}`,
      onSelect: (ctx) => {
        ctx.stack.pop();
        window.difficultyIndex = (window.difficultyIndex + 1) % DIFFICULTIES.length;
        saveDifficultyIndex(window);
        resetGame(window);
        playSfx(window, SFX_RESUME);
      },
    },
    {
      label: window.soundOn ? "Sound: on" : "Sound: off",
      onSelect: (ctx) => {
        ctx.stack.pop();
        window.soundOn = !window.soundOn;
        saveSoundEnabled("minesweeper", window.soundOn);
        if (window.soundOn) playSfx(window, SFX_RESUME);
      },
    },
  ];
}

function windowMenu(window: MinesweeperWindow): WindowMenu {
  if (!window.menu) {
    window.menu = new WindowMenu({
      windowId: window.windowId,
      post,
      title: () => window.title,
      items: () => windowMenuItems(window),
      claimsLongPress: () => window.phase === "playing",
      size: window.viewport,
      paintBase: () => paintContent(window),
      isFocused: () => window.focused,
    });
  }
  return window.menu;
}

function handleInput(window: MinesweeperWindow, event: InputEvent, frameId: number): void {
  // An open window menu owns all input (it closes itself via pop); menus are
  // list UIs, so watch swipes take their standard fallback meanings there.
  if (window.menu?.isOpen()) {
    void window.menu
      .handleInput(directionalFallback(event))
      .catch((error) => console.error(`minesweeper menu input failed: ${error}`))
      .then(() => renderAndSubmit(window, frameId));
    return;
  }

  if (window.phase === "playing") {
    handlePlayingInput(window, event, frameId);
  } else {
    handleIdleInput(window, event, frameId);
  }
}

function handlePlayingInput(window: MinesweeperWindow, event: InputEvent, frameId: number): void {
  // The watch's swipes move the cell cursor in four directions; its scheme
  // has no row-select layer (as in the launcher), so any watch input drops
  // to cell selection first and its double-click pauses directly.
  const watch = isWatchInput(event);
  if (watch) window.selectMode = "column";
  const rowMode = window.selectMode === "row";
  switch (event.type) {
    case "swipe-up":
      window.cursorY = clamp(window.cursorY - 1, 0, ROWS - 1);
      break;
    case "swipe-down":
      window.cursorY = clamp(window.cursorY + 1, 0, ROWS - 1);
      break;
    case "swipe-left":
      window.cursorX = clamp(window.cursorX - 1, 0, COLS - 1);
      break;
    case "swipe-right":
      window.cursorX = clamp(window.cursorX + 1, 0, COLS - 1);
      break;
    case "scroll-up":
      if (rowMode) {
        window.cursorY = clamp(window.cursorY - 1, 0, ROWS - 1);
      } else {
        window.cursorX = clamp(window.cursorX - 1, 0, COLS - 1);
      }
      break;
    case "scroll-down":
      if (rowMode) {
        window.cursorY = clamp(window.cursorY + 1, 0, ROWS - 1);
      } else {
        window.cursorX = clamp(window.cursorX + 1, 0, COLS - 1);
      }
      break;
    case "click":
      if (rowMode) {
        window.selectMode = "column";
      } else {
        revealAtCursor(window);
      }
      break;
    case "long-press":
      if (rowMode) {
        frameTimings.finishFrame(frameId, "discarded: minesweeper ignored input");
        return;
      }
      toggleFlag(window);
      break;
    case "short-then-long-press":
      // The menu's actions (new game, difficulty) all discard the board, and
      // the clock must not run under it, so pause first; the board is hidden
      // while paused, so the menu can't be used to study it off the clock.
      window.phase = "paused";
      syncClock(window);
      windowMenu(window).open();
      break;
    case "double-click":
      if (rowMode || watch) {
        window.phase = "paused";
        syncClock(window);
        playSfx(window, SFX_PAUSE);
      } else {
        window.selectMode = "row";
      }
      break;
    default:
      frameTimings.finishFrame(frameId, "discarded: minesweeper ignored input");
      return;
  }
  renderAndSubmit(window, frameId);
}

/** Input while paused, won, or lost. Swipes take their standard fallback meanings. */
function handleIdleInput(window: MinesweeperWindow, event: InputEvent, frameId: number): void {
  switch (directionalFallback(event).type) {
    case "click":
      if (window.phase === "paused") {
        window.phase = "playing";
      } else {
        resetGame(window);
      }
      syncClock(window);
      playSfx(window, SFX_RESUME);
      break;
    case "double-click":
      frameTimings.finishFrame(frameId, "discarded: minesweeper yielded focus");
      post({ type: "yield-focus", windowId: window.windowId });
      return;
    case "short-then-long-press":
      windowMenu(window).open();
      break;
    default:
      frameTimings.finishFrame(frameId, "discarded: minesweeper ignored input");
      return;
  }
  renderAndSubmit(window, frameId);
}

function resetGame(window: MinesweeperWindow): void {
  window.mines.fill(0);
  window.counts.fill(0);
  window.cellState.fill(CELL_HIDDEN);
  window.minesPlaced = false;
  window.flagCount = 0;
  window.revealedCount = 0;
  window.explodedIndex = -1;
  window.elapsedMs = 0;
  window.runningSinceMs = null;
  window.phase = "playing";
  window.selectMode = "row";
  syncClock(window);
}

function mineCount(window: MinesweeperWindow): number {
  return DIFFICULTIES[window.difficultyIndex]!.mines;
}

function forEachNeighbor(x: number, y: number, callback: (nx: number, ny: number) => void): void {
  for (let ny = Math.max(0, y - 1); ny <= Math.min(ROWS - 1, y + 1); ny++) {
    for (let nx = Math.max(0, x - 1); nx <= Math.min(COLS - 1, x + 1); nx++) {
      if (nx !== x || ny !== y) callback(nx, ny);
    }
  }
}

/** Place mines everywhere except the 3×3 around the first reveal, then count. */
function placeMines(window: MinesweeperWindow, safeX: number, safeY: number): void {
  const candidates: number[] = [];
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      if (Math.abs(x - safeX) <= 1 && Math.abs(y - safeY) <= 1) continue;
      candidates.push(y * COLS + x);
    }
  }
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
  }
  for (const index of candidates.slice(0, mineCount(window))) {
    window.mines[index] = 1;
  }
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      let count = 0;
      forEachNeighbor(x, y, (nx, ny) => {
        if (window.mines[ny * COLS + nx]) count++;
      });
      window.counts[y * COLS + x] = count;
    }
  }
  window.minesPlaced = true;
  syncClock(window);
}

/** Reveal a cell, flood-filling zero-count regions. Returns true on a mine. */
function revealCell(window: MinesweeperWindow, x: number, y: number): boolean {
  const index = y * COLS + x;
  if (window.cellState[index] !== CELL_HIDDEN) return false;
  if (window.mines[index]) {
    window.explodedIndex = index;
    loseGame(window);
    return true;
  }
  const stack = [index];
  window.cellState[index] = CELL_REVEALED;
  window.revealedCount++;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (window.counts[current] !== 0) continue;
    forEachNeighbor(current % COLS, Math.floor(current / COLS), (nx, ny) => {
      const neighbor = ny * COLS + nx;
      if (window.cellState[neighbor] !== CELL_HIDDEN) return;
      window.cellState[neighbor] = CELL_REVEALED;
      window.revealedCount++;
      stack.push(neighbor);
    });
  }
  return false;
}

function revealAtCursor(window: MinesweeperWindow): void {
  const { cursorX, cursorY } = window;
  const index = cursorY * COLS + cursorX;
  if (window.cellState[index] === CELL_FLAGGED) return;

  if (window.cellState[index] === CELL_REVEALED) {
    chordAtCursor(window);
    return;
  }
  if (!window.minesPlaced) placeMines(window, cursorX, cursorY);
  if (!revealCell(window, cursorX, cursorY)) {
    playSfx(window, SFX_REVEAL);
    checkWin(window);
  }
}

/**
 * Chord: clicking a revealed number whose flag count is satisfied reveals its
 * remaining hidden neighbors (classic both-buttons shortcut). Wrong flags
 * still explode.
 */
function chordAtCursor(window: MinesweeperWindow): void {
  const { cursorX, cursorY } = window;
  const count = window.counts[cursorY * COLS + cursorX]!;
  if (count === 0) return;
  let flags = 0;
  forEachNeighbor(cursorX, cursorY, (nx, ny) => {
    if (window.cellState[ny * COLS + nx] === CELL_FLAGGED) flags++;
  });
  if (flags !== count) return;
  let exploded = false;
  let revealedAny = false;
  forEachNeighbor(cursorX, cursorY, (nx, ny) => {
    if (exploded || window.cellState[ny * COLS + nx] !== CELL_HIDDEN) return;
    revealedAny = true;
    if (revealCell(window, nx, ny)) exploded = true;
  });
  if (!exploded && revealedAny) {
    playSfx(window, SFX_REVEAL);
    checkWin(window);
  }
}

function toggleFlag(window: MinesweeperWindow): void {
  const index = window.cursorY * COLS + window.cursorX;
  if (window.cellState[index] === CELL_REVEALED) return;
  if (window.cellState[index] === CELL_FLAGGED) {
    window.cellState[index] = CELL_HIDDEN;
    window.flagCount--;
    playSfx(window, SFX_UNFLAG);
  } else {
    window.cellState[index] = CELL_FLAGGED;
    window.flagCount++;
    playSfx(window, SFX_FLAG);
  }
}

function checkWin(window: MinesweeperWindow): void {
  if (window.revealedCount !== COLS * ROWS - mineCount(window)) return;
  window.phase = "won";
  // Flag the remaining mines for the player; the counter drops to zero.
  for (let index = 0; index < window.mines.length; index++) {
    if (window.mines[index] && window.cellState[index] === CELL_HIDDEN) {
      window.cellState[index] = CELL_FLAGGED;
    }
  }
  window.flagCount = mineCount(window);
  syncClock(window);
  playSfx(window, SFX_WIN);
}

function loseGame(window: MinesweeperWindow): void {
  window.phase = "lost";
  syncClock(window);
  playSfx(window, SFX_BOOM);
}

/**
 * Keep the clock and the once-a-second repaint interval running exactly when
 * play time is accruing: game live (mines placed), foreground, screen on.
 */
function syncClock(window: MinesweeperWindow): void {
  const shouldRun =
    window.phase === "playing" && window.minesPlaced && window.foreground && screenOn;
  const now = Date.now();
  if (shouldRun && window.runningSinceMs === null) {
    window.runningSinceMs = now;
  } else if (!shouldRun && window.runningSinceMs !== null) {
    window.elapsedMs += now - window.runningSinceMs;
    window.runningSinceMs = null;
  }
  if (shouldRun && window.tickTimer === null) {
    window.tickTimer = setInterval(() => renderAndSubmit(window, 0), 1000);
  } else if (!shouldRun && window.tickTimer !== null) {
    clearInterval(window.tickTimer);
    window.tickTimer = null;
  }
}

function elapsedMs(window: MinesweeperWindow): number {
  const runningMs = window.runningSinceMs === null ? 0 : Date.now() - window.runningSinceMs;
  return window.elapsedMs + runningMs;
}

function paint(window: MinesweeperWindow): Plane[] {
  return windowMenu(window).paint();
}

/** Top-left corner of the board's cells, in viewport coordinates, and their pitch. */
type BoardOrigin = { x: number; y: number; cell: number };

/**
 * Where the board goes: its frame, the outermost thing drawn toward the
 * window's top and left edges, sits at the padding suggested for them. Its
 * cells are as large as the window's height allows, up to their full size
 * (board-layout.ts), and the panel hangs off its right side, so the whole
 * layout moves with it and nothing is placed from the right edge.
 */
function boardOrigin(window: MinesweeperWindow): BoardOrigin {
  const { padding } = window.viewport;
  return {
    x: padding.left + BOARD_FRAME,
    y: padding.top + BOARD_FRAME,
    cell: cellSize(window.viewportHeight - padding.top - padding.bottom),
  };
}

function paintContent(window: MinesweeperWindow): GrayImage {
  const image = new GrayImage(window.viewportWidth, window.viewportHeight, 0);
  const board = boardOrigin(window);
  const boardWidth = COLS * board.cell;
  const boardHeight = ROWS * board.cell;
  image.drawRect(
    board.x - BOARD_FRAME,
    board.y - BOARD_FRAME,
    boardWidth + 2 * BOARD_FRAME,
    boardHeight + 2 * BOARD_FRAME,
    120,
  );
  if (window.phase === "paused") {
    // Hide the board so pausing can't be used to study it off the clock.
    const middle = board.y + Math.round(boardHeight / 2);
    drawCenteredIn(image, mediumFont, board.x, boardWidth, middle - 37, "PAUSED", 230);
    drawCenteredIn(image, smallFont, board.x, boardWidth, middle + 3, `${GESTURE_CLICK} resume`, 150);
    drawCenteredIn(image, smallFont, board.x, boardWidth, middle + 23, `${GESTURE_DOUBLE_CLICK} leave`, 150);
  } else {
    paintBoard(image, window, board);
  }
  paintPanel(image, window, board);
  return image;
}

function paintBoard(image: GrayImage, window: MinesweeperWindow, board: BoardOrigin): void {
  const { cell } = board;
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      paintCell(image, window, board, x, y);
    }
  }
  // Cursor: a double bright outline so it stays visible over any cell. In
  // row-select it spans the whole selected row; in column-select it marks the
  // cell (games over show neither).
  if (window.phase !== "playing") return;
  const cx = board.x + window.cursorX * cell;
  const cy = board.y + window.cursorY * cell;
  if (window.selectMode === "row") {
    image.drawRect(board.x - 1, cy - 1, COLS * cell + 1, cell + 1, 255);
    image.drawRect(board.x, cy, COLS * cell - 1, cell - 1, 255);
  } else {
    image.drawRect(cx - 1, cy - 1, cell + 1, cell + 1, 255);
    image.drawRect(cx, cy, cell - 1, cell - 1, 255);
  }
}

function paintCell(image: GrayImage, window: MinesweeperWindow, board: BoardOrigin, x: number, y: number): void {
  const { cell } = board;
  const face = cell - 1;
  const index = y * COLS + x;
  const cx = board.x + x * cell;
  const cy = board.y + y * cell;
  const state = window.cellState[index]!;
  const isMine = window.mines[index] === 1;
  const gameOver = window.phase === "lost";

  if (state === CELL_REVEALED || (gameOver && isMine)) {
    if (isMine) {
      // The fatal mine gets an inverted cell so it stands out.
      if (index === window.explodedIndex) image.fillRect(cx, cy, face, face, 200);
      drawMine(image, cx, cy, cell, index === window.explodedIndex ? 1 : 220);
      return;
    }
    image.drawRect(cx, cy, face, face, 22);
    const count = window.counts[index]!;
    if (count > 0) {
      const digit = String(count);
      const font = COUNT_FONTS.find((candidate) => candidate.lineHeight <= face) ?? COUNT_FONTS[COUNT_FONTS.length - 1]!;
      const dx = cx + Math.round((face - font.measureText(digit)) / 2);
      // A full-size cell's digit sits a row down; smaller ones are centred the same way.
      image.drawText(font, dx, cy + Math.max(0, Math.ceil((face - font.lineHeight) / 2)), digit, COUNT_SHADES[count]!);
    }
    return;
  }

  // Hidden (or flagged) cell face.
  image.fillRect(cx, cy, face, face, 55);
  if (state === CELL_FLAGGED) {
    drawFlag(image, cx, cy, cell, 245);
    // A flag that turned out wrong gets crossed out at game over.
    if (gameOver && !isMine) {
      const near = scaled(3, cell);
      const far = cell - scaled(5, cell);
      image.drawLine(cx + near, cy + near, cx + far, cy + far, 255);
      image.drawLine(cx + far, cy + near, cx + near, cy + far, 255);
    }
  }
}

/** A flag on its pole and base, drawn for a full-size cell and scaled to this one. */
function drawFlag(image: GrayImage, cx: number, cy: number, cell: number, shade: number): void {
  const at = (length: number): number => scaled(length, cell);
  const poleX = cx + at(10);
  const top = cy + at(5);
  const base = cy + at(20);
  image.drawLine(poleX, top, poleX, base, shade);
  image.fillRect(poleX + 1, top, Math.max(2, at(7)), Math.max(2, at(4)), shade);
  image.fillRect(poleX + 1, top + Math.max(2, at(4)), Math.max(1, at(4)), Math.max(1, at(3)), shade);
  image.drawLine(poleX - at(3), base, poleX + at(3), base, shade);
}

function drawMine(image: GrayImage, cx: number, cy: number, cell: number, shade: number): void {
  const centerX = cx + Math.floor((cell - 1) / 2);
  const centerY = cy + Math.floor((cell - 1) / 2);
  const radius = scaled(6, cell);
  const spike = scaled(9, cell);
  const diagonal = scaled(7, cell);
  // A rounded blob plus four spikes reads as a mine at this size.
  image.fillRoundedRect(centerX - radius, centerY - radius, 2 * radius + 1, 2 * radius + 1, shade, radius);
  image.drawLine(centerX - spike, centerY, centerX + spike, centerY, shade);
  image.drawLine(centerX, centerY - spike, centerX, centerY + spike, shade);
  image.drawLine(centerX - diagonal, centerY - diagonal, centerX + diagonal, centerY + diagonal, shade);
  image.drawLine(centerX - diagonal, centerY + diagonal, centerX + diagonal, centerY - diagonal, shade);
}

/** The stats and gesture hints beside the board: stats down from its top, the hints (or the result) up from its bottom. */
function paintPanel(image: GrayImage, window: MinesweeperWindow, board: BoardOrigin): void {
  const x = board.x + COLS * board.cell + PANEL_GAP;
  const over = window.phase === "won" || window.phase === "lost";
  const layout = panelLayout(board.cell, smallFont.lineHeight, mediumFont.lineHeight, over);
  const valueFont = layout.largeValues ? largeFont : mediumFont;
  drawStat(image, valueFont, x + layout.mines.x, board.y + layout.mines.y, "Mines", String(mineCount(window) - window.flagCount));
  drawStat(image, valueFont, x + layout.time.x, board.y + layout.time.y, "Time", formatElapsed(elapsedMs(window)));
  if (layout.difficultyY !== null) {
    image.drawText(smallFont, x, board.y + layout.difficultyY, DIFFICULTIES[window.difficultyIndex]!.name, 140);
  }

  const [hintA, hintB] = layout.hintYs.map((y) => board.y + y) as [number, number];
  if (over) {
    const [resultY, lineA, lineB] = layout.resultYs.map((y) => board.y + y) as [number, number, number];
    image.drawText(mediumFont, x, resultY, window.phase === "won" ? "CLEARED!" : "BOOM!", 250);
    image.drawText(smallFont, x, lineA, `${GESTURE_CLICK} new game`, 150);
    image.drawText(smallFont, x, lineB, `${GESTURE_LONG_PRESS} menu`, 150);
  } else if (window.selectMode === "row") {
    image.drawText(smallFont, x, hintA, `${GESTURE_SCROLL} row   ${GESTURE_CLICK} pick`, 115);
    image.drawText(smallFont, x, hintB, `${GESTURE_DOUBLE_CLICK} pause`, 115);
  } else {
    image.drawText(smallFont, x, hintA, `${GESTURE_SCROLL} cell   ${GESTURE_CLICK} dig`, 115);
    image.drawText(smallFont, x, hintB, `${GESTURE_LONG_PRESS} flag   ${GESTURE_DOUBLE_CLICK} rows`, 115);
  }
}

function drawStat(image: GrayImage, valueFont: typeof smallFont, x: number, y: number, label: string, value: string): void {
  image.drawText(smallFont, x, y, label, 140);
  image.drawText(valueFont, x, y + STAT_VALUE_OFFSET, value, 235);
}

function formatElapsed(totalMs: number): string {
  const totalSeconds = Math.floor(totalMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function drawCenteredIn(
  image: GrayImage,
  font: typeof smallFont,
  x: number,
  width: number,
  y: number,
  text: string,
  value: number,
): void {
  image.drawText(font, Math.round(x + (width - font.measureText(text)) / 2), y, text, value);
}

function renderAndSubmit(window: MinesweeperWindow, inputFrameId: number): void {
  const frameId = inputFrameId > 0 ? inputFrameId : frameTimings.startFrame(`render:${window.windowId}`);
  try {
    const paintStartedAtMs = Date.now();
    const planes = frameTimings.span(frameId, "paint", () =>
      frameTimings.runWithFrame(frameId, () => paint(window)),
    );
    const paintMs = Date.now() - paintStartedAtMs;
    const fingerprint = planesFingerprint(planes);
    if (fingerprint === window.lastSubmittedFingerprint) {
      frameTimings.finishFrame(frameId, "discarded: minesweeper content unchanged");
      return;
    }
    const communicator = getActiveDisplay();
    if (!communicator) {
      frameTimings.finishFrame(frameId, "discarded: no active display");
      return;
    }
    const { image, draws } = frameTimings.span(frameId, "flatten", () => flattenPlanesWithDraws(planes));
    const buffer = frameTimings.span(frameId, "to8bpp", () => image.to8bppBuffer());
    communicator.submitSurfaceFrame(
      buffer.buffer,
      window.surfaceId,
      0,
      0,
      image.width,
      image.height,
      fingerprint,
      paintMs,
      frameId,
      frameTimings.span(frameId, "prepareFrameDraws", () => prepareFrameDraws(draws)),
    );
    window.lastSubmittedFingerprint = fingerprint;
  } catch (error) {
    frameTimings.finishFrame(frameId, "discarded: minesweeper render failed");
    console.error(`minesweeper worker render failed: ${error}`);
  }
}
