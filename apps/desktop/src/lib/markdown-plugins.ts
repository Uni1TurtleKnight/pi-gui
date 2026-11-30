import type { Options } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";

/**
 * 消息与文件预览共用的 remark 插件。
 * - singleTilde: false：模型常写 "220~260ms" 表示范围，单个 ~ 不应被当成删除线。
 * - cjk-friendly：CommonMark 的强调边界规则要求 ** 旁有空格，中文标点紧贴汉字时会失效。
 */
export const MARKDOWN_REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
];
