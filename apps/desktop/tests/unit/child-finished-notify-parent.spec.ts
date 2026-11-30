import { expect, test } from "@playwright/test";
import { sessionKey, type SessionRef, type SessionRunOutcome } from "@pi-gui/session-driver";
import type {
  OrchestrationChildThread,
  OrchestrationSupervisionLoop,
} from "../../contracts/desktop-state";
import { createOrchestrationOwner } from "../../electron/orchestration/app-store-orchestration";

const timestamp = "2026-11-30T00:00:00.000Z";

function loop(gate: OrchestrationSupervisionLoop["gate"]): OrchestrationSupervisionLoop {
  return {
    id: "loop",
    status: gate === "wake" ? "attention" : "monitoring",
    gate,
    intervalMs: 60_000,
    iterationCount: 0,
    lastCheckedAt: timestamp,
    reason: "",
  };
}

function child(
  status: OrchestrationChildThread["status"],
  gate: OrchestrationSupervisionLoop["gate"],
): OrchestrationChildThread {
  return {
    id: "child-thread",
    parentWorkspaceId: "ws",
    parentSessionId: "parent",
    childWorkspaceId: "ws",
    childSessionId: "child",
    title: "Review",
    goal: "Review",
    status,
    latestTranscript: "",
    transcript: [],
    evidence: [],
    supervisionLoop: loop(gate),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function fixture(outcome: SessionRunOutcome | undefined, fail = false) {
  const deliveries: { ref: string; text: string }[] = [];
  const host = {
    lastRunOutcome: () => outcome,
    deliverBackgroundInstruction: async (ref: SessionRef, text: string) => {
      deliveries.push({ ref: sessionKey(ref), text });
      if (fail) throw new Error("archived");
      return "id";
    },
  };
  const owner = createOrchestrationOwner(
    host as unknown as Parameters<typeof createOrchestrationOwner>[0],
  );
  return { owner, deliveries };
}

const parentKey = sessionKey({ workspaceId: "ws", sessionId: "parent" });

test("a child reaching the wake gate notifies its parent once", () => {
  const f = fixture("completed");
  const woken = child("complete", "wake");
  f.owner.notifyParentsOfFinishedChildren([child("running", "continue")], [woken]);
  // A repeated projection of an already woken child must not notify again.
  f.owner.notifyParentsOfFinishedChildren([woken], [woken]);
  expect(f.deliveries).toHaveLength(1);
  expect(f.deliveries[0]?.ref).toBe(parentKey);
  expect(f.deliveries[0]?.text).toContain("[Child thread completed]");
  expect(f.deliveries[0]?.text).toContain('read_thread("child")');
});

test("a failed child tells the parent it failed", () => {
  const f = fixture(undefined);
  f.owner.notifyParentsOfFinishedChildren(
    [child("running", "continue")],
    [child("failed", "wake")],
  );
  expect(f.deliveries.map((entry) => entry.text)).toEqual([
    expect.stringContaining("[Child thread failed]"),
  ]);
});

test("stopped or interrupted children and children loaded from disk stay silent", () => {
  for (const outcome of ["stopped", "incomplete", undefined] as const) {
    const f = fixture(outcome);
    f.owner.notifyParentsOfFinishedChildren(
      [child("running", "continue")],
      [child("complete", "wake")],
    );
    expect(f.deliveries).toEqual([]);
  }
  const loaded = fixture("completed");
  loaded.owner.notifyParentsOfFinishedChildren([], [child("complete", "wake")]);
  expect(loaded.deliveries).toEqual([]);
});

test("a stopped supervision loop does not notify", () => {
  const f = fixture("completed");
  f.owner.notifyParentsOfFinishedChildren(
    [child("running", "continue")],
    [child("complete", "stop")],
  );
  expect(f.deliveries).toEqual([]);
});

test("a delivery failure is swallowed instead of breaking the state update", async () => {
  const f = fixture("completed", true);
  expect(() =>
    f.owner.notifyParentsOfFinishedChildren(
      [child("running", "continue")],
      [child("complete", "wake")],
    ),
  ).not.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.deliveries).toHaveLength(1);
});
