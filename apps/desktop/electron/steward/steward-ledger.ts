import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { SessionRef } from "@pi-gui/session-driver";
import { readJsonWithBackup, writeFileAtomicQueued } from "../persistence/atomic-file-write";

/**
 * 总管账本：事项、会话关联与钉钉巡检游标。状态文件整体原子写入，动作流水只追加到
 * events.jsonl，便于事后回看总管做过什么，而不必让模型记住。
 */

export const STEWARD_ITEM_STATUSES = [
  "open",
  "waiting_me",
  "waiting_others",
  "done",
  "dropped",
] as const;
export type StewardItemStatus = (typeof STEWARD_ITEM_STATUSES)[number];

export interface StewardThreadLink {
  readonly workspaceId: string;
  readonly sessionId: string;
  /** owned：总管派出的任务线程；watched：你自己开的会话，总管只负责盯。 */
  readonly relation: "owned" | "watched";
  /** 会话一轮结束后开始等你回复的时间；你再发消息或它再跑起来就清掉。 */
  readonly waitingSince?: string;
  readonly remindedAt?: string;
}

export interface StewardDingTalkLink {
  readonly conversationId: string;
  readonly conversationName?: string;
  readonly messageId?: string;
}

export interface StewardItem {
  readonly id: string;
  readonly title: string;
  readonly status: StewardItemStatus;
  readonly note?: string;
  readonly dueAt?: string;
  /** 一次性唤醒时间，到点后总管会收到一条事件，随后清空。 */
  readonly nextWakeAt?: string;
  readonly threads: readonly StewardThreadLink[];
  readonly dingtalk: readonly StewardDingTalkLink[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string;
}

export interface StewardDingTalkState {
  /** 上次完整巡检覆盖到的时间（不含），下次从这里接着读；有会话读失败时不前进。 */
  readonly cursor?: string;
  /** 最近已交给总管的消息 id，游标没前进时重读同一窗口，靠它去重。 */
  readonly seenMessageIds?: readonly string[];
  /** 游标没前进期间已经读完的会话（conversationId → 读到的时间），下一轮跳过它们接着读剩下的。 */
  readonly partialReadThrough?: Readonly<Record<string, string>>;
  readonly selfUserId?: string;
  readonly lastSweepAt?: string;
  readonly lastError?: string;
}

/** 已生成、还没确认送到总管的事件；落盘是为了重启后不丢提醒。 */
export interface StewardPendingEvent {
  readonly id: string;
  /** 入队时间（epoch 毫秒），用来算最长暂存时间。 */
  readonly at: number;
  readonly event: unknown;
}

export interface StewardState {
  readonly version: 1;
  readonly stewardSession?: SessionRef;
  readonly nextItemNumber: number;
  readonly items: readonly StewardItem[];
  readonly dingtalk: StewardDingTalkState;
  /** 每个摘要时段最后一次触发的本地日期，防止同一天重复触发。 */
  readonly digests: Readonly<Record<string, string>>;
  readonly pendingEvents?: readonly StewardPendingEvent[];
  /** 待投事件超上限时累计丢掉的条数，送达时告诉总管后清零。 */
  readonly droppedEventCount?: number;
  /**
   * 还没确认处理完的投递（按首条事件 id）：送过几次、处理过程中已经做过哪些有副作用的动作。
   * 落盘是为了重启或重发时让总管知道“上次已经做了什么”，并在代码层挡掉重复通知和重复建事项。
   */
  readonly deliveries?: Readonly<Record<string, StewardDelivery>>;
  /** 总管派出的任务卡住等你（被中断、没给出回复、弹框等你操作），按 `workspaceId:sessionId` 记。 */
  readonly taskWaits?: Readonly<Record<string, StewardTaskWait>>;
}

export interface StewardDeliveryEffect {
  readonly tool: string;
  readonly summary: string;
  /** 判断“完全相同的动作”用的键（通知正文、事项标题、子任务内容等）。 */
  readonly key?: string;
  /** steward_item 新建时实际建出的事项编号，去重时只返回这一条。 */
  readonly itemId?: string;
  readonly at: string;
}

export interface StewardDelivery {
  readonly attempts: number;
  readonly effects: readonly StewardDeliveryEffect[];
}

export interface StewardTaskWait {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly reason: "stopped" | "incomplete" | "dialog";
  readonly waitingSince: string;
  readonly remindedAt?: string;
}

export const EMPTY_STEWARD_STATE: StewardState = {
  version: 1,
  nextItemNumber: 1,
  items: [],
  dingtalk: {},
  digests: {},
};

export interface StewardItemPatch {
  readonly id?: string;
  readonly title?: string;
  readonly status?: StewardItemStatus;
  readonly note?: string;
  readonly dueAt?: string | null;
  readonly nextWakeAt?: string | null;
  readonly addThreads?: readonly Omit<StewardThreadLink, "waitingSince" | "remindedAt">[];
  readonly addDingTalk?: readonly StewardDingTalkLink[];
}

export function isOpenStatus(status: StewardItemStatus): boolean {
  return status !== "done" && status !== "dropped";
}

export function formatItemId(n: number): string {
  return `W-${String(n).padStart(4, "0")}`;
}

/** 新建或更新事项；id 为空时新建，title 必填。 */
export function upsertItem(
  state: StewardState,
  patch: StewardItemPatch,
  now: Date,
): { readonly state: StewardState; readonly item: StewardItem; readonly created: boolean } {
  const at = now.toISOString();
  const existing = patch.id ? state.items.find((item) => item.id === patch.id) : undefined;
  if (patch.id && !existing) {
    throw new Error(`未知事项：${patch.id}`);
  }
  if (!existing && !patch.title?.trim()) {
    throw new Error("新建事项需要 title。");
  }
  const base: StewardItem = existing ?? {
    id: formatItemId(state.nextItemNumber),
    title: patch.title!.trim(),
    status: "open",
    threads: [],
    dingtalk: [],
    createdAt: at,
    updatedAt: at,
  };
  const status = patch.status ?? base.status;
  const item: StewardItem = withoutUndefined({
    ...base,
    title: patch.title?.trim() || base.title,
    status,
    note: patch.note === undefined ? base.note : patch.note.trim() || undefined,
    dueAt: nullable(patch.dueAt, base.dueAt),
    nextWakeAt: nullable(patch.nextWakeAt, base.nextWakeAt),
    threads: mergeThreads(base.threads, patch.addThreads ?? []),
    dingtalk: mergeDingTalk(base.dingtalk, patch.addDingTalk ?? []),
    updatedAt: at,
    closedAt: isOpenStatus(status) ? undefined : (base.closedAt ?? at),
  });
  const items = existing
    ? state.items.map((entry) => (entry.id === item.id ? item : entry))
    : [...state.items, item];
  return {
    state: {
      ...state,
      items,
      nextItemNumber: existing ? state.nextItemNumber : state.nextItemNumber + 1,
    },
    item,
    created: !existing,
  };
}

/** 到点的一次性唤醒：返回到期事项，并把它们的 nextWakeAt 清掉。 */
export function takeDueWakes(
  state: StewardState,
  now: Date,
): { readonly state: StewardState; readonly due: readonly StewardItem[] } {
  const due = state.items.filter(
    (item) =>
      isOpenStatus(item.status) && item.nextWakeAt && Date.parse(item.nextWakeAt) <= now.getTime(),
  );
  if (due.length === 0) return { state, due };
  const dueIds = new Set(due.map((item) => item.id));
  return {
    state: {
      ...state,
      items: state.items.map((item) =>
        dueIds.has(item.id) ? withoutUndefined({ ...item, nextWakeAt: undefined }) : item,
      ),
    },
    due,
  };
}

/** 未关闭事项下挂的会话，按会话找回事项。 */
export function findThreadLinks(
  state: StewardState,
  ref: SessionRef,
): readonly { readonly item: StewardItem; readonly link: StewardThreadLink }[] {
  const found: { item: StewardItem; link: StewardThreadLink }[] = [];
  for (const item of state.items) {
    if (!isOpenStatus(item.status)) continue;
    for (const link of item.threads) {
      if (link.workspaceId === ref.workspaceId && link.sessionId === ref.sessionId) {
        found.push({ item, link });
      }
    }
  }
  return found;
}

export function updateThreadLinks(
  state: StewardState,
  ref: SessionRef,
  update: (link: StewardThreadLink) => StewardThreadLink,
): StewardState {
  let changed = false;
  const items = state.items.map((item) => {
    if (!isOpenStatus(item.status)) return item;
    const threads = item.threads.map((link) => {
      if (link.workspaceId !== ref.workspaceId || link.sessionId !== ref.sessionId) return link;
      const next = withoutUndefined(update(link));
      if (JSON.stringify(next) !== JSON.stringify(link)) changed = true;
      return next;
    });
    return threads === item.threads ? item : { ...item, threads };
  });
  return changed ? { ...state, items } : state;
}

/** 未关闭事项里关联的钉钉会话，巡检时这些群要读正文。 */
export function linkedDingTalkConversations(state: StewardState): ReadonlyMap<string, string> {
  const linked = new Map<string, string>();
  for (const item of state.items) {
    if (!isOpenStatus(item.status)) continue;
    for (const link of item.dingtalk) {
      linked.set(link.conversationId, link.conversationName ?? item.title);
    }
  }
  return linked;
}

export function listItems(
  state: StewardState,
  filter: { readonly includeClosed?: boolean; readonly status?: StewardItemStatus } = {},
): readonly StewardItem[] {
  return state.items.filter((item) => {
    if (filter.status) return item.status === filter.status;
    return filter.includeClosed || isOpenStatus(item.status);
  });
}

// 工具约定是带时区的 ISO 8601；Date.parse 会接受 "12/02/2026" 这类按本机时区猜的写法，先挡掉。
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function nullable(value: string | null | undefined, fallback: string | undefined) {
  if (value === null) return undefined;
  if (value === undefined) return fallback;
  const parsed = ZONED_ISO.test(value.trim()) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new Error(`时间格式无效：${value}（用 ISO 8601，例如 2026-12-02T15:00:00+08:00）`);
  }
  return new Date(parsed).toISOString();
}

function mergeThreads(
  current: readonly StewardThreadLink[],
  added: readonly Omit<StewardThreadLink, "waitingSince" | "remindedAt">[],
): readonly StewardThreadLink[] {
  const next = [...current];
  for (const link of added) {
    const index = next.findIndex(
      (entry) => entry.workspaceId === link.workspaceId && entry.sessionId === link.sessionId,
    );
    // 已是 owned 的任务线程不降级为 watched。
    if (index < 0) next.push({ ...link });
    else if (link.relation === "owned") next[index] = { ...next[index]!, relation: "owned" };
  }
  return next;
}

function mergeDingTalk(
  current: readonly StewardDingTalkLink[],
  added: readonly StewardDingTalkLink[],
): readonly StewardDingTalkLink[] {
  const next = [...current];
  for (const link of added) {
    const exists = next.some(
      (entry) => entry.conversationId === link.conversationId && entry.messageId === link.messageId,
    );
    if (!exists) next.push(withoutUndefined({ ...link }));
  }
  return next;
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as T;
}

/* ── 持久化 ─────────────────────────────────────────────── */

export class StewardLedgerFile {
  private readonly statePath: string;
  private readonly eventsPath: string;

  constructor(readonly dir: string) {
    this.statePath = path.join(dir, "state.json");
    this.eventsPath = path.join(dir, "events.jsonl");
  }

  async load(): Promise<StewardState> {
    const existing = await readJsonWithBackup(this.statePath);
    // 没有文件是首次启动；文件坏了又没有可用备份，必须报错让总管停用，不能当成空账本。
    if (existing.corrupted && !existing.recovered) {
      throw new Error(`Steward ledger at ${this.statePath} is corrupted; original data was retained.`);
    }
    if (existing.value === undefined) return EMPTY_STEWARD_STATE;
    return decodeStewardState(existing.value);
  }

  async save(state: StewardState): Promise<void> {
    await writeFileAtomicQueued(
      this.statePath,
      `${JSON.stringify(state, null, 2)}\n`,
      decodeStewardState,
    );
  }

  async appendEvent(kind: string, data: Record<string, unknown>, now = new Date()): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(
      this.eventsPath,
      `${JSON.stringify({ at: now.toISOString(), kind, ...data })}\n`,
      "utf8",
    );
  }
}

export function decodeStewardState(value: unknown): StewardState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid steward state; original data was retained.");
  }
  const record = value as Partial<StewardState>;
  if (record.version !== 1 || !Array.isArray(record.items)) {
    throw new Error("Unsupported steward state version; original data was retained.");
  }
  return {
    ...EMPTY_STEWARD_STATE,
    ...record,
    items: record.items.map((item) => ({ ...item, threads: item.threads ?? [], dingtalk: item.dingtalk ?? [] })),
    dingtalk: record.dingtalk ?? {},
    digests: record.digests ?? {},
  } as StewardState;
}
