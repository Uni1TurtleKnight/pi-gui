import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { MARKDOWN_REMARK_PLUGINS } from "../../src/lib/markdown-plugins";

function render(markdown: string): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: MARKDOWN_REMARK_PLUGINS }, markdown),
  );
}

test("single tilde ranges are not rendered as strikethrough", () => {
  const html = render("下限在 220~260ms 左右，拖到 **1.4s~3.8s** 的不是 RTT");
  expect(html).not.toContain("<del>");
  expect(html).toContain("220~260ms");
  expect(html).toContain("<strong>1.4s~3.8s</strong>");
});

test("double tilde still renders strikethrough", () => {
  expect(render("这是~~删除~~文本")).toContain("<del>删除</del>");
});

test("bold next to CJK punctuation renders", () => {
  expect(render("**Hysteria2（或 TUIC）**作第一跳")).toContain(
    "<strong>Hysteria2（或 TUIC）</strong>作第一跳",
  );
  expect(render("是**“必须保家宽落地”**的做法")).toContain(
    "<strong>“必须保家宽落地”</strong>的做法",
  );
});
