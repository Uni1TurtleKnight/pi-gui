/*
 * 首页用量面板的数据：主进程按本地日期和模型汇总 pi 会话文件里的助手回复 usage。
 * 只包含 token 计数和模型名，不包含任何消息正文。
 */

export interface UsageStatsCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly replies: number;
}

export interface UsageStatsModel {
  /** `provider/modelId`，也是 `days[].models` 的键。 */
  readonly key: string;
  readonly provider: string;
  readonly modelId: string;
}

export interface UsageStatsDay {
  /** 本地日期 `YYYY-MM-DD`。 */
  readonly day: string;
  readonly models: Readonly<Record<string, UsageStatsCounts>>;
}

export interface UsageStatsSnapshot {
  readonly generatedAt: number;
  /** 系统用户名，用于首页问候。 */
  readonly userName: string;
  readonly sessionCount: number;
  readonly models: readonly UsageStatsModel[];
  /** 按日期升序，只包含有数据的日期。 */
  readonly days: readonly UsageStatsDay[];
}

export function emptyUsageCounts(): UsageStatsCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, replies: 0 };
}

export function addUsageCounts(a: UsageStatsCounts, b: UsageStatsCounts): UsageStatsCounts {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    replies: a.replies + b.replies,
  };
}

/** 一次回复的总 token：输入、输出和缓存读写都算。 */
export function totalUsageTokens(counts: UsageStatsCounts): number {
  return counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
}
