import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepDingTalk, type DwsRunner } from "../../electron/steward/steward-dingtalk";
import { StewardOwner } from "../../electron/steward/steward-owner";
import { stewardVisibleTimeline } from "../../src/features/steward/steward-timeline";

/** 第二轮 Codex 审查复现的问题；这里断言修复后的行为。 */

const steward = { workspaceId: "hub", sessionId: "steward" };
const child = { workspaceId: "work", sessionId: "child" };

async function setup(run?: DwsRunner) {
  const dir = await mkdtemp(join(tmpdir(), "steward-review-"));
  const hub = join(dir, "hub");
  await mkdir(hub);
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      workspacePath: hub,
      digestTimes: [],
      eventDebounceSeconds: 30,
      waitingReminderMinutes: 1,
      dingtalk: { enabled: Boolean(run), workdaysOnly: false, workHours: [0, 24] },
    }),
  );
  let listener: ((event: unknown) => void) | undefined;
  let archived = false;
  let dialogOpen = true;
  const host: any = {
    initialize: async () => {},
    workspaces: () => [{ id: "hub", path: hub }],
    workspaceRefFromState: () => ({ workspaceId: "hub", path: hub }),
    sessionFromState: (ref: { sessionId: string }) =>
      ref.sessionId === "child"
        ? archived
          ? undefined
          : { id: "child", title: "child", status: "idle" }
        : { id: "steward", title: "steward", status: "idle" },
    buildCreateSessionOptions: async () => ({}),
    driver: { createSession: async () => ({ ref: steward }) },
    seedSession: () => {},
    ensureSessionSubscription: async () => {},
    refreshState: async () => {},
    setSessionPinned: async () => {},
    selectSession: async () => {},
    cancelCurrentRun: async () => {},
    resolveThreadRef: () => child,
    isStewardTask: (ref: { sessionId: string }) => ref.sessionId === "child",
    hasPendingDialog: () => dialogOpen,
    subscribeToSessionEvents: (cb: (event: unknown) => void) => {
      listener = cb;
      return () => {};
    },
    deliverBackgroundInstruction: async () => {},
  };
  let now = new Date("2026-12-02T12:00:00Z");
  const owner = new StewardOwner(host, {
    dataDir: dir,
    now: () => now,
    dwsRunner: run,
    runEndGraceMs: 10,
  });
  await owner.start();
  await owner.openSteward();
  const raw: any = owner;
  raw.scheduleFlush = () => {};
  return {
    owner,
    raw,
    fire: (event: unknown) => listener?.(event),
    advance: () => (now = new Date(+now + 120_000)),
    archive: () => (archived = true),
    closeDialog: () => (dialogOpen = false),
  };
}

test("a sweep capped by the conversation limit is not reported complete", async () => {
  let reads = 0;
  const result = await sweepDingTalk({
    start: new Date("2026-12-02T10:00:00Z"),
    end: new Date("2026-12-02T12:00:00Z"),
    linkedConversations: new Map(),
    selfUserId: "self",
    run: async (argv) => {
      if (argv[1] === "+recent-conversations") {
        return {
          data: {
            conversations: Array.from({ length: 51 }, (_, i) => ({ conversationId: `c${i}`, type: "direct" })),
          },
        };
      }
      if (argv[1] === "+chat-messages") {
        reads += 1;
        return { messages: [], complete: true };
      }
      return { items: [] };
    },
  });
  expect(reads).toBe(50);
  expect(result.complete).toBe(false);
});

test("a paged-out conversation is not reported complete", async () => {
  const result = await sweepDingTalk({
    start: new Date("2026-12-02T10:00:00Z"),
    end: new Date("2026-12-02T12:00:00Z"),
    linkedConversations: new Map(),
    selfUserId: "self",
    run: async (argv) => {
      if (argv[1] === "+recent-conversations") {
        return { data: { conversations: [{ conversationId: "c", type: "direct" }] } };
      }
      if (argv[1] === "+chat-messages") return { messages: [], complete: false, hasMore: true };
      return { items: [] };
    },
  });
  expect(result.complete).toBe(false);
});

test("a failed write never leaks into a later successful one", async () => {
  const t = await setup();
  try {
    let rejectFirst!: (error: Error) => void;
    let calls = 0;
    const saved: any[] = [];
    t.raw.ledger.save = (state: any) => {
      calls += 1;
      if (calls === 1) return new Promise((_, reject) => (rejectFirst = reject));
      saved.push(state);
      return Promise.resolve();
    };
    const a = t.raw.mutate((state: any) => ({ ...state, first: "failed" }));
    const b = t.raw.mutate((state: any) => ({ ...state, second: "ok" }));
    await expect.poll(() => calls).toBe(1);
    rejectFirst(new Error("disk failure"));
    await expect(a).rejects.toThrow("disk failure");
    await b;
    expect(t.owner.snapshotState()).toMatchObject({ second: "ok" });
    expect(t.owner.snapshotState()).not.toHaveProperty("first");
    expect(saved[0]).not.toHaveProperty("first");
  } finally {
    t.owner.stop();
  }
});

test("the sweep cursor and its event are committed together", async () => {
  const at = new Date("2026-12-02T11:55:00Z").toISOString();
  const t = await setup(async (argv) => {
    if (argv[0] === "contact") return { result: [] };
    if (argv[1] === "+recent-conversations") {
      return { data: { conversations: [{ conversationId: "c", type: "direct", name: "synthetic" }] } };
    }
    if (argv[1] === "+chat-messages") {
      return {
        complete: true,
        messages: [{ messageId: "m1", sender: "synthetic", text: "synthetic message", createTime: at }],
      };
    }
    return { items: [] };
  });
  try {
    const saves: any[] = [];
    t.raw.ledger.save = async (state: any) => {
      saves.push(state);
      throw new Error("tick save fails");
    };
    await t.owner.tick();
    // 唯一一次落盘失败：游标和事件都没提交，下一轮会从原位置重读。
    expect(saves).toHaveLength(1);
    expect(t.owner.snapshotState().dingtalk.cursor).toBeUndefined();
    expect(t.owner.pending).toHaveLength(0);
  } finally {
    t.owner.stop();
  }
});

test("a task stopped through Stop (sessionUpdated only) gets a wait", async () => {
  const t = await setup();
  try {
    t.fire({ type: "sessionUpdated", sessionRef: child, snapshot: { status: "idle", lastRunOutcome: "stopped" } });
    await t.owner.whenSettled();
    expect(t.owner.snapshotState().taskWaits?.["work:child"]?.reason).toBe("stopped");
  } finally {
    t.owner.stop();
  }
});

test("archived tasks and answered dialogs are cleaned up instead of reminded", async () => {
  const archived = await setup();
  try {
    archived.fire({ type: "hostUiRequest", sessionRef: child, request: { kind: "confirm" } });
    await archived.owner.whenSettled();
    archived.archive();
    archived.advance();
    await archived.owner.tick();
    expect(archived.owner.pending.some((entry: any) => entry.event.kind === "task_waiting")).toBe(false);
    expect(archived.owner.snapshotState().taskWaits).toEqual({});
  } finally {
    archived.owner.stop();
  }
  const answered = await setup();
  try {
    answered.fire({ type: "hostUiRequest", sessionRef: child, request: { kind: "confirm" } });
    await answered.owner.whenSettled();
    answered.closeDialog();
    answered.advance();
    await answered.owner.tick();
    expect(answered.owner.pending.some((entry: any) => entry.event.kind === "task_waiting")).toBe(false);
  } finally {
    answered.owner.stop();
  }
});

test("the user's own message that looks like an event header stays visible", () => {
  const input: any = [{ kind: "message", role: "user", text: "[总管事件] 这是我自己说的", id: "x" }];
  expect(stewardVisibleTimeline(input)).toEqual(input);
});
