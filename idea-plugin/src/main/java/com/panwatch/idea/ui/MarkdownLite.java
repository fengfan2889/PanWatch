package com.panwatch.idea.ui;

/**
 * 极简 Markdown → HTML，只覆盖 AI 回复里常见的标题、列表、加粗、行内代码。
 * Swing 的 HTML 渲染器只支持 HTML 3.2 子集，样式尽量用内联属性。
 */
public final class MarkdownLite {

    private MarkdownLite() {
    }

    /**
     * 把 AI 回复转成 Swing 能渲染的 HTML。
     *
     * @param markdown 原始 Markdown；空内容返回「（无内容）」
     * @return HTML 片段
     */
    public static String toHtml(String markdown) {
        if (markdown == null || markdown.isBlank()) {
            return "<p style='color:" + HtmlTheme.muted() + "'>（无内容）</p>";
        }
        String[] lines = markdown.replace("\r\n", "\n").split("\n", -1);
        StringBuilder out = new StringBuilder();
        boolean inList = false;
        boolean inCode = false;

        for (String raw : lines) {
            String trimmed = raw.trim();
            // 代码围栏必须优先判断：代码块里的 # / - 不是标题或列表
            if (trimmed.startsWith("```")) {
                if (inCode) {
                    out.append("</pre>");
                    inCode = false;
                } else {
                    if (inList) {
                        out.append("</ul>");
                        inList = false;
                    }
                    out.append("<pre style='background:").append(HtmlTheme.code())
                            .append(";padding:8px;margin:6px 0'>");
                    inCode = true;
                }
                continue;
            }
            if (inCode) {
                out.append(UiUtils.escapeHtml(raw)).append("\n");
                continue;
            }
            if (trimmed.isEmpty()) {
                if (inList) {
                    out.append("</ul>");
                    inList = false;
                }
                out.append("<br>");
                continue;
            }
            if (trimmed.startsWith("#### ")) {
                closeList(out, inList);
                inList = false;
                out.append("<h4 style='margin:8px 0 4px 0'>").append(inline(trimmed.substring(5))).append("</h4>");
            } else if (trimmed.startsWith("### ")) {
                closeList(out, inList);
                inList = false;
                out.append("<h4 style='margin:8px 0 4px 0'>").append(inline(trimmed.substring(4))).append("</h4>");
            } else if (trimmed.startsWith("## ")) {
                closeList(out, inList);
                inList = false;
                out.append("<h3 style='margin:10px 0 4px 0'>").append(inline(trimmed.substring(3))).append("</h3>");
            } else if (trimmed.startsWith("# ")) {
                closeList(out, inList);
                inList = false;
                out.append("<h2 style='margin:10px 0 4px 0'>").append(inline(trimmed.substring(2))).append("</h2>");
            } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
                if (!inList) {
                    out.append("<ul style='margin:4px 0 4px 16px;padding:0'>");
                    inList = true;
                }
                out.append("<li style='margin:2px 0'>").append(inline(trimmed.substring(2))).append("</li>");
            } else if (trimmed.matches("^\\d+[.)]\\s+.*")) {
                if (!inList) {
                    out.append("<ul style='margin:4px 0 4px 16px;padding:0'>");
                    inList = true;
                }
                String text = trimmed.replaceFirst("^\\d+[.)]\\s+", "");
                out.append("<li style='margin:2px 0'>").append(inline(text)).append("</li>");
            } else {
                closeList(out, inList);
                inList = false;
                out.append("<p style='margin:5px 0'>").append(inline(trimmed)).append("</p>");
            }
        }
        if (inList) {
            out.append("</ul>");
        }
        if (inCode) {
            out.append("</pre>");
        }
        return out.toString();
    }

    private static void closeList(StringBuilder out, boolean inList) {
        if (inList) {
            out.append("</ul>");
        }
    }

    private static String inline(String text) {
        String escaped = UiUtils.escapeHtml(text);
        escaped = escaped.replaceAll("\\*\\*([^*]+)\\*\\*", "<b>$1</b>");
        escaped = escaped.replaceAll("`([^`]+)`",
                "<font face='monospace' style='background:" + HtmlTheme.code() + "'>$1</font>");
        return escaped;
    }
}
