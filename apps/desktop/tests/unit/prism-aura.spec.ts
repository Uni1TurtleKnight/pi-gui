import { expect, test } from "@playwright/test";
import { daypartAt } from "../../src/features/prism/pixel-pets";
import { LONG_RUN_MS, auraTransition, settledAuraPhase } from "../../src/features/prism/prism-aura";

test("aura transitions follow run start, finish, long finish and failure", () => {
  expect(auraTransition("idle", "running", 0)).toBe("start");
  expect(auraTransition("failed", "running", 0)).toBe("start");
  expect(auraTransition("running", "idle", 3_000)).toBe("complete");
  expect(auraTransition("running", "idle", LONG_RUN_MS)).toBe("complete-long");
  expect(auraTransition("running", "failed", 3_000)).toBe("error");
});

test("aura ignores non-run transitions and settles to steady phases", () => {
  expect(auraTransition("idle", "idle", 0)).toBeNull();
  expect(auraTransition("running", "running", 99_000)).toBeNull();
  // 失败后回到空闲（比如清掉报错）不是一次完成。
  expect(auraTransition("failed", "idle", 0)).toBeNull();
  expect(auraTransition("idle", "failed", 0)).toBeNull();
  expect(settledAuraPhase("running")).toBe("running");
  expect(settledAuraPhase("idle")).toBe("idle");
  expect(settledAuraPhase("failed")).toBe("idle");
});

test("habitat daypart follows the local clock", () => {
  expect([4, 5, 7, 8, 12, 16, 17, 19, 20, 23, 0].map(daypartAt)).toEqual([
    "night",
    "dawn",
    "dawn",
    "day",
    "day",
    "day",
    "dusk",
    "dusk",
    "night",
    "night",
    "night",
  ]);
});
