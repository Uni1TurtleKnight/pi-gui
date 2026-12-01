import { expect, test } from "@playwright/test";
import {
  isStopTooSoonAfterRunStart,
  STOP_AFTER_RUN_START_GUARD_MS,
} from "../../src/features/conversation/stop-guard";

const start = { sessionId: "thread-a", at: 1_000 };

test("ignores a Stop that is the second click of the send that started the run", () => {
  expect(isStopTooSoonAfterRunStart(start, "thread-a", 1_069)).toBe(true);
});

test("lets Stop through once the guard window has passed", () => {
  expect(isStopTooSoonAfterRunStart(start, "thread-a", 1_000 + STOP_AFTER_RUN_START_GUARD_MS)).toBe(
    false,
  );
});

test("only guards the thread whose run just started", () => {
  expect(isStopTooSoonAfterRunStart(start, "thread-b", 1_069)).toBe(false);
  expect(isStopTooSoonAfterRunStart(undefined, "thread-a", 1_069)).toBe(false);
});
