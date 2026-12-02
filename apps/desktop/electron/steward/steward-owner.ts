import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type {
  CreateSessionOptions,
  SessionDriverEvent,
  SessionRef,
  SessionSnapshot,
  WorkspaceRef,
} from "@pi-gui/session-driver";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type {
  DesktopAppState,
  SessionRecord,
  WorkspaceRecord,
} from "../../contracts/desktop-state";
import type { RefreshStateOptions } from "../application/refresh-state-options";
import {
  dueDigestSlots,
  isWithinSweepWindow,
  loadStewardConfig,
  localDateKey,
  type StewardConfig,
} from "./steward-config";
import {
  createDwsRunner,
  resolveDwsBin,
  saveDingTalkInbox,
  sweepDingTalk,
  type DwsRunner,
} from "./steward-dingtalk";
import {
  EMPTY_STEWARD_STATE,
  StewardLedgerFile,
  findThreadLinks,
  linkedDingTalkConversations,
  listItems,
  takeDueWakes,
  updateThreadLinks,
  upsertItem,
  type StewardItem,
  type StewardPendingEvent,
  type StewardState,
  type StewardThreadLink,
} from "./steward-ledger";
import { formatStewardEvents, type StewardEvent } from "./steward-prompt";
import type { StewardItemToolInput } from "./steward-runtime";

export const STEWARD_SESSION_TITLE = "总管";
const TICK_MS = 60_000;
const FIRST_TICK_DELAY_MS = 15_000;
/** 总管一直在忙时，事件最多攒这么久就排进它的队列。 */
const MAX_EVENT_HOLD_MS = 10 * 60_000;
const FIRST_SWEEP_LOOKBACK_MS = 2 * 3600_000;
const MAX_DELIVERY_RETRIES = 3;
const RETRY_BASE_MS = 60_000;
const MAX_SEEN_MESSAGE_IDS = 2000;

/** 送给总管的事件消息类型：display:false，模型能读到，界面不显示。 */
export const STEWARD_EVENT_MESSAGE_TYPE = "pi-gui.steward-event";

export interface StewardOwnerHost {
  readonly driver: Pick<PiSdkDriver, "createSession">;
  initialize(): Promise<void>;
  workspaces(): readonly WorkspaceRecord[];
  addWorkspace(workspacePath: string): Promise<DesktopAppState>;
  workspaceRefFromState(workspaceId: string): WorkspaceRef | undefined;
  sessionFromState(sessionRef: SessionRef): SessionRecord | undefined;
  buildCreateSessionOptions(workspaceId: string): Promise<CreateSessionOptions | undefined>;
  seedSession(snapshot: SessionSnapshot): void;
  ensureSessionSubscription(sessionRef: SessionRef): Promise<void>;
  /** 你的默认模型。总管常被后台事件唤起，等不到你第一次发消息时才定模型。 */
  defaultModel?(): { readonly provider: string; readonly modelId: string; readonly thinkingLevel?: string } | undefined;
  setSessionModel?(sessionRef: SessionRef, provider: string, modelId: string): Promise<unknown>;
  /** 以 display:false 的自定义消息送给会话：空闲时开一轮，忙时排在本轮之后。 */
  sendHiddenMessage?(sessionRef: SessionRef, text: string): Promise<void>;
  refreshState(options?: RefreshStateOptions): Promise<DesktopAppState>;
  setSessionPinned(sessionRef: SessionRef, pinned: boolean): Promise<DesktopAppState>;
  selectSession(sessionRef: SessionRef): Promise<DesktopAppState>;
  /** 没有隐藏通道时（测试替身）的退路：作为一条普通消息送进去。 */
  deliverBackgroundInstruction(sessionRef: SessionRef, text: string): Promise<string | undefined>;
  cancelCurrentRun(sessionRef: SessionRef): Promise<DesktopAppState>;
  subscribeToSessionEvents(listener: (event: SessionDriverEvent) => void): () => void;
  /** 按 list_threads 给出的 thread id、session id 或子线程 id 找到会话。 */
  resolveThreadRef(threadId: string): SessionRef | undefined;
  /** 这个会话是不是总管派出的子任务线程。 */
  isStewardTask?(sessionRef: SessionRef): boolean;
  /** 总管线程变化时通知界面（界面据此只显示总管的汇报）。 */
  onStewardSessionChanged?(): void;
}

export interface StewardOwnerOptions {
  readonly dataDir: string;
  /** 测试注入；默认按配置或 PATH 找 dws。 */
  readonly dwsRunner?: DwsRunner;
  readonly now?: () => Date;
}

export class StewardOwner {
  private config: StewardConfig | undefined;
  private state: StewardState = EMPTY_STEWARD_STATE;
  private disabledReason: string | undefined;
  private readonly ledger: StewardLedgerFile;
  private loaded: Promise<void> | undefined;
  private tickTimer: NodeJS.Timeout | undefined;
  private firstTickTimer: NodeJS.Timeout | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private stopEvents: (() => void) | undefined;
  private stopped = false;
  private sweeping = false;
  private flushing = false;
  private ticking = false;
  private deliveryFailures = 0;
  private runRetries = 0;
  private lastDeliveredAt = 0;
  private readonly failedRunIds = new Set<string>();
  private lastFailureAt = 0;
  private saveTail: Promise<void> = Promise.resolve();
  private notifier: ((sessionRef: SessionRef, title: string, body: string) => void) | undefined;
  private readonly now: () => Date;

  constructor(
    private readonly host: StewardOwnerHost,
    private readonly options: StewardOwnerOptions,
  ) {
    this.ledger = new StewardLedgerFile(options.dataDir);
    this.now = options.now ?? (() => new Date());
  }

  /* ── 生命周期 ─────────────────────────────────────────── */

  async start(): Promise<void> {
    await this.load();
    if (!this.config?.enabled || this.disabledReason) return;
    this.stopped = false;
    this.stopEvents = this.host.subscribeToSessionEvents((event) => this.handleSessionEvent(event));
    this.firstTickTimer = setTimeout(() => void this.tick(), FIRST_TICK_DELAY_MS);
    this.tickTimer = setInterval(() => void this.tick(), TICK_MS);
    // 上次退出前没送出去的事件，启动后接着送。
    if (this.pending.length > 0) this.scheduleFlush(FIRST_TICK_DELAY_MS);
    this.host.onStewardSessionChanged?.();
  }

  stop(): void {
    this.stopped = true;
    this.stopEvents?.();
    this.stopEvents = undefined;
    for (const timer of [this.tickTimer, this.firstTickTimer, this.flushTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.tickTimer = this.firstTickTimer = this.flushTimer = undefined;
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      this.config = await loadStewardConfig(this.options.dataDir);
      try {
        this.state = await this.ledger.load();
      } catch (error) {
        // 账本损坏时不覆盖它，总管整体停用（定时、菜单、工具都拒绝），等人工修复。
        this.disabledReason = error instanceof Error ? error.message : String(error);
        console.error("[steward] 账本无法读取，总管停用", error);
      }
    })();
    return this.loaded;
  }

  /* ── 总管线程 ─────────────────────────────────────────── */

  isStewardSession(ref: SessionRef | undefined): boolean {
    if (this.disabledReason) return false;
    const steward = this.state.stewardSession;
    return Boolean(
      ref && steward && steward.workspaceId === ref.workspaceId && steward.sessionId === ref.sessionId,
    );
  }

  /** 给界面用：当前总管线程的 `workspaceId:sessionId`。 */
  stewardSessionKey(): string | undefined {
    const ref = this.disabledReason ? undefined : this.state.stewardSession;
    return ref ? `${ref.workspaceId}:${ref.sessionId}` : undefined;
  }

  /** 打开总管线程；没有就在总管目录里新建并置顶。 */
  async openSteward(): Promise<DesktopAppState> {
    await this.host.initialize();
    await this.load();
    if (this.disabledReason) throw new Error(`总管已停用：${this.disabledReason}`);
    const config = this.config!;
    const existing = this.liveStewardSession();
    if (existing) return this.host.selectSession(existing);

    await mkdir(config.workspacePath, { recursive: true });
    let workspace = this.findWorkspace(config.workspacePath);
    if (!workspace) {
      await this.host.addWorkspace(config.workspacePath);
      workspace = this.findWorkspace(config.workspacePath);
    }
    if (!workspace) throw new Error(`无法打开总管目录：${config.workspacePath}`);
    const workspaceRef = this.host.workspaceRefFromState(workspace.id);
    if (!workspaceRef) throw new Error(`未知工作区：${workspace.id}`);

    const createOptions = (await this.host.buildCreateSessionOptions(workspace.id)) ?? {};
    const fallback = this.host.defaultModel?.();
    const session = await this.host.driver.createSession(workspaceRef, {
      ...(fallback
        ? {
            initialModel: { provider: fallback.provider, modelId: fallback.modelId },
            ...(fallback.thinkingLevel ? { initialThinkingLevel: fallback.thinkingLevel } : {}),
          }
        : {}),
      ...createOptions,
      title: STEWARD_SESSION_TITLE,
    });
    this.host.seedSession(session);
    await this.host.ensureSessionSubscription(session.ref);
    await this.mutate((state) => ({ ...state, stewardSession: session.ref }));
    await this.ledger.appendEvent("steward_session_created", { sessionRef: session.ref });
    this.host.onStewardSessionChanged?.();
    await this.host.refreshState({ clearLastError: true, persistState: false, emitState: false });
    await this.host.setSessionPinned(session.ref, true);
    return this.host.selectSession(session.ref);
  }

  private liveStewardSession(): SessionRef | undefined {
    if (this.disabledReason) return undefined;
    const ref = this.state.stewardSession;
    if (!ref) return undefined;
    const session = this.host.sessionFromState(ref);
    return session && !session.archivedAt ? ref : undefined;
  }

  private findWorkspace(workspacePath: string): WorkspaceRecord | undefined {
    // 工作区登记的是真实路径（如 /private/var/...），两边都解析软链再比。
    const target = realPath(workspacePath);
    return this.host.workspaces().find((workspace) => realPath(workspace.path) === target);
  }

  /** 系统通知出口，由 main 接到 NotificationManager；只在总管多次失败放弃时用。 */
  setNotifier(notifier: (sessionRef: SessionRef, title: string, body: string) => void): void {
    this.notifier = notifier;
  }

  /* ── 隐藏消息通道 ─────────────────────────────────────── */

  /**
   * 别处（例如子线程完成通知）要送给总管的内部消息：进同一个事件队列，
   * 和其他事件合并、落盘，界面上不显示。
   */
  deliverInternalNotice(text: string): void {
    const firstLine = text.split("\n", 1)[0] ?? "";
    if (firstLine.startsWith("[Child thread")) {
      void this.ledger.appendEvent("child_finished", { notice: firstLine }).catch(() => undefined);
    }
    this.enqueue({ kind: "notice", text }, true);
  }

  private async sendToSteward(steward: SessionRef, text: string): Promise<void> {
    // 老的总管线程可能从没定过模型（创建后还没人发过消息），先补上默认模型再唤起。
    const config = this.host.sessionFromState(steward)?.config;
    const fallback = this.host.defaultModel?.();
    if (!config?.provider && fallback && this.host.setSessionModel) {
      await this.host.setSessionModel(steward, fallback.provider, fallback.modelId);
    }
    if (this.host.sendHiddenMessage) {
      await this.host.sendHiddenMessage(steward, text);
      return;
    }
    await this.host.deliverBackgroundInstruction(steward, text);
  }

  /* ── 工具 ─────────────────────────────────────────────── */

  async listItemsToolResult(input: {
    readonly status?: StewardItem["status"];
    readonly includeClosed?: boolean;
  }): Promise<AgentToolResult<unknown>> {
    await this.load();
    const items = listItems(this.state, input);
    const text =
      items.length === 0
        ? "账本里没有符合条件的事项。"
        : items.map((item) => formatItemLine(item, (ref) => this.threadTitle(ref))).join("\n");
    return { content: [{ type: "text", text }], details: { items } };
  }

  async upsertItemToolResult(input: StewardItemToolInput): Promise<AgentToolResult<unknown>> {
    await this.load();
    try {
      if (this.disabledReason) throw new Error(`总管已停用：${this.disabledReason}`);
      const threads = [
        ...this.resolveLinks(input.ownThreadIds ?? [], "owned"),
        ...this.resolveLinks(input.watchThreadIds ?? [], "watched"),
      ];
      let result: ReturnType<typeof upsertItem> | undefined;
      // 落盘成功才算记下了，失败会抛出并回滚内存。
      await this.mutate((state) => {
        result = upsertItem(
          state,
          {
            ...(input.id ? { id: input.id } : {}),
            ...(input.title ? { title: input.title } : {}),
            ...(input.status ? { status: input.status } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
            ...(input.nextWakeAt !== undefined ? { nextWakeAt: input.nextWakeAt } : {}),
            addThreads: threads,
            addDingTalk: input.dingtalk ?? [],
          },
          this.now(),
        );
        return result.state;
      });
      const { item, created } = result!;
      await this.ledger.appendEvent(created ? "item_created" : "item_updated", { item });
      return {
        content: [
          {
            type: "text",
            text: `${created ? "已新建" : "已更新"}：${formatItemLine(item, (ref) => this.threadTitle(ref))}`,
          },
        ],
        details: { item, created },
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `没有记下：${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        details: { error: true },
      };
    }
  }

  async stopThreadToolResult(threadId: string): Promise<AgentToolResult<unknown>> {
    const ref = this.host.resolveThreadRef(threadId);
    if (!ref) {
      return { content: [{ type: "text", text: `找不到线程：${threadId}` }], details: { error: true } };
    }
    if (this.isStewardSession(ref)) {
      return { content: [{ type: "text", text: "不能停总管自己。" }], details: { error: true } };
    }
    const session = this.host.sessionFromState(ref);
    if (session?.status !== "running") {
      return { content: [{ type: "text", text: `「${session?.title ?? threadId}」没有在运行。` }], details: {} };
    }
    await this.host.cancelCurrentRun(ref);
    await this.ledger.appendEvent("thread_stopped", { sessionRef: ref });
    return { content: [{ type: "text", text: `已停止「${session.title}」。` }], details: { sessionRef: ref } };
  }

  recordNotify(message: string): void {
    void this.ledger.appendEvent("notify_user", { message }).catch(() => undefined);
  }

  private resolveLinks(
    threadIds: readonly string[],
    relation: StewardThreadLink["relation"],
  ): StewardThreadLink[] {
    return threadIds.map((threadId) => {
      const ref = this.host.resolveThreadRef(threadId);
      if (!ref) throw new Error(`找不到线程：${threadId}（用 list_threads 返回的 id）`);
      if (this.isStewardSession(ref)) throw new Error("总管线程本身不能挂到事项上。");
      return { ...ref, relation };
    });
  }

  private threadTitle(ref: SessionRef): string {
    return this.host.sessionFromState(ref)?.title ?? ref.sessionId;
  }

  /* ── 会话事件 ─────────────────────────────────────────── */

  private handleSessionEvent(event: SessionDriverEvent): void {
    if (this.isStewardSession(event.sessionRef)) {
      this.handleStewardRunEnd(event);
      return;
    }
    // 先按事件类型过滤，高频的流式事件不走后面的查找。
    if (
      (event.type === "runCompleted" ||
        event.type === "runFailed" ||
        event.type === "hostUiRequest" ||
        event.type === "sessionUpdated") &&
      this.isOwnedTask(event.sessionRef)
    ) {
      this.trackTaskWait(event);
    }
    if (event.type !== "runCompleted" && event.type !== "sessionUpdated") return;
    const links = findThreadLinks(this.state, event.sessionRef).filter(
      ({ link }) => link.relation === "watched",
    );
    if (links.length === 0) return;
    const at = this.now().toISOString();
    if (event.type === "runCompleted") {
      if ((event.snapshot.queuedMessages?.length ?? 0) > 0) return;
      this.mutateInBackground((state) =>
        updateThreadLinks(state, event.sessionRef, (link) =>
          link.relation === "watched" ? { ...link, waitingSince: at, remindedAt: undefined } : link,
        ),
      );
    } else if (event.snapshot.status === "running") {
      this.mutateInBackground((state) =>
        updateThreadLinks(state, event.sessionRef, (link) => ({
          ...link,
          waitingSince: undefined,
          remindedAt: undefined,
        })),
      );
    }
  }

  private isOwnedTask(ref: SessionRef): boolean {
    return (
      Boolean(this.host.isStewardTask?.(ref)) ||
      findThreadLinks(this.state, ref).some(({ link }) => link.relation === "owned")
    );
  }

  /**
   * 子任务正常完成或失败时，编排层会通知总管；被中断、没给出回复、或弹框等人操作时不会，
   * 这里记下来，停够时间后提醒总管转告你。
   */
  private trackTaskWait(event: SessionDriverEvent): void {
    const key = `${event.sessionRef.workspaceId}:${event.sessionRef.sessionId}`;
    const current = this.state.taskWaits?.[key];
    const setWait = (reason: "stopped" | "incomplete" | "dialog") =>
      this.mutateInBackground((state) => ({
        ...state,
        taskWaits: {
          ...state.taskWaits,
          [key]: { ...event.sessionRef, reason, waitingSince: this.now().toISOString() },
        },
      }));
    const clearWait = () => {
      if (!current) return;
      this.mutateInBackground((state) => {
        const { [key]: _removed, ...rest } = state.taskWaits ?? {};
        return { ...state, taskWaits: rest };
      });
    };
    if (event.type === "hostUiRequest") {
      const kind = event.request.kind;
      if ((kind === "confirm" || kind === "input" || kind === "select") && current?.reason !== "dialog") {
        setWait("dialog");
      }
    } else if (event.type === "runCompleted") {
      if ((event.snapshot.queuedMessages?.length ?? 0) > 0) return;
      const outcome = event.snapshot.lastRunOutcome;
      if (outcome === "stopped" || outcome === "incomplete") setWait(outcome);
      else clearWait();
    } else if (event.type === "runFailed") {
      clearWait();
    } else if (
      event.type === "sessionUpdated" &&
      event.snapshot.status === "running" &&
      current &&
      current.reason !== "dialog"
    ) {
      // 你或总管让它继续跑了。弹框等待期间会话本来就是 running，不能据此清掉。
      clearWait();
    }
  }

  /**
   * 总管处理事件的那一轮如果因模型请求失败而结束，事件还在它的上下文里但没人处理；
   * 过一会儿补一条提醒让它重做，次数有限，避免网络长时间不通时刷屏。
   */
  private handleStewardRunEnd(event: SessionDriverEvent): void {
    if (event.type !== "runCompleted" && event.type !== "runFailed") return;
    const failed = event.type === "runFailed" || event.snapshot.lastRunOutcome === "failed";
    if (!failed) {
      this.runRetries = 0;
      // 总管空下来时把攒着的事件送进去。
      if (this.pending.length > 0) this.scheduleFlush(1_000);
      return;
    }
    // 同一次失败会同时报 runFailed 和 runCompleted(failed)，按 runId 只算一次；没有 runId 时退回时间窗。
    if (event.runId) {
      if (this.failedRunIds.has(event.runId)) return;
      this.failedRunIds.add(event.runId);
      if (this.failedRunIds.size > 100) this.failedRunIds.clear();
    } else if (Date.now() - this.lastFailureAt < 5_000) {
      return;
    }
    this.lastFailureAt = Date.now();
    if (Date.now() - this.lastDeliveredAt >= MAX_EVENT_HOLD_MS) return;
    if (this.runRetries >= MAX_DELIVERY_RETRIES) {
      if (this.runRetries === MAX_DELIVERY_RETRIES) {
        this.runRetries += 1;
        this.notifier?.(event.sessionRef, STEWARD_SESSION_TITLE, "总管连续多次处理失败，请打开看看。");
      }
      return;
    }
    this.runRetries += 1;
    void this.ledger.appendEvent("steward_run_failed", { attempt: this.runRetries }).catch(() => undefined);
    this.pushPending({
      kind: "notice",
      text: "## 重试\n- 上一轮处理 [总管事件] 时模型请求失败，请重新处理上面那条未处理的事件。",
    });
    this.scheduleFlush(RETRY_BASE_MS * 2 ** (this.runRetries - 1));
  }

  /* ── 定时检查 ─────────────────────────────────────────── */

  async tick(): Promise<void> {
    if (this.stopped || this.ticking || !this.config?.enabled || !this.liveStewardSession()) return;
    this.ticking = true;
    try {
      const now = this.now();
      const events: StewardEvent[] = [];

      let due: readonly StewardItem[] = [];
      const wakes = takeDueWakes(this.state, now);
      due = wakes.due;

      const waiting = this.collectWaitingReminders(now, wakes.state);
      const taskWaits = this.collectTaskWaits(now);
      events.push(
        ...due.map((item): StewardEvent => ({ kind: "wake", item })),
        ...waiting.events,
        ...taskWaits.events,
      );

      const digests = dueDigestSlots(this.config, this.state.digests, now);
      const wantsDigest = digests.due.length > 0;
      const sweep = await this.maybeSweep(now, wantsDigest);
      if (sweep) events.push(sweep);
      if (wantsDigest) {
        events.push({ kind: "digest", slot: digests.due.join("、"), skipped: digests.skipped });
      }

      // 消费状态（清掉唤醒、记下提醒和摘要时段）和待投事件同一次落盘，中途退出也不会丢提醒。
      const today = localDateKey(now);
      const remindedAt = now.toISOString();
      await this.mutate((state) => {
        let next = takeDueWakes(state, now).state;
        next = waiting.reminded.reduce(
          (acc, ref) => updateThreadLinks(acc, ref, (link) => ({ ...link, remindedAt })),
          next,
        );
        if (taskWaits.reminded.length > 0) {
          const waits = { ...next.taskWaits };
          for (const key of taskWaits.reminded) {
            if (waits[key]) waits[key] = { ...waits[key]!, remindedAt };
          }
          next = { ...next, taskWaits: waits };
        }
        if (wantsDigest || digests.skipped.length > 0) {
          next = {
            ...next,
            digests: {
              ...next.digests,
              ...Object.fromEntries([...digests.due, ...digests.skipped].map((slot) => [slot, today])),
            },
          };
        }
        return appendPending(next, events);
      });
      if (events.length > 0) {
        this.scheduleFlushFor(wantsDigest ? 1_000 : this.config.eventDebounceSeconds * 1000);
      }
    } catch (error) {
      console.error("[steward] tick failed", error);
    } finally {
      this.ticking = false;
    }
  }

  private collectWaitingReminders(
    now: Date,
    state: StewardState,
  ): { readonly events: StewardEvent[]; readonly reminded: SessionRef[] } {
    const threshold = this.config!.waitingReminderMinutes * 60_000;
    const events: StewardEvent[] = [];
    const reminded: SessionRef[] = [];
    for (const item of listItems(state)) {
      for (const link of item.threads) {
        if (link.relation !== "watched" || !link.waitingSince || link.remindedAt) continue;
        const waitedMs = now.getTime() - Date.parse(link.waitingSince);
        if (waitedMs < threshold) continue;
        events.push({
          kind: "waiting",
          item,
          // 别的项目的线程只认 workspaceId:sessionId，直接给完整 id 方便 read_thread。
          threadId: `${link.workspaceId}:${link.sessionId}`,
          threadTitle: this.threadTitle(link),
          minutes: Math.round(waitedMs / 60_000),
        });
        reminded.push(link);
      }
    }
    return { events, reminded };
  }

  private collectTaskWaits(now: Date): { readonly events: StewardEvent[]; readonly reminded: string[] } {
    const threshold = this.config!.waitingReminderMinutes * 60_000;
    const events: StewardEvent[] = [];
    const reminded: string[] = [];
    for (const [key, wait] of Object.entries(this.state.taskWaits ?? {})) {
      if (wait.remindedAt) continue;
      const waitedMs = now.getTime() - Date.parse(wait.waitingSince);
      if (waitedMs < threshold) continue;
      events.push({
        kind: "task_waiting",
        threadId: key,
        threadTitle: this.threadTitle(wait),
        minutes: Math.round(waitedMs / 60_000),
        reason: wait.reason,
      });
      reminded.push(key);
    }
    return { events, reminded };
  }

  /** 到巡检间隔或要出摘要时读一次钉钉；只有需要总管看的内容才变成事件。 */
  private async maybeSweep(now: Date, force: boolean): Promise<StewardEvent | undefined> {
    const config = this.config!.dingtalk;
    if (!config.enabled || this.sweeping) return undefined;
    const last = this.state.dingtalk.lastSweepAt ? Date.parse(this.state.dingtalk.lastSweepAt) : 0;
    const intervalDue = now.getTime() - last >= config.sweepMinutes * 60_000;
    if (!force && !(intervalDue && isWithinSweepWindow(config, now))) return undefined;

    const run = this.options.dwsRunner ?? this.createRunner();
    if (!run) {
      if (this.state.dingtalk.lastError !== "dws-missing") {
        await this.mutate((state) => ({
          ...state,
          dingtalk: { ...state.dingtalk, lastSweepAt: now.toISOString(), lastError: "dws-missing" },
        }));
        return { kind: "notice", text: "## 钉钉巡检\n- ⚠️ 找不到 dws 命令行，钉钉巡检暂停。" };
      }
      return undefined;
    }

    this.sweeping = true;
    try {
      const cursor = this.state.dingtalk.cursor ? Date.parse(this.state.dingtalk.cursor) : undefined;
      const floor = now.getTime() - config.maxLookbackHours * 3600_000;
      const start = new Date(Math.max(cursor ?? now.getTime() - FIRST_SWEEP_LOOKBACK_MS, floor));
      const result = await sweepDingTalk({
        run,
        start,
        end: now,
        ...(this.state.dingtalk.selfUserId ? { selfUserId: this.state.dingtalk.selfUserId } : {}),
        linkedConversations: linkedDingTalkConversations(this.state),
        seenMessageIds: new Set(this.state.dingtalk.seenMessageIds ?? []),
      });
      if (this.stopped) return undefined;
      await saveDingTalkInbox(
        path.join(this.config!.workspacePath, "inbox", "dingtalk"),
        result,
        config.inboxRetentionDays,
        now,
      );
      const seen = [
        ...(this.state.dingtalk.seenMessageIds ?? []),
        ...result.messages.map((message) => message.messageId),
      ].slice(-MAX_SEEN_MESSAGE_IDS);
      await this.mutate((state) => ({
        ...state,
        dingtalk: {
          // 有会话没读成功时游标原地不动，下一轮重读这段窗口，已交出的消息靠 seenMessageIds 去重。
          ...(result.complete ? { cursor: result.end } : state.dingtalk.cursor ? { cursor: state.dingtalk.cursor } : {}),
          seenMessageIds: seen,
          lastSweepAt: now.toISOString(),
          ...(result.complete ? {} : { lastError: result.errors.join("；") }),
          ...((result.selfUserId ?? state.dingtalk.selfUserId)
            ? { selfUserId: result.selfUserId ?? state.dingtalk.selfUserId }
            : {}),
        },
      }));
      await this.ledger.appendEvent("dingtalk_sweep", {
        start: result.start,
        end: result.end,
        complete: result.complete,
        messages: result.messages.length,
        otherGroups: result.otherGroups.length,
        errors: result.errors,
      });
      // 没有要看的内容就不唤醒模型；出摘要时总要把这段增量带上。
      // 你自己的发言只在事项群里才值得看，用来判断事项是否已回复。
      const linked = linkedDingTalkConversations(this.state);
      const worthWaking =
        result.errors.length > 0 ||
        result.messages.some((message) => !message.fromMe || linked.has(message.conversationId));
      return worthWaking || force ? { kind: "dingtalk", result } : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 游标不动，下次从同一位置重读。
      await this.mutate((state) => ({
        ...state,
        dingtalk: { ...state.dingtalk, lastSweepAt: now.toISOString(), lastError: message },
      })).catch(() => undefined);
      await this.ledger.appendEvent("dingtalk_sweep_failed", { error: message }).catch(() => undefined);
      return { kind: "notice", text: `## 钉钉巡检\n- ⚠️ 本轮失败：${message}` };
    } finally {
      this.sweeping = false;
    }
  }

  private createRunner(): DwsRunner | undefined {
    const bin = resolveDwsBin(this.config!.dingtalk.dwsBin);
    return bin ? createDwsRunner(bin, this.options.dataDir) : undefined;
  }

  /* ── 事件投递 ─────────────────────────────────────────── */

  /** 测试和诊断用：待投事件（已落盘）。 */
  get pending(): readonly StewardPendingEvent[] {
    return this.state.pendingEvents ?? [];
  }

  private enqueue(event: StewardEvent, urgent = false): void {
    this.pushPending(event);
    this.scheduleFlushFor(urgent ? 1_000 : this.config!.eventDebounceSeconds * 1000);
  }

  private pushPending(event: StewardEvent): void {
    this.mutateInBackground((state) => appendPending(state, [event]));
  }

  /** 防抖，但不把最早那条事件推过最长暂存时间。 */
  private scheduleFlushFor(delayMs: number): void {
    const oldest = Math.min(...this.pending.map((entry) => entry.at));
    const untilDeadline = Number.isFinite(oldest)
      ? oldest + MAX_EVENT_HOLD_MS - Date.now()
      : delayMs;
    this.scheduleFlush(Math.max(0, Math.min(delayMs, untilDeadline)));
  }

  private scheduleFlush(delayMs: number): void {
    if (this.stopped) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delayMs);
  }

  private async flush(): Promise<void> {
    if (this.stopped || this.flushing) return;
    const steward = this.liveStewardSession();
    const batch = this.pending;
    if (!steward || batch.length === 0) return;
    const oldest = Math.min(...batch.map((entry) => entry.at));
    // 总管正在跑时先攒着，它这一轮结束（runCompleted）后一起送；攒太久就直接排队。
    if (
      this.host.sessionFromState(steward)?.status === "running" &&
      Date.now() - oldest < MAX_EVENT_HOLD_MS
    ) {
      this.scheduleFlush(Math.min(60_000, oldest + MAX_EVENT_HOLD_MS - Date.now()));
      return;
    }
    const text = formatStewardEvents(
      batch.map((entry) => entry.event as StewardEvent),
      this.now(),
    );
    const ids = new Set(batch.map((entry) => entry.id));
    const kinds = batch.map((entry) => (entry.event as StewardEvent).kind);
    this.flushing = true;
    try {
      await this.sendToSteward(steward, text);
      this.deliveryFailures = 0;
      this.lastDeliveredAt = Date.now();
      await this.mutate((state) => ({
        ...state,
        pendingEvents: (state.pendingEvents ?? []).filter((entry) => !ids.has(entry.id)),
      })).catch((error: unknown) => console.error("[steward] 出队落盘失败", error));
      void this.ledger.appendEvent("events_delivered", { kinds }).catch(() => undefined);
    } catch (error) {
      // 没送出去：事件留在队列里退避重试，超过次数才放弃，避免一次网络错误丢摘要和提醒。
      this.deliveryFailures += 1;
      const message = error instanceof Error ? error.message : String(error);
      void this.ledger
        .appendEvent("events_delivery_failed", { kinds, attempt: this.deliveryFailures, error: message })
        .catch(() => undefined);
      if (this.deliveryFailures > MAX_DELIVERY_RETRIES) {
        console.error("[steward] 事件多次投递失败，已放弃", error);
        this.deliveryFailures = 0;
        this.mutateInBackground((state) => ({
          ...state,
          pendingEvents: (state.pendingEvents ?? []).filter((entry) => !ids.has(entry.id)),
        }));
      } else {
        this.scheduleFlush(RETRY_BASE_MS * 2 ** (this.deliveryFailures - 1));
      }
    } finally {
      this.flushing = false;
    }
  }

  /* ── 状态 ─────────────────────────────────────────────── */

  /**
   * 内存先改、再按顺序落盘；落盘失败时把这次改动从内存里撤回并抛出，
   * 调用方据此不向模型确认“已记下”。
   */
  private async mutate(update: (state: StewardState) => StewardState): Promise<void> {
    const previous = this.state;
    const next = update(previous);
    if (next === previous) return;
    this.state = next;
    const saved = this.saveTail.then(() => this.ledger.save(next));
    this.saveTail = saved.catch(() => undefined);
    try {
      await saved;
    } catch (error) {
      if (this.state === next) this.state = previous;
      throw error;
    }
  }

  private mutateInBackground(update: (state: StewardState) => StewardState): void {
    this.mutate(update).catch((error: unknown) => console.error("[steward] 账本保存失败", error));
  }

  /** 测试用。 */
  snapshotState(): StewardState {
    return this.state;
  }
}

function appendPending(state: StewardState, events: readonly StewardEvent[]): StewardState {
  if (events.length === 0) return state;
  const at = Date.now();
  return {
    ...state,
    pendingEvents: [
      ...(state.pendingEvents ?? []),
      ...events.map((event) => ({ id: randomUUID(), at, event })),
    ],
  };
}

function realPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function formatItemLine(item: StewardItem, title: (ref: SessionRef) => string): string {
  const parts = [`${item.id} [${item.status}] ${item.title}`];
  if (item.note) parts.push(`备注：${item.note}`);
  if (item.dueAt) parts.push(`截止 ${formatTime(item.dueAt)}`);
  if (item.nextWakeAt) parts.push(`下次复查 ${formatTime(item.nextWakeAt)}`);
  if (item.threads.length > 0) {
    parts.push(
      `会话：${item.threads
        .map(
          (link) =>
            `${link.relation === "owned" ? "任务" : "盯"}「${title(link)}」(threadId=${link.workspaceId}:${link.sessionId})`,
        )
        .join("，")}`,
    );
  }
  if (item.dingtalk.length > 0) {
    parts.push(`钉钉：${item.dingtalk.map((link) => link.conversationName ?? link.conversationId).join("，")}`);
  }
  return parts.join("；");
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return `${date.getMonth() + 1}-${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
