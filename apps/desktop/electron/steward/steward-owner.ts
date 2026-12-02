import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type {
  CreateSessionOptions,
  SessionDriverEvent,
  SessionRef,
  SessionRunOutcome,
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
  type DingTalkSweepResult,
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
  type StewardDeliveryEffect,
  type StewardItem,
  type StewardPendingEvent,
  type StewardState,
  type StewardTaskWait,
  type StewardThreadLink,
} from "./steward-ledger";
import { formatStewardEvents, type StewardEvent } from "./steward-prompt";
import { CONFIRM_NEW_ACTION, type StewardItemToolInput } from "./steward-runtime";

export const STEWARD_SESSION_TITLE = "总管";
const TICK_MS = 60_000;
const FIRST_TICK_DELAY_MS = 15_000;
/** 防抖最多把最早那条事件拖这么久。 */
const MAX_EVENT_HOLD_MS = 10 * 60_000;
const FIRST_SWEEP_LOOKBACK_MS = 2 * 3600_000;
const RETRY_BASE_MS = 60_000;
const MAX_RETRY_DELAY_MS = 30 * 60_000;
const BUSY_RETRY_MS = 30_000;
const GIVE_UP_NOTICE_AFTER = 3;
const MAX_SEEN_MESSAGE_IDS = 5000;
/** 待投事件上限；超出时丢最旧的并留一条说明，防止总管长期不可用时账本无限增长。 */
const MAX_PENDING_EVENTS = 200;
const MAX_EVENT_MESSAGES = 100;
/** 一次投递的文本上限（字符），超出的事件留到下一次；单个事件超限也照样单独送。 */
const MAX_BATCH_CHARS = 60_000;
const MAX_EVENT_TEXT_CHARS = 500;
const MAX_EVENT_OTHER_GROUPS = 100;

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
  /**
   * 以 display:false 的自定义消息在空闲会话上开一轮，等这一轮结束并返回它自己的结果；
   * 忙时以 code SESSION_BUSY、已归档时以 SESSION_ARCHIVED 拒绝。
   */
  sendHiddenMessage?(sessionRef: SessionRef, text: string): Promise<SessionRunOutcome>;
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
  /** 会话当前是否还有没处理的确认框/输入框；不知道时返回 undefined。 */
  hasPendingDialog?(sessionRef: SessionRef): boolean | undefined;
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
  private notifiedGiveUp = false;
  private mutateTail: Promise<void> = Promise.resolve();
  private notifier: ((sessionRef: SessionRef, title: string, body: string) => void) | undefined;
  /** 你停掉送事件的那一轮后，只排了 30 分钟兜底；你一和总管说话就提前送。 */
  private waitingAfterStop = false;
  private flushDueAt = 0;
  /** 正在投递的批次：编号（含第几次）、稳定的投递 id（首条事件 id），以及总管是否已 steward_ack。 */
  private currentBatchId: string | undefined;
  private currentDeliveryId: string | undefined;
  private batchAcked = false;
  /** 失败退避期间最早可以再试的时间；新事件也不能让它提前。 */
  private retryNotBefore = 0;
  /** 正在投递的这批是第几次送、已经做过哪些动作（内存里同步更新，落盘异步，连续两次调用之间也拦得住）。 */
  private currentAttempt = 0;
  private currentEffects: StewardDeliveryEffect[] = [];
  /** 已放行、还没出结果的动作（tool:key）：执行前先占位，并行或紧接着的同一动作会被拦下。 */
  private claimedEffects = new Set<string>();
  /** flush 进行中又有人要求投递：结束后补一次，不让新事件的调度被吞掉。 */
  private flushRequested = false;
  /** 正在投递的事件 id；队列溢出时不丢它们，也不算进丢弃数。 */
  private inFlightIds: ReadonlySet<string> = new Set();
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
    if (existing) {
      this.resumePending();
      return this.host.selectSession(existing);
    }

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
    // 之前的总管被归档时留下的事件，交给新的总管。
    this.resumePending();
    return this.host.selectSession(session.ref);
  }

  private resumePending(): void {
    if (this.pending.length > 0) this.scheduleFlush(5_000);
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
  async deliverInternalNotice(text: string): Promise<void> {
    const firstLine = text.split("\n", 1)[0] ?? "";
    if (firstLine.startsWith("[Child thread")) {
      void this.ledger.appendEvent("child_finished", { notice: firstLine }).catch(() => undefined);
    }
    await this.enqueue({ kind: "notice", text }, true);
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
        // 开始盯的时候会话已经停着，说明它已经在等你，从现在开始计时；不必等它再跑完一轮。
        const at = this.now().toISOString();
        return threads
          .filter((link) => link.relation === "watched" && this.host.sessionFromState(link)?.status === "idle")
          .reduce(
            (state, ref) =>
              updateThreadLinks(state, ref, (link) =>
                link.relation === "watched" && !link.waitingSince ? { ...link, waitingSince: at } : link,
              ),
            result.state,
          );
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

  ackBatchToolResult(batchId: string): AgentToolResult<unknown> {
    if (batchId === this.currentBatchId) {
      this.batchAcked = true;
      return { content: [{ type: "text", text: "已确认，这批事件不会再重发。" }], details: { batchId } };
    }
    const text = this.currentBatchId
      ? `编号不对：当前正在处理的是 #${this.currentBatchId}，处理完请用这个编号确认。`
      : "现在没有待确认的事件批次（可能已经确认过），不需要再确认。";
    return { content: [{ type: "text", text }], details: { batchId, current: false, error: Boolean(this.currentBatchId) } };
  }

  /**
   * 处理事件期间总管执行的有副作用的动作记进这批的执行记录（落盘），
   * 重发时列给总管看，并用于挡掉重复通知、重复建事项。只读的工具不记。
   */
  recordToolEffect(
    toolName: string,
    input: Record<string, unknown>,
    resultText: string,
    isError: boolean,
    details?: unknown,
  ): void {
    const deliveryId = this.currentDeliveryId;
    if (!deliveryId || !isEffectTool(toolName)) return;
    // 结果出来了，不管成败都放开占位；失败的（包括工具自己报告的 details.error）不算做过。
    this.claimedEffects.delete(`${toolName}\u0000${effectKey(toolName, input)}`);
    const failed = isError || Boolean((details as { error?: unknown } | undefined)?.error);
    if (failed) return;
    const effect = describeEffect(toolName, input, resultText, details, this.now().toISOString());
    this.currentEffects.push(effect);
    this.mutateInBackground((state) => addDeliveryEffect(state, deliveryId, effect));
  }

  /**
   * 处理事件期间，有副作用的工具执行前先过这道闸：
   * 同一批里已经做过完全相同的动作直接拦下；重发时，派子任务、给线程发消息、MCP 写操作
   * 只要这批之前做过同类动作，就要求在内容里写明 [确认新操作] 才放行。
   */
  checkToolCall(toolName: string, input: Record<string, unknown>): { block: boolean; reason?: string } {
    if (!this.currentDeliveryId || !isEffectTool(toolName)) return { block: false };
    // 改已有事项（带 id）本身可重复，不拦。
    if (toolName === "steward_item" && input.id) return { block: false };
    const key = effectKey(toolName, input);
    const claim = `${toolName}\u0000${key}`;
    if (this.claimedEffects.has(claim)) {
      return { block: true, reason: "完全相同的操作正在执行，不要重复调用；等它的结果，接着处理别的。" };
    }
    const same = this.currentEffects.find((effect) => effect.tool === toolName && effect.key === key);
    if (same) {
      return {
        block: true,
        reason: `这批事件里已经做过完全相同的操作：${same.summary}。不要重复，接着处理没做完的，最后调用 steward_ack。`,
      };
    }
    const nonIdempotent = toolName === "create_child_thread" || toolName === "send_message_to_thread" || toolName.startsWith("mcp__");
    const sameKind = this.currentEffects.filter((effect) => effect.tool === toolName);
    if (this.currentAttempt > 1 && nonIdempotent && sameKind.length > 0 && !JSON.stringify(input).includes(CONFIRM_NEW_ACTION)) {
      return {
        block: true,
        reason: [
          "这批事件是重发，之前已经做过同类操作：",
          ...sameKind.map((effect) => `- ${effect.summary}`),
          `如果这次确实是另一件不同的事，在内容开头写上 ${CONFIRM_NEW_ACTION} 再调用；否则不要重复。`,
        ].join("\n"),
      };
    }
    this.claimedEffects.add(claim);
    return { block: false };
  }

  /** 当前这批事件里是否已经做过同样的动作（同一条通知）。 */
  isDuplicateEffect(tool: string, key: string): boolean {
    if (!this.currentDeliveryId) return false;
    return this.currentEffects.some((effect) => effect.tool === tool && effect.key === key.trim());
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
      // 总管空下来时把攒着的事件送进去。送事件那一轮的结果由 flush 自己处理；
      // 已经排了定时（防抖或失败退避）就不打乱它；你停掉后排的 30 分钟兜底除外，你一说话就送。
      if (
        (event.type === "runCompleted" || event.type === "runFailed") &&
        !this.flushing &&
        (!this.flushTimer || this.waitingAfterStop) &&
        this.pending.length > 0
      ) {
        this.scheduleFlush(1_000);
      }
      return;
    }
    // 先按事件类型过滤，高频的流式事件不进队列。
    if (
      event.type !== "runCompleted" &&
      event.type !== "runFailed" &&
      event.type !== "hostUiRequest" &&
      event.type !== "sessionUpdated"
    ) {
      return;
    }
    const stewardTask = Boolean(this.host.isStewardTask?.(event.sessionRef));
    const at = this.now().toISOString();
    // 归属判断、当前等待状态和修改都在同一次串行更新里基于最新账本做，避免和正在保存的修改错开。
    this.mutateInBackground((state) => applySessionEvent(state, event, stewardTask, at));
  }

  private isOwnedTask(state: StewardState, ref: SessionRef): boolean {
    return (
      Boolean(this.host.isStewardTask?.(ref)) ||
      findThreadLinks(state, ref).some(({ link }) => link.relation === "owned")
    );
  }

  /* ── 定时检查 ─────────────────────────────────────────── */

  async tick(): Promise<void> {
    if (this.stopped || this.ticking || !this.config?.enabled || !this.liveStewardSession()) return;
    this.ticking = true;
    try {
      const config = this.config;
      const now = this.now();
      // 钉钉巡检是外部调用，先在更新之外做完，只产出要并入的状态和事件。
      const sweep = await this.maybeSweep(now, dueDigestSlots(config, this.state.digests, now).due.length > 0);
      if (this.stopped) return;

      let produced: StewardEvent[] = [];
      let wantsDigest = false;
      // 唤醒、提醒、子任务等待、钉钉游标、摘要时段和待投事件都基于同一份最新账本算出并一次落盘。
      await this.mutate((state) => {
        const events: StewardEvent[] = [];
        const wakes = takeDueWakes(state, now);
        let next = wakes.state;
        events.push(...wakes.due.map((item): StewardEvent => ({ kind: "wake", item })));

        const waiting = this.collectWaitingReminders(now, next);
        const remindedAt = now.toISOString();
        next = waiting.reminded.reduce(
          (acc, ref) => updateThreadLinks(acc, ref, (link) => ({ ...link, remindedAt })),
          next,
        );
        events.push(...waiting.events);

        const tasks = this.collectTaskWaits(now, next);
        if (tasks.reminded.length > 0 || tasks.stale.length > 0) {
          const waits = { ...next.taskWaits };
          for (const key of tasks.reminded) if (waits[key]) waits[key] = { ...waits[key]!, remindedAt };
          for (const key of tasks.stale) delete waits[key];
          next = { ...next, taskWaits: waits };
        }
        events.push(...tasks.events);

        if (sweep) {
          next = { ...next, dingtalk: sweep.dingtalk(next.dingtalk) };
          events.push(...sweep.events);
        }

        const digests = dueDigestSlots(config, next.digests, now);
        wantsDigest = digests.due.length > 0;
        if (wantsDigest || digests.skipped.length > 0) {
          const today = localDateKey(now);
          next = {
            ...next,
            digests: {
              ...next.digests,
              ...Object.fromEntries([...digests.due, ...digests.skipped].map((slot) => [slot, today])),
            },
          };
        }
        if (wantsDigest) {
          events.push({ kind: "digest", slot: digests.due.join("、"), skipped: digests.skipped });
        }
        produced = events;
        return appendPending(next, events, this.inFlightIds);
      });
      if (sweep?.log) void this.ledger.appendEvent(sweep.log.kind, sweep.log.data).catch(() => undefined);
      if (produced.length > 0) {
        this.scheduleFlushFor(wantsDigest ? 1_000 : config.eventDebounceSeconds * 1000);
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

  /** 到点的子任务等待；已归档、已删除、不再属于总管、或弹框已处理的直接清掉。 */
  private collectTaskWaits(
    now: Date,
    state: StewardState,
  ): { readonly events: StewardEvent[]; readonly reminded: string[]; readonly stale: string[] } {
    const threshold = this.config!.waitingReminderMinutes * 60_000;
    const events: StewardEvent[] = [];
    const reminded: string[] = [];
    const stale: string[] = [];
    for (const [key, wait] of Object.entries(state.taskWaits ?? {})) {
      const session = this.host.sessionFromState(wait);
      const dialogGone = wait.reason === "dialog" && this.host.hasPendingDialog?.(wait) === false;
      if (!session || session.archivedAt || !this.isOwnedTask(state, wait) || dialogGone) {
        stale.push(key);
        continue;
      }
      if (wait.remindedAt) continue;
      const waitedMs = now.getTime() - Date.parse(wait.waitingSince);
      if (waitedMs < threshold) continue;
      events.push({
        kind: "task_waiting",
        threadId: key,
        threadTitle: session.title,
        minutes: Math.round(waitedMs / 60_000),
        reason: wait.reason,
      });
      reminded.push(key);
    }
    return { events, reminded, stale };
  }

  /**
   * 到巡检间隔或要出摘要时读一次钉钉。只读不改账本：返回要并入同一次落盘的钉钉状态和事件，
   * 由 tick 和其他消费状态一起提交。只有需要总管看的内容才变成事件。
   */
  private async maybeSweep(now: Date, force: boolean): Promise<SweepOutcome | undefined> {
    const config = this.config!.dingtalk;
    if (!config.enabled || this.sweeping) return undefined;
    const last = this.state.dingtalk.lastSweepAt ? Date.parse(this.state.dingtalk.lastSweepAt) : 0;
    const intervalDue = now.getTime() - last >= config.sweepMinutes * 60_000;
    if (!force && !(intervalDue && isWithinSweepWindow(config, now))) return undefined;
    const sweptAt = now.toISOString();

    const run = this.options.dwsRunner ?? this.createRunner();
    if (!run) {
      const firstTime = this.state.dingtalk.lastError !== "dws-missing";
      return {
        dingtalk: (current) => ({ ...current, lastSweepAt: sweptAt, lastError: "dws-missing" }),
        events: firstTime
          ? [{ kind: "notice", text: "## 钉钉巡检\n- ⚠️ 找不到 dws 命令行，钉钉巡检暂停。" }]
          : [],
      };
    }

    this.sweeping = true;
    try {
      const dingtalk = this.state.dingtalk;
      const cursor = dingtalk.cursor ? Date.parse(dingtalk.cursor) : undefined;
      const floor = now.getTime() - config.maxLookbackHours * 3600_000;
      const start = new Date(Math.max(cursor ?? now.getTime() - FIRST_SWEEP_LOOKBACK_MS, floor));
      const linked = linkedDingTalkConversations(this.state);
      const result = await sweepDingTalk({
        run,
        start,
        end: now,
        ...(dingtalk.selfUserId ? { selfUserId: dingtalk.selfUserId } : {}),
        linkedConversations: linked,
        seenMessageIds: new Set(dingtalk.seenMessageIds ?? []),
        ...(dingtalk.partialReadThrough ? { alreadyRead: dingtalk.partialReadThrough } : {}),
      });
      // 原文先落盘只作资料；重复写入同一条无害，不影响事件是否投递。
      await saveDingTalkInbox(
        path.join(this.config!.workspacePath, "inbox", "dingtalk"),
        result,
        config.inboxRetentionDays,
        now,
      );
      const newIds = result.messages.map((message) => message.messageId);
      const worthWaking =
        result.errors.length > 0 ||
        result.messages.some((message) => !message.fromMe || linked.has(message.conversationId));
      return {
        dingtalk: (current) => ({
          // 读不完整时游标原地不动，记住已读完的会话，下一轮接着读剩下的；已交出的消息靠 id 去重。
          // 第一轮就没读完时，把起点固定在这一轮的起点，不随时间往后滚。
          cursor: result.complete ? result.end : (current.cursor ?? result.start),
          ...(result.complete
            ? {}
            : { partialReadThrough: { ...current.partialReadThrough, ...result.readThrough } }),
          seenMessageIds: [...(current.seenMessageIds ?? []), ...newIds].slice(-MAX_SEEN_MESSAGE_IDS),
          lastSweepAt: sweptAt,
          ...(result.complete ? {} : { lastError: result.errors.join("；") }),
          ...((result.selfUserId ?? current.selfUserId)
            ? { selfUserId: result.selfUserId ?? current.selfUserId }
            : {}),
        }),
        // 没有要看的内容就不唤醒模型；出摘要时总要把这段增量带上。
        events: worthWaking || force ? splitSweep(result) : [],
        log: {
          kind: "dingtalk_sweep",
          data: {
            start: result.start,
            end: result.end,
            complete: result.complete,
            messages: result.messages.length,
            otherGroups: result.otherGroups.length,
            errors: result.errors,
          },
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 游标不动，下次从同一位置重读。
      return {
        dingtalk: (current) => ({ ...current, lastSweepAt: sweptAt, lastError: message }),
        events: [{ kind: "notice", text: `## 钉钉巡检\n- ⚠️ 本轮失败：${message}` }],
        log: { kind: "dingtalk_sweep_failed", data: { error: message } },
      };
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

  private enqueue(event: StewardEvent, urgent = false): Promise<void> {
    const queued = this.mutate((state) => appendPending(state, [event], this.inFlightIds));
    // 新事件也会把之前因你按了停止而暂停的事件一起带上。
    this.scheduleFlushFor(urgent ? 1_000 : this.config!.eventDebounceSeconds * 1000);
    return queued;
  }

  /** 防抖，但不把最早那条事件推过最长暂存时间。 */
  private scheduleFlushFor(delayMs: number): void {
    this.waitingAfterStop = false;
    const oldest = Math.min(Date.now(), ...this.pending.map((entry) => entry.at));
    const untilDeadline = oldest + MAX_EVENT_HOLD_MS - Date.now();
    this.scheduleFlush(Math.max(0, Math.min(delayMs, untilDeadline)));
  }

  /** 只会把下一次投递提前，不会推后：新事件的定时不会被 30 分钟兜底或失败退避盖掉。 */
  private scheduleFlush(delayMs: number): void {
    if (this.stopped) return;
    const dueAt = Date.now() + delayMs;
    if (this.flushTimer && this.flushDueAt <= dueAt) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushDueAt = dueAt;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delayMs);
  }

  /**
   * 把待投事件合成一条，只在总管空闲时开一轮送进去，并以这一轮自己的结果为准：
   * 只有“完成”才出队；被你停止的先放着，等下一个新事件或你再和总管说话时一起送；
   * 失败的退避重试。任何情况都不靠超时猜测成功。
   */
  private async flush(): Promise<void> {
    // 先占锁再做任何等待，两个 flush 不会同时穿过；进行中被要求投递就记下，结束后补。
    if (this.stopped) return;
    if (this.flushing) {
      this.flushRequested = true;
      return;
    }
    this.flushing = true;
    this.flushRequested = false;
    this.waitingAfterStop = false;
    let next: { readonly delayMs: number } | undefined;
    try {
      await this.mutateTail;
      const steward = this.liveStewardSession();
      if (!steward || this.pending.length === 0) return;
      if (Date.now() < this.retryNotBefore) {
        // 失败退避还没到点：新事件也不能让它提前。
        next = { delayMs: this.retryNotBefore - Date.now() };
        return;
      }
      if (this.host.sessionFromState(steward)?.status === "running") {
        // 总管正在跑（你在和它对话）：等它这一轮结束（runCompleted 会再触发），兜底定时再看。
        next = { delayMs: BUSY_RETRY_MS };
        return;
      }
      // 按字数分批：一次只送放得下的那些，剩下的紧接着下一次送，避免一个超大请求整批失败。
      const batch = takeBatch(this.pending);
      const dropped = this.state.droppedEventCount ?? 0;
      const events = batch.map((entry) => entry.event as StewardEvent);
      if (dropped > 0) {
        events.unshift({
          kind: "notice",
          text: `## 积压\n- 总管长时间没能处理事件，累计有 ${dropped} 条较早的事件被丢弃，请结合钉钉原文（inbox/dingtalk）核对。`,
        });
      }
      const ids = new Set(batch.map((entry) => entry.id));
      const firstId = batch[0]!.id;
      // 送过几次和上次做过的动作都从落盘的记录里取，重启后也不丢。
      const previous = this.state.deliveries?.[firstId];
      const attempt = (previous?.attempts ?? 0) + 1;
      try {
        await this.mutate((state) => ({
          ...state,
          deliveries: {
            ...state.deliveries,
            [firstId]: { attempts: attempt, effects: state.deliveries?.[firstId]?.effects ?? [] },
          },
        }));
      } catch (error) {
        // 记不下第几次就先不送，按失败退避再试，不能卡住也不能每秒重试。
        console.error("[steward] 投递记录落盘失败", error);
        next = { delayMs: this.failureBackoff() };
        return;
      }
      const batchId = `${firstId.slice(0, 8)}-${attempt}`;
      const text = formatStewardEvents(
        events,
        this.now(),
        batchId,
        attempt,
        (previous?.effects ?? []).map((effect) => effect.summary),
      );
      this.inFlightIds = ids;
      this.currentBatchId = batchId;
      this.currentDeliveryId = firstId;
      this.currentAttempt = attempt;
      this.currentEffects = [...(previous?.effects ?? [])];
      this.batchAcked = false;
      const kinds = events.map((event) => event.kind);

      let outcome: SessionRunOutcome | "busy" | "archived";
      let failure: string | undefined;
      try {
        outcome = await this.sendToSteward(steward, text);
      } catch (error) {
        const code = (error as { code?: string }).code;
        outcome = code === "SESSION_BUSY" ? "busy" : code === "SESSION_ARCHIVED" ? "archived" : "failed";
        failure = error instanceof Error ? error.message : String(error);
      } finally {
        this.currentBatchId = undefined;
        this.currentDeliveryId = undefined;
        this.currentAttempt = 0;
        this.currentEffects = [];
        this.claimedEffects = new Set();
      }

      // 只有总管调用了 steward_ack 才算处理完，和这一轮怎么结束无关（截断后恢复、扩展让它继续跑都不影响）。
      // 正常结束但没确认（漏了、或被你插话后只回答了你）不算，留着重发，不悄悄丢掉。
      if (outcome === "completed" && !this.batchAcked) {
        outcome = "incomplete";
        failure = "这一轮结束了但没有调用 steward_ack";
      }
      if (this.batchAcked) {
        try {
          await this.mutate((state) => {
            const { [firstId]: _done, ...deliveries } = state.deliveries ?? {};
            return {
              ...state,
              pendingEvents: (state.pendingEvents ?? []).filter((entry) => !ids.has(entry.id)),
              droppedEventCount: Math.max(0, (state.droppedEventCount ?? 0) - dropped),
              deliveries,
            };
          });
          // 出队真正写进磁盘后才清零失败计数，持续写盘失败时退避会正常拉长。
          this.deliveryFailures = 0;
          this.notifiedGiveUp = false;
          this.retryNotBefore = 0;
          void this.ledger.appendEvent("events_delivered", { kinds, acked: this.batchAcked }).catch(() => undefined);
          // 这一批之外还有（分批剩下的，或送的过程中新来的），紧接着送。
          if (this.pending.length > 0) next = { delayMs: 1_000 };
        } catch (error) {
          // 已处理完但出队没写进磁盘：这批还在队列里，按退避再试（会以重发形式送达，执行记录会挡住重复动作）。
          console.error("[steward] 出队落盘失败", error);
          next = { delayMs: this.failureBackoff() };
        } finally {
          // 出队写盘之后才放开：这之前队列溢出也不会把它们当成丢弃。
          this.inFlightIds = new Set();
        }
        return;
      }
      this.inFlightIds = new Set();
      void this.ledger
        .appendEvent("events_not_delivered", { kinds, outcome, error: failure })
        .catch(() => undefined);
      if (outcome === "busy") {
        next = { delayMs: BUSY_RETRY_MS };
        return;
      }
      if (outcome === "stopped" || outcome === "archived") {
        // 你按了停止，或总管线程被归档：事件留着，不马上重来；有新事件、你再和总管说话
        // （它的一轮结束）或下次启动时一起送，都没有的话 30 分钟后再试一次，避免一直卡着。
        next = { delayMs: MAX_RETRY_DELAY_MS };
        this.waitingAfterStop = true;
        return;
      }
      // 失败或没处理完：退避重试（最长 30 分钟一次）；连续失败几次后提醒你一次。
      this.deliveryFailures += 1;
      if (this.deliveryFailures >= GIVE_UP_NOTICE_AFTER && !this.notifiedGiveUp) {
        this.notifiedGiveUp = true;
        this.notifier?.(steward, STEWARD_SESSION_TITLE, "总管连续多次处理失败，事件还在排队，请打开看看。");
      }
      next = { delayMs: this.retryDelay() };
    } finally {
      this.flushing = false;
      this.inFlightIds = new Set();
      // 进行中被要求过投递（例如你停掉时正好来了新事件），马上补送；失败退避中则不提前，避免频繁重试。
      const failing = this.deliveryFailures > 0;
      if (this.flushRequested && this.pending.length > 0 && !failing) {
        this.scheduleFlush(1_000);
      }
      this.flushRequested = false;
      if (next) this.scheduleFlush(next.delayMs);
    }
  }

  /** 记一次失败并返回下次重试的等待时间。 */
  private failureBackoff(): number {
    this.deliveryFailures += 1;
    return this.retryDelay();
  }

  private retryDelay(): number {
    const delayMs = Math.min(MAX_RETRY_DELAY_MS, RETRY_BASE_MS * 2 ** (Math.max(1, this.deliveryFailures) - 1));
    this.retryNotBefore = Date.now() + delayMs;
    return delayMs;
  }

  private async sendToSteward(steward: SessionRef, text: string): Promise<SessionRunOutcome> {
    // 老的总管线程可能从没定过模型（创建后还没人发过消息），先补上默认模型再唤起。
    const config = this.host.sessionFromState(steward)?.config;
    const fallback = this.host.defaultModel?.();
    if (!config?.provider && fallback && this.host.setSessionModel) {
      await this.host.setSessionModel(steward, fallback.provider, fallback.modelId);
    }
    if (this.host.sendHiddenMessage) return this.host.sendHiddenMessage(steward, text);
    // 没有隐藏通道（只在测试替身里）时没法拿到确认，按送达处理。
    await this.host.deliverBackgroundInstruction(steward, text);
    this.batchAcked = true;
    return "completed";
  }

  /* ── 状态 ─────────────────────────────────────────────── */

  /**
   * 账本修改完全串行：每次都基于上一次成功落盘的状态计算，落盘成功后才换进内存。
   * 失败的那次直接抛给调用方（工具据此回复“没有记下”），也不会混进后面的写入。
   */
  private mutate(update: (state: StewardState) => StewardState): Promise<void> {
    const run = async () => {
      const previous = this.state;
      const next = update(previous);
      if (next === previous) return;
      await this.ledger.save(next);
      this.state = next;
    };
    const result = this.mutateTail.then(run, run);
    this.mutateTail = result.catch(() => undefined);
    return result;
  }

  private mutateInBackground(update: (state: StewardState) => StewardState): void {
    this.mutate(update).catch((error: unknown) => console.error("[steward] 账本保存失败", error));
  }

  /** 测试用：等所有已排队的账本修改落盘。 */
  whenSettled(): Promise<void> {
    return this.mutateTail;
  }

  /** 测试用。 */
  snapshotState(): StewardState {
    return this.state;
  }
}

interface SweepOutcome {
  readonly dingtalk: (current: StewardState["dingtalk"]) => StewardState["dingtalk"];
  readonly events: readonly StewardEvent[];
  readonly log?: { readonly kind: string; readonly data: Record<string, unknown> };
}

/**
 * 一轮的消息全部交给总管，不丢；量大时拆成几条事件。正文截短后再落盘，
 * 总管需要全文时按 messageId 去钉钉或 inbox 里查。
 */
function splitSweep(result: DingTalkSweepResult): StewardEvent[] {
  const messages = result.messages.map((message) => ({
    ...message,
    text:
      message.text.length > MAX_EVENT_TEXT_CHARS
        ? `${message.text.slice(0, MAX_EVENT_TEXT_CHARS)}…`
        : message.text,
  }));
  const chunks: (typeof messages)[] = [];
  for (let i = 0; i < messages.length; i += MAX_EVENT_MESSAGES) {
    chunks.push(messages.slice(i, i + MAX_EVENT_MESSAGES));
  }
  if (chunks.length === 0) chunks.push([]);
  return chunks.map((chunk, index) => ({
    kind: "dingtalk",
    result: {
      ...result,
      messages: chunk,
      // 群名单和错误只随第一条带一次。
      otherGroups: index === 0 ? result.otherGroups.slice(0, MAX_EVENT_OTHER_GROUPS) : [],
      errors: index === 0 ? result.errors : [],
    },
  }));
}

/** 一个会话事件对账本的影响：子任务等待和手动盯梢都在这里，基于传入的最新状态判断。 */
function applySessionEvent(
  state: StewardState,
  event: SessionDriverEvent,
  stewardTask: boolean,
  at: string,
): StewardState {
  const ref = event.sessionRef;
  let next = state;
  const owned =
    stewardTask || findThreadLinks(state, ref).some(({ link }) => link.relation === "owned");
  if (owned) next = applyTaskWait(next, event, at);
  if (event.type !== "runCompleted" && event.type !== "sessionUpdated") return next;
  const watched = findThreadLinks(next, ref).some(({ link }) => link.relation === "watched");
  if (!watched) return next;
  if (event.type === "runCompleted") {
    if ((event.snapshot.queuedMessages?.length ?? 0) > 0) return next;
    return updateThreadLinks(next, ref, (link) =>
      link.relation === "watched" ? { ...link, waitingSince: at, remindedAt: undefined } : link,
    );
  }
  if (event.snapshot.status === "running") {
    return updateThreadLinks(next, ref, (link) => ({
      ...link,
      waitingSince: undefined,
      remindedAt: undefined,
    }));
  }
  return next;
}

/**
 * 子任务正常完成或失败时，编排层会通知总管；被中断、没给出回复、或弹框等人操作时不会，
 * 这里记下来，停够时间后提醒总管转告你。
 */
function applyTaskWait(state: StewardState, event: SessionDriverEvent, at: string): StewardState {
  const key = `${event.sessionRef.workspaceId}:${event.sessionRef.sessionId}`;
  const current = state.taskWaits?.[key];
  const setWait = (reason: StewardTaskWait["reason"]): StewardState => ({
    ...state,
    taskWaits: { ...state.taskWaits, [key]: { ...event.sessionRef, reason, waitingSince: at } },
  });
  if (event.type === "hostUiRequest") {
    const kind = event.request.kind;
    return (kind === "confirm" || kind === "input" || kind === "select") && current?.reason !== "dialog"
      ? setWait("dialog")
      : state;
  }
  if (event.type === "runCompleted") {
    if ((event.snapshot.queuedMessages?.length ?? 0) > 0) return state;
    const outcome = event.snapshot.lastRunOutcome;
    if (outcome === "stopped" || outcome === "incomplete") return setWait(outcome);
    return withoutTaskWait(state, key);
  }
  if (event.type === "runFailed") return withoutTaskWait(state, key);
  if (event.type === "sessionUpdated") {
    const { status, lastRunOutcome } = event.snapshot;
    if (status === "running") {
      // 你或总管让它继续跑了。弹框等待期间会话本来就是 running，不能据此清掉。
      return current && current.reason !== "dialog" ? withoutTaskWait(state, key) : state;
    }
    if (status === "idle" && (lastRunOutcome === "stopped" || lastRunOutcome === "incomplete") && !current) {
      // Stop 掉的回合 driver 只发 sessionUpdated，不发 runCompleted。
      return setWait(lastRunOutcome);
    }
  }
  return state;
}

function withoutTaskWait(state: StewardState, key: string): StewardState {
  if (!state.taskWaits?.[key]) return state;
  const { [key]: _removed, ...rest } = state.taskWaits;
  return { ...state, taskWaits: rest };
}

function appendPending(
  state: StewardState,
  events: readonly StewardEvent[],
  inFlight: ReadonlySet<string> = new Set(),
): StewardState {
  if (events.length === 0) return state;
  const at = Date.now();
  let pending = [
    ...(state.pendingEvents ?? []),
    ...events.map((event) => ({ id: randomUUID(), at, event })),
  ];
  let droppedEventCount = state.droppedEventCount ?? 0;
  if (pending.length > MAX_PENDING_EVENTS) {
    // 丢最旧的、且不在投递中的；累计条数单独记账，下次送达时一并告诉总管。
    let excess = pending.length - MAX_PENDING_EVENTS;
    pending = pending.filter((entry) => {
      if (excess === 0 || inFlight.has(entry.id)) return true;
      excess -= 1;
      droppedEventCount += 1;
      return false;
    });
  }
  // 被挤掉的事件对应的投递记录一并清掉，账本不留孤儿。
  const liveIds = new Set(pending.map((entry) => entry.id));
  const deliveries = Object.fromEntries(
    Object.entries(state.deliveries ?? {}).filter(([id]) => liveIds.has(id)),
  );
  return {
    ...state,
    pendingEvents: pending,
    ...(droppedEventCount > 0 ? { droppedEventCount } : {}),
    ...(state.deliveries ? { deliveries } : {}),
  };
}

const EFFECT_TOOLS = new Set([
  "steward_item",
  "create_child_thread",
  "send_message_to_thread",
  "notify_user",
  "stop_thread",
  "archive_child_threads",
]);

/** 有副作用的工具：总管专用和线程编排工具，以及 MCP 的写操作（例如钉钉 write_execute）。 */
function isEffectTool(toolName: string): boolean {
  return EFFECT_TOOLS.has(toolName) || (toolName.startsWith("mcp__") && /write|send|create|delete/i.test(toolName));
}


/** 判断“完全相同的动作”用的键：只看决定这次动作做什么的那几个参数。 */
function effectKey(toolName: string, input: Record<string, unknown>): string {
  const text = (value: unknown) =>
    typeof value === "string" ? stripConfirmMarker(value).replace(/\s+/g, " ").trim() : "";
  switch (toolName) {
    case "notify_user":
      return text(input.message);
    case "steward_item":
      // 新建事项只有标题、备注、来源等全部一样才算同一个动作；只是同标题的不同事项照常新建。
      return input.id ? `id:${text(input.id)}` : stableJson(input);
    case "create_child_thread":
      return text(input.prompt);
    case "send_message_to_thread":
      return `${text(input.thread_id)}\n${text(input.message)}`;
    case "stop_thread":
      return text(input.thread_id);
    case "archive_child_threads":
      return Array.isArray(input.thread_ids) ? [...input.thread_ids].map(String).sort().join(",") : "";
    default:
      return stableJson(input);
  }
}

/** 按键排序、递归的 JSON，嵌套字段也参与比较；字符串里的 [确认新操作] 标记不算内容。 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  if (typeof value === "string") return JSON.stringify(stripConfirmMarker(value).replace(/\s+/g, " ").trim());
  return JSON.stringify(value ?? null);
}

export function stripConfirmMarker(value: string): string {
  return value.split(CONFIRM_NEW_ACTION).join("").trim();
}

function describeEffect(
  toolName: string,
  input: Record<string, unknown>,
  resultText: string,
  details: unknown,
  at: string,
): StewardDeliveryEffect {
  const clip = (value: unknown) => {
    const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  };
  const firstLine = clip(resultText.split("\n", 1)[0]);
  const key = effectKey(toolName, input);
  switch (toolName) {
    case "notify_user":
      return { tool: toolName, key, summary: `已发通知：${clip(input.message)}`, at };
    case "steward_item": {
      const item = (details as { item?: { id?: string }; created?: boolean } | undefined) ?? {};
      return {
        tool: toolName,
        key,
        ...(item.created && item.item?.id ? { itemId: item.item.id } : {}),
        summary: firstLine || `已${input.id ? "更新" : "新建"}事项：${clip(input.title ?? input.id)}`,
        at,
      };
    }
    case "create_child_thread":
      return { tool: toolName, key, summary: `已派子任务：${clip(input.prompt)}（${firstLine}）`, at };
    case "send_message_to_thread":
      return { tool: toolName, key, summary: `已给线程 ${String(input.thread_id ?? "")} 发消息：${clip(input.message)}`, at };
    default:
      return { tool: toolName, key, summary: `已执行 ${toolName}：${firstLine}`, at };
  }
}

function addDeliveryEffect(state: StewardState, deliveryId: string, effect: StewardDeliveryEffect): StewardState {
  const current = state.deliveries?.[deliveryId] ?? { attempts: 1, effects: [] };
  return {
    ...state,
    deliveries: {
      ...state.deliveries,
      [deliveryId]: { ...current, effects: [...current.effects, effect].slice(-200) },
    },
  };
}

/** 从队首取一批：按顺序装到字数上限为止，至少一条。 */
function takeBatch(pending: readonly StewardPendingEvent[]): StewardPendingEvent[] {
  const batch: StewardPendingEvent[] = [];
  let chars = 0;
  for (const entry of pending) {
    const size = JSON.stringify(entry.event).length;
    if (batch.length > 0 && chars + size > MAX_BATCH_CHARS) break;
    batch.push(entry);
    chars += size;
  }
  return batch;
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
