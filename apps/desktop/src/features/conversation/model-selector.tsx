import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import {
  buildModelOptions,
  MODEL_OPTIONS_EMPTY_TITLE,
  THINKING_OPTIONS,
  type ComposerModelOption,
} from "./composer-commands";
import { PrismReasoningSlider } from "../prism/prism-reasoning-slider";
import { usePrismActive } from "../prism/use-prism";

interface ModelSelectorProps {
  readonly runtime: RuntimeSnapshot | undefined;
  readonly provider: string | undefined;
  readonly modelId: string | undefined;
  readonly thinkingLevel: string | undefined;
  readonly disabled?: boolean;
  readonly dropdownPlacement?: "above" | "below";
  readonly showEmptyModelControl?: boolean;
  readonly unselectedModelLabel?: string;
  readonly emptyModelLabel?: string;
  readonly emptyModelTitle?: string;
  readonly onSetModel: (provider: string, modelId: string) => void;
  readonly onSetThinking: (level: string) => void;
  /** 从菜单里选中模型或推理等级后调用，用来把焦点还给输入框。 */
  readonly onAfterSelect?: () => void;
}

type OpenDropdown = "none" | "model" | "thinking";

interface DropdownLayout {
  readonly placement: "above" | "below";
  readonly maxHeight: number | undefined;
}

// 与 CSS 中下拉框的 margin 和窗口边距保持一致，避免菜单贴边或撑出滚动条。
const DROPDOWN_GAP = 6;
const VIEWPORT_MARGIN = 12;
const MIN_COMFORTABLE_HEIGHT = 260;

export function ModelSelector({
  runtime,
  provider,
  modelId,
  thinkingLevel,
  disabled,
  dropdownPlacement = "above",
  showEmptyModelControl = false,
  unselectedModelLabel = "Choose model",
  emptyModelLabel = "Choose model",
  emptyModelTitle = MODEL_OPTIONS_EMPTY_TITLE,
  onSetModel,
  onSetThinking,
  onAfterSelect,
}: ModelSelectorProps) {
  const [open, setOpen] = useState<OpenDropdown>("none");
  const [layout, setLayout] = useState<DropdownLayout>({
    placement: dropdownPlacement,
    maxHeight: undefined,
  });
  const prism = usePrismActive();
  const [modelFilter, setModelFilter] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);

  const modelOptions = useMemo(() => buildModelOptions(runtime), [runtime]);
  const filteredModels = useMemo(() => {
    if (!modelFilter) return modelOptions;
    const q = modelFilter.toLowerCase();
    return modelOptions.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.description.toLowerCase().includes(q) ||
        opt.providerId.toLowerCase().includes(q),
    );
  }, [modelOptions, modelFilter]);

  const groupedModels = useMemo(() => groupByProvider(filteredModels), [filteredModels]);
  const hasAvailableModelOptions = modelOptions.length > 0;
  const hasModelControl = Boolean(provider && modelId) || hasAvailableModelOptions;
  const shouldRenderModelControl = hasModelControl || showEmptyModelControl;
  const modelBadgeLabel =
    provider && modelId
      ? `${provider}:${modelId}`
      : hasAvailableModelOptions
        ? unselectedModelLabel
        : emptyModelLabel;
  const noMatchingModels =
    hasAvailableModelOptions && modelFilter.trim().length > 0 && groupedModels.length === 0;

  useEffect(() => {
    if (open === "none") {
      setModelFilter("");
      return undefined;
    }

    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen("none");
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen("none");
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [open]);

  if (!shouldRenderModelControl && !thinkingLevel) {
    return null;
  }

  const toggle = (target: Exclude<OpenDropdown, "none">, event: ReactMouseEvent<HTMLElement>) => {
    if (open === target) {
      setOpen("none");
      return;
    }
    setLayout(measureDropdownLayout(event.currentTarget, dropdownPlacement));
    setOpen(target);
  };

  const finishSelection = () => {
    setOpen("none");
    // 等菜单卸载后再聚焦，避免点击事件把焦点留在已消失的按钮上。
    if (onAfterSelect) requestAnimationFrame(onAfterSelect);
  };

  const dropdownClassName = `model-selector__dropdown${layout.placement === "below" ? " model-selector__dropdown--below" : ""}`;
  // 只下发可用空间，主题仍用自己的 max-height 上限。
  const dropdownStyle = layout.maxHeight
    ? ({ "--model-selector-space": `${layout.maxHeight}px` } as CSSProperties)
    : undefined;

  return (
    <span className="model-selector" ref={containerRef}>
      {shouldRenderModelControl ? (
        <span className="model-selector__anchor">
          <button
            className="model-selector__badge"
            type="button"
            disabled={disabled}
            onClick={(event) => toggle("model", event)}
          >
            {modelBadgeLabel}
          </button>
          {open === "model" ? (
            <div
              className={dropdownClassName}
              style={dropdownStyle}
              onWheel={(event) => event.stopPropagation()}
            >
              <div className="model-selector__filter">
                <input
                  className="model-selector__filter-input"
                  placeholder="Filter models..."
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  autoFocus
                />
              </div>
              {groupedModels.map((group) => (
                <div key={group.provider}>
                  <div className="model-selector__group-title">{group.provider}</div>
                  {group.items.map((option) => {
                    const isActive = option.providerId === provider && option.modelId === modelId;
                    return (
                      <button
                        className={`model-selector__item${isActive ? " model-selector__item--active" : ""}`}
                        key={`${option.providerId}:${option.modelId}`}
                        type="button"
                        onClick={() => {
                          if (!isActive) {
                            onSetModel(option.providerId, option.modelId);
                          }
                          finishSelection();
                        }}
                      >
                        <span className="model-selector__item-label">{option.label}</span>
                        {isActive ? (
                          <span className="model-selector__item-meta">active</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
              {groupedModels.length === 0 ? (
                <>
                  <div className="model-selector__group-title">
                    {noMatchingModels ? "No matching models" : emptyModelTitle}
                  </div>
                  {noMatchingModels ? (
                    <div className="model-selector__empty">Try a different filter.</div>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </span>
      ) : null}
      {thinkingLevel ? (
        <span className="model-selector__anchor">
          <button
            className="model-selector__badge"
            type="button"
            disabled={disabled}
            onClick={(event) => toggle("thinking", event)}
          >
            {thinkingLevel}
          </button>
          {open === "thinking" ? (
            <div
              className={dropdownClassName}
              style={dropdownStyle}
              onWheel={(event) => event.stopPropagation()}
            >
              {prism ? (
                <PrismReasoningSlider
                  levels={THINKING_OPTIONS}
                  value={thinkingLevel}
                  disabled={disabled}
                  onChange={onSetThinking}
                />
              ) : null}
              <div className="model-selector__group-title">Thinking Level</div>
              {(prism ? [] : THINKING_OPTIONS).map((option) => {
                const isActive = option.value === thinkingLevel;
                return (
                  <button
                    className={`model-selector__item${isActive ? " model-selector__item--active" : ""}`}
                    key={option.value}
                    type="button"
                    onClick={() => {
                      if (!isActive) {
                        onSetThinking(option.value);
                      }
                      finishSelection();
                    }}
                  >
                    <span className="model-selector__item-label">{option.label}</span>
                    <span className="model-selector__item-meta">{option.description}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/** 按徽标位置选择展开方向：首选方向放不下时换到空间更大的一侧，并把高度限制在窗口内。 */
function measureDropdownLayout(anchor: HTMLElement, preferred: "above" | "below"): DropdownLayout {
  const rect = anchor.getBoundingClientRect();
  const spaceAbove = rect.top - DROPDOWN_GAP - VIEWPORT_MARGIN;
  const spaceBelow = window.innerHeight - rect.bottom - DROPDOWN_GAP - VIEWPORT_MARGIN;
  const preferredSpace = preferred === "above" ? spaceAbove : spaceBelow;
  const otherSpace = preferred === "above" ? spaceBelow : spaceAbove;
  const placement =
    preferredSpace >= MIN_COMFORTABLE_HEIGHT || preferredSpace >= otherSpace
      ? preferred
      : preferred === "above"
        ? "below"
        : "above";
  const space = placement === "above" ? spaceAbove : spaceBelow;
  return { placement, maxHeight: Math.max(160, Math.floor(space)) };
}

interface ModelGroup {
  readonly provider: string;
  readonly items: readonly ComposerModelOption[];
}

function groupByProvider(options: readonly ComposerModelOption[]): readonly ModelGroup[] {
  const groups = new Map<string, ComposerModelOption[]>();
  for (const option of options) {
    const existing = groups.get(option.providerId);
    if (existing) {
      existing.push(option);
    } else {
      groups.set(option.providerId, [option]);
    }
  }
  return Array.from(groups.entries()).map(([provider, items]) => ({ provider, items }));
}
