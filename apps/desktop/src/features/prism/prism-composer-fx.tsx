import { PixelPets } from "./pixel-pets";
import { usePrismActive } from "./use-prism";

interface PrismComposerFxProps {
  readonly busy: boolean;
  readonly attentive: boolean;
}

/**
 * 输入框的流光边框、底部辉光和像素宠物。作为 composer__surface 的子层绘制，
 * 不拦截输入框本身的鼠标事件；非 Prism 主题时不渲染。
 */
export function PrismComposerFx({ busy, attentive }: PrismComposerFxProps) {
  if (!usePrismActive()) return null;
  return (
    <>
      <span className="prism-glow" data-busy={busy || undefined} aria-hidden="true" />
      <span className="prism-border" data-busy={busy || undefined} aria-hidden="true" />
      <PixelPets busy={busy} attentive={attentive} />
    </>
  );
}
