import { useEffect, useId, useLayoutEffect, useRef } from "react";
import type { SessionStatus } from "../../../contracts/desktop-state";
import { PixelPets } from "./pixel-pets";
import { usePrismAuraPhase } from "./prism-aura";
import { playComposerLiftoff, playSpring } from "./prism-motion";
import { usePrismActive } from "./use-prism";

interface PrismComposerFxProps {
  readonly status: SessionStatus;
  /** 当前会话标识；变化时辉光直接复位，不播放完成或报错的过渡。 */
  readonly sessionKey: string;
  readonly attentive: boolean;
}

// 彗星由三段等终点的虚线叠成：越短越亮，形成亮头和渐隐的尾巴。长度按周长百分比计。
const COMET_LAYERS = [
  { len: 34, className: "prism-border__comet prism-border__comet--tail" },
  { len: 20, className: "prism-border__comet prism-border__comet--body" },
  { len: 8, className: "prism-border__comet prism-border__comet--head" },
] as const;

/**
 * 输入框的流光边框、底部辉光和像素宠物。作为 composer__surface 的子层绘制，
 * 不拦截输入框本身的鼠标事件；非 Prism 主题时不渲染。
 */
export function PrismComposerFx({ status, sessionKey, attentive }: PrismComposerFxProps) {
  if (!usePrismActive()) return null;
  return <PrismComposerFxLayers status={status} sessionKey={sessionKey} attentive={attentive} />;
}

function PrismComposerFxLayers({ status, sessionKey, attentive }: PrismComposerFxProps) {
  const phase = usePrismAuraPhase(status, sessionKey);
  const gradientId = `prism-rim-${useId().replace(/:/g, "")}`;
  const glowRef = useRef<HTMLSpanElement>(null);
  const busy = status === "running";

  // 会话页输入框挂载时，如果刚从新建页发出，就从原来的位置弹下来。
  useLayoutEffect(() => {
    if (sessionKey) playComposerLiftoff(glowRef.current?.parentElement ?? null);
    // 只在挂载时消费一次起飞点，之后切换会话不再播。
  }, []);

  // 发出消息、开始生成时，输入框被"推"一下再弹回。
  useEffect(() => {
    if (phase !== "start") return;
    playSpring(
      glowRef.current?.parentElement,
      [{ transform: "translateY(3px) scale(0.99)" }, { transform: "none" }],
      "bouncy",
    );
  }, [phase]);

  return (
    <>
      <span ref={glowRef} className="prism-glow" data-phase={phase} aria-hidden="true" />
      {/*
       * 用 SVG 描边而不是 conic-gradient：后者按角度分布，宽扁的输入框左右短边只占几度，
       * 彩带转过去时整段边框会断光。pathLength 归一化后彗星沿周长匀速走，四条边都能照到。
       */}
      <svg className="prism-border" data-phase={phase} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#ff8a3d" />
            <stop offset="0.18" stopColor="#ff4f6d" />
            <stop offset="0.34" stopColor="#ff4fb8" />
            <stop offset="0.5" stopColor="#a970ff" />
            <stop offset="0.68" stopColor="#5b7cff" />
            <stop offset="0.84" stopColor="#3cc7f5" />
            <stop offset="1" stopColor="#2fd39b" />
          </linearGradient>
        </defs>
        <rect className="prism-border__base" pathLength={100} stroke={`url(#${gradientId})`} />
        {COMET_LAYERS.map((layer) => (
          <rect
            key={layer.len}
            className={layer.className}
            pathLength={100}
            stroke={`url(#${gradientId})`}
            strokeDasharray={`${layer.len} ${100 - layer.len}`}
            style={{ ["--comet-len" as string]: layer.len }}
          />
        ))}
      </svg>
      <PixelPets busy={busy} attentive={attentive} phase={phase} sessionKey={sessionKey} />
    </>
  );
}
