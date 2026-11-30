import { useActiveTheme } from "../../ui/active-theme";

/** Prism 特效只在选中 Prism 主题时启用，其它主题保持原样。 */
export function usePrismActive(): boolean {
  return useActiveTheme().presetId === "prism";
}

/** 粗估 token：CJK 字符约 1 token，其余约 4 字符 1 token。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  return cjk + Math.max(0, text.length - cjk) / 4;
}

export function formatCompactTokens(count: number): string {
  if (count >= 1_000_000_000) return `${trimNumber(count / 1_000_000_000)}B`;
  if (count >= 1_000_000) return `${trimNumber(count / 1_000_000)}M`;
  if (count >= 1000) return `${trimNumber(count / 1000)}k`;
  return String(Math.round(count));
}

function trimNumber(value: number): string {
  return value >= 100 ? String(Math.round(value)) : String(Number(value.toFixed(1)));
}
