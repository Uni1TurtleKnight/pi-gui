import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PiDesktopApi } from "../../../contracts/ipc";
import {
  addUsageCounts,
  emptyUsageCounts,
  totalUsageTokens,
  type UsageStatsCounts,
  type UsageStatsSnapshot,
} from "../../../contracts/usage-stats";
import { formatCompactTokens } from "./use-prism";

type Tab = "overview" | "models";
type Range = "all" | "30d" | "7d";

// 取自 Prism 光谱，用量最多的模型落在主题的紫、蓝、青上，其余颜色依次降低存在感。
const MODEL_COLORS = [
  "#8b7bff",
  "#4f8cff",
  "#3cc7f5",
  "#c084fc",
  "#ff6fae",
  "#2fd39b",
  "#ffb057",
  "#8e97ad",
];
const MAX_BARS = 14;
const CHART_HEIGHT = 168;
const CHART_TOP = 8;
const FALLBACK_CHART_WIDTH = 640;

interface UsageDashboardProps {
  readonly api: PiDesktopApi | undefined;
  readonly onUserName?: (name: string) => void;
}

interface Bucket {
  readonly label: string;
  readonly models: Map<string, UsageStatsCounts>;
  readonly total: number;
}

/** 首页的模型用量面板：按天堆叠的模型 token 柱状图、总量曲线和模型明细。 */
export function UsageDashboard({ api, onUserName }: UsageDashboardProps) {
  const [snapshot, setSnapshot] = useState<UsageStatsSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [tab, setTab] = useState<Tab>("models");
  const [range, setRange] = useState<Range>("7d");
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    if (!api?.getUsageStats) return undefined;
    let cancelled = false;
    api
      .getUsageStats()
      .then((result) => {
        if (cancelled) return;
        setSnapshot(result);
        if (result.userName) onUserName?.(result.userName);
      })
      .catch((error: unknown) => {
        console.error("[prism] getUsageStats failed", error);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api, onUserName]);

  const view = useMemo(() => (snapshot ? buildView(snapshot, range) : null), [snapshot, range]);

  if (failed || (snapshot && snapshot.days.length === 0)) return null;

  return (
    <section className="prism-usage" data-testid="prism-usage">
      <header className="prism-usage__header">
        <div className="prism-usage__tabs" role="tablist">
          {(
            [
              ["overview", "概览"],
              ["models", "模型"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className="prism-usage__tab"
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="prism-usage__tabs prism-usage__tabs--range">
          {(
            [
              ["all", "全部"],
              ["30d", "30 天"],
              ["7d", "7 天"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={range === id}
              className="prism-usage__tab"
              onClick={() => setRange(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>
      {!view ? (
        <div className="prism-usage__loading">正在汇总用量…</div>
      ) : tab === "models" ? (
        <>
          <UsageChart view={view} hover={hover} onHover={setHover} />
          <ul className="prism-usage__legend">
            {view.legend.slice(0, 6).map((row) => (
              <li key={row.key} className="prism-usage__legend-row">
                <span className="prism-usage__swatch" style={{ background: row.color }} />
                <span className="prism-usage__model" title={row.key}>
                  {row.modelId}
                  <span className="prism-usage__provider">{row.provider}</span>
                </span>
                <span className="prism-usage__nums">
                  {formatCompactTokens(
                    row.counts.input + row.counts.cacheRead + row.counts.cacheWrite,
                  )}{" "}
                  入 · {formatCompactTokens(row.counts.output)} 出 · {cacheHit(row.counts)}% 缓存
                </span>
                <span className="prism-usage__share">{row.share.toFixed(1)}%</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <Overview view={view} sessionCount={snapshot?.sessionCount ?? 0} />
      )}
    </section>
  );
}

interface DashboardView {
  readonly buckets: readonly Bucket[];
  readonly legend: readonly {
    key: string;
    provider: string;
    modelId: string;
    color: string;
    counts: UsageStatsCounts;
    share: number;
  }[];
  readonly colorByKey: ReadonlyMap<string, string>;
  readonly totals: UsageStatsCounts;
  readonly activeDays: number;
}

function buildView(snapshot: UsageStatsSnapshot, range: Range): DashboardView {
  const byDay = new Map(snapshot.days.map((day) => [day.day, day.models]));
  const today = startOfDay(new Date());
  const firstDay = snapshot.days[0] ? parseDay(snapshot.days[0].day) : today;
  const spanDays =
    range === "7d"
      ? 7
      : range === "30d"
        ? 30
        : Math.max(1, Math.round((today.getTime() - firstDay.getTime()) / 86_400_000) + 1);
  // 天数多时按若干天合并成一根柱子，柱子最多 MAX_BARS 根。
  const perBar = Math.max(1, Math.ceil(spanDays / MAX_BARS));
  const barCount = Math.ceil(spanDays / perBar);
  const buckets: Bucket[] = [];
  const totalsByModel = new Map<string, UsageStatsCounts>();
  let activeDays = 0;
  for (let bar = barCount - 1; bar >= 0; bar -= 1) {
    const models = new Map<string, UsageStatsCounts>();
    let labelDate: Date | undefined;
    for (let offset = perBar - 1; offset >= 0; offset -= 1) {
      const daysAgo = bar * perBar + offset;
      if (daysAgo >= spanDays) continue;
      const date = new Date(today);
      date.setDate(date.getDate() - daysAgo);
      labelDate ??= date;
      const dayModels = byDay.get(formatDay(date));
      if (!dayModels) continue;
      activeDays += 1;
      for (const [key, counts] of Object.entries(dayModels)) {
        models.set(key, addUsageCounts(models.get(key) ?? emptyUsageCounts(), counts));
        totalsByModel.set(
          key,
          addUsageCounts(totalsByModel.get(key) ?? emptyUsageCounts(), counts),
        );
      }
    }
    let total = 0;
    for (const counts of models.values()) total += totalUsageTokens(counts);
    const date = labelDate ?? today;
    buckets.push({ label: `${date.getMonth() + 1}月${date.getDate()}日`, models, total });
  }
  const modelInfo = new Map(snapshot.models.map((model) => [model.key, model]));
  const ordered = [...totalsByModel.entries()].sort(
    ([, a], [, b]) => totalUsageTokens(b) - totalUsageTokens(a),
  );
  const grand = ordered.reduce((sum, [, counts]) => sum + totalUsageTokens(counts), 0);
  const colorByKey = new Map<string, string>();
  ordered.forEach(([key], index) =>
    colorByKey.set(key, MODEL_COLORS[index % MODEL_COLORS.length]!),
  );
  return {
    buckets,
    colorByKey,
    activeDays,
    totals: ordered.reduce((sum, [, counts]) => addUsageCounts(sum, counts), emptyUsageCounts()),
    legend: ordered.map(([key, counts]) => ({
      key,
      provider: modelInfo.get(key)?.provider ?? "",
      modelId: modelInfo.get(key)?.modelId ?? key,
      color: colorByKey.get(key)!,
      counts,
      share: grand > 0 ? (totalUsageTokens(counts) / grand) * 100 : 0,
    })),
  };
}

function UsageChart({
  view,
  hover,
  onHover,
}: {
  readonly view: DashboardView;
  readonly hover: number | null;
  readonly onHover: (index: number | null) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const width = useElementWidth(containerRef) ?? FALLBACK_CHART_WIDTH;
  const max = niceMax(Math.max(1, ...view.buckets.map((bucket) => bucket.total)));
  const left = 46;
  const plotWidth = width - left - 8;
  const slot = plotWidth / view.buckets.length;
  const barWidth = Math.max(8, Math.min(34, slot * 0.46));
  const radius = Math.min(6, barWidth / 3);
  const y = (value: number) => CHART_TOP + CHART_HEIGHT - (value / max) * CHART_HEIGHT;
  const points = view.buckets.map((bucket, index) => ({
    x: left + slot * index + slot / 2,
    y: y(bucket.total),
  }));
  const peak = view.buckets.reduce(
    (best, bucket, index) => (bucket.total > (view.buckets[best]?.total ?? -1) ? index : best),
    0,
  );
  const focus = hover ?? peak;
  const order = view.legend.map((row) => row.key).reverse();
  const focusBucket = view.buckets[focus];
  const baseline = y(0);
  return (
    <div className="prism-usage__chart" ref={containerRef}>
      <svg width={width} height={CHART_HEIGHT + 34} viewBox={`0 0 ${width} ${CHART_HEIGHT + 34}`}>
        <defs>
          <linearGradient id="prism-line" x1="0" x2="1">
            <stop offset="0" stopColor="#a970ff" />
            <stop offset="1" stopColor="#5b9dff" />
          </linearGradient>
          {MODEL_COLORS.map((color) => (
            <linearGradient key={color} id={gradientId(color)} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor={color} stopOpacity="0.95" />
              <stop offset="1" stopColor={color} stopOpacity="0.5" />
            </linearGradient>
          ))}
          {view.buckets.map((bucket, index) =>
            bucket.total > 0 ? (
              <clipPath key={index} id={`prism-bar-clip-${index}`}>
                <rect
                  x={left + slot * index + (slot - barWidth) / 2}
                  y={y(bucket.total)}
                  width={barWidth}
                  height={baseline - y(bucket.total) + radius}
                  rx={radius}
                />
              </clipPath>
            ) : null,
          )}
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => (
          <g key={ratio}>
            <line
              className="prism-usage__grid"
              x1={left}
              x2={width - 4}
              y1={y(max * ratio)}
              y2={y(max * ratio)}
            />
            <text
              className="prism-usage__axis"
              x={left - 8}
              y={y(max * ratio) + 4}
              textAnchor="end"
            >
              {ratio === 0 ? "0" : formatCompactTokens(max * ratio)}
            </text>
          </g>
        ))}
        {view.buckets.map((bucket, index) => {
          let cursor = 0;
          const x = left + slot * index + (slot - barWidth) / 2;
          return (
            <g
              key={index}
              className="prism-usage__bar"
              data-dim={hover !== null && hover !== index ? "" : undefined}
              onMouseEnter={() => onHover(index)}
              onMouseLeave={() => onHover(null)}
            >
              <rect
                className="prism-usage__column"
                data-active={hover === index ? "" : undefined}
                x={left + slot * index + 2}
                y={CHART_TOP}
                width={Math.max(0, slot - 4)}
                height={CHART_HEIGHT}
                rx={8}
              />
              {bucket.total > 0 ? (
                <g clipPath={`url(#prism-bar-clip-${index})`}>
                  {order.map((key) => {
                    const counts = bucket.models.get(key);
                    if (!counts) return null;
                    const value = totalUsageTokens(counts);
                    const top = y(cursor + value);
                    const h = y(cursor) - top;
                    cursor += value;
                    // 段与段之间留一条细缝，堆叠层次更清楚，也不会变成一整块色砖。
                    const gap = h > 3 && cursor < bucket.total ? 1.5 : 0;
                    return (
                      <rect
                        key={key}
                        x={x}
                        y={top + gap}
                        width={barWidth}
                        height={Math.max(h - gap, 0.5)}
                        fill={`url(#${gradientId(view.colorByKey.get(key) ?? "")})`}
                      />
                    );
                  })}
                </g>
              ) : (
                <rect
                  className="prism-usage__empty"
                  x={x}
                  y={baseline - 2}
                  width={barWidth}
                  height={2}
                  rx={1}
                />
              )}
              <text
                className="prism-usage__axis prism-usage__axis--x"
                data-active={focus === index ? "" : undefined}
                x={left + slot * index + slot / 2}
                y={CHART_HEIGHT + 28}
                textAnchor="middle"
              >
                {view.buckets.length > 10 && index % 2 === 1 ? "" : bucket.label}
              </text>
            </g>
          );
        })}
        <path className="prism-usage__line" d={smoothPath(points)} stroke="url(#prism-line)" />
        {points[focus] ? (
          <circle className="prism-usage__peak" cx={points[focus]!.x} cy={points[focus]!.y} r={4} />
        ) : null}
      </svg>
      {focusBucket && focusBucket.total > 0 ? (
        <div className="prism-usage__tip">
          {focusBucket.label} · {formatCompactTokens(focusBucket.total)} tokens
        </div>
      ) : null}
    </div>
  );
}

/** 用真实像素宽度绘图，避免 SVG 横向拉伸把文字和圆角压变形。 */
function useElementWidth(ref: { readonly current: HTMLElement | null }): number | undefined {
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const update = () => setWidth(Math.round(element.getBoundingClientRect().width) || undefined);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function gradientId(color: string): string {
  return `prism-usage-fill-${Math.max(0, MODEL_COLORS.indexOf(color))}`;
}

function Overview({
  view,
  sessionCount,
}: {
  readonly view: DashboardView;
  readonly sessionCount: number;
}) {
  const total = totalUsageTokens(view.totals);
  const items = [
    ["总 tokens", formatCompactTokens(total)],
    ["输出", formatCompactTokens(view.totals.output)],
    ["缓存命中", `${cacheHit(view.totals)}%`],
    ["回复次数", String(view.totals.replies)],
    ["活跃天数", String(view.activeDays)],
    ["会话总数", String(sessionCount)],
  ] as const;
  return (
    <div className="prism-usage__overview">
      {items.map(([label, value]) => (
        <div key={label} className="prism-usage__stat">
          <span className="prism-usage__stat-value">{value}</span>
          <span className="prism-usage__stat-label">{label}</span>
        </div>
      ))}
    </div>
  );
}

function cacheHit(counts: UsageStatsCounts): number {
  const prompt = counts.input + counts.cacheRead + counts.cacheWrite;
  return prompt > 0 ? Math.round((counts.cacheRead / prompt) * 100) : 0;
}

/** 单调三次插值（Fritsch-Carlson），曲线平滑且不会冲到 0 以下。 */
function smoothPath(points: readonly { x: number; y: number }[]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    slopes.push((points[i + 1]!.y - points[i]!.y) / (points[i + 1]!.x - points[i]!.x));
  }
  const tangents = points.map((_, i) => {
    if (i === 0) return slopes[0]!;
    if (i === n - 1) return slopes[n - 2]!;
    const a = slopes[i - 1]!;
    const b = slopes[i]!;
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const dx = (p2.x - p1.x) / 3;
    d += ` C ${p1.x + dx} ${p1.y + tangents[i]! * dx}, ${p2.x - dx} ${p2.y - tangents[i + 1]! * dx}, ${p2.x} ${p2.y}`;
  }
  return d;
}

/** 4 段刻度取整：每段取 1/1.5/2/2.5/3/4/5/6/8 × 10^n，顶部留白不超过约三成。 */
function niceMax(value: number): number {
  const raw = value / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (step * magnitude >= raw) return step * magnitude * 4;
  }
  return 40 * magnitude;
}

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function parseDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year!, (month ?? 1) - 1, date ?? 1);
}

function formatDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
