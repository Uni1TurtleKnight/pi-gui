import { expect, test } from "@playwright/test";
import { sessionKey } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/timeline-types";
import {
  applyTimelineEvent,
  timelineFromDriverTranscript,
} from "../../electron/conversation/app-store-timeline";

const sessionRef = { workspaceId: "workspace", sessionId: "session" };
const key = sessionKey(sessionRef);
const timestamp = "2026-11-30T12:00:00.000Z";

function runtimeState(): Parameters<typeof applyTimelineEvent>[2] {
  return {
    activeAssistantMessageBySession: new Map(),
    pendingAssistantMessageBySession: new Map(),
    extensionToolLabels: () => new Map(),
    runningSinceBySession: new Map(),
    runMetricsBySession: new Map(),
  };
}

function toolRows(transcript: Map<string, readonly TranscriptMessage[]>) {
  return transcript.get(key)!.filter((item) => item.kind === "tool");
}

test("a reused call id after a restart starts a new row instead of updating the old one", () => {
  const transcript = new Map<string, readonly TranscriptMessage[]>();
  const state = runtimeState();
  const start = (input: unknown) =>
    applyTimelineEvent(
      transcript,
      { type: "toolStarted", sessionRef, timestamp, toolName: "read", callId: "wrap-1", input },
      state,
    );
  const finish = (output: unknown) =>
    applyTimelineEvent(
      transcript,
      { type: "toolFinished", sessionRef, timestamp, callId: "wrap-1", success: true, output },
      state,
    );

  start({ path: "a.ts" });
  finish("first");
  start({ path: "b.ts" });
  finish("second");

  const rows = toolRows(transcript);
  expect(rows.map((row) => row.id)).toEqual(["wrap-1", "wrap-1#2"]);
  expect(rows.map((row) => row.callId)).toEqual(["wrap-1", "wrap-1"]);
  expect(rows.map((row) => row.kind === "tool" && row.output)).toEqual(["first", "second"]);
});

test("a saved transcript keeps the driver's unique row ids for repeated call ids", () => {
  const rows = timelineFromDriverTranscript(
    [
      {
        kind: "tool",
        id: "wrap-1",
        callId: "wrap-1",
        toolName: "read",
        status: "success",
        createdAt: timestamp,
      },
      {
        kind: "tool",
        id: "wrap-1#2",
        callId: "wrap-1",
        toolName: "read",
        status: "success",
        createdAt: timestamp,
      },
    ],
    new Map(),
  );
  expect(rows.map((row) => row.id)).toEqual(["wrap-1", "wrap-1#2"]);
});
