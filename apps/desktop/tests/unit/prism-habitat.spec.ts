import { expect, test } from "@playwright/test";
import {
  HABITAT_LIGHT,
  HABITAT_PALETTE,
  HABITAT_SPRITES,
  habitatPoolAt,
  nextHabitat,
  pickHabitat,
  type HabitatMode,
} from "../../src/features/prism/prism-habitat";

const MODES = Object.keys(HABITAT_SPRITES) as HabitatMode[];

test("every habitat sprite is 8 columns wide and only uses palette colours", () => {
  for (const mode of MODES) {
    const rows = HABITAT_SPRITES[mode];
    expect(rows.length, mode).toBeGreaterThan(4);
    expect(rows.length, mode).toBeLessThanOrEqual(9);
    for (const row of rows) {
      expect(row.length, `${mode} row ${row}`).toBe(8);
      for (const char of row) {
        if (char !== ".") expect(HABITAT_PALETTE[char], `${mode} uses ${char}`).toBeTruthy();
      }
    }
  }
});

test("only glowing props carry a light kind", () => {
  expect(Object.keys(HABITAT_LIGHT).sort()).toEqual(
    ["campfire", "candle", "crystal", "lamp", "lantern", "starjar"].sort(),
  );
  for (const mode of ["coffee", "cactus", "books", "vinyl"] as const) {
    expect(HABITAT_LIGHT[mode]).toBeUndefined();
  }
});

test("pools follow the local hour", () => {
  expect([0, 5, 6, 10, 11, 16, 17, 20, 21, 23].map(habitatPoolAt)).toEqual([
    "night",
    "night",
    "morning",
    "morning",
    "afternoon",
    "afternoon",
    "evening",
    "evening",
    "night",
    "night",
  ]);
});

test("a prop stays stable within an hour and always comes from its pool", () => {
  const hour = new Date(2026, 11, 1, 14, 5);
  const later = new Date(2026, 11, 1, 14, 55);
  for (let seed = 0; seed < 60; seed += 1) {
    expect(pickHabitat(later, seed)).toBe(pickHabitat(hour, seed));
    expect(["cactus", "coffee", "books", "vinyl", "crystal"]).toContain(pickHabitat(hour, seed));
  }
  const evening = new Date(2026, 11, 1, 18, 0);
  for (let seed = 0; seed < 60; seed += 1) {
    expect(["lantern", "lamp", "starjar", "candle", "vinyl"]).toContain(pickHabitat(evening, seed));
  }
});

test("clicking a prop walks through the current pool and wraps around", () => {
  const afternoon = new Date(2026, 11, 1, 14, 0);
  const seen: HabitatMode[] = [];
  let current: HabitatMode = "cactus";
  for (let index = 0; index < 5; index += 1) {
    current = nextHabitat(afternoon, current);
    seen.push(current);
  }
  expect(seen).toEqual(["coffee", "books", "vinyl", "crystal", "cactus"]);
  // 当前摆件不在时段池里（跨时段后点击）时，从池首开始。
  expect(nextHabitat(new Date(2026, 11, 1, 18, 0), "cactus")).toBe("lantern");
});
