import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { STEWARD_ITEM_STATUSES, type StewardItemStatus } from "./steward-ledger";
import { STEWARD_GUIDANCE } from "./steward-prompt";

/**
 * 总管专用工具。扩展对每个会话都会加载，但只有总管线程会激活这些工具并拿到总管规则；
 * 其他会话在每轮开始前把它们从激活列表里移除，模型看不到。
 */

export const stewardItemsToolName = "steward_items";
export const stewardItemToolName = "steward_item";
export const stopThreadToolName = "stop_thread";
export const notifyUserToolName = "notify_user";
export const stewardAckToolName = "steward_ack";
/** 重发时声明“这是另一件不同的事”的标记；只给闸看，执行前从参数里去掉。 */
export const CONFIRM_NEW_ACTION = "[确认新操作]";

export const stewardToolNames: readonly string[] = [
  stewardItemsToolName,
  stewardItemToolName,
  stopThreadToolName,
  notifyUserToolName,
  stewardAckToolName,
];

export interface StewardItemToolInput {
  readonly id?: string;
  readonly title?: string;
  readonly status?: StewardItemStatus;
  readonly note?: string;
  readonly dueAt?: string | null;
  readonly nextWakeAt?: string | null;
  readonly ownThreadIds?: readonly string[];
  readonly watchThreadIds?: readonly string[];
  readonly dingtalk?: readonly {
    readonly conversationId: string;
    readonly conversationName?: string;
    readonly messageId?: string;
  }[];
}

export interface StewardRuntimeBridge {
  isStewardSession(ctx: ExtensionContext): boolean;
  listItems(input: {
    readonly status?: StewardItemStatus;
    readonly includeClosed?: boolean;
  }): Promise<AgentToolResult<unknown>>;
  upsertItem(input: StewardItemToolInput): Promise<AgentToolResult<unknown>>;
  stopThread(ctx: ExtensionContext, threadId: string): Promise<AgentToolResult<unknown>>;
  notifyUser(ctx: ExtensionContext, message: string): Promise<void>;
  /** 总管声明一批 [总管事件] 已处理完；主进程据此出队，不再靠回复的结束方式推断。 */
  ackBatch(batchId: string): AgentToolResult<unknown>;
  /** 总管执行完一个工具：处理事件期间有副作用的动作记进这批的执行记录。 */
  recordToolEffect(
    toolName: string,
    input: Record<string, unknown>,
    resultText: string,
    isError: boolean,
    details?: unknown,
  ): void;
  /** 总管执行有副作用的工具前的重复检查；返回 block 时这次调用不执行。 */
  checkToolCall(toolName: string, input: Record<string, unknown>): { block: boolean; reason?: string };
}

function textResult(text: string, details: unknown = {}): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

export function createStewardRuntimeTools(
  bridge: StewardRuntimeBridge,
): readonly ToolDefinition<any, unknown>[] {
  const guard = (ctx: ExtensionContext): AgentToolResult<unknown> | undefined =>
    bridge.isStewardSession(ctx) ? undefined : textResult("这个工具只在总管线程里可用。");

  return [
    {
      name: stewardItemsToolName,
      label: "List steward items",
      description: "列出总管账本里的事项。默认只列未关闭的。",
      promptSnippet: "steward_items: 查看账本里的事项",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: [...STEWARD_ITEM_STATUSES], description: "只看某个状态" },
          include_closed: { type: "boolean", description: "包含 done/dropped" },
        },
      },
      async execute(_id, params, _signal, _update, ctx) {
        const denied = guard(ctx);
        if (denied) return denied;
        const record = isRecord(params) ? params : {};
        return bridge.listItems({
          ...(isStatus(record.status) ? { status: record.status } : {}),
          includeClosed: record.include_closed === true,
        });
      },
    },
    {
      name: stewardItemToolName,
      label: "Update steward item",
      description:
        "新建或更新一个事项。不传 id 时新建（title 必填）。可挂上任务线程、要盯的会话和钉钉来源，设置到期与下次唤醒时间。",
      promptSnippet: "steward_item: 新建或更新账本事项",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "事项编号，如 W-0012；新建时不传" },
          title: { type: "string" },
          status: { type: "string", enum: [...STEWARD_ITEM_STATUSES] },
          note: { type: "string", description: "当前进展的一两句话，覆盖旧备注" },
          due_at: { type: ["string", "null"], description: "截止时间 ISO 8601，null 清除" },
          next_wake_at: {
            type: ["string", "null"],
            description: "下次复查时间 ISO 8601（带时区），到点你会收到事件；null 清除",
          },
          own_thread_ids: {
            type: "array",
            items: { type: "string" },
            description: "你派出的任务线程 id",
          },
          watch_thread_ids: {
            type: "array",
            items: { type: "string" },
            description: "他自己开的、要你盯着的会话 id",
          },
          dingtalk: {
            type: "array",
            items: {
              type: "object",
              properties: {
                conversation_id: { type: "string" },
                conversation_name: { type: "string" },
                message_id: { type: "string" },
              },
              required: ["conversation_id"],
            },
            description: "钉钉来源会话；挂上的群在巡检时会读正文",
          },
        },
      },
      async execute(_id, params, _signal, _update, ctx) {
        const denied = guard(ctx);
        if (denied) return denied;
        const record = isRecord(params) ? params : {};
        return bridge.upsertItem({
          ...(str(record.id) ? { id: str(record.id) } : {}),
          ...(str(record.title) ? { title: str(record.title) } : {}),
          ...(isStatus(record.status) ? { status: record.status } : {}),
          ...(typeof record.note === "string" ? { note: record.note } : {}),
          ...(record.due_at === null || typeof record.due_at === "string"
            ? { dueAt: record.due_at }
            : {}),
          ...(record.next_wake_at === null || typeof record.next_wake_at === "string"
            ? { nextWakeAt: record.next_wake_at }
            : {}),
          ownThreadIds: strings(record.own_thread_ids),
          watchThreadIds: strings(record.watch_thread_ids),
          dingtalk: (Array.isArray(record.dingtalk) ? record.dingtalk : [])
            .filter(isRecord)
            .filter((entry) => str(entry.conversation_id))
            .map((entry) => ({
              conversationId: str(entry.conversation_id)!,
              ...(str(entry.conversation_name) ? { conversationName: str(entry.conversation_name) } : {}),
              ...(str(entry.message_id) ? { messageId: str(entry.message_id) } : {}),
            })),
        });
      },
    },
    {
      name: stopThreadToolName,
      label: "Stop thread",
      description: "停止一个线程当前正在跑的回合。只在他点名要停某个任务时使用。",
      promptSnippet: "stop_thread: 停掉他点名的任务线程",
      parameters: {
        type: "object",
        properties: { thread_id: { type: "string" } },
        required: ["thread_id"],
      },
      async execute(_id, params, _signal, _update, ctx) {
        const denied = guard(ctx);
        if (denied) return denied;
        const threadId = isRecord(params) ? str(params.thread_id) : undefined;
        if (!threadId) return textResult("stop_thread 需要 thread_id。");
        return bridge.stopThread(ctx, threadId);
      },
    },
    {
      name: notifyUserToolName,
      label: "Notify user",
      description: "弹一条系统通知提醒他。只在摘要结尾或他明确要求时使用。",
      promptSnippet: "notify_user: 发系统通知（仅摘要或他要求时）",
      parameters: {
        type: "object",
        properties: { message: { type: "string", description: "一句话，不超过 80 字" } },
        required: ["message"],
      },
      async execute(_id, params, _signal, _update, ctx) {
        const denied = guard(ctx);
        if (denied) return denied;
        const message = isRecord(params) ? str(params.message) : undefined;
        if (!message) return textResult("notify_user 需要 message。");
        await bridge.notifyUser(ctx, message.slice(0, 200));
        return textResult("已通知。");
      },
    },
    {
      name: stewardAckToolName,
      label: "Acknowledge steward events",
      description:
        "处理完一条 [总管事件]（账本已更新、需要汇报的已写好）后调用，batch_id 是事件头里 # 后面的编号。没调用的事件会被重发。",
      promptSnippet: "steward_ack: 处理完一批 [总管事件] 后确认",
      parameters: {
        type: "object",
        properties: { batch_id: { type: "string" } },
        required: ["batch_id"],
      },
      async execute(_id, params, _signal, _update, ctx) {
        const denied = guard(ctx);
        if (denied) return denied;
        const batchId = isRecord(params) ? str(params.batch_id) : undefined;
        if (!batchId) return textResult("steward_ack 需要 batch_id。");
        return bridge.ackBatch(batchId.replace(/^#/, ""));
      },
    },
  ];
}

export function createStewardRuntimeExtension(bridge: StewardRuntimeBridge): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    for (const tool of createStewardRuntimeTools(bridge)) pi.registerTool(tool);

    // 处理事件期间做过的动作记下来，重发时告诉总管“上次已经做了什么”。嵌套在 codemode 里的调用也会经过这里。
    pi.on("tool_result", (event, ctx) => {
      if (!bridge.isStewardSession(ctx)) return undefined;
      const toolName = (event as { toolName?: string }).toolName ?? "";
      const text = event.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      bridge.recordToolEffect(toolName, event.input, text, event.isError, (event as { details?: unknown }).details);
      return undefined;
    });

    // 处理事件期间的重复动作在执行前就挡下（同一批里完全相同的动作，或重发时未声明的同类新动作）。
    pi.on("tool_call", (event, ctx) => {
      if (!bridge.isStewardSession(ctx)) return undefined;
      const toolName = (event as { toolName?: string }).toolName ?? "";
      const input = event.input as Record<string, unknown>;
      const verdict = bridge.checkToolCall(toolName, input);
      if (verdict.block) return { block: true, reason: verdict.reason ?? "重复操作已拦下。" };
      // [确认新操作] 只是给闸看的声明，执行前从参数里去掉，不会带进子任务或消息。
      for (const [key, value] of Object.entries(input)) {
        if (typeof value === "string" && value.includes(CONFIRM_NEW_ACTION)) {
          input[key] = value.split(CONFIRM_NEW_ACTION).join("").trim();
        }
      }
      return undefined;
    });

    // 总管线程由主进程在创建后才登记，session_start 时可能还认不出来，所以每轮开始前再对一次。
    pi.on("before_agent_start", (event, ctx) => {
      const steward = bridge.isStewardSession(ctx);
      const active = pi.getActiveTools();
      const withoutSteward = active.filter((name) => !stewardToolNames.includes(name));
      const desired = steward ? [...withoutSteward, ...stewardToolNames] : withoutSteward;
      if (desired.length !== active.length || desired.some((name, i) => name !== active[i])) {
        pi.setActiveTools(desired);
      }
      if (steward) {
        event.systemPromptOptions.sections.steward = STEWARD_GUIDANCE;
      }
      return undefined;
    });
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map(str).filter((entry): entry is string => !!entry) : [];
}

function isStatus(value: unknown): value is StewardItemStatus {
  return typeof value === "string" && (STEWARD_ITEM_STATUSES as readonly string[]).includes(value);
}
