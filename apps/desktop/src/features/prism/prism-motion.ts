/*
 * Prism 动效的公共底座：弹簧缓动、一次性动效属性、发送起飞和菜单展开原点。
 * 弹簧曲线预先算成 CSS linear() 缓动，交给合成器播放，运行期不跑逐帧 JS。
 */

export interface SpringPreset {
  readonly stiffness: number;
  readonly damping: number;
  readonly mass: number;
}

export const SPRINGS = {
  snappy: { stiffness: 420, damping: 30, mass: 0.9 },
  bouncy: { stiffness: 380, damping: 20, mass: 1 },
  gentle: { stiffness: 260, damping: 26, mass: 1.05 },
  micro: { stiffness: 440, damping: 24, mass: 0.85 },
} as const satisfies Record<string, SpringPreset>;

export type SpringName = keyof typeof SPRINGS;

export interface SpringCurve {
  readonly durationMs: number;
  /** CSS linear() 缓动，进度 0→1，可能过冲到 1 以上。 */
  readonly easing: string;
}

const SETTLE_EPSILON = 0.002;
const SAMPLE_MS = 16;
const MAX_MS = 2000;

/** 阻尼弹简谐运动从 0 到 1 的位移，单位质量弹簧的解析解。 */
function springPosition(preset: SpringPreset, tSec: number): number {
  const omega = Math.sqrt(preset.stiffness / preset.mass);
  const zeta = preset.damping / (2 * Math.sqrt(preset.stiffness * preset.mass));
  if (zeta < 1) {
    const omegaD = omega * Math.sqrt(1 - zeta * zeta);
    const envelope = Math.exp(-zeta * omega * tSec);
    return (
      1 - envelope * (Math.cos(omegaD * tSec) + ((zeta * omega) / omegaD) * Math.sin(omegaD * tSec))
    );
  }
  // 临界与过阻尼都按临界阻尼近似，足够用于界面动效。
  return 1 - Math.exp(-omega * tSec) * (1 + omega * tSec);
}

const curveCache = new Map<string, SpringCurve>();

export function springCurve(preset: SpringPreset): SpringCurve {
  const key = `${preset.stiffness}/${preset.damping}/${preset.mass}`;
  const cached = curveCache.get(key);
  if (cached) return cached;

  const samples: number[] = [];
  let settledAt = MAX_MS;
  for (let ms = 0; ms <= MAX_MS; ms += SAMPLE_MS) {
    const value = springPosition(preset, ms / 1000);
    samples.push(value);
    // 连续两帧都贴近终点才算停稳，避免在过冲的波峰处误判。
    const previous = samples.at(-2);
    if (
      ms > 0 &&
      Math.abs(1 - value) < SETTLE_EPSILON &&
      previous !== undefined &&
      Math.abs(1 - previous) < SETTLE_EPSILON
    ) {
      settledAt = ms;
      break;
    }
  }
  samples[samples.length - 1] = 1;
  const stops = samples.map((value) => Number(value.toFixed(3))).join(", ");
  const curve = { durationMs: settledAt, easing: `linear(${stops})` };
  curveCache.set(key, curve);
  return curve;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function isPrismThemeActive(): boolean {
  return (
    typeof document !== "undefined" && document.documentElement.dataset.themePreset === "prism"
  );
}

let installed = false;

/**
 * 把弹簧曲线写到根元素上，CSS 里用 var(--prism-spring-bouncy) 和 var(--prism-spring-bouncy-ms) 引用。
 * 只装一次，并挂上菜单展开原点的指针记录。
 */
export function installPrismMotion(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  const root = document.documentElement;
  for (const [name, preset] of Object.entries(SPRINGS)) {
    const curve = springCurve(preset);
    root.style.setProperty(`--prism-spring-${name}`, curve.easing);
    root.style.setProperty(`--prism-spring-${name}-ms`, `${curve.durationMs}ms`);
  }
  installLensOrigin();
}

/** 用弹簧缓动播一段 WAAPI 动画；减少动效或非 Prism 主题时不播。 */
export function playSpring(
  element: Element | null | undefined,
  keyframes: Keyframe[],
  spring: SpringName,
): Animation | null {
  if (!element || prefersReducedMotion() || !isPrismThemeActive()) return null;
  const curve = springCurve(SPRINGS[spring]);
  return element.animate(keyframes, { duration: curve.durationMs, easing: curve.easing });
}

const transientTimers = new WeakMap<Element, number>();

/**
 * 一次性动效：打上属性、到时清掉。重复触发会先摘掉属性强制重播，
 * 状态只挂在 DOM 上，不和组件状态互相牵连。
 */
export function flashAttribute(element: Element | null | undefined, name: string, ms: number) {
  if (!element || prefersReducedMotion() || !isPrismThemeActive()) return;
  const pending = transientTimers.get(element);
  if (pending !== undefined) {
    window.clearTimeout(pending);
    element.removeAttribute(name);
    // 读一次布局，让浏览器认出这是新的一轮动画。
    void (element as HTMLElement).offsetWidth;
  }
  element.setAttribute(name, "");
  transientTimers.set(
    element,
    window.setTimeout(() => {
      transientTimers.delete(element);
      element.removeAttribute(name);
    }, ms),
  );
}

/** 声呐脉冲：定位到某一行时，在它外圈扩一圈光提示"在这里"。 */
export function pulseSonar(element: Element | null | undefined): void {
  flashAttribute(element, "data-prism-sonar", 760);
}

/** 消息是不是刚发出的：用来只给新消息播入场，历史消息和虚拟滚动复现的行不播。 */
export function isFreshlySent(createdAt: string, windowMs = 2500): boolean {
  const sentAt = Date.parse(createdAt);
  return Number.isFinite(sentAt) && Date.now() - sentAt < windowMs;
}

// ---- 发送起飞：新建页输入框落到会话页底部 --------------------------------

interface LiftoffSource {
  readonly rect: DOMRect;
  readonly at: number;
}

const LIFTOFF_WINDOW_MS = 6000;
let liftoffSource: LiftoffSource | null = null;

/** 新建会话发出时记下输入框位置；会话页的输入框挂载时从这里起飞。 */
export function noteComposerLiftoff(surface: Element | null): void {
  if (!surface || !isPrismThemeActive()) return;
  liftoffSource = { rect: surface.getBoundingClientRect(), at: performance.now() };
}

/** 会话页输入框挂载时调用：有新近的起点就从原位置弹到新位置，并在原位置留一圈光环。 */
export function playComposerLiftoff(surface: Element | null): void {
  const source = liftoffSource;
  liftoffSource = null;
  if (!surface || !source || performance.now() - source.at > LIFTOFF_WINDOW_MS) return;
  if (prefersReducedMotion() || !isPrismThemeActive()) return;
  const target = surface.getBoundingClientRect();
  const dy = Math.max(-420, Math.min(420, Math.round(source.rect.top - target.top)));
  if (Math.abs(dy) < 8) return;
  playSpring(
    surface,
    [{ transform: `translateY(${dy}px) scale(0.985)` }, { transform: "none" }],
    "gentle",
  );
  spawnLiftoffRing(source.rect);
}

function spawnLiftoffRing(rect: DOMRect): void {
  const ring = document.createElement("div");
  ring.className = "prism-liftoff-ring";
  ring.setAttribute("aria-hidden", "true");
  ring.style.left = `${rect.left + rect.width / 2}px`;
  ring.style.top = `${rect.top + rect.height / 2}px`;
  document.body.append(ring);
  const remove = () => ring.remove();
  ring.addEventListener("animationend", remove, { once: true });
  window.setTimeout(remove, 900);
}

// ---- 菜单从触发点展开 ----------------------------------------------------

const LENS_ANIMATION = "prism-lens-in";
const POINTER_FRESH_MS = 600;

/**
 * 菜单入场动画开始时，把 transform-origin 设到最近一次点击的位置，
 * 让它看起来是从按钮里长出来的。键盘打开（没有新近点击）时保留 CSS 里的默认原点。
 */
function installLensOrigin(): void {
  let lastPointer = { x: 0, y: 0, at: -Infinity };
  document.addEventListener(
    "pointerdown",
    (event) => {
      lastPointer = { x: event.clientX, y: event.clientY, at: performance.now() };
    },
    { capture: true, passive: true },
  );
  document.addEventListener("animationstart", (event) => {
    if (event.animationName !== LENS_ANIMATION) return;
    if (performance.now() - lastPointer.at > POINTER_FRESH_MS) return;
    const element = event.target as HTMLElement;
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    const x = Math.max(0, Math.min(box.width, lastPointer.x - box.left));
    const y = Math.max(0, Math.min(box.height, lastPointer.y - box.top));
    element.style.transformOrigin = `${x}px ${y}px`;
  });
}
