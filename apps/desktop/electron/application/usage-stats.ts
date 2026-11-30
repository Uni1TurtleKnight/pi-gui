import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  addUsageCounts,
  emptyUsageCounts,
  type UsageStatsCounts,
  type UsageStatsDay,
  type UsageStatsModel,
  type UsageStatsSnapshot,
} from "../../contracts/usage-stats";

/** 单个文件超过这个大小就跳过，避免首页加载时读超大会话。 */
const MAX_SESSION_BYTES = 64 * 1024 * 1024;

type FileUsage = Map<string, Map<string, UsageStatsCounts>>; // day -> modelKey -> counts

interface CachedFile {
  readonly mtimeMs: number;
  readonly size: number;
  readonly usage: FileUsage;
}

/**
 * 汇总 `<agentDir>/sessions` 下所有会话的助手回复 usage。按文件 mtime 缓存，
 * 再次打开首页只重读有变化的会话。
 */
export class UsageStatsCollector {
  private readonly cache = new Map<string, CachedFile>();
  private inflight: Promise<UsageStatsSnapshot> | undefined;

  constructor(private readonly agentDir: string = resolveAgentDir()) {}

  collect(): Promise<UsageStatsSnapshot> {
    // 并发的首页刷新共享一次扫描。
    this.inflight ??= this.scan().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async scan(): Promise<UsageStatsSnapshot> {
    const files = await listSessionFiles(join(this.agentDir, "sessions"));
    const seen = new Set<string>();
    const totals = new Map<string, Map<string, UsageStatsCounts>>();
    const models = new Map<string, UsageStatsModel>();
    for (const file of files) {
      seen.add(file);
      const usage = await this.fileUsage(file);
      if (!usage) continue;
      for (const [day, byModel] of usage) {
        let dayTotals = totals.get(day);
        if (!dayTotals) totals.set(day, (dayTotals = new Map<string, UsageStatsCounts>()));
        for (const [key, counts] of byModel) {
          dayTotals.set(key, addUsageCounts(dayTotals.get(key) ?? emptyUsageCounts(), counts));
          if (!models.has(key)) {
            const slash = key.indexOf("/");
            models.set(key, {
              key,
              provider: key.slice(0, slash),
              modelId: key.slice(slash + 1),
            });
          }
        }
      }
    }
    for (const path of this.cache.keys()) {
      if (!seen.has(path)) this.cache.delete(path);
    }
    const days: UsageStatsDay[] = [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, byModel]) => ({ day, models: Object.fromEntries(byModel) }));
    return {
      generatedAt: Date.now(),
      userName: safeUserName(),
      sessionCount: files.length,
      models: [...models.values()],
      days,
    };
  }

  private async fileUsage(path: string): Promise<FileUsage | undefined> {
    let info;
    try {
      info = await stat(path);
    } catch {
      return undefined;
    }
    if (info.size > MAX_SESSION_BYTES) return undefined;
    const cached = this.cache.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.usage;
    }
    const usage = await readFileUsage(path);
    this.cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, usage });
    return usage;
  }
}

async function listSessionFiles(root: string): Promise<string[]> {
  let dirs: string[];
  try {
    dirs = await readdir(root);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await readdir(join(root, dir));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith(".jsonl")) files.push(join(root, dir, entry));
    }
  }
  return files;
}

async function readFileUsage(path: string): Promise<FileUsage> {
  const usage: FileUsage = new Map();
  const lines = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
  for await (const line of lines) {
    // 只解析助手消息行，跳过大块工具输出的 JSON.parse。
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const reply = assistantUsage(entry);
    if (!reply) continue;
    let byModel = usage.get(reply.day);
    if (!byModel) usage.set(reply.day, (byModel = new Map<string, UsageStatsCounts>()));
    byModel.set(
      reply.key,
      addUsageCounts(byModel.get(reply.key) ?? emptyUsageCounts(), reply.counts),
    );
  }
  return usage;
}

function assistantUsage(
  entry: unknown,
): { day: string; key: string; counts: UsageStatsCounts } | undefined {
  if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return undefined;
  const message = entry.message;
  if (message.role !== "assistant" || !isRecord(message.usage)) return undefined;
  const provider = typeof message.provider === "string" ? message.provider : "";
  const model = typeof message.model === "string" ? message.model : "";
  if (!provider || !model) return undefined;
  const counts: UsageStatsCounts = {
    input: numberOr0(message.usage.input),
    output: numberOr0(message.usage.output),
    cacheRead: numberOr0(message.usage.cacheRead),
    cacheWrite: numberOr0(message.usage.cacheWrite),
    replies: 1,
  };
  if (counts.input + counts.output + counts.cacheRead + counts.cacheWrite === 0) return undefined;
  const time =
    typeof message.timestamp === "number"
      ? message.timestamp
      : typeof entry.timestamp === "string"
        ? Date.parse(entry.timestamp)
        : NaN;
  if (!Number.isFinite(time)) return undefined;
  return { day: localDay(time), key: `${provider}/${model}`, counts };
}

function localDay(time: number): string {
  const date = new Date(time);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function numberOr0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeUserName(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** 与 pi 运行时一致：`PI_CODING_AGENT_DIR` 优先，否则 `~/.pi/agent`。 */
function resolveAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!override) return join(homedir(), ".pi", "agent");
  return override.startsWith("~") ? join(homedir(), override.slice(1)) : override;
}
