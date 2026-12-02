import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import path from "node:path";

/**
 * 钉钉巡检：主进程按时间窗口主动拉取，不订阅事件、不调用模型。
 * 只读单聊、@我、以及已挂到事项上的群的正文；其他群只记会话名，
 * 让总管自己决定要不要用钉钉 MCP 进去看。全程只用只读命令。
 */

export type DwsRunner = (argv: readonly string[], timeoutMs?: number) => Promise<unknown>;

export interface DingTalkMessage {
  readonly conversationId: string;
  readonly conversationName: string;
  readonly conversationType: "direct" | "group";
  readonly messageId: string;
  readonly sender: string;
  readonly senderId?: string;
  readonly fromMe: boolean;
  readonly text: string;
  readonly time: string;
  readonly reason: "direct" | "mention" | "linked";
}

export interface DingTalkConversationSummary {
  readonly conversationId: string;
  readonly name: string;
  readonly latestMessageTime?: string;
}

export interface DingTalkSweepResult {
  readonly start: string;
  readonly end: string;
  readonly selfUserId?: string;
  readonly messages: readonly DingTalkMessage[];
  readonly otherGroups: readonly DingTalkConversationSummary[];
  readonly errors: readonly string[];
  /** 有会话没读到（读失败或超出本轮上限）时为 false，调用方不能把游标推过这段窗口。 */
  readonly complete: boolean;
  /** 本轮成功读完的会话（conversationId → 读到的时间），游标没前进时下一轮跳过它们，接着读剩下的。 */
  readonly readThrough: Readonly<Record<string, string>>;
}

const MAX_TARGET_CONVERSATIONS = 50;
const MAX_MESSAGES_PER_CONVERSATION = 300;
const MAX_MENTIONS = 300;

export function resolveDwsBin(configured?: string): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "dws");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function createDwsRunner(dwsBin: string, cwd: string): DwsRunner {
  // dws 是 `#!/usr/bin/env node` 脚本，PATH 里要能找到同目录的 node。
  const env = {
    ...process.env,
    PATH: `${path.dirname(dwsBin)}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
  };
  return (argv, timeoutMs = 90_000) =>
    new Promise((resolve, reject) => {
      execFile(
        dwsBin,
        [...argv, "--format", "json"],
        { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`dws ${argv.slice(0, 2).join(" ")} 失败：${firstLine(stderr || stdout || error.message)}`));
            return;
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error(`dws ${argv.slice(0, 2).join(" ")} 返回的不是 JSON`));
          }
        },
      );
    });
}

export async function sweepDingTalk(input: {
  readonly run: DwsRunner;
  readonly start: Date;
  readonly end: Date;
  readonly selfUserId?: string;
  /** conversationId → 名称：挂到未关闭事项上的群，要读正文。 */
  readonly linkedConversations: ReadonlyMap<string, string>;
  /** 之前已交给总管的消息 id，重读同一窗口时跳过。 */
  readonly seenMessageIds?: ReadonlySet<string>;
  /** 同一窗口上一轮已经读完的会话（conversationId → 读到的时间）。 */
  readonly alreadyRead?: Readonly<Record<string, string>>;
}): Promise<DingTalkSweepResult> {
  const errors: string[] = [];
  let complete = true;
  const start = toSecondIso(input.start);
  const end = toSecondIso(input.end);
  const selfUserId = input.selfUserId ?? (await readSelfUserId(input.run).catch((error) => {
    errors.push(String(error instanceof Error ? error.message : error));
    return undefined;
  }));

  const recent = asRecord(
    await input.run(["chat", "+recent-conversations", `--start=${start}`, `--end=${end}`], 180_000),
  );
  const conversations = asArray(asRecord(recent.data).conversations).map(asRecord);

  const targets: {
    id: string;
    name: string;
    type: "direct" | "group";
    reason: "direct" | "linked";
    /** 这个窗口里已经读到的位置；有就从这里接着读，不重读。 */
    readFrom?: string;
  }[] = [];
  const otherGroups: DingTalkConversationSummary[] = [];
  for (const conversation of conversations) {
    const id = asString(conversation.conversationId);
    if (!id) continue;
    const name = asString(conversation.name) || "(未命名会话)";
    const type = conversation.type === "direct" ? "direct" : "group";
    // 上一轮已经读到它最新一条之后的会话，这一轮不用再读。
    const readUntil = input.alreadyRead?.[id];
    const latest = Date.parse(asString(conversation.latestMessageTime));
    if (readUntil && Number.isFinite(latest) && latest < Date.parse(readUntil)) continue;
    const readFrom = readUntil ? { readFrom: readUntil } : {};
    if (type === "direct") targets.push({ id, name, type, reason: "direct", ...readFrom });
    else if (input.linkedConversations.has(id)) {
      targets.push({ id, name, type, reason: "linked", ...readFrom });
    }
    else {
      otherGroups.push({
        conversationId: id,
        name,
        ...(asString(conversation.latestMessageTime)
          ? { latestMessageTime: asString(conversation.latestMessageTime) }
          : {}),
      });
    }
  }
  // 公平轮转：这个窗口里没读过的排最前，读过的按上次读到的时间从早到晚，
  // 即使前面的会话一直有新消息，每个会话也会在几轮内轮到。
  targets.sort((a, b) =>
    a.readFrom === b.readFrom
      ? 0
      : a.readFrom === undefined
        ? -1
        : b.readFrom === undefined
          ? 1
          : Date.parse(a.readFrom) - Date.parse(b.readFrom),
  );
  if (targets.length > MAX_TARGET_CONVERSATIONS) {
    // 没读到的会话不能当作读完，游标留在原处，下一轮（已读的按 id 去重）再读。
    complete = false;
    errors.push(`本轮有 ${targets.length} 个会话要读，只读了前 ${MAX_TARGET_CONVERSATIONS} 个。`);
  }

  const messages: DingTalkMessage[] = [];
  const seen = new Set<string>(input.seenMessageIds ?? []);
  const readThrough: Record<string, string> = {};
  for (const target of targets.slice(0, MAX_TARGET_CONVERSATIONS)) {
    try {
      const result = asRecord(
        await input.run([
          "chat",
          "+chat-messages",
          `--open-conversation-id=${target.id}`,
          `--start=${target.readFrom ?? start}`,
          `--end=${end}`,
          "--page-all",
          `--max-items=${MAX_MESSAGES_PER_CONVERSATION}`,
        ]),
      );
      if (result.complete === false || result.truncated === true) {
        // 一刻钟内单个会话超过上限只可能是刷屏群，只读最新的这些并明确告诉总管，不卡住整个巡检。
        errors.push(`${target.name}：消息超过 ${MAX_MESSAGES_PER_CONVERSATION} 条，只读了最新的部分，需要时用钉钉 MCP 查看。`);
      }
      readThrough[target.id] = end;
      for (const raw of asArray(result.messages).map(asRecord)) {
        const message = toMessage(raw, target, selfUserId);
        if (message && !seen.has(message.messageId)) {
          seen.add(message.messageId);
          messages.push(message);
        }
      }
    } catch (error) {
      complete = false;
      errors.push(`${target.name}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    const days = Math.max(1, Math.ceil((input.end.getTime() - input.start.getTime()) / 86_400_000));
    const mentions = asRecord(
      await input.run(["chat", "+at-me", `--days=${days}`, "--page-all", `--max-items=${MAX_MENTIONS}`]),
    );
    // 结果按时间倒序；还有下一页且最旧一条仍在窗口内，说明窗口里的 @我 没取全。
    const items = asArray(mentions.items).map(asRecord);
    const oldest = items.length > 0 ? parseDingTalkTime(asString(items.at(-1)!.time)) : undefined;
    if ((mentions.hasMore === true || mentions.truncated === true) && oldest && Date.parse(oldest) >= input.start.getTime()) {
      errors.push(`@我：窗口内超过 ${MAX_MENTIONS} 条，只读了最新的部分，需要时用钉钉 MCP 查看。`);
    }
    for (const raw of items) {
      const conversation = asRecord(raw.conversation);
      const message = toMessage(
        { ...raw, createTime: raw.time },
        {
          id: asString(raw.conversationId) || asString(conversation.openConversationId),
          name: asString(conversation.name) || "(群聊)",
          type: "group",
          reason: "mention",
        },
        selfUserId,
      );
      if (!message || seen.has(message.messageId)) continue;
      const at = Date.parse(message.time);
      if (at < input.start.getTime() || at >= input.end.getTime()) continue;
      seen.add(message.messageId);
      messages.push(message);
    }
  } catch (error) {
    complete = false;
    errors.push(`@我：${error instanceof Error ? error.message : String(error)}`);
  }

  messages.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return {
    start,
    end,
    ...(selfUserId ? { selfUserId } : {}),
    messages,
    otherGroups,
    errors,
    complete,
    readThrough,
  };
}

async function readSelfUserId(run: DwsRunner): Promise<string | undefined> {
  const self = asRecord(await run(["contact", "user", "get-self"]));
  const first = asRecord(asArray(self.result)[0]);
  return asString(asRecord(first.orgEmployeeModel).userId) || undefined;
}

function toMessage(
  raw: Record<string, unknown>,
  target: { id: string; name: string; type: "direct" | "group"; reason: DingTalkMessage["reason"] },
  selfUserId: string | undefined,
): DingTalkMessage | undefined {
  const messageId = asString(raw.messageId);
  const time = parseDingTalkTime(asString(raw.createTime));
  if (!messageId || !time) return undefined;
  const senderId = asString(raw.senderId) || undefined;
  return {
    conversationId: target.id,
    conversationName: target.name,
    conversationType: target.type,
    messageId,
    sender: asString(raw.sender) || "(未知)",
    ...(senderId ? { senderId } : {}),
    fromMe: Boolean(selfUserId && senderId === selfUserId),
    text: asString(raw.text),
    time,
    reason: target.reason,
  };
}

/** dws 返回的是本地时间 "YYYY-MM-DD HH:mm:ss"，按本机时区解析。 */
export function parseDingTalkTime(value: string): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2} \d/.test(value) ? value.replace(" ", "T") : value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/** 原文按天落盘，只作资料；超过保留期的文件顺手删掉。 */
export async function saveDingTalkInbox(
  inboxDir: string,
  result: DingTalkSweepResult,
  retentionDays: number,
  now: Date,
): Promise<void> {
  await mkdir(inboxDir, { recursive: true });
  const byDay = new Map<string, string[]>();
  for (const message of result.messages) {
    const day = localDay(new Date(message.time));
    const lines = byDay.get(day) ?? [];
    lines.push(JSON.stringify(message));
    byDay.set(day, lines);
  }
  for (const [day, lines] of byDay) {
    await appendFile(path.join(inboxDir, `${day}.jsonl`), `${lines.join("\n")}\n`, "utf8");
  }
  const cutoff = localDay(new Date(now.getTime() - retentionDays * 86_400_000));
  for (const name of await readdir(inboxDir)) {
    const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (match && match[1]! < cutoff) await unlink(path.join(inboxDir, name)).catch(() => undefined);
  }
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function toSecondIso(date: Date): string {
  return `${new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 300) ?? "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
