import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 总管配置。默认值即日常用法；需要调整时写 <userData>/steward/config.json，
 * 只放要覆盖的字段。
 */
export interface StewardConfig {
  readonly enabled: boolean;
  /** 总管线程所在目录，也是钉钉原文落盘的位置。 */
  readonly workspacePath: string;
  /** 本地时间 HH:MM，到点让总管发摘要。 */
  readonly digestTimes: readonly string[];
  /** 错过摘要时段多久之内还补发；更久的直接跳过，不补一串过期摘要。 */
  readonly digestGraceMinutes: number;
  readonly dingtalk: {
    readonly enabled: boolean;
    readonly sweepMinutes: number;
    /** 只在这个本地小时区间 [start, end) 内巡检。 */
    readonly workHours: readonly [number, number];
    readonly workdaysOnly: boolean;
    /** 首次巡检或关闭很久后，最多往回读多久。 */
    readonly maxLookbackHours: number;
    readonly dwsBin?: string;
    readonly inboxRetentionDays: number;
  };
  /** 盯着的会话停在等你回复多久后提醒。 */
  readonly waitingReminderMinutes: number;
  /** 事件攒多久再一起送给总管。 */
  readonly eventDebounceSeconds: number;
}

export const DEFAULT_STEWARD_CONFIG: StewardConfig = {
  enabled: true,
  workspacePath: path.join(os.homedir(), "work", "pi-autoloop"),
  digestTimes: ["09:30", "14:00", "18:30"],
  digestGraceMinutes: 120,
  dingtalk: {
    enabled: true,
    sweepMinutes: 30,
    workHours: [9, 21],
    workdaysOnly: true,
    maxLookbackHours: 24,
    inboxRetentionDays: 30,
  },
  waitingReminderMinutes: 30,
  eventDebounceSeconds: 30,
};

export async function loadStewardConfig(dir: string): Promise<StewardConfig> {
  let overrides: Partial<StewardConfig> = {};
  try {
    overrides = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[steward] config.json 无法解析，使用默认配置", error);
    }
  }
  return {
    ...DEFAULT_STEWARD_CONFIG,
    ...overrides,
    workspacePath: expandHome(overrides.workspacePath ?? DEFAULT_STEWARD_CONFIG.workspacePath),
    dingtalk: { ...DEFAULT_STEWARD_CONFIG.dingtalk, ...overrides.dingtalk },
  };
}

function expandHome(value: string): string {
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : path.resolve(value);
}

export function localDateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 今天已到点、还没发过、且没过补发窗口的摘要时段。 */
export function dueDigestSlots(
  config: Pick<StewardConfig, "digestTimes" | "digestGraceMinutes">,
  lastRunBySlot: Readonly<Record<string, string>>,
  now: Date,
): { readonly due: readonly string[]; readonly skipped: readonly string[] } {
  const today = localDateKey(now);
  const due: string[] = [];
  const skipped: string[] = [];
  for (const slot of config.digestTimes) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(slot);
    if (!match) continue;
    const at = new Date(now);
    at.setHours(Number(match[1]), Number(match[2]), 0, 0);
    if (at.getTime() > now.getTime() || lastRunBySlot[slot] === today) continue;
    if (now.getTime() - at.getTime() > config.digestGraceMinutes * 60_000) skipped.push(slot);
    else due.push(slot);
  }
  return { due, skipped };
}

export function isWithinSweepWindow(config: StewardConfig["dingtalk"], now: Date): boolean {
  const day = now.getDay();
  if (config.workdaysOnly && (day === 0 || day === 6)) return false;
  const hour = now.getHours();
  return hour >= config.workHours[0] && hour < config.workHours[1];
}
