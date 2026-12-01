import { expect, test } from "@playwright/test";
import { SPRINGS, isFreshlySent, springCurve } from "../../src/features/prism/prism-motion";

function stops(easing: string): number[] {
  return easing
    .replace(/^linear\(|\)$/g, "")
    .split(",")
    .map((value) => Number(value.trim()));
}

test("spring curves start at 0, end exactly at 1 and settle within the UI budget", () => {
  for (const preset of Object.values(SPRINGS)) {
    const curve = springCurve(preset);
    const values = stops(curve.easing);
    expect(values[0]).toBe(0);
    expect(values.at(-1)).toBe(1);
    expect(curve.durationMs).toBeGreaterThan(200);
    expect(curve.durationMs).toBeLessThanOrEqual(600);
  }
});

test("bouncy overshoots visibly while snappy stays nearly critically damped", () => {
  const bouncyPeak = Math.max(...stops(springCurve(SPRINGS.bouncy).easing));
  const snappyPeak = Math.max(...stops(springCurve(SPRINGS.snappy).easing));
  expect(bouncyPeak).toBeGreaterThan(1.1);
  expect(snappyPeak).toBeLessThan(1.05);
});

test("only messages sent moments ago count as fresh", () => {
  expect(isFreshlySent(new Date().toISOString())).toBe(true);
  expect(isFreshlySent(new Date(Date.now() - 10_000).toISOString())).toBe(false);
  expect(isFreshlySent("not a date")).toBe(false);
});
