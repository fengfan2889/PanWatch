package com.panwatch.idea.ui;

import com.panwatch.idea.model.Position;

import java.time.LocalDate;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.function.Function;

/**
 * 持仓表的列定义。列的顺序、宽度、对齐、排序口径都收在这里，
 * 这样「显示/隐藏列」只需要按 key 过滤一遍即可，表头点击排序也复用同一套取值函数。
 */
public final class PositionColumns {

    public static final class Column {
        public final String key;
        public final String title;
        public final int width;
        /** 数值列右对齐，并按数值大小排序 */
        public final boolean numeric;
        /** 可点击查看详情，用链接色 + 手型光标 */
        public final boolean link;
        public final String tooltip;
        public final Function<Position, Object> sortValue;
        public final Function<Position, String> display;
        /** 1 涨（红）/ -1 跌（绿）/ 0 中性 */
        public final Function<Position, Integer> tone;

        Column(String key, String title, int width, boolean numeric, boolean link, String tooltip,
               Function<Position, Object> sortValue, Function<Position, String> display,
               Function<Position, Integer> tone) {
            this.key = key;
            this.title = title;
            this.width = width;
            this.numeric = numeric;
            this.link = link;
            this.tooltip = tooltip;
            this.sortValue = sortValue;
            this.display = display;
            this.tone = tone;
        }
    }

    public static final List<Column> ALL = Arrays.asList(
            new Column("code", "代码", 88, false, true, "点击查看交易历史",
                    p -> safe(p.stockSymbol),
                    p -> nullToDash(p.stockSymbol), null),
            new Column("name", "名称", 126, false, true, "点击查看 AI 分析",
                    p -> safe(p.stockName),
                    p -> nullToDash(p.stockName), null),
            new Column("market", "市场", 54, false, false, null,
                    p -> safe(p.stockMarket),
                    p -> nullToDash(p.stockMarket), null),
            new Column("qty", "持仓", 70, true, false, null,
                    p -> p.quantity,
                    p -> UiUtils.qty(p.quantity), null),
            new Column("cost", "成本", 76, true, false, null,
                    p -> p.costPrice,
                    p -> UiUtils.money(p.costPrice), null),
            new Column("price", "现价", 76, true, false, null,
                    p -> p.currentPrice > 0d ? (Object) p.currentPrice : null,
                    p -> p.currentPrice > 0d ? UiUtils.money(p.currentPrice) : "—", null),
            new Column("value", "市值", 96, true, false, null,
                    p -> p.marketValue(),
                    p -> UiUtils.amount(p.marketValue()), null),
            new Column("pnl", "浮盈", 94, true, false, null,
                    p -> p.unrealizedPnl,
                    p -> UiUtils.signedMoney(p.unrealizedPnl),
                    p -> sign(p.unrealizedPnl)),
            new Column("pnlPct", "盈亏率", 80, true, false, null,
                    p -> p.pnlPct(),
                    p -> UiUtils.pct(p.pnlPct()),
                    p -> sign(p.pnlPct())),
            new Column("days", "持有天数", 78, true, false, null,
                    PositionColumns::days,
                    p -> {
                        Integer d = days(p);
                        return d == null ? "—" : String.valueOf(d);
                    }, null)
    );

    /** 默认可见列：保持之前「代码/名称/持仓/成本/现价/市值/浮盈/盈亏率」的观感 */
    public static final String DEFAULT_VISIBLE = "code,name,qty,cost,price,value,pnl,pnlPct";

    private PositionColumns() {
    }

    /**
     * @return 默认可见列
     */
    public static List<Column> defaults() {
        return parse(DEFAULT_VISIBLE);
    }

    /**
     * 按 key 查列定义。
     *
     * @param key 列 key
     * @return 列定义，未知 key 返回 null
     */
    public static Column byKey(String key) {
        for (Column c : ALL) {
            if (c.key.equals(key)) {
                return c;
            }
        }
        return null;
    }

    /** "code,name,qty" → 列列表；未知 key 忽略，空结果回退到默认列 */
    public static List<Column> parse(String csv) {
        List<Column> result = new ArrayList<>();
        if (csv != null) {
            for (String raw : csv.split(",")) {
                String key = raw.trim();
                if (key.isEmpty()) {
                    continue;
                }
                Column c = byKey(key);
                if (c != null && !result.contains(c)) {
                    result.add(c);
                }
            }
        }
        if (result.isEmpty()) {
            for (String key : DEFAULT_VISIBLE.split(",")) {
                Column c = byKey(key.trim());
                if (c != null) {
                    result.add(c);
                }
            }
        }
        return result;
    }

    /**
     * 把列列表序列化成逗号分隔的 key，用于持久化。
     *
     * @param columns 列列表
     * @return 逗号分隔的 key
     */
    public static String keys(List<Column> columns) {
        StringBuilder sb = new StringBuilder();
        for (Column c : columns) {
            if (sb.length() > 0) {
                sb.append(',');
            }
            sb.append(c.key);
        }
        return sb.toString();
    }

    private static Integer days(Position p) {
        if (p.openedAt == null || p.openedAt.length() < 10) {
            return null;
        }
        try {
            LocalDate from = LocalDate.parse(p.openedAt.substring(0, 10));
            long days = ChronoUnit.DAYS.between(from, LocalDate.now());
            return (int) Math.max(0, days);
        } catch (Exception e) {
            return null;
        }
    }

    private static int sign(double value) {
        if (value > 0d) {
            return 1;
        }
        return value < 0d ? -1 : 0;
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }

    private static String nullToDash(String value) {
        return value == null || value.isBlank() ? "—" : value;
    }
}
