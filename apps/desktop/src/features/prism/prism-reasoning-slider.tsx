import type { CSSProperties } from "react";

interface ReasoningLevel {
  readonly value: string;
  readonly label: string;
}

interface PrismReasoningSliderProps {
  readonly levels: readonly ReasoningLevel[];
  readonly value: string | undefined;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}

// 固定的星点位置，避免每次渲染跳动。
const SPARKS = [
  [6, 38],
  [11, 70],
  [19, 30],
  [27, 62],
  [34, 44],
  [43, 72],
  [51, 32],
  [58, 58],
  [66, 40],
  [73, 68],
  [81, 34],
  [88, 56],
  [94, 42],
] as const;

/** Prism 主题的推理等级滑块：紫色渐变轨道、闪烁星点、白色圆钮。 */
export function PrismReasoningSlider({
  levels,
  value,
  disabled,
  onChange,
}: PrismReasoningSliderProps) {
  const index = Math.max(
    0,
    levels.findIndex((level) => level.value === value),
  );
  const ratio = levels.length > 1 ? index / (levels.length - 1) : 1;
  const current = levels[index];
  return (
    <div className="prism-reasoning" style={{ "--ratio": ratio } as CSSProperties}>
      <div className="prism-reasoning__head">
        <span>推理等级</span>
        <span className="prism-reasoning__value">{current?.label ?? "--"}</span>
      </div>
      <div className="prism-reasoning__track">
        <span className="prism-reasoning__fill">
          {SPARKS.map(([left, top], sparkIndex) => (
            <span
              key={sparkIndex}
              className="prism-reasoning__spark"
              style={
                {
                  left: `${left}%`,
                  top: `${top}%`,
                  animationDelay: `${(sparkIndex % 5) * 0.37}s`,
                } as CSSProperties
              }
            />
          ))}
        </span>
        <span className="prism-reasoning__knob" />
        <input
          className="prism-reasoning__input"
          type="range"
          min={0}
          max={Math.max(0, levels.length - 1)}
          step={1}
          value={index}
          disabled={disabled}
          aria-label="推理等级"
          aria-valuetext={current?.label}
          onChange={(event) => {
            const next = levels[Number(event.target.value)];
            if (next && next.value !== value) onChange(next.value);
          }}
        />
      </div>
      <div className="prism-reasoning__ticks" aria-hidden="true">
        {levels.map((level) => (
          <span key={level.value} data-active={level.value === current?.value || undefined}>
            {level.label}
          </span>
        ))}
      </div>
    </div>
  );
}
