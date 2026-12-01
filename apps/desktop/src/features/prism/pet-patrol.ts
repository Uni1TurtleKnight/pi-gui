/*
 * 像素宠物地面巡逻与防重叠仿真（纯逻辑，无 DOM 依赖）。
 * 坐标系以 .prism-pets（输入框右上角锚点）为原点，向右为正、向左为负：
 * - crystal 固定占 [-24, 0]；
 * - 行走宠物（clawd / cat）宽 48px，x 表示其右边缘相对锚点的位移（translate3d X）。
 */

export type WalkerId = "clawd" | "cat";
export type Facing = -1 | 1;

export const PET_WIDTH = 48;
export const MIN_GAP = 10;
export const MIN_SEPARATION = PET_WIDTH + MIN_GAP;
export const CRYSTAL_SAFE_MAX_X = -44;
export const MIN_CORRIDOR_WIDTH = 180;
export const MAX_CORRIDOR_WIDTH = 360;

const LEAP_PEAK_Y = 28;
const LEAP_DURATION_MS = 420;
const BUMP_PAUSE_MS = 240;
const ENCOUNTER_COOLDOWN_MS = 450;
const MAX_STEP_DT_MS = 100;
const RETURN_SPEED_MULTIPLIER = 1.45;

export interface LeapState {
  readonly startX: number;
  readonly endX: number;
  readonly peakY: number;
  readonly durationMs: number;
  elapsedMs: number;
}

export interface WalkerState {
  readonly id: WalkerId;
  readonly homeX: number;
  readonly speed: number;
  x: number;
  y: number;
  dir: Facing;
  pauseMs: number;
  leap: LeapState | null;
}

export interface PatrolState {
  walkers: [WalkerState, WalkerState];
  encounterCount: number;
  cooldownMs: number;
}

export interface PatrolStepOptions {
  readonly busy: boolean;
  readonly stageWidth: number;
}

export interface PatrolBounds {
  readonly minX: number;
  readonly maxX: number;
}

export function patrolBounds(stageWidth: number): PatrolBounds {
  const available = Number.isFinite(stageWidth) ? stageWidth - 96 : 320;
  const corridor = clamp(available, MIN_CORRIDOR_WIDTH, MAX_CORRIDOR_WIDTH);
  return {
    minX: CRYSTAL_SAFE_MAX_X - corridor,
    maxX: CRYSTAL_SAFE_MAX_X,
  };
}

export function createPatrolState(): PatrolState {
  return {
    walkers: [
      { id: "clawd", homeX: -128, speed: 56, x: -128, y: 0, dir: -1, pauseMs: 0, leap: null },
      { id: "cat", homeX: -64, speed: 42, x: -64, y: 0, dir: -1, pauseMs: 0, leap: null },
    ],
    encounterCount: 0,
    cooldownMs: 0,
  };
}

export function isPatrolSettled(state: PatrolState): boolean {
  return state.walkers.every(
    (walker) => walker.leap === null && walker.y === 0 && Math.abs(walker.x - walker.homeX) <= 0.5,
  );
}

/** 强制两只地面宠物保持至少 MIN_SEPARATION 的中心距，并落在走廊边界内。 */
export function enforceGroundSeparation(
  first: WalkerState,
  second: WalkerState,
  minX: number,
  maxX: number,
): void {
  if (first.leap || second.leap) return;
  const [left, right] = first.x <= second.x ? [first, second] : [second, first];
  left.x = clamp(left.x, minX, maxX);
  right.x = clamp(right.x, minX, maxX);

  const dist = right.x - left.x;
  if (dist >= MIN_SEPARATION) return;

  const overlap = MIN_SEPARATION - dist;
  const leftRoom = Math.max(0, left.x - minX);
  const rightRoom = Math.max(0, maxX - right.x);
  const totalRoom = leftRoom + rightRoom;
  const rightShare = totalRoom > 0 ? rightRoom / totalRoom : 0.5;

  left.x = clamp(left.x - overlap * (1 - rightShare), minX, maxX);
  right.x = clamp(right.x + overlap * rightShare, minX, maxX);

  // 靠墙二次兜底，避免一侧顶墙时留有残余重叠。
  if (right.x - left.x < MIN_SEPARATION) {
    right.x = Math.min(maxX, left.x + MIN_SEPARATION);
  }
  if (right.x - left.x < MIN_SEPARATION) {
    left.x = Math.max(minX, right.x - MIN_SEPARATION);
  }
}

export function stepPatrol(
  state: PatrolState,
  rawDtMs: number,
  options: PatrolStepOptions,
): PatrolState {
  const dtMs = clamp(rawDtMs, 0, MAX_STEP_DT_MS);
  if (dtMs <= 0) return state;

  const { minX, maxX } = patrolBounds(options.stageWidth);
  state.cooldownMs = Math.max(0, state.cooldownMs - dtMs);

  const [a, b] = state.walkers;

  // 先推进已起跳的抛物线撑跳，保证离地期间不被半途卡住。
  advanceLeap(a, dtMs, minX, maxX);
  advanceLeap(b, dtMs, minX, maxX);

  if (options.busy) {
    advanceBusyWalker(a, dtMs, minX, maxX);
    advanceBusyWalker(b, dtMs, minX, maxX);
    resolveBusyEncounter(state, a, b, minX, maxX);
  } else {
    advanceReturnWalker(a, dtMs, minX, maxX);
    advanceReturnWalker(b, dtMs, minX, maxX);
    resolveReturnCrossing(state, a, b, minX, maxX);
  }

  enforceGroundSeparation(a, b, minX, maxX);
  return state;
}

function advanceLeap(walker: WalkerState, dtMs: number, minX: number, maxX: number): void {
  const leap = walker.leap;
  if (!leap) return;

  leap.elapsedMs = Math.min(leap.durationMs, leap.elapsedMs + dtMs);
  const progress = leap.elapsedMs / leap.durationMs;
  walker.x = clamp(leap.startX + (leap.endX - leap.startX) * progress, minX, maxX);
  walker.y = -Math.round(leap.peakY * Math.sin(Math.PI * progress));

  if (progress >= 1) {
    walker.leap = null;
    walker.y = 0;
    walker.x = clamp(leap.endX, minX, maxX);
  }
}

function advanceBusyWalker(walker: WalkerState, dtMs: number, minX: number, maxX: number): void {
  if (walker.leap) return;
  if (walker.pauseMs > 0) {
    walker.pauseMs = Math.max(0, walker.pauseMs - dtMs);
    return;
  }

  const nextX = walker.x + walker.dir * walker.speed * (dtMs / 1000);
  if (nextX <= minX) {
    walker.x = minX;
    walker.dir = 1;
  } else if (nextX >= maxX) {
    walker.x = maxX;
    walker.dir = -1;
  } else {
    walker.x = nextX;
  }
}

function resolveBusyEncounter(
  state: PatrolState,
  a: WalkerState,
  b: WalkerState,
  minX: number,
  maxX: number,
): void {
  if (a.leap || b.leap) return;
  const [left, right] = a.x <= b.x ? [a, b] : [b, a];
  const dist = right.x - left.x;
  if (dist >= MIN_SEPARATION) return;

  const approaching = left.dir > 0 || right.dir < 0;
  if (!approaching || state.cooldownMs > 0) return;

  state.encounterCount += 1;
  state.cooldownMs = ENCOUNTER_COOLDOWN_MS;

  // 偶次相遇优先尝试抛物线撑跳越过，落点空间不足时退回碰面折返。
  if (state.encounterCount % 2 === 0 && tryStartLeapfrog(left, right, minX, maxX)) {
    return;
  }

  enforceGroundSeparation(left, right, minX, maxX);
  left.dir = -1;
  right.dir = 1;
  left.pauseMs = BUMP_PAUSE_MS;
  right.pauseMs = BUMP_PAUSE_MS;
}

function tryStartLeapfrog(
  left: WalkerState,
  right: WalkerState,
  minX: number,
  maxX: number,
): boolean {
  const leapSec = LEAP_DURATION_MS / 1000;
  // 同向追及撑跳时预估对方在腾空期间的位移，避免落地时撞上对方背影。
  const rightExpectedX =
    right.x + (right.pauseMs <= 0 && right.dir > 0 ? right.speed * leapSec : 0);
  const leftExpectedX = left.x - (left.pauseMs <= 0 && left.dir < 0 ? left.speed * leapSec : 0);

  const landRight = rightExpectedX + MIN_SEPARATION + 6;
  const landLeft = leftExpectedX - MIN_SEPARATION - 6;
  const leftCanJumpRight = left.dir > 0 && landRight <= maxX;
  const rightCanJumpLeft = right.dir < 0 && landLeft >= minX;

  if (leftCanJumpRight && (!rightCanJumpLeft || left.speed >= right.speed)) {
    startLeap(left, landRight, 1);
    return true;
  }
  if (rightCanJumpLeft) {
    startLeap(right, landLeft, -1);
    return true;
  }
  return false;
}

function advanceReturnWalker(walker: WalkerState, dtMs: number, minX: number, maxX: number): void {
  if (walker.leap) return;
  walker.pauseMs = 0;

  const targetX = clamp(walker.homeX, minX, maxX);
  const delta = targetX - walker.x;
  if (Math.abs(delta) <= 0.5) {
    walker.x = targetX;
    walker.dir = -1;
    return;
  }

  const step = walker.speed * RETURN_SPEED_MULTIPLIER * (dtMs / 1000);
  walker.dir = delta > 0 ? 1 : -1;
  if (Math.abs(delta) <= step) {
    walker.x = targetX;
    walker.dir = -1;
  } else {
    walker.x += walker.dir * step;
  }
}

/** 返程时如果两只宠物左右顺序曾因撑跳互换，靠近时自动跳回各自归位侧。 */
function resolveReturnCrossing(
  state: PatrolState,
  a: WalkerState,
  b: WalkerState,
  minX: number,
  maxX: number,
): void {
  if (a.leap || b.leap) return;
  const [left, right] = a.x <= b.x ? [a, b] : [b, a];
  if (left.homeX <= right.homeX) return;
  if (right.x - left.x > MIN_SEPARATION + 4) return;

  const landRight = right.x + MIN_SEPARATION;
  if (landRight <= maxX) {
    startLeap(left, landRight, 1);
    state.cooldownMs = ENCOUNTER_COOLDOWN_MS;
    return;
  }

  const landLeft = left.x - MIN_SEPARATION;
  if (landLeft >= minX) {
    startLeap(right, landLeft, -1);
    state.cooldownMs = ENCOUNTER_COOLDOWN_MS;
  }
}

function startLeap(walker: WalkerState, endX: number, dir: Facing): void {
  walker.pauseMs = 0;
  walker.dir = dir;
  walker.leap = {
    startX: walker.x,
    endX,
    peakY: LEAP_PEAK_Y,
    durationMs: LEAP_DURATION_MS,
    elapsedMs: 0,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
