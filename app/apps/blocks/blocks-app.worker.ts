/**
 * Blocks app worker: a falling-blocks game. One singleton window holds the
 * whole game; a gravity interval drives piece descent while the window is
 * foreground, the screen is on, and the window holds input focus (losing any
 * of them auto-pauses: backgrounding, screen-off, the system menu or a
 * notification modal opening over the game, focus going to the sidebar).
 *
 * Controls (in play): scroll moves the piece, click rotates, long-press hard
 * drops, double-click pauses. Watch swipes are spatial: left/right move,
 * up rotates, down hard-drops. Paused: click resumes, double-click yields
 * focus, tap-then-hold opens the window menu.
 */
import "@nativescript/core/globals";
import { finishWorkerShutdown } from "../../ui/shell/worker-lifecycle";
import { GrayImage } from "../../graphics/image";
import { flattenPlanesWithDraws, planesFingerprint, type Plane } from "../../graphics/plane";
import { prepareFrameDraws } from "../../graphics/glyph-wire";
import { getFont } from "../../graphics/bdffont";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import * as frameTimings from "../../native/frame-timings";
import { playWorkerBuzzerSequence } from "../../native/worker-buzzer";
import { getActiveDisplay } from "../../native/active-display";
import { buildSoundSequencePayload, type Step } from "../../ui/sound-effects";
import { loadSoundEnabled, saveSoundEnabled } from "../../ui/sound-setting";
import { type MenuItem } from "../../ui/menu";
import { WindowMenu } from "../../ui/window-menu";
import { boardLayout, COLS, ROWS, STAT_VALUE_OFFSET, statValueFits, type BoardLayout } from "./board-layout";
import type { WorkerAppMessage, WorkerAppReply } from "../../ui/shell/worker-window";
import type { Viewport } from "../../ui/viewport";
import {
  directionalFallback,
  GESTURE_CLICK,
  GESTURE_DOUBLE_CLICK,
  GESTURE_LONG_PRESS,
  GESTURE_SCROLL,
  type InputEvent,
} from "../../ui/gestures";

declare const global: any;

const largeFont = getFont("terminus32");
const mediumFont = getFont("terminus24");
const smallFont = getDefaultSmallFont();

// The board's cell size and the rows the layout takes follow the window's
// height (board-layout.ts); its columns are fixed.
const BOARD_X = 60;
const PANEL_X = 230;
/** The preview box's padding round a four-cell piece, and its drop under the "Next" label. */
const PREVIEW_PADDING = 8;
const PREVIEW_TOP = 22;
/** The stats column, right of the preview box. */
const STAT_GAP = 40;
/** The full layout's two hint lines, up from the board's bottom. */
const HINT_OFFSETS = [50, 28];
/** A shrunken layout's hints: a line each, this far under the preview box. */
const COMPACT_HINT_GAP = 6;

/**
 * Gravity starts here and speeds up with score (see dropIntervalMs). Slow
 * by desktop standards: the glasses round trip is ~250 ms, so a piece must
 * hang around long enough to be steered through it.
 */
const BASE_DROP_MS = 1500;
const MIN_DROP_MS = 350;
/** Every this many points, gravity gets one SPEED_STEP_FACTOR step faster. */
const SPEED_STEP_SCORE = 500;
const SPEED_STEP_FACTOR = 0.92;
/** Points per cleared-line count (index = simultaneous lines), times level. */
const LINE_SCORES = [0, 100, 300, 500, 800];
const HARD_DROP_POINTS_PER_ROW = 2;
const LINES_PER_LEVEL = 10;

/**
 * The seven tetrominoes as cells in an N×N grid (spawn orientation), plus a
 * per-piece gray so they stay distinguishable after 4bpp quantization.
 */
const PIECE_DEFS: Array<{ size: number; cells: Array<[number, number]>; shade: number }> = [
  { size: 4, cells: [[0, 1], [1, 1], [2, 1], [3, 1]], shade: 250 }, // I
  { size: 2, cells: [[0, 0], [1, 0], [0, 1], [1, 1]], shade: 225 }, // O
  { size: 3, cells: [[1, 0], [0, 1], [1, 1], [2, 1]], shade: 200 }, // T
  { size: 3, cells: [[1, 0], [2, 0], [0, 1], [1, 1]], shade: 175 }, // S
  { size: 3, cells: [[0, 0], [1, 0], [1, 1], [2, 1]], shade: 150 }, // Z
  { size: 3, cells: [[0, 0], [0, 1], [1, 1], [2, 1]], shade: 125 }, // J
  { size: 3, cells: [[2, 0], [0, 1], [1, 1], [2, 1]], shade: 100 }, // L
];

/** All four rotations of each piece, precomputed by grid rotation. */
const PIECE_ROTATIONS: Array<Array<Array<[number, number]>>> = PIECE_DEFS.map((def) => {
  const rotations: Array<Array<[number, number]>> = [def.cells];
  for (let r = 1; r < 4; r++) {
    rotations.push(
      rotations[r - 1]!.map(([x, y]) => [def.size - 1 - y, x] as [number, number]),
    );
  }
  return rotations;
});

/** Horizontal wall-kick offsets tried in order when a rotation collides. */
const KICK_OFFSETS = [0, -1, 1, -2, 2];

/**
 * Buzzer effects, each a single sequencer message (movement and rotation stay
 * silent: they're too frequent for the BLE budget and would grate anyway).
 * Frequencies are equal-tempered note pitches; duty tuned soft for the piezo.
 */
const SFX_LOCK: Step[] = [{ freq: 330, duty: 40, ms: 20 }];
const SFX_HARD_DROP: Step[] = [
  { freq: 1200, duty: 40, ms: 12 },
  { freq: 700, duty: 45, ms: 14 },
  { freq: 300, duty: 55, ms: 30 },
];
/** Rising arpeggio, one note per cleared line (index = line count). */
const SFX_LINE_CLEAR: Step[][] = [
  [],
  [{ freq: 1047, ms: 60 }, { freq: 1319, ms: 110 }],
  [{ freq: 1047, ms: 55 }, { freq: 1319, ms: 55 }, { freq: 1568, ms: 130 }],
  [{ freq: 1047, ms: 50 }, { freq: 1319, ms: 50 }, { freq: 1568, ms: 50 }, { freq: 2093, ms: 150 }],
  [
    { freq: 1568, ms: 45 },
    { freq: 2093, ms: 45 },
    { freq: 2637, ms: 45 },
    { freq: 3136, ms: 60 },
    { freq: 1, duty: 0, ms: 30 },
    { freq: 3136, ms: 140 },
  ],
];
const SFX_LEVEL_UP: Step[] = [
  { freq: 784, ms: 45 },
  { freq: 988, ms: 45 },
  { freq: 1175, ms: 45 },
  { freq: 1568, ms: 60 },
  { freq: 1, duty: 0, ms: 25 },
  { freq: 2093, ms: 160 },
];
const SFX_GAME_OVER: Step[] = [
  { freq: 494, duty: 45, ms: 150 },
  { freq: 466, duty: 45, ms: 150 },
  { freq: 440, duty: 45, ms: 150 },
  { freq: 415, duty: 45, ms: 150 },
  { freq: 392, duty: 45, ms: 380 },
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

type GamePhase = "playing" | "paused" | "game-over";

type BlocksWindow = {
  windowId: string;
  surfaceId: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
  /**
   * The viewport as the shell last sent it: besides the size above, what each
   * edge touches and the padding suggested there. The window menu's layers
   * lay out by it; the game's own layout is fixed art that keeps its place
   * and shrinks to a short window's height (board-layout.ts).
   */
  viewport: Viewport;
  foreground: boolean;
  /** Whether this window is the shell's input target (pushed with each message). */
  focused: boolean;
  /** Tap-then-hold window menu; created on first open. */
  menu: WindowMenu | null;
  phase: GamePhase;
  /** Locked cells; 0 = empty, otherwise the piece's shade byte. */
  board: Uint8Array;
  pieceIndex: number;
  pieceRotation: number;
  pieceX: number;
  pieceY: number;
  nextPieceIndex: number;
  /** 7-bag randomizer: refilled and shuffled when drained. */
  bag: number[];
  score: number;
  lines: number;
  tickTimer: ReturnType<typeof setInterval> | null;
  tickIntervalMs: number;
  soundOn: boolean;
  lastSubmittedFingerprint: string;
};

const windows = new Map<string, BlocksWindow>();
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
      const window: BlocksWindow = {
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
        board: new Uint8Array(COLS * ROWS),
        pieceIndex: 0,
        pieceRotation: 0,
        pieceX: 0,
        pieceY: 0,
        nextPieceIndex: 0,
        bag: [],
        score: 0,
        lines: 0,
        tickTimer: null,
        tickIntervalMs: BASE_DROP_MS,
        soundOn: loadSoundEnabled("blocks"),
        lastSubmittedFingerprint: "",
      };
      windows.set(message.windowId, window);
      resetGame(window);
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
        frameTimings.finishFrame(message.frameId, "discarded: unknown blocks window");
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
      // The player can't see the board while backgrounded, so don't let
      // gravity keep running.
      if (!window.foreground && window.phase === "playing") window.phase = "paused";
      updateTickTimer(window);
      if (window.foreground) renderAndSubmit(window, 0);
      break;
    }
    case "input-focus": {
      const window = windows.get(message.windowId);
      if (!window) break;
      // Anything that takes input away from the game (the system menu, a
      // notification modal, the voice dialog, focus back to the sidebar)
      // pauses it: the player can't steer a piece they aren't in control of.
      if (!message.focused && window.phase === "playing") {
        window.phase = "paused";
        updateTickTimer(window);
        // Still on screen under a shell overlay, so show the pause.
        if (window.foreground) renderAndSubmit(window, 0);
      }
      break;
    }
    case "screen":
      screenOn = message.on;
      for (const window of windows.values()) {
        if (!screenOn && window.phase === "playing") window.phase = "paused";
        updateTickTimer(window);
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
 * "foreground" message itself, which can be lost when it is posted while a
 * freshly spawned worker is still evaluating its bundle (seen on the very
 * first launch: gravity never started because foreground stayed false).
 */
function inferForeground(window: BlocksWindow, focused: boolean): void {
  if (!focused || window.foreground) return;
  window.foreground = true;
  updateTickTimer(window);
}

/**
 * Fire a buzzer effect. Non-blocking: the firmware's sequencer plays the
 * steps on its own timer; the platform bridge routes it from the worker.
 * Effects never exceed one message, so no phrase pacing is needed.
 */
function playSfx(window: BlocksWindow, steps: Step[]): void {
  if (!window.soundOn || steps.length === 0) return;
  try {
    playWorkerBuzzerSequence(buildSoundSequencePayload(steps));
  } catch (error) {
    console.warn(`blocks sfx failed: ${error}`);
  }
}

/** The window's context menu (sound toggle), offered while paused or over; playing keeps long-press for hard drop. */
function windowMenuItems(window: BlocksWindow): MenuItem[] {
  return [
    {
      label: window.soundOn ? "Sound: on" : "Sound: off",
      onSelect: (ctx) => {
        ctx.stack.pop();
        window.soundOn = !window.soundOn;
        saveSoundEnabled("blocks", window.soundOn);
        if (window.soundOn) playSfx(window, SFX_RESUME);
      },
    },
  ];
}

function windowMenu(window: BlocksWindow): WindowMenu {
  if (!window.menu) {
    window.menu = new WindowMenu({
      windowId: window.windowId,
      post,
      title: () => window.title,
      items: () => (window.phase === "playing" ? [] : windowMenuItems(window)),
      claimsLongPress: () => window.phase === "playing",
      size: window.viewport,
      paintBase: () => paintContent(window),
      isFocused: () => window.focused,
    });
  }
  return window.menu;
}

function handleInput(window: BlocksWindow, event: InputEvent, frameId: number): void {
  // An open window menu owns all input (it closes itself via pop); menus are
  // list UIs, so watch swipes take their standard fallback meanings there.
  if (window.menu?.isOpen()) {
    void window.menu
      .handleInput(directionalFallback(event))
      .catch((error) => console.error(`blocks menu input failed: ${error}`))
      .then(() => renderAndSubmit(window, frameId));
    return;
  }

  if (window.phase === "playing") {
    handlePlayingInput(window, event, frameId);
  } else {
    handleIdleInput(window, event, frameId);
  }
}

function handlePlayingInput(window: BlocksWindow, event: InputEvent, frameId: number): void {
  switch (event.type) {
    case "scroll-up":
    case "swipe-left":
      tryMove(window, -1, 0);
      break;
    case "scroll-down":
    case "swipe-right":
      tryMove(window, 1, 0);
      break;
    // Watch swipes are spatial: left/right move the piece, up rotates it,
    // down hard-drops (like long-press).
    case "swipe-up":
      tryRotate(window);
      break;
    case "swipe-down":
      hardDrop(window);
      break;
    case "click":
      tryRotate(window);
      break;
    case "long-press":
      hardDrop(window);
      break;
    case "short-then-long-press":
      // No context menu mid-game, so this opens the system menu instead.
      windowMenu(window).open();
      break;
    case "double-click":
      window.phase = "paused";
      updateTickTimer(window);
      playSfx(window, SFX_PAUSE);
      break;
    default:
      frameTimings.finishFrame(frameId, "discarded: blocks ignored input");
      return;
  }
  renderAndSubmit(window, frameId);
}

/** Input while paused or game over. Swipes take their standard fallback meanings. */
function handleIdleInput(window: BlocksWindow, event: InputEvent, frameId: number): void {
  switch (directionalFallback(event).type) {
    case "click":
      if (window.phase === "game-over") resetGame(window);
      window.phase = "playing";
      updateTickTimer(window);
      playSfx(window, SFX_RESUME);
      break;
    case "double-click":
      frameTimings.finishFrame(frameId, "discarded: blocks yielded focus");
      post({ type: "yield-focus", windowId: window.windowId });
      return;
    case "short-then-long-press":
      windowMenu(window).open();
      break;
    default:
      frameTimings.finishFrame(frameId, "discarded: blocks ignored input");
      return;
  }
  renderAndSubmit(window, frameId);
}

function resetGame(window: BlocksWindow): void {
  window.board.fill(0);
  window.score = 0;
  window.lines = 0;
  window.phase = "playing";
  window.bag = [];
  window.nextPieceIndex = drawFromBag(window);
  spawnPiece(window);
  updateTickTimer(window);
}

function drawFromBag(window: BlocksWindow): number {
  if (window.bag.length === 0) {
    window.bag = PIECE_DEFS.map((_, index) => index);
    for (let i = window.bag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [window.bag[i], window.bag[j]] = [window.bag[j]!, window.bag[i]!];
    }
  }
  return window.bag.pop()!;
}

/** Spawn the queued piece at the top; a blocked spawn ends the game. */
function spawnPiece(window: BlocksWindow): void {
  window.pieceIndex = window.nextPieceIndex;
  window.nextPieceIndex = drawFromBag(window);
  window.pieceRotation = 0;
  const size = PIECE_DEFS[window.pieceIndex]!.size;
  window.pieceX = Math.floor((COLS - size) / 2);
  // Start with the piece's topmost cell in row 0.
  window.pieceY = -Math.min(...pieceCells(window).map(([, y]) => y));
  if (collides(window, window.pieceX, window.pieceY, window.pieceRotation)) {
    window.phase = "game-over";
    updateTickTimer(window);
  }
}

function pieceCells(window: BlocksWindow): Array<[number, number]> {
  return PIECE_ROTATIONS[window.pieceIndex]![window.pieceRotation]!;
}

function collides(window: BlocksWindow, atX: number, atY: number, rotation: number): boolean {
  for (const [cx, cy] of PIECE_ROTATIONS[window.pieceIndex]![rotation]!) {
    const x = atX + cx;
    const y = atY + cy;
    if (x < 0 || x >= COLS || y >= ROWS) return true;
    if (y >= 0 && window.board[y * COLS + x] !== 0) return true;
  }
  return false;
}

function tryMove(window: BlocksWindow, dx: number, dy: number): boolean {
  if (collides(window, window.pieceX + dx, window.pieceY + dy, window.pieceRotation)) return false;
  window.pieceX += dx;
  window.pieceY += dy;
  return true;
}

function tryRotate(window: BlocksWindow): void {
  const rotation = (window.pieceRotation + 1) % 4;
  for (const kick of KICK_OFFSETS) {
    if (!collides(window, window.pieceX + kick, window.pieceY, rotation)) {
      window.pieceX += kick;
      window.pieceRotation = rotation;
      return;
    }
  }
}

function hardDrop(window: BlocksWindow): void {
  let dropped = 0;
  while (tryMove(window, 0, 1)) dropped++;
  window.score += dropped * HARD_DROP_POINTS_PER_ROW;
  lockPiece(window, true);
}

/** One gravity step: descend, or lock and spawn the next piece. */
function tick(window: BlocksWindow): void {
  if (window.phase !== "playing") return;
  if (!tryMove(window, 0, 1)) lockPiece(window);
  renderAndSubmit(window, 0);
}

function lockPiece(window: BlocksWindow, fromHardDrop = false): void {
  const shade = PIECE_DEFS[window.pieceIndex]!.shade;
  let lockedAboveTop = false;
  for (const [cx, cy] of pieceCells(window)) {
    const x = window.pieceX + cx;
    const y = window.pieceY + cy;
    if (y < 0) {
      lockedAboveTop = true;
      continue;
    }
    window.board[y * COLS + x] = shade;
  }
  if (lockedAboveTop) {
    window.phase = "game-over";
    updateTickTimer(window);
    playSfx(window, SFX_GAME_OVER);
    return;
  }
  const levelBefore = level(window);
  const cleared = clearLines(window);
  spawnPiece(window);
  // Score changes may have crossed a speed step.
  updateTickTimer(window);
  // One sound per lock, most newsworthy event first.
  if (window.phase === "game-over") {
    playSfx(window, SFX_GAME_OVER);
  } else if (level(window) > levelBefore) {
    playSfx(window, SFX_LEVEL_UP);
  } else if (cleared > 0) {
    playSfx(window, SFX_LINE_CLEAR[cleared] ?? SFX_LINE_CLEAR[4]!);
  } else {
    playSfx(window, fromHardDrop ? SFX_HARD_DROP : SFX_LOCK);
  }
}

function clearLines(window: BlocksWindow): number {
  let cleared = 0;
  for (let y = ROWS - 1; y >= 0; y--) {
    let full = true;
    for (let x = 0; x < COLS; x++) {
      if (window.board[y * COLS + x] === 0) {
        full = false;
        break;
      }
    }
    if (!full) continue;
    // Shift everything above this row down one and re-check the same row.
    window.board.copyWithin(COLS, 0, y * COLS);
    window.board.fill(0, 0, COLS);
    cleared++;
    y++;
  }
  if (cleared > 0) {
    window.score += LINE_SCORES[cleared]! * level(window);
    window.lines += cleared;
  }
  return cleared;
}

function level(window: BlocksWindow): number {
  return 1 + Math.floor(window.lines / LINES_PER_LEVEL);
}

function dropIntervalMs(window: BlocksWindow): number {
  const steps = Math.floor(window.score / SPEED_STEP_SCORE);
  return Math.max(MIN_DROP_MS, Math.round(BASE_DROP_MS * Math.pow(SPEED_STEP_FACTOR, steps)));
}

/** Keep the gravity interval running exactly when the game is live and visible. */
function updateTickTimer(window: BlocksWindow): void {
  const intervalMs = dropIntervalMs(window);
  const shouldRun = window.phase === "playing" && window.foreground && screenOn;
  if (window.tickTimer !== null && (!shouldRun || intervalMs !== window.tickIntervalMs)) {
    clearInterval(window.tickTimer);
    window.tickTimer = null;
  }
  if (shouldRun && window.tickTimer === null) {
    window.tickIntervalMs = intervalMs;
    window.tickTimer = setInterval(() => tick(window), intervalMs);
  }
}

function paint(window: BlocksWindow): Plane[] {
  return windowMenu(window).paint();
}

function paintContent(window: BlocksWindow): GrayImage {
  const layout = boardLayout(window.viewportHeight);
  const { cell, boardY, boardHeight } = layout;
  const boardWidth = COLS * cell;
  const image = new GrayImage(window.viewportWidth, layout.height, 0);
  image.drawRect(BOARD_X - 2, boardY - 2, boardWidth + 4, boardHeight + 4, 120);
  if (window.phase === "paused") {
    // Hide the board so pausing can't be used to study the stack.
    const middle = boardY + boardHeight / 2;
    drawCenteredIn(image, headingFont("PAUSED", boardWidth), BOARD_X, boardWidth, middle - 30, "PAUSED", 230);
    drawCenteredIn(image, smallFont, BOARD_X, boardWidth, middle + 10, `${GESTURE_CLICK} resume`, 150);
    drawCenteredIn(image, smallFont, BOARD_X, boardWidth, middle + 30, `${GESTURE_DOUBLE_CLICK} leave`, 150);
  } else {
    paintBoard(image, window, layout);
    if (window.phase === "game-over") paintGameOver(image, layout);
  }
  paintPanel(image, window, layout);
  return centeredInViewport(window, image);
}

/** The font of a heading over the board: the medium one where the board is wide enough for it. */
function headingFont(text: string, width: number): typeof smallFont {
  return mediumFont.measureText(text) <= width ? mediumFont : smallFont;
}

/** Place the layout vertically centered in the window's viewport (a full-size one in a taller window). */
function centeredInViewport(window: BlocksWindow, layout: GrayImage): GrayImage {
  if (layout.height === window.viewportHeight) return layout;
  const image = new GrayImage(window.viewportWidth, window.viewportHeight, 0);
  layout.composeInto(image, 0, Math.max(0, Math.floor((window.viewportHeight - layout.height) / 2)));
  return image;
}

function paintBoard(image: GrayImage, window: BlocksWindow, layout: BoardLayout): void {
  const { cell, boardY } = layout;
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const shade = window.board[y * COLS + x]!;
      if (shade !== 0) drawCell(image, layout, x, y, shade);
    }
  }
  if (window.phase !== "playing") return;

  // Ghost outline at the piece's landing position.
  let ghostY = window.pieceY;
  while (!collides(window, window.pieceX, ghostY + 1, window.pieceRotation)) ghostY++;
  const shade = PIECE_DEFS[window.pieceIndex]!.shade;
  for (const [cx, cy] of pieceCells(window)) {
    const x = window.pieceX + cx;
    if (ghostY + cy >= 0 && ghostY > window.pieceY) {
      image.drawRect(BOARD_X + x * cell, boardY + (ghostY + cy) * cell, cell - 1, cell - 1, 70);
    }
    if (window.pieceY + cy >= 0) drawCell(image, layout, x, window.pieceY + cy, shade);
  }
}

function drawCell(image: GrayImage, layout: BoardLayout, x: number, y: number, shade: number): void {
  drawTile(image, BOARD_X + x * layout.cell, layout.boardY + y * layout.cell, layout.cell, shade);
}

/**
 * One beveled tile (a square a pixel short of the cell's pitch, leaving a
 * 1px gap): lit top and left edges, shadowed bottom and right, stepping in
 * over two rings to a raised face, as far as a shrunken tile has room for.
 * The face keeps the piece's shade, so pieces stay distinguishable by
 * brightness after 4bpp quantization.
 */
function drawTile(image: GrayImage, x: number, y: number, cell: number, shade: number): void {
  const size = cell - 1;
  const lit = (amount: number): number => Math.round(shade + (255 - shade) * amount);
  const dim = (factor: number): number => Math.round(shade * factor);
  image.fillRect(x, y, size, size, dim(0.8));
  drawBevelRing(image, x, y, size, lit(0.6), dim(0.4), shade);
  if (size > 4) drawBevelRing(image, x + 1, y + 1, size - 2, lit(0.3), dim(0.6), shade);
  if (size > 6) image.fillRect(x + 3, y + 3, size - 6, size - 6, shade);
}

/** A square's 1px edge: light along the top and left, dark along the bottom and right, mid at the two mixed corners. */
function drawBevelRing(
  image: GrayImage,
  x: number,
  y: number,
  size: number,
  light: number,
  dark: number,
  mid: number,
): void {
  image.fillRect(x, y, size, 1, light);
  image.fillRect(x, y, 1, size, light);
  image.fillRect(x, y + size - 1, size, 1, dark);
  image.fillRect(x + size - 1, y, 1, size, dark);
  image.setPixel(x + size - 1, y, mid);
  image.setPixel(x, y + size - 1, mid);
}

function paintGameOver(image: GrayImage, layout: BoardLayout): void {
  const boardWidth = COLS * layout.cell;
  const boxY = Math.round(layout.boardY + layout.boardHeight / 2) - 50;
  image.fillRect(BOARD_X, boxY, boardWidth, 100, 0);
  image.drawRect(BOARD_X + 4, boxY + 4, boardWidth - 8, 92, 150);
  drawCenteredIn(image, mediumFont, BOARD_X, boardWidth, boxY + 16, "GAME", 245);
  drawCenteredIn(image, mediumFont, BOARD_X, boardWidth, boxY + 40, "OVER", 245);
  drawCenteredIn(image, smallFont, BOARD_X, boardWidth, boxY + 70, `${GESTURE_CLICK} new game`, 150);
}

function paintPanel(image: GrayImage, window: BlocksWindow, layout: BoardLayout): void {
  const { cell, boardY, boardHeight } = layout;
  image.drawText(smallFont, PANEL_X, boardY, "Next", 140);
  const previewBoxSize = 4 * cell + 2 * PREVIEW_PADDING;
  const previewY = boardY + PREVIEW_TOP;
  image.drawRect(PANEL_X, previewY, previewBoxSize, previewBoxSize, 90);
  const def = PIECE_DEFS[window.nextPieceIndex]!;
  const cells = PIECE_ROTATIONS[window.nextPieceIndex]![0]!;
  const minX = Math.min(...cells.map(([x]) => x));
  const maxX = Math.max(...cells.map(([x]) => x));
  const minY = Math.min(...cells.map(([, y]) => y));
  const maxY = Math.max(...cells.map(([, y]) => y));
  const offsetX = PANEL_X + Math.round((previewBoxSize - (maxX - minX + 1) * cell) / 2);
  const offsetY = previewY + Math.round((previewBoxSize - (maxY - minY + 1) * cell) / 2);
  for (const [cx, cy] of cells) {
    drawTile(image, offsetX + (cx - minX) * cell, offsetY + (cy - minY) * cell, cell, def.shade);
  }

  const statX = PANEL_X + previewBoxSize + STAT_GAP;
  const valueFont = statValueFits(layout, largeFont.lineHeight) ? largeFont : mediumFont;
  const stats: [string, string][] = [["Score", String(window.score)], ["Lines", String(window.lines)], ["Level", String(level(window))]];
  stats.forEach(([label, value], index) => {
    const y = layout.statTop + index * layout.statStep;
    image.drawText(smallFont, statX, y, label, 140);
    image.drawText(valueFont, statX, y + STAT_VALUE_OFFSET, value, 235);
  });

  const boardBottom = boardY + boardHeight;
  if (layout.full) {
    image.drawText(smallFont, PANEL_X, boardBottom - HINT_OFFSETS[0]!, `${GESTURE_SCROLL} move   ${GESTURE_CLICK} rotate`, 115);
    image.drawText(smallFont, PANEL_X, boardBottom - HINT_OFFSETS[1]!, `${GESTURE_LONG_PRESS} drop   ${GESTURE_DOUBLE_CLICK} pause`, 115);
    return;
  }
  // No row is clear of the stats in a short window: the hints go a line
  // each in the column under the preview box, as many as fit there.
  const hints = [`${GESTURE_SCROLL} move`, `${GESTURE_CLICK} rotate`, `${GESTURE_LONG_PRESS} drop`, `${GESTURE_DOUBLE_CLICK} pause`];
  const step = smallFont.lineHeight + 2;
  let y = previewY + previewBoxSize + COMPACT_HINT_GAP;
  for (const hint of hints) {
    if (y + smallFont.lineHeight > boardBottom) break;
    image.drawText(smallFont, PANEL_X, y, hint, 115);
    y += step;
  }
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

function renderAndSubmit(window: BlocksWindow, inputFrameId: number): void {
  const frameId = inputFrameId > 0 ? inputFrameId : frameTimings.startFrame(`render:${window.windowId}`);
  try {
    const paintStartedAtMs = Date.now();
    const planes = frameTimings.span(frameId, "paint", () =>
      frameTimings.runWithFrame(frameId, () => paint(window)),
    );
    const paintMs = Date.now() - paintStartedAtMs;
    const fingerprint = planesFingerprint(planes);
    if (fingerprint === window.lastSubmittedFingerprint) {
      frameTimings.finishFrame(frameId, "discarded: blocks content unchanged");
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
    frameTimings.finishFrame(frameId, "discarded: blocks render failed");
    console.error(`blocks worker render failed: ${error}`);
  }
}
