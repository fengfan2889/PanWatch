package com.panwatch.idea.ui;

import com.panwatch.idea.model.Position;
import com.panwatch.idea.model.Suggestion;

import java.util.List;

/** AI 建议的 HTML 渲染，版式对齐 Web 端的建议卡片：结论在最上面，正文按 Markdown 轻量渲染。 */
public final class AnalysisHtml {

    private AnalysisHtml() {
    }

    /**
     * @return 加载中的占位 HTML
     */
    public static String loading() {
        return HtmlTheme.open() + "<p style='margin:6px 0'><font color='" + HtmlTheme.muted()
                + "'>加载 AI 分析…</font></p>" + HtmlTheme.close();
    }

    /**
     * @param message 失败原因，null 时显示「未知错误」
     * @return 错误提示 HTML
     */
    public static String error(String message) {
        return HtmlTheme.open() + "<p style='margin:6px 0'><font color='" + HtmlTheme.up() + "'>加载失败："
                + UiUtils.escapeHtml(message == null ? "未知错误" : message) + "</font></p>" + HtmlTheme.close();
    }

    /**
     * 渲染 AI 分析区：顶部结论，下面按时间倒序列出各条建议的正文。
     *
     * @param position 持仓，提供名称/代码/现价
     * @param list     建议列表；为空时显示「暂无分析」
     * @return 分析区 HTML
     */
    public static String build(Position position, List<Suggestion> list) {
        StringBuilder h = new StringBuilder(HtmlTheme.open());

        h.append("<p style='margin:0 0 6px 0'>");
        h.append("<b>").append(UiUtils.escapeHtml(nullToEmpty(position.stockName))).append("</b>");
        h.append("　<font color='").append(HtmlTheme.muted()).append("'>")
                .append(UiUtils.escapeHtml(nullToEmpty(position.stockSymbol))).append("</font>");
        if (position.currentPrice > 0d) {
            h.append("　").append(HtmlTheme.mutedSmall("现价 " + UiUtils.money(position.currentPrice)));
        }
        if (position.unrealizedPnl != 0d) {
            h.append("　<font color='").append(HtmlTheme.sign(position.unrealizedPnl)).append("'>")
                    .append(UiUtils.signedAmount(position.unrealizedPnl))
                    .append("（").append(UiUtils.pct(position.pnlPct())).append("）</font>");
        }
        h.append("</p>");

        if (list == null || list.isEmpty()) {
            h.append("<p style='margin:6px 0'><font color='").append(HtmlTheme.muted())
                    .append("'>该股票还没有 AI 建议。可以在 Web 端触发一次 Agent 分析后再来看。</font></p>");
            h.append(HtmlTheme.close());
            return h.toString();
        }

        Suggestion latest = list.get(0);
        String action = latest.displayAction();

        h.append("<table width='100%' cellspacing='1' cellpadding='0' bgcolor='")
                .append(HtmlTheme.border()).append("'><tr>");
        h.append("<td bgcolor='").append(HtmlTheme.surface()).append("' valign='top'>")
                .append("<table width='100%' cellspacing='0' cellpadding='5'><tr><td>")
                .append("<font size='-1' color='").append(HtmlTheme.muted()).append("'>建议</font><br>")
                .append("<b><font color='").append(actionColor(action)).append("'>")
                .append(UiUtils.escapeHtml(action)).append("</font></b>");
        if (latest.signal != null && !latest.signal.isBlank()) {
            h.append("　").append(HtmlTheme.mutedSmall(latest.signal));
        }
        h.append("</td></tr></table></td>");

        StringBuilder meta = new StringBuilder();
        if (latest.createdAt != null) {
            meta.append("生成 ").append(UiUtils.shortTime(latest.createdAt));
        }
        if (latest.agentLabel != null && !latest.agentLabel.isBlank()) {
            if (meta.length() > 0) {
                meta.append("　·　");
            }
            meta.append("来源 ").append(latest.agentLabel);
        }
        if (latest.expired) {
            if (meta.length() > 0) {
                meta.append("　·　");
            }
            meta.append("已过期");
        }
        if (meta.length() > 0) {
            h.append("<td bgcolor='").append(HtmlTheme.surface()).append("' valign='top' width='46%'>")
                    .append("<table width='100%' cellspacing='0' cellpadding='5'><tr><td>")
                    .append("<font size='-1' color='").append(latest.expired ? HtmlTheme.warn() : HtmlTheme.muted())
                    .append("'>").append(UiUtils.escapeHtml(meta.toString())).append("</font>")
                    .append("</td></tr></table></td>");
        }
        h.append("</tr></table>");

        h.append("<table width='100%' cellspacing='0' cellpadding='4'><tr><td>");
        h.append(MarkdownLite.toHtml(latest.body()));
        h.append("</td></tr></table>");

        if (list.size() > 1) {
            h.append("<p style='margin:4px 0 0 0'>")
                    .append(HtmlTheme.mutedSmall("另有 " + (list.size() - 1) + " 条历史建议未展示"))
                    .append("</p>");
        }

        h.append(HtmlTheme.close());
        return h.toString();
    }

    private static String actionColor(String action) {
        if (action == null) {
            return HtmlTheme.info();
        }
        if (action.contains("买") || action.contains("加仓") || action.contains("看多")) {
            return HtmlTheme.up();
        }
        if (action.contains("卖") || action.contains("减仓") || action.contains("看空")) {
            return HtmlTheme.down();
        }
        return HtmlTheme.info();
    }

    private static String nullToEmpty(String value) {
        return value == null ? "" : value;
    }
}
