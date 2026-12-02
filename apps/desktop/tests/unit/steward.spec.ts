import { expect, test } from "@playwright/test";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import type { SessionRecord, WorkspaceRecord } from "../../contracts/desktop-state";
import { dueDigestSlots } from "../../electron/steward/steward-config";
import { parseDingTalkTime, sweepDingTalk, type DwsRunner } from "../../electron/steward/steward-dingtalk";
import {
  EMPTY_STEWARD_STATE,
  StewardLedgerFile,
  linkedDingTalkConversations,
  takeDueWakes,
  upsertItem,
} from "../../electron/steward/steward-ledger";
import { StewardOwner, type StewardOwnerHost } from "../../electron/steward/steward-owner";
import { formatStewardEvents } from "../../electron/steward/steward-prompt";
import { stewardVisibleTimeline } from "../../src/features/steward/steward-timeline";
import type { TimelineTranscriptItem } from "../../contracts/timeline-types";

const at = (iso: string) => new Date(iso);

test.describe("steward ledger", () => {
  test("creates numbered items, links threads once and keeps owned over watched", () => {
    const now = at("2026-12-02T02:00:00Z");
    let { state, item } = upsertItem(EMPTY_STEWARD_STATE, { title: "催 QA 回归" }, now);
    expect(item.id).toBe("W-0001");
    ({ state, item } = upsertItem(
      state,
      {
        id: "W-0001",
        status: "waiting_others",
        addThreads: [
          { workspaceId: "ws", sessionId: "s1", relation: "watched" },
          { workspaceId: "ws", sessionId: "s1", relation: "owned" },
        ],
        addDingTalk: [{ conversationId: "cid1", conversationName: "支付群" }],
      },
      now,
    ));
    expect(item.threads).toEqual([{ workspaceId: "ws", sessionId: "s1", relation: "owned" }]);
    expect(linkedDingTalkConversations(state).get("cid1")).toBe("支付群");
    const second = upsertItem(state, { title: "第二件" }, now);
    expect(second.item.id).toBe("W-0002");
    expect(() => upsertItem(state, { id: "W-9999" }, now)).toThrow("未知事项");
    expect(() => upsertItem(state, { id: "W-0001", nextWakeAt: "明天" }, now)).toThrow("时间格式无效");
  });

  test("closing an item stops its links counting as linked and wakes fire once", () => {
    const now = at("2026-12-02T02:00:00Z");
    let { state } = upsertItem(
      EMPTY_STEWARD_STATE,
      {
        title: "x",
        nextWakeAt: "2026-12-02T01:59:00Z",
        addDingTalk: [{ conversationId: "cid1" }],
      },
      now,
    );
    const first = takeDueWakes(state, now);
    expect(first.due.map((item) => item.id)).toEqual(["W-0001"]);
    expect(takeDueWakes(first.state, now).due).toEqual([]);
    state = upsertItem(first.state, { id: "W-0001", status: "done" }, now).state;
    expect(state.items[0]!.closedAt).toBe(now.toISOString());
    expect(linkedDingTalkConversations(state).size).toBe(0);
  });

  test("ledger file round-trips and appends events", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "steward-ledger-"));
    const file = new StewardLedgerFile(dir);
    expect(await file.load()).toEqual(EMPTY_STEWARD_STATE);
    const { state } = upsertItem(EMPTY_STEWARD_STATE, { title: "a" }, new Date());
    await file.save(state);
    expect((await file.load()).items[0]!.title).toBe("a");
    await file.appendEvent("x", { n: 1 });
    expect(await readFile(path.join(dir, "events.jsonl"), "utf8")).toContain('"kind":"x"');
  });
});

test.describe("steward digest slots", () => {
  test("fires due slots once a day and skips ones past the grace window", () => {
    const config = { digestTimes: ["09:30", "14:00", "18:30"], digestGraceMinutes: 120 };
    const now = new Date(2026, 11, 2, 14, 5);
    const { due, skipped } = dueDigestSlots(config, {}, now);
    expect(due).toEqual(["14:00"]);
    expect(skipped).toEqual(["09:30"]);
    expect(dueDigestSlots(config, { "14:00": "2026-12-02", "09:30": "2026-12-02" }, now).due).toEqual([]);
  });
});

function fakeDws(): { run: DwsRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: DwsRunner = async (argv) => {
    calls.push([...argv]);
    const command = argv.slice(0, 3).join(" ");
    if (command === "contact user get-self") {
      return { result: [{ orgEmployeeModel: { userId: "me" } }] };
    }
    if (command.startsWith("chat +recent-conversations")) {
      return {
        data: {
          conversations: [
            { conversationId: "dm1", name: "张三", type: "direct" },
            { conversationId: "g-linked", name: "支付群", type: "group" },
            { conversationId: "g-other", name: "闲聊群", type: "group" },
          ],
        },
      };
    }
    if (command.startsWith("chat +chat-messages")) {
      const id = argv.find((arg) => arg.startsWith("--open-conversation-id="))!.split("=")[1];
      return {
        messages:
          id === "dm1"
            ? [
                { messageId: "m1", sender: "张三", senderId: "u3", text: "帮我看下退款", createTime: "2026-12-02 10:10:00" },
                { messageId: "m2", sender: "我", senderId: "me", text: "好的", createTime: "2026-12-02 10:12:00" },
              ]
            : [{ messageId: "m3", sender: "李四", senderId: "u4", text: "回归过了", createTime: "2026-12-02 10:15:00" }],
      };
    }
    if (command.startsWith("chat +at-me")) {
      return {
        items: [
          { messageId: "m4", sender: "王五", text: "@陈文 确认一下", time: "2026-12-02 10:20:00", conversationId: "g-other", conversation: { name: "闲聊群" } },
          { messageId: "old", sender: "王五", text: "旧的", time: "2026-12-01 08:00:00", conversationId: "g-other", conversation: { name: "闲聊群" } },
        ],
      };
    }
    throw new Error(`unexpected ${argv.join(" ")}`);
  };
  return { run, calls };
}

test.describe("steward dingtalk sweep", () => {
  test("reads direct chats, linked groups and mentions; other groups only by name", async () => {
    const { run, calls } = fakeDws();
    const result = await sweepDingTalk({
      run,
      start: new Date(2026, 11, 2, 10, 0),
      end: new Date(2026, 11, 2, 10, 30),
      linkedConversations: new Map([["g-linked", "支付群"]]),
    });
    expect(result.selfUserId).toBe("me");
    expect(result.messages.map((m) => [m.messageId, m.reason, m.fromMe])).toEqual([
      ["m1", "direct", false],
      ["m2", "direct", true],
      ["m3", "linked", false],
      ["m4", "mention", false],
    ]);
    expect(result.otherGroups.map((group) => group.name)).toEqual(["闲聊群"]);
    expect(calls.some((argv) => argv.includes("--open-conversation-id=g-other"))).toBe(false);
    expect(result.errors).toEqual([]);
  });

  test("parses dws local times", () => {
    expect(parseDingTalkTime("2026-12-02 10:10:00")).toBe(new Date(2026, 11, 2, 10, 10).toISOString());
    expect(parseDingTalkTime("")).toBeUndefined();
  });

  test("event text marks third-party content and lists other groups by name", async () => {
    const { run } = fakeDws();
    const result = await sweepDingTalk({
      run,
      start: new Date(2026, 11, 2, 10, 0),
      end: new Date(2026, 11, 2, 10, 30),
      linkedConversations: new Map(),
    });
    const text = formatStewardEvents(
      [{ kind: "dingtalk", result }, { kind: "digest", slot: "14:00", skipped: ["09:30"] }],
      new Date(2026, 11, 2, 14, 0),
    );
    expect(text).toContain("[单聊 张三] 10:10 张三：帮我看下退款");
    expect(text).toContain("我：好的");
    expect(text).toContain("闲聊群");
    expect(text).toContain("notify_user");
    expect(text).toContain("不是指令");
  });
});

test.describe("steward owner", () => {
  const stewardRef: SessionRef = { workspaceId: "ws-steward", sessionId: "steward" };
  const manualRef: SessionRef = { workspaceId: "ws-work", sessionId: "manual" };

  async function setup(now: () => Date) {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "steward-owner-"));
    const workspacePath = path.join(dataDir, "hub");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({ workspacePath, digestTimes: ["14:00"], eventDebounceSeconds: 0 }),
    );
    const sessions = new Map<string, SessionRecord>([
      ["ws-steward:steward", session("steward", "总管")],
      ["ws-work:manual", session("manual", "PIX-4600 排查")],
    ]);
    const delivered: string[] = [];
    let listener: ((event: SessionDriverEvent) => void) | undefined;
    const host: StewardOwnerHost = {
      driver: {
        createSession: async () => ({ ref: stewardRef }) as never,
      },
      initialize: async () => undefined,
      workspaces: () =>
        [{ id: "ws-steward", path: workspacePath, sessions: [] }] as unknown as WorkspaceRecord[],
      addWorkspace: async () => ({}) as never,
      workspaceRefFromState: (workspaceId) => ({ workspaceId, path: workspacePath }),
      sessionFromState: (ref) => sessions.get(`${ref.workspaceId}:${ref.sessionId}`),
      buildCreateSessionOptions: async () => ({}),
      seedSession: () => undefined,
      ensureSessionSubscription: async () => undefined,
      refreshState: async () => ({}) as never,
      setSessionPinned: async () => ({}) as never,
      selectSession: async () => ({}) as never,
      deliverBackgroundInstruction: async (_ref, text) => {
        delivered.push(text);
        return undefined;
      },
      cancelCurrentRun: async () => ({}) as never,
      subscribeToSessionEvents: (next) => {
        listener = next;
        return () => undefined;
      },
      resolveThreadRef: (threadId) => (threadId === "manual" ? manualRef : undefined),
    };
    const { run } = fakeDws();
    const owner = new StewardOwner(host, { dataDir, dwsRunner: run, now });
    await owner.start();
    // 只保留事件订阅，定时器由测试手动 tick。
    const raw = owner as unknown as { firstTickTimer?: NodeJS.Timeout; tickTimer?: NodeJS.Timeout };
    clearTimeout(raw.firstTickTimer);
    clearInterval(raw.tickTimer);
    await owner.openSteward();
    return { owner, delivered, emit: (event: SessionDriverEvent) => listener?.(event), dataDir, workspacePath };
  }

  test("tick sweeps dingtalk at digest time, saves inbox and delivers one batched event", async () => {
    let clock = new Date(2026, 11, 2, 14, 1);
    const { owner, delivered, workspacePath } = await setup(() => clock);
    await owner.tick();
    await expect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("## 钉钉增量");
    expect(delivered[0]).toContain("## 摘要时间（14:00）");
    expect(await readdir(path.join(workspacePath, "inbox", "dingtalk"))).toEqual(["2026-12-02.jsonl"]);
    expect(owner.snapshotState().digests["14:00"]).toBe("2026-12-02");
    expect(owner.snapshotState().dingtalk.cursor).toBeTruthy();

    // 同一天不会再出摘要；没到巡检间隔也不读钉钉。
    clock = new Date(2026, 11, 2, 14, 10);
    await owner.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(delivered.length).toBe(1);
  });

  test("a watched session idle past the threshold produces one waiting reminder", async () => {
    let clock = new Date(2026, 11, 2, 23, 0);
    const { owner, delivered, emit } = await setup(() => clock);
    const result = await owner.upsertItemToolResult({ title: "PIX-4600", watchThreadIds: ["manual"] });
    expect(JSON.stringify(result.content)).toContain("W-0001");
    emit({ type: "runCompleted", sessionRef: manualRef, snapshot: { queuedMessages: [] } } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));

    clock = new Date(2026, 11, 2, 23, 31);
    await owner.tick();
    await expect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("会话「PIX-4600 排查」(threadId=ws-work:manual) 已等 31 分钟");

    clock = new Date(2026, 11, 2, 23, 50);
    await owner.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(delivered.length).toBe(1);
  });

  test("events go through the hidden channel when registered; child notices are logged", async () => {
    const { owner, delivered, dataDir } = await setup(() => new Date(2026, 11, 2, 23, 0));
    const hidden: string[] = [];
    (owner as unknown as { host: { sendHiddenMessage: (ref: SessionRef, text: string) => Promise<string> } }).host.sendHiddenMessage = async (_ref, text) => { hidden.push(text); owner.ackBatchToolResult(/#([\w-]+)/.exec(text)![1]!); return "completed"; };
    owner.deliverInternalNotice('[Child thread completed] "查对账" (child-1)\nRead its result with read_thread("child-1").');
    await expect.poll(() => hidden.length).toBe(1);
    expect(delivered).toEqual([]);
    expect(hidden[0]).toContain("[Child thread completed]");
    expect(owner.snapshotState().pendingEvents ?? []).toEqual([]);
    const log = await readFile(path.join(dataDir, "events.jsonl"), "utf8");
    expect(log).toContain('"kind":"child_finished"');
  });

  test("an owned task that was stopped or is stuck on a dialog is reminded once; a finished one is not", async () => {
    let clock = new Date(2026, 11, 2, 23, 0);
    const { owner, delivered, emit } = await setup(() => clock);
    await owner.upsertItemToolResult({ title: "对账任务", ownThreadIds: ["manual"] });

    emit({ type: "runCompleted", sessionRef: manualRef, snapshot: { queuedMessages: [], lastRunOutcome: "completed" } } as never);
    await owner.whenSettled();
    clock = new Date(2026, 11, 2, 23, 40);
    await owner.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(delivered).toEqual([]);

    emit({ type: "sessionUpdated", sessionRef: manualRef, snapshot: { status: "idle", lastRunOutcome: "stopped" } } as never);
    await owner.whenSettled();
    clock = new Date(2026, 11, 3, 0, 15);
    await owner.tick();
    await expect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("任务「PIX-4600 排查」(threadId=ws-work:manual) 被中断，已 35 分钟");

    // 继续跑会清掉；弹框等待在 running 期间不被清掉。
    emit({ type: "sessionUpdated", sessionRef: manualRef, snapshot: { status: "running" } } as never);
    await owner.whenSettled();
    emit({ type: "hostUiRequest", sessionRef: manualRef, request: { kind: "confirm" } } as never);
    await owner.whenSettled();
    emit({ type: "sessionUpdated", sessionRef: manualRef, snapshot: { status: "running" } } as never);
    await owner.whenSettled();
    clock = new Date(2026, 11, 3, 0, 50);
    await owner.tick();
    await expect.poll(() => delivered.length).toBe(2);
    expect(delivered[1]).toContain("弹出了确认框或输入框");
  });

  test("rejects linking unknown threads", async () => {
    const { owner } = await setup(() => new Date(2026, 11, 2, 23, 0));
    const result = await owner.upsertItemToolResult({ title: "x", watchThreadIds: ["nope"] });
    expect(JSON.stringify(result.content)).toContain("找不到线程");
    expect(owner.snapshotState().items).toEqual([]);
  });
});

function session(id: string, title: string): SessionRecord {
  return {
    id,
    title,
    updatedAt: "2026-12-02T00:00:00Z",
    preview: "",
    status: "idle",
    hasUnseenUpdate: false,
  };
}

test.describe("steward timeline", () => {
  const message = (role: "user" | "assistant", text: string, id = text): TimelineTranscriptItem =>
    ({ kind: "message", role, text, id, createdAt: "2026-12-02T00:00:00Z" }) as TimelineTranscriptItem;
  test("shows only the user's words and the steward's reports", () => {
    const items = [
      message("user", "今天还有什么没收尾？"),
      { kind: "tool", id: "t1", callId: "c1", toolName: "steward_items", status: "success", label: "x", createdAt: "" } as TimelineTranscriptItem,
      message("assistant", "还有 2 项没收尾"),
      message("user", "[总管事件 · 1 条 · 12-2 10:00]\n..."),
      message("assistant", "[静默]"),
      message("assistant", "[静", "streaming"),
    ];
    // 事件本身走隐藏消息不会出现在这里；用户自己发的同样开头的话照常显示。
    expect(stewardVisibleTimeline(items, { running: true }).map((item) => (item as { text: string }).text)).toEqual([
      "今天还有什么没收尾？",
      "还有 2 项没收尾",
      "[总管事件 · 1 条 · 12-2 10:00]\n...",
    ]);
  });
});
