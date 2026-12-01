import { expect, test } from "@playwright/test";
import {
  CRYSTAL_SAFE_MAX_X,
  MIN_SEPARATION,
  createPatrolState,
  isPatrolSettled,
  patrolBounds,
  stepPatrol,
} from "../../src/features/prism/pet-patrol";

test("busy patrol keeps grounded pets separated and clear of crystal across long runs", () => {
  for (const stageWidth of [260, 440, 900]) {
    const state = createPatrolState();
    const { minX, maxX } = patrolBounds(stageWidth);
    let sawTurnaround = false;
    let sawLeap = false;

    // 模拟 30 秒 60fps 巡逻。
    for (let tick = 0; tick < 1800; tick += 1) {
      stepPatrol(state, 16, { busy: true, stageWidth });
      const [clawd, cat] = state.walkers;

      expect(clawd.x).toBeGreaterThanOrEqual(minX - 0.01);
      expect(clawd.x).toBeLessThanOrEqual(maxX + 0.01);
      expect(cat.x).toBeGreaterThanOrEqual(minX - 0.01);
      expect(cat.x).toBeLessThanOrEqual(maxX + 0.01);
      expect(clawd.x).toBeLessThanOrEqual(CRYSTAL_SAFE_MAX_X + 0.01);
      expect(cat.x).toBeLessThanOrEqual(CRYSTAL_SAFE_MAX_X + 0.01);

      if (clawd.leap || cat.leap) {
        sawLeap = true;
      } else {
        expect(Math.abs(clawd.x - cat.x)).toBeGreaterThanOrEqual(MIN_SEPARATION - 0.01);
      }

      if (clawd.pauseMs > 0 && cat.pauseMs > 0) {
        sawTurnaround = true;
      }
    }

    expect(sawTurnaround).toBe(true);
    expect(sawLeap).toBe(true);
  }
});

test("first head-on encounter bumps and reverses, second encounter leapfrogs over partner", () => {
  const state = createPatrolState();
  const [clawd, cat] = state.walkers;

  // 第一次迎面接近：触发碰面停顿并反向。
  clawd.x = -200;
  clawd.dir = 1;
  cat.x = -140;
  cat.dir = -1;

  stepPatrol(state, 50, { busy: true, stageWidth: 500 });
  expect(state.encounterCount).toBe(1);
  expect(clawd.dir).toBe(-1);
  expect(cat.dir).toBe(1);
  expect(clawd.pauseMs).toBeGreaterThan(0);
  expect(cat.pauseMs).toBeGreaterThan(0);
  expect(Math.abs(cat.x - clawd.x)).toBeGreaterThanOrEqual(MIN_SEPARATION - 0.01);

  // 冷却结束后第二次迎面接近：触发抛物线撑跳越过对方头顶。
  state.cooldownMs = 0;
  clawd.pauseMs = 0;
  cat.pauseMs = 0;
  clawd.x = -200;
  clawd.dir = 1;
  cat.x = -140;
  cat.dir = -1;

  stepPatrol(state, 50, { busy: true, stageWidth: 500 });
  expect(state.encounterCount).toBe(2);
  expect(clawd.leap).not.toBeNull();

  // 腾空中 y 应小于 0（向上跳起）。
  stepPatrol(state, 100, { busy: true, stageWidth: 500 });
  expect(clawd.y).toBeLessThan(0);

  // 落地后回到地面且保持最小间距。
  for (let i = 0; i < 6; i += 1) {
    stepPatrol(state, 80, { busy: true, stageWidth: 500 });
  }
  expect(clawd.leap).toBeNull();
  expect(clawd.y).toBe(0);
  expect(Math.abs(clawd.x - cat.x)).toBeGreaterThanOrEqual(MIN_SEPARATION - 0.01);
});

test("idle return uncrosses swapped pets via leap without ground overlap and settles at home", () => {
  const state = createPatrolState();
  const [clawd, cat] = state.walkers;

  // 模拟撑跳后左右顺序互换：cat 在左、clawd 在右。
  cat.x = -210;
  clawd.x = -90;
  cat.dir = -1;
  clawd.dir = 1;

  let sawReturnLeap = false;
  for (let tick = 0; tick < 600 && !isPatrolSettled(state); tick += 1) {
    stepPatrol(state, 16, { busy: false, stageWidth: 500 });
    if (clawd.leap || cat.leap) {
      sawReturnLeap = true;
    } else {
      expect(Math.abs(clawd.x - cat.x)).toBeGreaterThanOrEqual(MIN_SEPARATION - 0.01);
    }
  }

  expect(sawReturnLeap).toBe(true);
  expect(isPatrolSettled(state)).toBe(true);
  expect(clawd.x).toBe(clawd.homeX);
  expect(cat.x).toBe(cat.homeX);
  expect(clawd.dir).toBe(-1);
  expect(cat.dir).toBe(-1);
});
