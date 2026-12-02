import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepDingTalk, type DwsRunner } from "../../electron/steward/steward-dingtalk";
import { StewardOwner } from "../../electron/steward/steward-owner";
import { createStewardRuntimeExtension } from "../../electron/steward/steward-runtime";
import { stewardVisibleTimeline } from "../../src/features/steward/steward-timeline";

/** 第二轮 Codex 审查复现的问题；这里断言修复后的行为。 */
/** 假的隐藏发送：像总管那样处理完调用 steward_ack，再报告这一轮的结果。 */
function acking(owner: any, outcome = "completed", onText?: (text: string) => void) {
  return async (_ref: unknown, text: string) => {
    onText?.(text);
    owner.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!);
    return outcome;
  };
}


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

test("a paged-out conversation is read up to the cap and flagged to the steward", async () => {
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
  // 单个刷屏会话只读最新的部分并明确提示，不让整轮巡检卡在原地。
  expect(result.complete).toBe(true);
  expect(result.errors.join("")).toContain("只读了最新的部分");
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

/* ── 第三轮（复审）问题 ─────────────────────────────────── */

test("a stopped event turn keeps its events and does not dequeue on silence", async () => {
  const t = await setup();
  t.raw.host.sendHiddenMessage = async () => "stopped";
  await t.raw.enqueue({ kind: "notice", text: "keep me" });
  await t.raw.flush();
  expect(t.owner.pending).toHaveLength(1);
  t.owner.stop();
});

test("two flushes never run a delivery at the same time", async () => {
  const t = await setup();
  let inFlight = 0;
  let maxInFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.raw.host.sendHiddenMessage = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await gate;
    inFlight -= 1;
    t.owner.ackBatchToolResult(t.raw.currentBatchId);
    return "completed";
  };
  await t.raw.enqueue({ kind: "notice", text: "x" });
  const first = t.raw.flush();
  const second = t.raw.flush();
  release();
  await Promise.all([first, second]);
  expect(maxInFlight).toBe(1);
  expect(t.owner.pending).toEqual([]);
  t.owner.stop();
});

test("more than 300 messages in one sweep are all handed over, split into several events", async () => {
  const at = new Date("2026-12-02T11:55:00Z").toISOString();
  const t = await setup(async (argv) => {
    if (argv[0] === "contact") return { result: [] };
    if (argv[1] === "+recent-conversations") {
      return {
        data: { conversations: [0, 1, 2, 3].map((i) => ({ conversationId: `c${i}`, type: "direct", name: `n${i}` })) },
      };
    }
    if (argv[1] === "+chat-messages") {
      const id = argv.find((arg) => arg.startsWith("--open-conversation-id="))!.split("=")[1];
      const count = id === "c3" ? 1 : 100;
      return {
        complete: true,
        messages: Array.from({ length: count }, (_, i) => ({
          messageId: `${id}-${i}`,
          sender: "s",
          senderId: "u",
          text: "t",
          createTime: at,
        })),
      };
    }
    return { items: [] };
  });
  try {
    await t.owner.tick();
    const delivered = t.owner.pending
      .filter((entry: any) => entry.event.kind === "dingtalk")
      .flatMap((entry: any) => entry.event.result.messages);
    expect(delivered).toHaveLength(301);
    expect(t.owner.pending.filter((entry: any) => entry.event.kind === "dingtalk").length).toBe(4);
  } finally {
    t.owner.stop();
  }
});

test("a wake created while the sweep is running still produces an event", async () => {
  let releaseSweep!: () => void;
  const sweepGate = new Promise<void>((resolve) => (releaseSweep = resolve));
  let entered = false;
  const t = await setup(async (argv) => {
    if (argv[1] === "+recent-conversations") {
      entered = true;
      await sweepGate;
      return { data: { conversations: [] } };
    }
    return { items: [], result: [] };
  });
  try {
    const ticking = t.owner.tick();
    while (!entered) await new Promise((resolve) => setImmediate(resolve));
    await t.owner.upsertItemToolResult({ title: "到期事项", nextWakeAt: "2026-12-02T11:00:00Z" });
    releaseSweep();
    await ticking;
    expect(t.owner.pending.some((entry: any) => entry.event.kind === "wake")).toBe(true);
    expect(t.owner.snapshotState().items[0]!.nextWakeAt).toBeUndefined();
  } finally {
    t.owner.stop();
  }
});

test("dialog then completion in quick succession leaves no stale task wait", async () => {
  const t = await setup();
  try {
    t.fire({ type: "hostUiRequest", sessionRef: child, request: { kind: "confirm" } });
    t.fire({ type: "runCompleted", sessionRef: child, snapshot: { queuedMessages: [], lastRunOutcome: "completed" } });
    await t.owner.whenSettled();
    expect(t.owner.snapshotState().taskWaits ?? {}).toEqual({});
  } finally {
    t.owner.stop();
  }
});

test("watching an idle session starts the waiting clock, even if its completion raced the save", async () => {
  const t = await setup();
  try {
    const watching = t.owner.upsertItemToolResult({ title: "盯", watchThreadIds: ["child"] });
    t.fire({ type: "runCompleted", sessionRef: child, snapshot: { queuedMessages: [] } });
    await watching;
    await t.owner.whenSettled();
    expect(t.owner.snapshotState().items[0]!.threads[0]!.waitingSince).toBeTruthy();
  } finally {
    t.owner.stop();
  }
});

test("dropped events are counted across overflows and reported once delivered", async () => {
  const t = await setup();
  const sent: string[] = [];
  t.raw.host.sendHiddenMessage = acking(t.owner, "completed", (text) => sent.push(text));
  for (let i = 0; i < 203; i++) await t.raw.enqueue({ kind: "notice", text: `n${i}` });
  expect(t.owner.pending).toHaveLength(200);
  expect(t.owner.snapshotState().droppedEventCount).toBe(3);
  await t.raw.flush();
  expect(sent[0]).toContain("累计有 3 条");
  expect(t.owner.snapshotState().droppedEventCount ?? 0).toBe(0);
  t.owner.stop();
});

/* ── 第四轮（第三次复审）问题 ───────────────────────────── */

test("conversations not yet read in this window go first, so busy ones cannot starve the rest", async () => {
  const read: string[] = [];
  const alreadyRead = Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [`c${i}`, "2026-12-02T11:00:00.000Z"]),
  );
  await sweepDingTalk({
    start: new Date("2026-12-02T10:00:00Z"),
    end: new Date("2026-12-02T12:00:00Z"),
    linkedConversations: new Map(),
    selfUserId: "self",
    alreadyRead,
    run: async (argv) => {
      if (argv[1] === "+recent-conversations") {
        return {
          data: {
            // 前 50 个一直有比上次读到更新的消息。
            conversations: Array.from({ length: 51 }, (_, i) => ({
              conversationId: `c${i}`,
              type: "direct",
              latestMessageTime: "2026-12-02T11:59:00Z",
            })),
          },
        };
      }
      if (argv[1] === "+chat-messages") {
        read.push(argv.find((arg) => arg.startsWith("--open-conversation-id="))!.split("=")[1]!);
        return { messages: [], complete: true };
      }
      return { items: [] };
    },
  });
  expect(read[0]).toBe("c50");
});

test("one delivery stays under the size budget; the rest follow right after", async () => {
  const t = await setup();
  const sizes: number[] = [];
  t.raw.host.sendHiddenMessage = acking(t.owner, "completed", (text) => sizes.push(text.length));
  const big = "x".repeat(25_000);
  for (let i = 0; i < 5; i++) await t.raw.enqueue({ kind: "notice", text: `${i}${big}` });
  let guard = 0;
  while (t.owner.pending.length > 0 && guard++ < 10) await t.raw.flush();
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThan(70_000);
  expect(t.owner.pending).toEqual([]);
  t.owner.stop();
});

test("a delivery requested while one is in flight is not swallowed", async () => {
  const t = await setup();
  const scheduled: number[] = [];
  t.raw.scheduleFlush = (ms: number) => scheduled.push(ms);
  let release!: (outcome: string) => void;
  t.raw.host.sendHiddenMessage = () => new Promise((resolve) => (release = resolve));
  await t.raw.enqueue({ kind: "notice", text: "old" });
  const first = t.raw.flush();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await t.raw.enqueue({ kind: "notice", text: "new" });
  await t.raw.flush(); // 计时器在投递进行中触发
  release("stopped");
  await first;
  // 补送的 1 秒和 30 分钟兜底都会申请，真实调度只取更早的那个。
  expect(scheduled).toContain(1000);
  expect(t.owner.pending).toHaveLength(2);
  t.owner.stop();
});

test("events being delivered are never counted as dropped when the queue overflows", async () => {
  const t = await setup();
  let release!: (outcome: string) => void;
  t.raw.host.sendHiddenMessage = () => new Promise((resolve) => (release = resolve));
  for (let i = 0; i < 3; i++) await t.raw.enqueue({ kind: "notice", text: `inflight${i}` });
  const flushing = t.raw.flush();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 200; i++) await t.raw.enqueue({ kind: "notice", text: `later${i}` });
  // 3 条在投递中 + 200 条新事件，超出 3 条：只丢不在投递中的最旧的 3 条。
  expect(t.owner.snapshotState().droppedEventCount).toBe(3);
  expect(t.owner.pending.slice(0, 3).map((entry: any) => entry.event.text)).toEqual([
    "inflight0",
    "inflight1",
    "inflight2",
  ]);
  t.owner.ackBatchToolResult(t.raw.currentBatchId);
  release("completed");
  await flushing;
  t.owner.stop();
});

/* ── 终审问题 ─────────────────────────────────────────── */

test("a batch the steward acknowledged is dequeued even when its turn did not end cleanly", async () => {
  const t = await setup();
  t.raw.host.sendHiddenMessage = async (_: unknown, text: string) => {
    const batchId = /#([\w-]+)/.exec(text)![1]!;
    t.owner.ackBatchToolResult(batchId);
    return "incomplete"; // 例如输出被截断后又恢复
  };
  await t.raw.enqueue({ kind: "notice", text: "x" });
  await t.raw.flush();
  expect(t.owner.pending).toEqual([]);
  t.owner.stop();
});

test("a resent batch says so and carries a fresh id, so the steward can check before acting", async () => {
  const t = await setup();
  const texts: string[] = [];
  t.raw.host.sendHiddenMessage = async (_: unknown, text: string) => {
    texts.push(text);
    if (texts.length === 1) return "failed";
    t.owner.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!);
    return "completed";
  };
  await t.raw.enqueue({ kind: "notice", text: "x" });
  await t.raw.flush();
  t.raw.retryNotBefore = 0;
  await t.raw.flush();
  expect(texts[0]).not.toContain("重发");
  expect(texts[1]).toContain("第 2 次重发");
  expect(/#([\w-]+)/.exec(texts[0]!)![1]).not.toBe(/#([\w-]+)/.exec(texts[1]!)![1]);
  expect(t.owner.ackBatchToolResult("stale-1").details).toMatchObject({ current: false });
  t.owner.stop();
});

test("every conversation gets read within a few sweeps even when all stay active", async () => {
  const counts = new Map<string, number>();
  let alreadyRead: Record<string, string> = {};
  for (let round = 0; round < 6; round++) {
    const end = new Date(Date.parse("2026-12-02T12:00:00Z") + round * 60_000);
    const result = await sweepDingTalk({
      start: new Date("2026-12-02T10:00:00Z"),
      end,
      selfUserId: "self",
      linkedConversations: new Map(),
      alreadyRead,
      run: async (argv) => {
        if (argv[1] === "+recent-conversations") {
          return {
            data: {
              conversations: Array.from({ length: 51 }, (_, i) => ({
                conversationId: `c${i}`,
                type: "direct",
                latestMessageTime: new Date(+end - 1000).toISOString(),
              })),
            },
          };
        }
        if (argv[1] === "+chat-messages") {
          const id = argv.find((arg) => arg.startsWith("--open-conversation-id="))!.split("=")[1]!;
          counts.set(id, (counts.get(id) ?? 0) + 1);
          return { messages: [], complete: true };
        }
        return { items: [] };
      },
    });
    alreadyRead = { ...alreadyRead, ...result.readThrough };
  }
  // 每轮被挤掉的会话下一轮一定最先读，所以任何会话至多隔一轮就会读到。
  expect(counts.size).toBe(51);
  expect(Math.min(...counts.values())).toBeGreaterThanOrEqual(3);
});

test("an already-read conversation is read only from where it stopped", async () => {
  const starts: string[] = [];
  await sweepDingTalk({
    start: new Date("2026-12-02T10:00:00Z"),
    end: new Date("2026-12-02T12:00:00Z"),
    selfUserId: "self",
    linkedConversations: new Map(),
    alreadyRead: { c0: "2026-12-02T11:30:00Z" },
    run: async (argv) => {
      if (argv[1] === "+recent-conversations") {
        return { data: { conversations: [{ conversationId: "c0", type: "direct", latestMessageTime: "2026-12-02T11:59:00Z" }] } };
      }
      if (argv[1] === "+chat-messages") {
        starts.push(argv.find((arg) => arg.startsWith("--start="))!);
        return { messages: [], complete: true };
      }
      return { items: [] };
    },
  });
  expect(starts).toEqual(["--start=2026-12-02T11:30:00Z"]);
});

test("reopening the steward after an archive picks up events left behind", async () => {
  const t = await setup();
  const scheduled: number[] = [];
  t.raw.scheduleFlush = (ms: number) => scheduled.push(ms);
  await t.raw.mutate((state: any) => ({
    ...state,
    pendingEvents: [{ id: "left", at: Date.now(), event: { kind: "notice", text: "left behind" } }],
  }));
  await t.owner.openSteward();
  expect(scheduled).toContain(5000);
  t.owner.stop();
});

test("a later fallback never pushes back an earlier scheduled delivery", async () => {
  const t = await setup();
  t.raw.scheduleFlush = (StewardOwner.prototype as any).scheduleFlush.bind(t.raw);
  t.raw.scheduleFlush(30_000);
  const due = t.raw.flushDueAt;
  t.raw.scheduleFlush(1_800_000);
  expect(t.raw.flushDueAt).toBe(due);
  t.raw.scheduleFlush(1_000);
  expect(t.raw.flushDueAt).toBeLessThan(due);
  t.owner.stop();
});

/* ── 第二次终审问题 ───────────────────────────────────── */

test("a turn that ends normally without steward_ack keeps the batch and says so on resend", async () => {
  const t = await setup();
  const texts: string[] = [];
  t.raw.host.sendHiddenMessage = async (_: unknown, text: string) => {
    texts.push(text);
    return "completed"; // 例如被插话后只回答了用户，没有处理事件
  };
  await t.raw.enqueue({ kind: "notice", text: "must not be lost" });
  await t.raw.flush();
  expect(t.owner.pending).toHaveLength(1);
  t.raw.retryNotBefore = 0;
  await t.raw.flush();
  expect(texts[1]).toContain("第 2 次重发");
  expect(t.owner.pending).toHaveLength(1);
  t.owner.stop();
});

test("a wrong batch id gets an error naming the right one", async () => {
  const t = await setup();
  let reply: any;
  t.raw.host.sendHiddenMessage = async (_: unknown, text: string) => {
    reply = t.owner.ackBatchToolResult("deadbeef-1");
    t.owner.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!);
    return "completed";
  };
  await t.raw.enqueue({ kind: "notice", text: "x" });
  await t.raw.flush();
  expect(reply.details).toMatchObject({ current: false, error: true });
  expect(reply.content[0].text).toContain("编号不对");
  expect(t.owner.pending).toEqual([]);
  t.owner.stop();
});

test("effects done before a stop are persisted, listed on resend, and duplicates are blocked — even after a restart", async () => {
  const first = await setup();
  let notified = 0;
  first.raw.host.sendHiddenMessage = async () => {
    // 总管处理到一半：建了事项、发了通知，然后被停掉，没来得及确认。
    const created: any = await first.owner.upsertItemToolResult({ title: "跟进退款" });
    first.owner.recordToolEffect("steward_item", { title: "跟进退款" }, "已新建：W-0001 [open] 跟进退款", false, created.details);
    if (!first.owner.isDuplicateEffect("notify_user", "退款要处理")) notified += 1;
    first.owner.recordToolEffect("notify_user", { message: "退款要处理" }, "已通知。", false);
    await first.owner.whenSettled();
    return "stopped";
  };
  await first.raw.enqueue({ kind: "notice", text: "退款事件" });
  await first.raw.flush();
  expect(first.owner.pending).toHaveLength(1);
  first.owner.stop();

  // 重启后重发：记录还在，提示里列出已做过的动作，重复通知和重复建事项都被挡住。
  const dir = first.raw.options.dataDir;
  const host = first.raw.host;
  const reopened: any = new StewardOwner(host, { dataDir: dir, now: () => new Date("2026-12-02T12:30:00Z") });
  await reopened.start();
  reopened.scheduleFlush = () => {};
  let resent = "";
  let duplicateItem: any;
  host.sendHiddenMessage = async (_: unknown, text: string) => {
    resent = text;
    duplicateItem = reopened.checkToolCall("steward_item", { title: "跟进退款" });
    if (!reopened.isDuplicateEffect("notify_user", "退款要处理")) notified += 1;
    reopened.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!);
    return "completed";
  };
  await reopened.flush();
  expect(resent).toContain("第 2 次重发");
  expect(resent).toContain("已发通知：退款要处理");
  expect(resent).toContain("W-0001");
  expect(duplicateItem.block).toBe(true);
  expect(reopened.snapshotState().items).toHaveLength(1);
  expect(notified).toBe(1);
  expect(reopened.pending).toEqual([]);
  expect(reopened.snapshotState().deliveries ?? {}).toEqual({});
  reopened.stop();
});

test("new events during a failure backoff do not pull the retry earlier", async () => {
  const t = await setup();
  let calls = 0;
  t.raw.host.sendHiddenMessage = async () => {
    calls += 1;
    return "failed";
  };
  await t.raw.enqueue({ kind: "notice", text: "a" });
  await t.raw.flush();
  expect(calls).toBe(1);
  await t.raw.enqueue({ kind: "notice", text: "b" });
  await t.raw.flush(); // 新事件的定时到了，但退避还没到点
  expect(calls).toBe(1);
  t.owner.stop();
});

/* ── 第三次终审问题 ───────────────────────────────────── */

/** 在一次投递期间执行 body（模拟总管处理这批事件时调用工具），返回这一轮报告的结果。 */
async function duringDelivery(t: any, body: (batchId: string) => Promise<string>) {
  t.raw.host.sendHiddenMessage = async (_: unknown, text: string) => body(/#([\w-]+)/.exec(text)![1]!);
  t.raw.retryNotBefore = 0;
  await t.raw.flush();
}

test("a resend blocks repeating a child task; a genuinely new one needs the explicit marker", async () => {
  const t = await setup();
  await t.raw.enqueue({ kind: "notice", text: "派个任务查退款" });
  // 第一次：派了子任务，还没确认就被停掉。
  await duringDelivery(t, async () => {
    expect(t.owner.checkToolCall("create_child_thread", { prompt: "查退款对账" }).block).toBe(false);
    t.owner.recordToolEffect("create_child_thread", { prompt: "查退款对账" }, "Created child thread", false);
    return "stopped";
  });
  // 第二次（重发）：完全相同的拦下，不同的也要先声明，声明了才放行。
  const verdicts: any[] = [];
  await duringDelivery(t, async (batchId) => {
    verdicts.push(t.owner.checkToolCall("create_child_thread", { prompt: "查退款对账" }));
    verdicts.push(t.owner.checkToolCall("create_child_thread", { prompt: "换个说法：核对退款差异" }));
    verdicts.push(t.owner.checkToolCall("create_child_thread", { prompt: "[确认新操作] 另查发票" }));
    t.owner.ackBatchToolResult(batchId);
    return "completed";
  });
  expect(verdicts.map((v) => v.block)).toEqual([true, true, false]);
  expect(verdicts[0].reason).toContain("完全相同");
  expect(verdicts[1].reason).toContain("[确认新操作]");
  expect(t.owner.pending).toEqual([]);
  t.owner.stop();
});

test("an identical action twice in one delivery is blocked right away, before the record is saved", async () => {
  const t = await setup();
  await t.raw.enqueue({ kind: "notice", text: "x" });
  let second: any;
  await duringDelivery(t, async (batchId) => {
    t.owner.recordToolEffect("notify_user", { message: "退款要处理" }, "已通知。", false);
    // 不等落盘，紧接着第二次调用。
    second = t.owner.checkToolCall("notify_user", { message: "退款要处理" });
    t.owner.ackBatchToolResult(batchId);
    return "completed";
  });
  expect(second.block).toBe(true);
  t.owner.stop();
});

test("same title from different sources creates separate items; only an identical call is blocked", async () => {
  const t = await setup();
  await t.raw.enqueue({ kind: "notice", text: "x" });
  const verdicts: any[] = [];
  await duringDelivery(t, async (batchId) => {
    const a = { title: "跟进", note: "来源甲" };
    const b = { title: "跟进", note: "来源乙" };
    verdicts.push(t.owner.checkToolCall("steward_item", a));
    const created: any = await t.owner.upsertItemToolResult(a);
    t.owner.recordToolEffect("steward_item", a, "已新建", false, created.details);
    verdicts.push(t.owner.checkToolCall("steward_item", b));
    await t.owner.upsertItemToolResult(b);
    verdicts.push(t.owner.checkToolCall("steward_item", a));
    t.owner.ackBatchToolResult(batchId);
    return "completed";
  });
  expect(verdicts.map((v) => v.block)).toEqual([false, false, true]);
  expect(t.owner.snapshotState().items.map((item: any) => item.note)).toEqual(["来源甲", "来源乙"]);
  t.owner.stop();
});

test("two identical calls issued in parallel: the second is blocked before either finishes", async () => {
  const t = await setup();
  await t.raw.enqueue({ kind: "notice", text: "x" });
  const verdicts: any[] = [];
  await duringDelivery(t, async (batchId) => {
    // Pi 并行执行工具：两次 check 都在任何结果出来之前。
    verdicts.push(t.owner.checkToolCall("create_child_thread", { prompt: "查退款" }));
    verdicts.push(t.owner.checkToolCall("create_child_thread", { prompt: "查退款" }));
    t.owner.recordToolEffect("create_child_thread", { prompt: "查退款" }, "Created", false);
    // 失败的调用放开占位，可以重试。
    verdicts.push(t.owner.checkToolCall("send_message_to_thread", { thread_id: "a", message: "m" }));
    t.owner.recordToolEffect("send_message_to_thread", { thread_id: "a", message: "m" }, "boom", true);
    verdicts.push(t.owner.checkToolCall("send_message_to_thread", { thread_id: "a", message: "m" }));
    t.owner.ackBatchToolResult(batchId);
    return "completed";
  });
  expect(verdicts.map((v) => v.block)).toEqual([false, true, false, false]);
  t.owner.stop();
});

test("nested payload differences are not mistaken for the same MCP action", async () => {
  const t = await setup();
  await t.raw.enqueue({ kind: "notice", text: "x" });
  const verdicts: any[] = [];
  await duringDelivery(t, async (batchId) => {
    const one = { command: "chat +dm", args: { user: "u1", text: "a" } };
    const two = { command: "chat +dm", args: { user: "u2", text: "a" } };
    verdicts.push(t.owner.checkToolCall("mcp__dingtalk__dingtalk_write_execute", one));
    t.owner.recordToolEffect("mcp__dingtalk__dingtalk_write_execute", one, "ok", false);
    verdicts.push(t.owner.checkToolCall("mcp__dingtalk__dingtalk_write_execute", two));
    t.owner.ackBatchToolResult(batchId);
    return "completed";
  });
  expect(verdicts.map((v) => v.block)).toEqual([false, false]);
  t.owner.stop();
});

test("repeated dequeue save failures back off longer each time", async () => {
  const t = await setup();
  const scheduled: number[] = [];
  t.raw.scheduleFlush = (ms: number) => scheduled.push(ms);
  await t.raw.enqueue({ kind: "notice", text: "x" });
  t.raw.host.sendHiddenMessage = acking(t.owner);
  const save = t.raw.ledger.save.bind(t.raw.ledger);
  let calls = 0;
  // 记第几次的那次写盘放行，出队的那次失败。
  t.raw.ledger.save = async (state: any) => {
    calls += 1;
    if (calls % 2 === 0) throw new Error("disk full");
    return save(state);
  };
  for (let i = 0; i < 3; i++) {
    t.raw.retryNotBefore = 0;
    await t.raw.flush();
  }
  t.raw.ledger.save = save;
  expect(scheduled.slice(-3)).toEqual([60_000, 120_000, 240_000]);
  expect(t.owner.pending).toHaveLength(1);
  t.owner.stop();
});

test("a tool that reports a business error is not recorded as done", async () => {
  const t = await setup();
  await t.raw.enqueue({ kind: "notice", text: "x" });
  let verdict: any;
  await duringDelivery(t, async (batchId) => {
    t.owner.recordToolEffect("notify_user", { message: "m" }, "失败", false, { error: true });
    verdict = t.owner.checkToolCall("notify_user", { message: "m" });
    t.owner.ackBatchToolResult(batchId);
    return "completed";
  });
  expect(verdict.block).toBe(false);
  t.owner.stop();
});

test("outside an event delivery nothing is recorded or blocked", async () => {
  const t = await setup();
  t.owner.recordToolEffect("notify_user", { message: "m" }, "已通知。", false);
  expect(t.owner.checkToolCall("notify_user", { message: "m" }).block).toBe(false);
  expect(t.owner.snapshotState().deliveries ?? {}).toEqual({});
  t.owner.stop();
});

test("failing to save the attempt count backs off instead of sticking or spinning", async () => {
  const t = await setup();
  const scheduled: number[] = [];
  t.raw.scheduleFlush = (ms: number) => scheduled.push(ms);
  await t.raw.enqueue({ kind: "notice", text: "x" });
  let sends = 0;
  t.raw.host.sendHiddenMessage = async () => {
    sends += 1;
    return "completed";
  };
  const save = t.raw.ledger.save.bind(t.raw.ledger);
  t.raw.ledger.save = async () => {
    throw new Error("disk full");
  };
  await t.raw.flush();
  t.raw.ledger.save = save;
  expect(sends).toBe(0);
  expect(scheduled.at(-1)).toBe(60_000);
  expect(t.owner.pending).toHaveLength(1);
  t.owner.stop();
});

test("the extension's tool_call hook blocks in the steward thread only and forwards result details", async () => {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const recorded: any[] = [];
  const pi: any = {
    registerTool: () => {},
    on: (name: string, handler: any) => handlers.set(name, handler),
    getActiveTools: () => [],
    setActiveTools: () => {},
  };
  let steward = true;
  createStewardRuntimeExtension({
    isStewardSession: () => steward,
    checkToolCall: (tool: string) => ({ block: tool === "create_child_thread", reason: "dup" }),
    recordToolEffect: (...args: unknown[]) => recorded.push(args),
  } as any)(pi);
  const call = { toolName: "create_child_thread", input: { prompt: "p" } };
  expect(handlers.get("tool_call")!(call, {})).toEqual({ block: true, reason: "dup" });
  const marked = { toolName: "send_message_to_thread", input: { thread_id: "t", message: "[确认新操作] 另一件事" } };
  expect(handlers.get("tool_call")!(marked, {})).toBeUndefined();
  expect(marked.input.message).toBe("另一件事");
  handlers.get("tool_result")!(
    { toolName: "steward_item", input: {}, content: [{ type: "text", text: "x" }], isError: false, details: { error: true } },
    {},
  );
  expect(recorded[0][4]).toEqual({ error: true });
  steward = false;
  expect(handlers.get("tool_call")!(call, {})).toBeUndefined();
});
