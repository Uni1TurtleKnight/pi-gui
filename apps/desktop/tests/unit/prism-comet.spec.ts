import { expect, test } from "@playwright/test";
import { COMET_LAYERS, cometAlphaAt } from "../../src/features/prism/prism-comet";

const STEP = 0.05;

function profile(): number[] {
  const values: number[] = [];
  for (let distance = -42; distance <= 12; distance += STEP) values.push(cometAlphaAt(distance));
  return values;
}

test("comet fades in from nothing at the tail and out to nothing past the head", () => {
  expect(cometAlphaAt(-45)).toBe(0);
  expect(cometAlphaAt(15)).toBe(0);
  expect(Math.max(...profile())).toBeGreaterThan(0.85);
  expect(Math.max(...profile())).toBeLessThanOrEqual(0.9001);
});

test("comet brightness never jumps: every edge is a small step on both sides", () => {
  const values = profile();
  let largest = 0;
  for (let index = 1; index < values.length; index += 1) {
    largest = Math.max(largest, Math.abs(values[index]! - values[index - 1]!));
  }
  // 24 层叠加后，最大的一级台阶不到 8% 不透明度，肉眼是一条连续的渐变。
  expect(largest).toBeLessThan(0.08);
});

test("comet rises monotonically to its core, then falls monotonically", () => {
  const values = profile();
  const peak = values.indexOf(Math.max(...values));
  for (let index = 1; index <= peak; index += 1) {
    expect(values[index]!).toBeGreaterThanOrEqual(values[index - 1]! - 1e-9);
  }
  for (let index = peak + 1; index < values.length; index += 1) {
    expect(values[index]!).toBeLessThanOrEqual(values[index - 1]! + 1e-9);
  }
});

test("comet layers nest strictly and stay within one lap", () => {
  for (let index = 1; index < COMET_LAYERS.length; index += 1) {
    expect(COMET_LAYERS[index]!.tail).toBeLessThan(COMET_LAYERS[index - 1]!.tail);
    expect(COMET_LAYERS[index]!.head).toBeLessThan(COMET_LAYERS[index - 1]!.head);
  }
  const outer = COMET_LAYERS[0]!;
  expect(outer.tail + outer.head).toBeLessThan(100);
});
