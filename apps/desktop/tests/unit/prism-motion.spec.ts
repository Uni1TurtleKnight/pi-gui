import { expect, test } from "@playwright/test";
import { SPRINGS, isFreshlySent, springCurve } from "../../src/features/prism/prism-motion";
import { bucketInkSpans } from "../../src/features/prism/prism-stream-ink";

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

test("stream ink spans step from faint to solid and drop out after the fade", () => {
  const spans = [
    { start: 0, end: 10, bornAt: 1000 },
    { start: 10, end: 20, bornAt: 1100 },
    { start: 20, end: 30, bornAt: 1250 },
    { start: 30, end: 30, bornAt: 1290 },
  ];
  expect(bucketInkSpans(spans, 1290)).toEqual([
    { start: 0, end: 10, step: 4 },
    { start: 10, end: 20, step: 3 },
    { start: 20, end: 30, step: 0 },
  ]);
  expect(bucketInkSpans(spans, 1300).map((span) => span.start)).toEqual([10, 20]);
  expect(bucketInkSpans(spans, 2000)).toEqual([]);
});
