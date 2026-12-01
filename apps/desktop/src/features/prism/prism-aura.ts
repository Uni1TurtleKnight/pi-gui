import { useEffect, useRef, useState } from "react";
import type { SessionStatus } from "../../../contracts/desktop-state";

/*
 * 输入框辉光的状态机：会话状态的跳变触发一次性的过渡相位，过渡结束后回落到稳定相位。
 * 只看同一会话内的跳变；切换会话直接落到稳定相位，避免把"换了个空闲会话"误当成"刚完成"。
 */

export type AuraPhase = "idle" | "start" | "running" | "complete" | "complete-long" | "error";

/** 过渡相位持续时长，和 prism.css 里对应关键帧的时长保持一致。 */
export const AURA_PHASE_MS = {
  start: 1150,
  complete: 1400,
  "complete-long": 2200,
  error: 900,
} as const satisfies Partial<Record<AuraPhase, number>>;

/** 跑满这么久才算"长任务"，完成时给更显眼的收光，提示可以回来看结果了。 */
export const LONG_RUN_MS = 15_000;

export function settledAuraPhase(status: SessionStatus): AuraPhase {
  return status === "running" ? "running" : "idle";
}

/** 同一会话内状态跳变对应的过渡相位；没有值得表现的跳变时返回 null。 */
export function auraTransition(
  previous: SessionStatus,
  next: SessionStatus,
  runMs: number,
): AuraPhase | null {
  if (previous === next) return null;
  if (next === "running") return "start";
  if (previous !== "running") return null;
  if (next === "failed") return "error";
  return runMs >= LONG_RUN_MS ? "complete-long" : "complete";
}

/** 当前会话的辉光相位。`sessionKey` 变化时重置，不播放过渡。 */
export function usePrismAuraPhase(status: SessionStatus, sessionKey: string): AuraPhase {
  const [phase, setPhase] = useState<AuraPhase>(() => settledAuraPhase(status));
  const seen = useRef({ status, sessionKey, runStartedAt: status === "running" ? Date.now() : 0 });

  useEffect(() => {
    const previous = seen.current;
    const now = Date.now();
    const sameSession = previous.sessionKey === sessionKey;
    const transition = sameSession
      ? auraTransition(previous.status, status, now - previous.runStartedAt)
      : null;
    seen.current = {
      status,
      sessionKey,
      runStartedAt:
        status === "running"
          ? previous.status === "running" && sameSession
            ? previous.runStartedAt
            : now
          : 0,
    };

    if (!transition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPhase(settledAuraPhase(status));
      return undefined;
    }
    setPhase(transition);
    const timer = window.setTimeout(
      () => setPhase(settledAuraPhase(status)),
      AURA_PHASE_MS[transition as keyof typeof AURA_PHASE_MS],
    );
    return () => window.clearTimeout(timer);
  }, [status, sessionKey]);

  return phase;
}
