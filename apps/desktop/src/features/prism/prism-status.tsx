import { useEffect, useRef, useState } from "react";
import type { SessionUsageSnapshot } from "@pi-gui/session-driver";
import type {
  DesktopAppState,
  SessionRecord,
  WorkspaceRecord,
} from "../../../contracts/desktop-state";
import type { TranscriptMessage } from "../../../contracts/timeline-types";
import { estimateTokens, usePrismActive } from "./use-prism";

const EMPTY_TRANSCRIPT: readonly TranscriptMessage[] = [];

/**
 * 顶栏接入点：Prism 主题下在会话页和新建页显示实时状态。
 * `transcript` 是 App 已按当前会话筛好的记录。
 */
export function PrismTopbarStatus({
  snapshot,
  transcript,
}: {
  readonly snapshot: DesktopAppState;
  readonly transcript: readonly TranscriptMessage[];
}) {
  const prism = usePrismActive();
  if (!prism || (snapshot.activeView !== "threads" && snapshot.activeView !== "new-thread")) {
    return null;
  }
  const inThread = snapshot.activeView === "threads";
  const workspace = snapshot.workspaces.find((entry) => entry.id === snapshot.selectedWorkspaceId);
  const session = inThread
    ? workspace?.sessions.find((entry) => entry.id === snapshot.selectedSessionId)
    : undefined;
  const sessionKey = workspace && session ? `${workspace.id}:${session.id}` : "";
  return (
    <PrismStatus
      workspaces={snapshot.workspaces}
      sessionKey={sessionKey}
      session={session}
      usage={sessionKey ? snapshot.sessionUsageBySession[sessionKey] : undefined}
      transcript={session ? transcript : EMPTY_TRANSCRIPT}
    />
  );
}

interface PrismStatusProps {
  readonly workspaces: readonly WorkspaceRecord[];
  readonly sessionKey: string;
  readonly session: SessionRecord | undefined;
  readonly usage: SessionUsageSnapshot | undefined;
  readonly transcript: readonly TranscriptMessage[];
}

interface RunStats {
  readonly tokensPerSecond: number | null;
  readonly elapsedMs: number;
}

interface FinishedRun {
  readonly estimatedTokens: number;
  readonly outputAtStart: number | undefined;
  /** 首个文本出现到结束的时长；没有文本时为 0。 */
  readonly streamMs: number;
  readonly elapsedMs: number;
}

interface LiveRun {
  readonly startedAt: number;
  readonly baseline: number;
  readonly outputAtStart: number | undefined;
  firstTokenAt: number | undefined;
  lastTokens: number;
  lastSampleAt: number;
  activeMs: number;
  /** 最近几秒的采样，算实时速度。 */
  samples: { at: number; tokens: number }[];
}

const SAMPLE_MS = 400;
const LIVE_WINDOW_MS = 3000;
// 切换会话后仍能看到上一次回复的速度和耗时。
const finishedRuns = new Map<string, FinishedRun>();

/**
 * 顶栏右侧的实时状态：运行中会话数、生成状态、输出速度、耗时和上下文占用环。
 * 速度按流式文本增量粗估 token，只统计文本在增长的时间，工具执行时间不计入。
 */
export function PrismStatus({
  workspaces,
  sessionKey,
  session,
  usage,
  transcript,
}: PrismStatusProps) {
  const runningCount = workspaces.reduce(
    (count, workspace) =>
      count + workspace.sessions.filter((entry) => entry.status === "running").length,
    0,
  );
  const running = session?.status === "running";
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const liveRef = useRef<LiveRun | null>(null);
  const [live, setLive] = useState<RunStats | null>(null);
  const [finished, setFinished] = useState<FinishedRun | undefined>(() =>
    finishedRuns.get(sessionKey),
  );
  const outputRef = useRef(usage?.totals.output);
  outputRef.current = usage?.totals.output;

  useEffect(() => {
    setFinished(finishedRuns.get(sessionKey));
  }, [sessionKey]);

  useEffect(() => {
    if (!running) return undefined;
    const startedAt = session?.runningSince ? Date.parse(session.runningSince) : Date.now();
    const baseline = runTokens(transcriptRef.current);
    const run: LiveRun = {
      startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
      baseline,
      outputAtStart: outputRef.current,
      firstTokenAt: undefined,
      lastTokens: baseline,
      lastSampleAt: Date.now(),
      activeMs: 0,
      samples: [{ at: Date.now(), tokens: baseline }],
    };
    liveRef.current = run;
    const tick = () => {
      const now = Date.now();
      const tokens = runTokens(transcriptRef.current);
      if (tokens > run.lastTokens) {
        run.activeMs += Math.min(now - run.lastSampleAt, 1000);
        run.firstTokenAt ??= now;
      }
      run.lastTokens = tokens;
      run.lastSampleAt = now;
      run.samples.push({ at: now, tokens });
      run.samples = run.samples.filter((sample) => now - sample.at <= LIVE_WINDOW_MS);
      const first = run.samples[0]!;
      const span = (now - first.at) / 1000;
      const delta = tokens - first.tokens;
      setLive({
        tokensPerSecond: span > 0.5 && delta > 0 ? delta / span : null,
        elapsedMs: now - run.startedAt,
      });
    };
    tick();
    const timer = window.setInterval(tick, SAMPLE_MS);
    return () => {
      window.clearInterval(timer);
      const ended = liveRef.current;
      liveRef.current = null;
      setLive(null);
      if (!ended) return;
      const now = Date.now();
      const stats: FinishedRun = {
        estimatedTokens: ended.lastTokens - ended.baseline,
        outputAtStart: ended.outputAtStart,
        streamMs: ended.firstTokenAt ? now - ended.firstTokenAt : 0,
        elapsedMs: now - ended.startedAt,
      };
      finishedRuns.set(sessionKey, stats);
      setFinished(stats);
    };
  }, [running, sessionKey, session?.runningSince]);

  const stats = running ? live : finished ? finishedStats(finished, usage) : undefined;
  const context = usage?.context;
  const percent =
    context && context.tokens !== null && context.contextWindow > 0
      ? Math.min(100, (context.tokens / context.contextWindow) * 100)
      : null;

  return (
    <div className="prism-status" data-testid="prism-status" data-running={running || undefined}>
      <span className="prism-status__runs" title="运行中的会话">
        <span className="prism-status__dot" data-active={runningCount > 0 || undefined} />
        {runningCount} 运行中
      </span>
      {running ? <span className="prism-status__generating">生成中</span> : null}
      <span
        className="prism-status__speed"
        data-empty={stats?.tokensPerSecond == null || undefined}
        title="输出速度（按流式文本估算）"
      >
        {stats?.tokensPerSecond != null ? `${stats.tokensPerSecond.toFixed(1)} t/s` : "-- t/s"}
      </span>
      <span className="prism-status__sep" aria-hidden="true" />
      <span className="prism-status__time" title={running ? "本次已用时" : "上次回复耗时"}>
        {stats ? `${(stats.elapsedMs / 1000).toFixed(1)}s` : "--s"}
      </span>
      <span className="prism-status__sep" aria-hidden="true" />
      <span className="prism-status__context" title="上下文占用">
        <ContextRing percent={percent ?? 0} spinning={running} />
        {percent === null ? "--" : `${Math.round(percent)}%`}
      </span>
    </div>
  );
}

/**
 * 结束后的速度：优先用 usage 里本次运行的真实输出 token（含思考），没有时用文本估算。
 * 分母取首个文本到结束的时长，至少 1 秒，避免一次性吐出整段文本时速度虚高。
 */
function finishedStats(run: FinishedRun, usage: SessionUsageSnapshot | undefined): RunStats {
  const realOutput =
    usage && run.outputAtStart !== undefined ? usage.totals.output - run.outputAtStart : 0;
  const tokens = realOutput > 0 ? realOutput : run.estimatedTokens;
  const seconds = Math.max(run.streamMs, 1000) / 1000;
  return {
    tokensPerSecond: tokens > 0 && run.streamMs > 0 ? tokens / seconds : null,
    elapsedMs: run.elapsedMs,
  };
}

function ContextRing({
  percent,
  spinning,
}: {
  readonly percent: number;
  readonly spinning: boolean;
}) {
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg
      className="prism-status__ring"
      data-spinning={spinning || undefined}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
    >
      <circle className="prism-status__ring-track" cx="7" cy="7" r={radius} />
      <circle
        className="prism-status__ring-fill"
        cx="7"
        cy="7"
        r={radius}
        strokeDasharray={`${Math.max(spinning ? 0.22 : 0, percent / 100) * circumference} ${circumference}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

/** 最后一条用户消息之后，助手已输出文本的估算 token。 */
function runTokens(transcript: readonly TranscriptMessage[]): number {
  let total = 0;
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index]!;
    if (item.kind !== "message") continue;
    if (item.role === "user") break;
    if (item.role === "assistant") total += estimateTokens(item.text);
  }
  return total;
}
