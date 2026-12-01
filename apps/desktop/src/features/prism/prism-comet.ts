/*
 * 输入框流光边框的彗星：一叠嵌套的虚线，沿周长（pathLength=100）叠加出两头都渐隐的亮斑。
 * 每层覆盖 [中心 - tail, 中心 + head]，越靠里的层越短；层数越多，亮度台阶越小。
 * 尾巴长、头部短，但两头都从 0 平滑升起，不会出现一条突然亮起或熄灭的边界。
 */

export const COMET_LAYER_COUNT = 24;
const TAIL_OUTER = 40;
const TAIL_INNER = 4;
const HEAD_OUTER = 10;
const HEAD_INNER = 1;
const PEAK = 0.9;
/** 累计不透明度按 (k/N)^EASE 上升：幂次大于 1，尾尖更淡、核心更集中。 */
const EASE = 1.8;

export interface CometLayer {
  /** 中心之前（尾巴一侧）的长度，也是 dashoffset 的基准。 */
  readonly tail: number;
  /** 中心之后（头部一侧）的长度。 */
  readonly head: number;
  readonly opacity: number;
}

export const COMET_LAYERS: readonly CometLayer[] = (() => {
  const layers: CometLayer[] = [];
  let covered = 0;
  for (let index = 0; index < COMET_LAYER_COUNT; index += 1) {
    const mix = index / (COMET_LAYER_COUNT - 1);
    const target = PEAK * Math.pow((index + 1) / COMET_LAYER_COUNT, EASE);
    // 每层单独的不透明度，使叠加后的累计值正好是 target。
    const opacity = 1 - (1 - target) / (1 - covered);
    covered = target;
    layers.push({
      tail: Number((TAIL_OUTER - (TAIL_OUTER - TAIL_INNER) * mix).toFixed(3)),
      head: Number((HEAD_OUTER - (HEAD_OUTER - HEAD_INNER) * mix).toFixed(3)),
      opacity: Number(opacity.toFixed(4)),
    });
  }
  return layers;
})();

/** 距彗星中心 distance（尾巴一侧为负、头部一侧为正）处，叠加后的不透明度。 */
export function cometAlphaAt(distance: number): number {
  let transparent = 1;
  for (const layer of COMET_LAYERS) {
    if (distance >= -layer.tail && distance <= layer.head) transparent *= 1 - layer.opacity;
  }
  return 1 - transparent;
}
