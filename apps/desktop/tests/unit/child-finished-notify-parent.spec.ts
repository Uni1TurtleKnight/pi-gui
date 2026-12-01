import { expect, test } from "@playwright/test";
import {
  sessionKey,
  type SessionRef,
  type SessionRunOutcome,
  type SessionSnapshot,
} from "@pi-gui/session-driver";
import type {
  OrchestrationChildThread,
  OrchestrationSupervisionLoop,
} from "../../contracts/desktop-state";
import {
  createOrchestrationOwner,
  type ChildRunEndEvent,
} from "../../electron/orchestration/app-store-orchestration";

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

function fixture(children: readonly OrchestrationChildThread[], fail = false) {
  const deliveries: { ref: string; text: string }[] = [];
  const host = {
    orchestrationChildren: () => children,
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

const childRef = { workspaceId: "ws", sessionId: "child" };
const parentKey = sessionKey({ workspaceId: "ws", sessionId: "parent" });

function completed(
  outcome: SessionRunOutcome | undefined,
  sessionRef: SessionRef = childRef,
  queued = 0,
): ChildRunEndEvent {
  const snapshot = {
    ref: sessionRef,
    status: "idle",
    ...(outcome ? { lastRunOutcome: outcome } : {}),
    ...(queued > 0
      ? { queuedMessages: Array.from({ length: queued }, (_, i) => ({ id: `q${i}` })) }
      : {}),
  } as unknown as SessionSnapshot;
  return { type: "runCompleted", sessionRef, timestamp, snapshot };
}

function failed(sessionRef: SessionRef = childRef): ChildRunEndEvent {
  return { type: "runFailed", sessionRef, timestamp, error: { message: "boom" } };
}

test("a child's completed run notifies its parent once per run", () => {
  const f = fixture([child("complete", "wake")]);
  f.owner.notifyParentsOfFinishedChildRun(completed("completed"));
  expect(f.deliveries).toHaveLength(1);
  expect(f.deliveries[0]?.ref).toBe(parentKey);
  expect(f.deliveries[0]?.text).toContain("[Child thread completed]");
  expect(f.deliveries[0]?.text).toContain('read_thread("child")');
});

test("a failed child tells the parent it failed", () => {
  for (const event of [failed(), completed("failed")]) {
    const f = fixture([child("failed", "wake")]);
    f.owner.notifyParentsOfFinishedChildRun(event);
    expect(f.deliveries.map((entry) => entry.text)).toEqual([
      expect.stringContaining("[Child thread failed]"),
    ]);
  }
});

test("stopped, unanswered or still-queued runs stay silent", () => {
  for (const event of [
    completed("stopped"),
    completed("incomplete"),
    completed(undefined),
    completed("completed", childRef, 1),
  ]) {
    const f = fixture([child("complete", "wake")]);
    f.owner.notifyParentsOfFinishedChildRun(event);
    expect(f.deliveries).toEqual([]);
  }
});

test("runs of non-child sessions and stopped supervision loops do not notify", () => {
  const unrelated = fixture([child("complete", "wake")]);
  unrelated.owner.notifyParentsOfFinishedChildRun(
    completed("completed", { workspaceId: "ws", sessionId: "parent" }),
  );
  expect(unrelated.deliveries).toEqual([]);

  const stopped = fixture([child("complete", "stop")]);
  stopped.owner.notifyParentsOfFinishedChildRun(completed("completed"));
  expect(stopped.deliveries).toEqual([]);
});

test("a delivery failure is swallowed instead of breaking event handling", async () => {
  const f = fixture([child("complete", "wake")], true);
  expect(() => f.owner.notifyParentsOfFinishedChildRun(completed("completed"))).not.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.deliveries).toHaveLength(1);
});
