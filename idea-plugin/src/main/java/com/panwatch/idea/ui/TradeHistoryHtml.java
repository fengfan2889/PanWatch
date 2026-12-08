package com.panwatch.idea.ui;

import com.panwatch.idea.model.Position;
import com.panwatch.idea.model.Transaction;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 交易历史的 HTML 渲染，版式对齐 Web 端「交易历史」弹窗：
 * 顶部一排指标卡（累计盈亏 / 持仓浮盈 / 盈亏率 / 清仓次数 / 持有天数），
 * 中间买入、卖出汇总，下面按「持仓 / 交易历史」两段列流水，都是倒序（新的在上）。
 * 持仓段是未卖掉的买入批次；交易历史段列全部流水，包含当前持仓对应的买入（标注「持仓」）。
 */
public final class TradeHistoryHtml {

    private TradeHistoryHtml() {
    }

    /**
     * @return 加载中的占位 HTML
     */
    public static String loading() {
        return HtmlTheme.open() + "<p style='margin:6px 0'><font color='" + HtmlTheme.muted()
                + "'>加载交易历史…</font></p>" + HtmlTheme.close();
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
     * 用默认口径渲染，且不高亮任何行。
     *
     * @param position     持仓（提供现价），可为 null
     * @param transactions 原始流水
     * @return 交易历史 HTML
     */
    public static String build(Position position, List<Transaction> transactions) {
        return build(position, transactions, -1L, TradeFlow.DEFAULT_METHOD);
    }

    /**
     * 渲染完整的交易历史页：指标卡、买卖汇总、持仓段、交易历史段。
     *
     * @param position     持仓（提供现价和名称），可为 null
     * @param transactions 原始流水；为空时返回「还没有交易流水」提示
     * @param selectedTxId 被点中的流水 id，-1 表示没有选中；
     *                     选中行和与它有配对关系的买卖行会高亮
     * @param method       成本结转方式 fifo / lifo
     * @return 交易历史 HTML
     */
    public static String build(Position position, List<Transaction> transactions, long selectedTxId, String method) {
        StringBuilder h = new StringBuilder(HtmlTheme.open());

        if (transactions == null || transactions.isEmpty()) {
            h.append("<p style='margin:6px 0'><font color='").append(HtmlTheme.muted())
                    .append("'>该股票还没有交易流水。</font></p>");
            h.append(HtmlTheme.close());
            return h.toString();
        }

        double currentPrice = position == null ? 0d : position.currentPrice;
        String costMethod = TradeFlow.normalizeMethod(method);
        TradeFlow flow = TradeFlow.match(transactions, costMethod);
        TradeFlow.Stats stats = flow.stats(currentPrice);
        Set<Long> relatedIds = relatedIds(flow, selectedTxId);

        h.append("<p style='margin:0 0 6px 0'>");
        h.append("<b>").append(UiUtils.escapeHtml(position == null ? "" : nullToEmpty(position.stockName)))
                .append("</b>　<font color='").append(HtmlTheme.muted()).append("'>")
                .append(UiUtils.escapeHtml(position == null ? "" : nullToEmpty(position.stockSymbol)))
                .append("</font>");
        if (stats.firstDate != null) {
            h.append("　").append(HtmlTheme.mutedSmall(stats.firstDate + " ~ " + stats.endDate));
        }
        h.append("　").append(HtmlTheme.mutedSmall(transactions.size() + " 笔流水"));
        h.append("　").append(HtmlTheme.mutedSmall("成本结转：" + TradeFlow.methodLabel(costMethod)));
        h.append("</p>");

        // ---------- 指标卡 ----------
        h.append("<table width='100%' cellspacing='1' cellpadding='0' bgcolor='")
                .append(HtmlTheme.border()).append("'><tr>");
        h.append(card("累计盈亏", money(stats.total, true), HtmlTheme.sign(stats.total), 20));
        h.append(card("持仓浮盈", money(stats.unrealized, true), HtmlTheme.sign(stats.unrealized), 20));
        h.append(card("盈亏率", pct(stats.pnlPct), HtmlTheme.sign(stats.pnlPct), 20));
        h.append(card("清仓次数", String.valueOf(stats.closeCount), HtmlTheme.text(), 20));
        h.append(card("持有天数", String.valueOf(stats.holdDays), HtmlTheme.text(), 20));
        h.append("</tr></table>");

        // ---------- 买入 / 卖出 汇总 ----------
        h.append("<table width='100%' cellspacing='1' cellpadding='0' bgcolor='")
                .append(HtmlTheme.border()).append("'><tr>");
        h.append(sideCard("买入", HtmlTheme.up(), stats.buyCount, stats.buyAvg, stats.buyQty, stats.buyAmount, 50));
        h.append(sideCard("卖出", HtmlTheme.down(), stats.sellCount, stats.sellAvg, stats.sellQty, stats.sellAmount, 50));
        h.append("</tr></table>");

        // ---------- 分持仓 / 交易历史，都倒序 ----------
        // 持仓段只列未卖掉的买入批次；交易历史段列全部流水（含当前持仓的买入），
        // 和 Web 端一致：同一笔持仓买入会同时出现在两段里。
        List<TradeFlow.Row> openRows = new ArrayList<>();
        for (TradeFlow.Row row : flow.rows) {
            if (row.open) {
                openRows.add(row);
            }
        }
        List<TradeFlow.Row> historyRows = new ArrayList<>(flow.rows);
        Collections.reverse(openRows);
        Collections.reverse(historyRows);

        if (!openRows.isEmpty()) {
            double lotPnl = 0d;
            for (TradeFlow.Row row : openRows) {
                if (currentPrice > 0d) {
                    lotPnl += (currentPrice - row.openCost) * row.remaining;
                }
            }
            h.append(sectionTitle("持仓",
                    openRows.size() + " 笔 · " + UiUtils.qty(flow.openQty) + " 股 · 成本 " + UiUtils.price(flow.openCost)
                            + (currentPrice > 0d ? " · 预计盈亏 " + UiUtils.signedAmount(lotPnl) : "")));

            h.append("<table width='100%' cellspacing='0' cellpadding='3'>");
            h.append("<tr bgcolor='").append(HtmlTheme.header()).append("'>");
            h.append(headCell("买入日期", "left", 24));
            h.append(headCell("数量", "right", 12));
            h.append(headCell("成本价", "right", 14));
            h.append(headCell("现价", "right", 14));
            h.append(headCell("预计盈亏", "right", 20));
            h.append(headCell("盈亏率", "right", 16));
            h.append("</tr>");

            int index = 0;
            for (TradeFlow.Row row : openRows) {
                double pnl = currentPrice > 0d ? (currentPrice - row.openCost) * row.remaining : 0d;
                double pct = currentPrice > 0d && row.openCost > 0d
                        ? (currentPrice - row.openCost) / row.openCost * 100d : 0d;
                h.append("<tr").append(rowAttrs(row, index++, selectedTxId, relatedIds)).append(">");
                h.append("<td>").append(HtmlTheme.mutedSmall(TradeFlow.day(row.tx.tradeDate))).append("</td>");
                h.append("<td align='right'>").append(UiUtils.qty(row.remaining)).append("</td>");
                h.append("<td align='right'>").append(UiUtils.price(row.openCost)).append("</td>");
                h.append("<td align='right'>")
                        .append(currentPrice > 0d ? UiUtils.price(currentPrice) : "—").append("</td>");
                h.append("<td align='right'>");
                if (currentPrice > 0d) {
                    h.append("<font color='").append(HtmlTheme.sign(pnl)).append("'><b>")
                            .append(UiUtils.signedAmount(pnl)).append("</b></font>");
                } else {
                    h.append("<font color='").append(HtmlTheme.muted()).append("'>--</font>");
                }
                h.append("</td>");
                h.append("<td align='right'>");
                if (currentPrice > 0d) {
                    h.append("<font color='").append(HtmlTheme.sign(pct)).append("'>")
                            .append(UiUtils.pct(pct)).append("</font>");
                } else {
                    h.append("<font color='").append(HtmlTheme.muted()).append("'>--</font>");
                }
                h.append("</td>");
                h.append("</tr>");
            }
            h.append("</table>");
        }

        if (!historyRows.isEmpty()) {
            h.append(sectionTitle("交易历史",
                    historyRows.size() + " 笔 · 含持仓买入 " + openRows.size() + " 笔 · 已实现 "
                            + UiUtils.signedAmount(stats.realized)));

            h.append("<table width='100%' cellspacing='0' cellpadding='3'>");
            h.append("<tr bgcolor='").append(HtmlTheme.header()).append("'>");
            h.append(headCell("日期", "left", 22));
            h.append(headCell("方向", "left", 14));
            h.append(headCell("价格", "right", 12));
            h.append(headCell("数量", "right", 12));
            h.append(headCell("金额", "right", 18));
            h.append(headCell("盈亏", "right", 22));
            h.append("</tr>");

            int index = 0;
            for (TradeFlow.Row row : historyRows) {
                Transaction t = row.tx;
                h.append("<tr").append(rowAttrs(row, index++, selectedTxId, relatedIds)).append(">");

                h.append("<td>").append(HtmlTheme.mutedSmall(TradeFlow.day(t.tradeDate))).append("</td>");

                h.append("<td><font color='").append(t.isBuy() ? HtmlTheme.up() : HtmlTheme.down()).append("'>")
                        .append(t.isBuy() ? "买入" : "卖出").append("</font>");
                if (row.open) {
                    h.append(" ").append(HtmlTheme.mutedSmall("持仓"));
                }
                h.append("</td>");

                h.append("<td align='right'>").append(UiUtils.price(t.price)).append("</td>");
                h.append("<td align='right'>").append(UiUtils.qty(t.quantity)).append("</td>");

                h.append("<td align='right'><font color='").append(HtmlTheme.muted()).append("'>")
                        .append(t.isBuy() ? "-" : "+").append(UiUtils.amount(t.amount))
                        .append("</font></td>");

                h.append("<td align='right'>");
                if (row.realized) {
                    h.append("<font color='").append(HtmlTheme.sign(row.pnl)).append("'><b>")
                            .append(UiUtils.signedAmount(row.pnl)).append("</b></font>")
                            .append(HtmlTheme.mutedSmall(" " + UiUtils.pct(row.pnlPct)));
                } else {
                    h.append("<font color='").append(HtmlTheme.muted()).append("'>—</font>");
                }
                h.append("</td>");

                h.append("</tr>");
            }
            h.append("</table>");
        }

        h.append("<p style='margin:8px 0 0 0'>").append(HtmlTheme.mutedSmall(
                TradeFlow.methodLabel(costMethod) + " 配对 · 当前持仓 "
                        + UiUtils.qty(flow.openQty) + " 股 / 成本 " + UiUtils.price(flow.openCost)
                        + (currentPrice > 0 ? " · 现价 " + UiUtils.price(currentPrice) : "")
                        + " · 点行可高亮对应买卖"))
                .append("</p>");

        h.append(HtmlTheme.close());
        return h.toString();
    }

    /** 选中行本身 + 与它有成本结转配对关系的行 */
    private static Set<Long> relatedIds(TradeFlow flow, long selectedTxId) {
        Set<Long> ids = new HashSet<>();
        if (selectedTxId <= 0) {
            return ids;
        }
        for (TradeFlow.Row row : flow.rows) {
            if (row.tx.id == selectedTxId) {
                ids.add(row.tx.id);
                for (TradeFlow.Row other : row.related) {
                    ids.add(other.tx.id);
                }
                break;
            }
        }
        return ids;
    }

    /** id 供 JEditorPane 点击时反查是哪一行；bgcolor 决定高亮 */
    private static String rowAttrs(TradeFlow.Row row, int index, long selectedTxId, Set<Long> relatedIds) {
        String bg = (index % 2 == 0) ? HtmlTheme.surface() : HtmlTheme.stripe();
        if (row.tx.id == selectedTxId) {
            bg = HtmlTheme.selectedRow();
        } else if (relatedIds.contains(row.tx.id)) {
            bg = HtmlTheme.relatedRow();
        }
        return " id='r" + row.tx.id + "' bgcolor='" + bg + "'";
    }

    private static String sectionTitle(String title, String summary) {
        return "<p style='margin:10px 0 3px 0'><b>" + UiUtils.escapeHtml(title) + "</b>　<font size='-1' color='"
                + HtmlTheme.muted() + "'>" + UiUtils.escapeHtml(summary) + "</font></p>";
    }

    private static String card(String label, String value, String color, int widthPct) {
        return "<td width='" + widthPct + "%' bgcolor='" + HtmlTheme.surface() + "' valign='top'>"
                + "<table width='100%' cellspacing='0' cellpadding='5'><tr><td>"
                + "<font size='-1' color='" + HtmlTheme.muted() + "'>" + UiUtils.escapeHtml(label) + "</font><br>"
                + "<b><font color='" + color + "'>" + value + "</font></b>"
                + "</td></tr></table></td>";
    }

    private static String sideCard(String title, String color, int count, double avg, double qty,
                                   double amount, int widthPct) {
        StringBuilder h = new StringBuilder();
        h.append("<td width='").append(widthPct).append("%' bgcolor='").append(HtmlTheme.surface())
                .append("' valign='top'>");
        h.append("<table width='100%' cellspacing='0' cellpadding='5'>");
        h.append("<tr><td colspan='4'><b><font color='").append(color).append("'>")
                .append(title).append("</font></b></td></tr>");
        h.append(row4("笔数", String.valueOf(count), "均价", UiUtils.price(avg)));
        h.append(row4("数量", UiUtils.qty(qty), "金额", UiUtils.amount(amount)));
        h.append("</table></td>");
        return h.toString();
    }

    private static String row4(String l1, String v1, String l2, String v2) {
        return "<tr>"
                + "<td><font size='-1' color='" + HtmlTheme.muted() + "'>" + l1 + "</font></td>"
                + "<td align='right'><font size='-1'>" + v1 + "</font></td>"
                + "<td><font size='-1' color='" + HtmlTheme.muted() + "'>" + l2 + "</font></td>"
                + "<td align='right'><font size='-1'>" + v2 + "</font></td>"
                + "</tr>";
    }

    private static String headCell(String text, String align, int widthPct) {
        return "<td width='" + widthPct + "%' align='" + align + "'><b><font size='-1' color='"
                + HtmlTheme.muted() + "'>" + UiUtils.escapeHtml(text) + "</font></b></td>";
    }

    private static String money(Double value, boolean signed) {
        if (value == null) {
            return "--";
        }
        return signed ? UiUtils.signedAmount(value) : UiUtils.amount(value);
    }

    private static String pct(Double value) {
        return value == null ? "--" : UiUtils.pct(value);
    }

    private static String nullToEmpty(String value) {
        return value == null ? "" : value;
    }
}
