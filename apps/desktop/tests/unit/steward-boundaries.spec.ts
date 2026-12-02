import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dueDigestSlots,
  isWithinSweepWindow,
  DEFAULT_STEWARD_CONFIG,
} from "../../electron/steward/steward-config";
import {
  EMPTY_STEWARD_STATE,
  upsertItem,
  type StewardState,
} from "../../electron/steward/steward-ledger";
import { StewardOwner } from "../../electron/steward/steward-owner";
import { createStewardRuntimeTools } from "../../electron/steward/steward-runtime";
import type { DwsRunner } from "../../electron/steward/steward-dingtalk";

const st = { workspaceId: "hub", sessionId: "boss" },
  manual = { workspaceId: "work", sessionId: "thread" };
const wednesday = new Date(2026, 11, 2, 12, 0, 0);
// Fake host, no driver/network access. White-box seam for inspecting long timers without sleeping.
const owners: StewardOwner[] = [];
test.afterEach(() => {
  for (const o of owners.splice(0)) o.stop();
});
async function setup(
  opts: { config?: any; raw?: string; run?: DwsRunner; open?: boolean; dir?: string } = {},
) {
  const dir = opts.dir ?? (await mkdtemp(join(tmpdir(), "steward-qa-"))),
    hub = join(dir, "hub");
  await mkdir(hub, { recursive: true });
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      workspacePath: hub,
      eventDebounceSeconds: 30,
      digestTimes: [],
      dingtalk: { enabled: false },
      ...opts.config,
    }),
  );
  if (opts.raw !== undefined) await writeFile(join(dir, "state.json"), opts.raw);
  const m = {
    now: wednesday,
    running: false,
    archived: false,
    subscribed: 0,
    creates: 0,
    stops: 0,
  };
  let listener: any;
  const deliveries: string[] = [];
  const host: any = {
    buildCreateSessionOptions: async () => ({}),
    initialize: async () => {},
    workspaces: () => [{ id: "hub", path: hub }],
    workspaceRefFromState: () => ({ workspaceId: "hub", path: hub }),
    sessionFromState: (r: any) => ({
      id: r.sessionId,
      title: r.sessionId,
      status: r.sessionId === manual.sessionId || m.running ? "running" : "idle",
      archivedAt: m.archived ? "archived" : undefined,
    }),
    driver: {
      createSession: async () => {
        m.creates++;
        return { ref: st };
      },
    },
    seedSession: () => {},
    ensureSessionSubscription: async () => {},
    refreshState: async () => {},
    setSessionPinned: async () => {},
    selectSession: async () => {},
    cancelCurrentRun: async () => {
      m.stops++;
    },
    resolveThreadRef: (id: string) => (id === "self" ? st : manual),
    subscribeToSessionEvents: (cb: any) => {
      m.subscribed++;
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
    deliverBackgroundInstruction: async (_: unknown, t: string) => {
      deliveries.push(t);
    },
  };
  const owner = new StewardOwner(host, { dataDir: dir, now: () => m.now, dwsRunner: opts.run });
  owners.push(owner);
  await owner.start();
  if (opts.open !== false) await owner.openSteward();
  const raw: any = owner;
  const delays: number[] = []; // Capture timer requests, drive the real flush body explicitly.
  const intercept = () => {
    raw.scheduleFlush = (ms: number) => delays.push(ms);
  };
  const flush = async () => {
    await raw.flush();
    await new Promise((r) => setImmediate(r));
  };
  const fire = (type: string, ref: any, snapshot: any, runId = "r") =>
    listener?.({ type, sessionRef: ref, snapshot, runId });
  return { owner, raw, dir, host, m, intercept, delays, flush, fire, deliveries };
}
function notice(raw: any, id = "QA"): Promise<void> {
  return raw.enqueue({ kind: "notice", text: id });
}
const cursor = (o: StewardOwner) => o.snapshotState().dingtalk.cursor;
/** 假的隐藏发送：像总管那样处理完调用 steward_ack，再报告这一轮的结果。 */
function acking(owner: any, outcome = "completed", onText?: (text: string) => void) {
  return async (_ref: unknown, text: string) => {
    onText?.(text);
    owner.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!);
    return outcome;
  };
}


test("ledger closed transitions, reopening, duplicate links, nullable zoned dates", () => {
  const t = new Date(wednesday.getTime() + 1000);
  let state = upsertItem(
    EMPTY_STEWARD_STATE,
    {
      title: " a ",
      dueAt: "2026-12-02T20:00:00+08:00",
      addDingTalk: [
        { conversationId: "c", messageId: "m" },
        { conversationId: "c", messageId: "m" },
      ],
    },
    wednesday,
  ).state;
  expect(state.items[0].dingtalk).toHaveLength(1);
  expect(state.items[0].dueAt).toBe("2026-12-02T12:00:00.000Z");
  for (const status of [
    "waiting_me",
    "waiting_others",
    "done",
    "dropped",
    "open",
    "done",
  ] as const) {
    state = upsertItem(
      state,
      { id: "W-0001", status, dueAt: null },
      status === "done" ? wednesday : t,
    ).state;
    expect(state.items[0].closedAt).toBe(
      status === "dropped" || status === "done" ? wednesday.toISOString() : undefined,
    );
    expect(state.items[0].dueAt).toBeUndefined();
  }
  expect(() => upsertItem(state, { id: "W-0001", nextWakeAt: "garbage" }, t)).toThrow();
});
test("wake contract rejects non-ISO date-only without a timezone", () => {
  expect(() =>
    upsertItem(EMPTY_STEWARD_STATE, { title: "x", nextWakeAt: "12/02/2026" }, wednesday),
  ).toThrow();
});
test("digest previous day resets, exact grace inclusive, missed slots all skipped", () => {
  const cfg = { digestTimes: ["09:30", "10:00"], digestGraceMinutes: 30 };
  expect(dueDigestSlots(cfg, { "09:30": "2026-12-01" }, new Date(2026, 11, 2, 10))).toEqual({
    due: ["09:30", "10:00"],
    skipped: [],
  });
  expect(dueDigestSlots(cfg, {}, new Date(2026, 11, 2, 10, 30, 0, 1))).toEqual({
    due: [],
    skipped: cfg.digestTimes,
  });
  expect(dueDigestSlots(cfg, {}, new Date(2026, 11, 3, 0, 1)).due).toEqual([]);
});
test("owner records fully skipped slots without waking model", async () => {
  const t = await setup({ config: { digestTimes: ["07:30", "08:00"], digestGraceMinutes: 60 } });
  await t.owner.tick();
  expect(Object.keys(t.owner.snapshotState().digests)).toHaveLength(2);
  expect(t.raw.pending).toEqual([]);
});
test("sweep weekends, start inclusive end exclusive", () => {
  const cfg = DEFAULT_STEWARD_CONFIG.dingtalk;
  for (const [d, h, allowed] of [
    [2, 8, false],
    [2, 9, true],
    [2, 20, true],
    [2, 21, false],
    [5, 12, false],
    [6, 12, false],
  ] as const)
    expect(isWithinSweepWindow(cfg, new Date(2026, 11, d, h, 59))).toBe(allowed);
});
test("lookback clamps old cursor; fatal failure preserves cursor; tick single-flight", async () => {
  const start = "2026-11-30T00:00:00Z";
  let release!: () => void;
  let calls = 0;
  let fail = false;
  const gate = new Promise<void>((r) => (release = r));
  let arg = "";
  const t = await setup({
    raw: JSON.stringify({ ...EMPTY_STEWARD_STATE, dingtalk: { cursor: start, selfUserId: "me" } }),
    config: { dingtalk: { enabled: true, maxLookbackHours: 1 } },
    run: async (a) => {
      if (a[1] === "+recent-conversations") {
        calls++;
        arg = a[2];
        await gate;
        if (fail) throw Error("offline");
      }
      return {};
    },
  });
  const first = t.owner.tick();
  while (!calls) await new Promise((r) => setImmediate(r));
  await t.owner.tick();
  release();
  await first;
  expect(calls).toBe(1);
  expect(Date.parse(arg.slice(8))).toBe(+wednesday - 3600000);
  const prior = cursor(t.owner);
  expect(Date.parse(prior!)).toBe(+wednesday);
  fail = true;
  t.m.now = new Date(+wednesday + 900000);
  await t.owner.tick();
  expect(cursor(t.owner)).toBe(prior);
  expect(t.owner.snapshotState().dingtalk.lastError).toBeTruthy();
});
test("partial sweep failure must not skip unread conversation on next sweep", async () => {
  const prior = new Date(+wednesday - 900000).toISOString();
  const t = await setup({
    raw: JSON.stringify({ ...EMPTY_STEWARD_STATE, dingtalk: { cursor: prior, selfUserId: "me" } }),
    config: { dingtalk: { enabled: true } },
    run: async (a) => {
      if (a[1] === "+recent-conversations")
        return { data: { conversations: [{ conversationId: "x", type: "direct" }] } };
      if (a[1] === "+chat-messages") throw Error("offline");
      return {};
    },
  });
  await t.owner.tick();
  expect(t.raw.pending[0].event.result.errors).toHaveLength(1);
  expect(cursor(t.owner)).toBe(prior);
});
test("missing dws only notifies once across repeated interval", async () => {
  const t = await setup({
    config: { dingtalk: { enabled: true, dwsBin: join(tmpdir(), "qa-absent", "not-a-dws") } },
  });
  await t.owner.tick();
  t.m.now = new Date(+wednesday + 900000);
  await t.owner.tick();
  expect(t.raw.pending).toHaveLength(1);
  expect(t.owner.snapshotState().dingtalk.lastError).toBe("dws-missing");
});
test("busy steward holds events; they go out together once it is idle", async () => {
  const t = await setup();
  t.intercept();
  t.m.running = true;
  await notice(t.raw, "one");
  await notice(t.raw, "two");
  await t.flush();
  expect(t.deliveries).toHaveLength(0);
  expect(t.delays.at(-1)).toBe(30000);
  t.m.running = false;
  await t.flush();
  expect(t.deliveries).toHaveLength(1);
  for (const v of ["one", "two"]) expect(t.deliveries[0]).toContain(v);
  expect(t.raw.pending).toEqual([]);
  await notice(t.raw, "three");
  t.fire("runCompleted", st, {});
  expect(t.delays.at(-1)).toBe(1000);
});
test("failed delivery keeps the batch, backs off with a cap and notifies once", async () => {
  const t = await setup();
  t.intercept();
  const notes: string[] = [];
  t.owner.setNotifier((_ref, _title, body) => notes.push(body));
  let calls = 0;
  t.host.deliverBackgroundInstruction = async () => {
    calls++;
    throw Error("synthetic delivery fail");
  };
  await notice(t.raw);
  for (let i = 0; i < 8; i++) {
    t.raw.retryNotBefore = 0; // 模拟退避到点
    await t.flush();
  }
  expect(calls).toBe(8);
  expect(t.delays.slice(1)).toEqual([60000, 120000, 240000, 480000, 960000, 1800000, 1800000, 1800000]);
  expect(t.raw.pending).toHaveLength(1);
  expect(notes).toHaveLength(1);
});
test("SESSION_BUSY refusal is retried soon and not counted as a failure", async () => {
  const t = await setup();
  t.intercept();
  t.host.deliverBackgroundInstruction = async () => {
    throw Object.assign(Error("busy"), { code: "SESSION_BUSY" });
  };
  await notice(t.raw);
  await t.flush();
  await t.flush();
  expect(t.delays.slice(1)).toEqual([30000, 30000]);
  expect(t.raw.deliveryFailures).toBe(0);
  expect(t.raw.pending).toHaveLength(1);
});
test("only a completed turn dequeues; failed backs off, stopped waits for a trigger with a 30-minute fallback", async () => {
  const t = await setup();
  t.intercept();
  const outcomes = ["failed", "stopped", "completed"];
  const sent: string[] = [];
  t.host.sendHiddenMessage = async (_: unknown, text: string) => {
    sent.push(text);
    const outcome = outcomes.shift();
    if (outcome === "completed") t.owner.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!);
    return outcome;
  };
  await notice(t.raw, "first");
  await t.flush();
  expect(t.raw.pending).toHaveLength(1);
  expect(t.delays.at(-1)).toBe(60000);
  const delaysBeforeStop = t.delays.length;
  t.raw.retryNotBefore = 0;
  await t.flush();
  // 你按了停止：事件留着，不马上重来，只排 30 分钟兜底。
  expect(t.raw.pending).toHaveLength(1);
  expect(t.delays.slice(delaysBeforeStop)).toEqual([1800000]);
  // 新事件到来时一起送出去。
  await notice(t.raw, "second");
  await t.flush();
  expect(sent.at(-1)).toContain("first");
  expect(sent.at(-1)).toContain("second");
  expect(t.raw.pending).toEqual([]);
});
test("watched: queued completion ignored, reminds only once until next running event", async () => {
  const t = await setup();
  await t.owner.upsertItemToolResult({ title: "x", watchThreadIds: ["manual"] });
  const link = () => t.owner.snapshotState().items[0].threads[0];
  t.fire("runCompleted", manual, { queuedMessages: [{}] });
  await t.owner.whenSettled();
  expect(link().waitingSince).toBeUndefined();
  t.fire("runCompleted", manual, {});
  await t.owner.whenSettled();
  t.m.now = new Date(+wednesday + 30 * 60000);
  await t.owner.tick();
  await t.owner.tick();
  expect(t.raw.pending).toHaveLength(1);
  expect(link().remindedAt).toBeTruthy();
  t.fire("sessionUpdated", manual, { status: "running" });
  await t.owner.whenSettled();
  expect([link().waitingSince, link().remindedAt]).toEqual([undefined, undefined]);
});
test("direct non-steward invocation denied for every steward tool; stop self denied", async () => {
  let invoked = 0;
  const bridge: any = new Proxy(
    { isStewardSession: () => false },
    {
      get: (o, k) =>
        Reflect.get(o, k) ??
        (() => {
          invoked++;
        }),
    },
  );
  const tools = createStewardRuntimeTools(bridge);
  expect(tools).toHaveLength(5);
  for (const tool of tools) {
    const r = await tool.execute("call", {}, undefined, undefined, {} as never);
    expect(r.content[0]).toMatchObject({ text: "这个工具只在总管线程里可用。" });
  }
  expect(invoked).toBe(0);
  const t = await setup();
  expect((await t.owner.stopThreadToolResult("self")).details).toEqual({ error: true });
  expect(t.m.stops).toBe(0);
});
test("rapid overlapping mutations persist same ordered snapshot as RAM", async () => {
  const t = await setup();
  await Promise.all(
    Array.from({ length: 24 }, (_, i) => t.owner.upsertItemToolResult({ title: "n" + i })),
  );
  const s = t.owner.snapshotState();
  expect(s.items.map((x) => x.title)).toEqual(Array.from({ length: 24 }, (_, i) => "n" + i));
  expect(JSON.parse(await readFile(join(t.dir, "state.json"), "utf8"))).toEqual(s);
  expect(s.nextItemNumber).toBe(25);
});
test("unrecoverable truncated ledger must disable owner and refuse menu; preserves bytes", async () => {
  const t = await setup({ raw: '{"version":', open: false });
  const atStart = t.m.subscribed;
  await t.owner.openSteward().catch(() => {});
  expect(await readFile(join(t.dir, "state.json"), "utf8")).toBe('{"version":');
  expect({
    subscriptions: atStart,
    created: t.m.creates,
    authorized: t.owner.isStewardSession(st),
  }).toEqual({ subscriptions: 0, created: 0, authorized: false });
});
test("unsupported ledger version disables not just timer but also menu", async () => {
  const raw = '{"version":98,"items":[]}';
  const t = await setup({ raw, open: false });
  expect(t.m.subscribed).toBe(0);
  await t.owner.openSteward().catch(() => {});
  expect(await readFile(join(t.dir, "state.json"), "utf8")).toBe(raw);
  expect(t.m.creates).toBe(0);
});
test("late in-flight completion after stop must not rearm a flush timer", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered = false;
  const t = await setup({
    config: { dingtalk: { enabled: true } },
    run: async (a) => {
      if (a[1] === "+recent-conversations") {
        entered = true;
        await gate;
        throw Error("synthetic");
      }
      return {};
    },
  });
  const promise = t.owner.tick();
  while (!entered) await new Promise((r) => setImmediate(r));
  t.owner.stop();
  release();
  await promise;
  expect(Boolean(t.raw.flushTimer)).toBe(false);
});
test("restart after checkpoint but before flush replays due wake", async () => {
  const first = await setup();
  first.intercept();
  await first.owner.upsertItemToolResult({
    title: "restart test",
    nextWakeAt: wednesday.toISOString(),
  });
  await first.owner.tick();
  expect(first.raw.pending).toHaveLength(1);
  expect(first.owner.snapshotState().items[0].nextWakeAt).toBeUndefined();
  first.owner.stop();
  const second = await setup({ dir: first.dir, open: false });
  second.intercept();
  await second.owner.tick();
  await second.flush();
  expect(second.deliveries.some((t) => t.includes("restart test"))).toBe(true);
});
test("save failure must not acknowledge an item as durable", async () => {
  const t = await setup();
  const before = await readFile(join(t.dir, "state.json"), "utf8");
  t.raw.ledger.save = async () => {
    throw Error("synthetic ENOSPC");
  };
  const r = await t.owner.upsertItemToolResult({ title: "unsaved" });
  expect(await readFile(join(t.dir, "state.json"), "utf8")).toBe(before);
  expect(r.details).toMatchObject({ error: true });
});
test("continuous enqueues must not move next flush past oldest + 10min", async () => {
  const t = await setup({ config: { eventDebounceSeconds: 90 } });
  t.m.running = true;
  const o = Date.now;
  let n = o(),
    start = n,
    due = n;
  t.raw.scheduleFlush = (ms: number) => {
    due = n + ms;
  };
  try {
    Date.now = () => n;
    for (let i = 0; i <= 10; i++) {
      if (i > 0) expect(due).toBeGreaterThanOrEqual(n);
      await notice(t.raw, "tick" + i);
      n += 60000;
    }
    expect(due - start).toBeLessThanOrEqual(600000);
  } finally {
    Date.now = o;
  }
});
test("event performance: measure delta fast path vs full scan vs watched running no-op", async () => {
  const t = await setup();
  const one = upsertItem(
    EMPTY_STEWARD_STATE,
    { title: "QA", addThreads: [{ ...manual, relation: "watched" }] },
    wednesday,
  ).item;
  t.raw.state = {
    ...t.owner.snapshotState(),
    items: Array.from({ length: 2500 }, (_, i) => ({
      ...one,
      id: "W-" + i,
      threads: [{ ...manual, sessionId: i ? "s" + i : manual.sessionId, relation: "watched" }],
    })),
  } as StewardState;
  const sample = (f: () => void, n: number) => {
    const start = performance.now();
    for (let i = 0; i < n; i++) f();
    return { calls: n, totalMs: +(performance.now() - start).toFixed(3) };
  };
  console.log(
    "PERF",
    JSON.stringify({
      items: 2500,
      delta: sample(() => t.fire("assistantDelta", manual, {}), 10000),
      unrelated: sample(
        () =>
          t.fire(
            "sessionUpdated",
            { workspaceId: "other", sessionId: "other" },
            { status: "running" },
          ),
        500,
      ),
      watched: sample(() => t.fire("sessionUpdated", manual, { status: "running" }), 500),
    }),
  );
  expect(t.raw.pending).toHaveLength(0);
});
