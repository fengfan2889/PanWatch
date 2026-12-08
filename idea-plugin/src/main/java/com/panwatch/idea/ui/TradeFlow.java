package com.panwatch.idea.ui;

import com.panwatch.idea.model.Transaction;

import java.time.LocalDate;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * 原始流水的 FIFO / LIFO 配对，和后端 matching.py 的 match_symbol 同一套规则：
 * 一笔卖出可能吃掉多个买入批次（按消耗量加权平均算买入成本），
 * 买入手续费按消耗比例摊进这笔交易，剩下的买入批次就是当前持仓。
 */
public final class TradeFlow {

    public static final String FIFO = "fifo";
    public static final String LIFO = "lifo";
    /** 插件默认用后进先出 */
    public static final String DEFAULT_METHOD = LIFO;

    /** 股数是浮点累加出来的，容差用来忽略舍入残差，否则会把 0 股当成还有持仓 */
    private static final double EPS = 1e-9;

    /**
     * @param method fifo / lifo，大小写和首尾空格都容忍
     * @return 是后进先出返回 true
     */
    public static boolean isLifo(String method) {
        return LIFO.equalsIgnoreCase(method == null ? "" : method.trim());
    }

    /**
     * 把任意输入收敛成 fifo 或 lifo，未知值按 fifo 处理。
     *
     * @param method 原始成本结转方式
     * @return 规范化的方式
     */
    public static String normalizeMethod(String method) {
        return isLifo(method) ? LIFO : FIFO;
    }

    /**
     * @param method 成本结转方式
     * @return 给界面显示的中文标签
     */
    public static String methodLabel(String method) {
        return isLifo(method) ? "后进先出 LIFO" : "先进先出 FIFO";
    }

    public static final class Row {
        public Transaction tx;
        /** 已实现盈亏（仅配对成功的卖出有值） */
        public double pnl;
        public boolean realized;
        public double pnlPct;
        /** 买入且还没被卖出消耗 = 当前持仓的一部分 */
        public boolean open;
        /** 该买入批次还没卖掉的股数 */
        public double remaining;
        /** 含手续费的买入单价，用来算持仓的预计盈亏 */
        public double openCost;
        /** 有配对关系的对手行（卖出 ↔ 被它吃掉的买入批次），用于点击高亮 */
        public final List<Row> related = new ArrayList<>();
    }

    public static final class Stats {
        public int buyCount;
        public int sellCount;
        public int closeCount;
        public int holdDays;
        public double buyAmount;
        public double sellAmount;
        public double buyQty;
        public double sellQty;
        public double buyAvg;
        public double sellAvg;
        public double realized;
        /** 拿不到现价时为 null，界面显示 -- */
        public Double unrealized;
        public Double total;
        public Double pnlPct;
        public String firstDate;
        public String endDate;
    }

    private static final class Lot {
        double qty;
        double remaining;
        double price;
        double fees;
        Row row;
    }

    public final List<Row> rows = new ArrayList<>();
    public double openQty;
    public double openCost;

    private TradeFlow() {
    }

    /**
     * 用插件默认口径（后进先出）做配对。
     *
     * @param transactions 原始流水
     * @return 配对结果
     */
    public static TradeFlow match(List<Transaction> transactions) {
        return match(transactions, DEFAULT_METHOD);
    }

    /**
     * 按指定口径把买卖流水配对成持仓与已实现盈亏。
     *
     * @param transactions 原始流水，内部会按日期和 id 重新排序
     * @param method       fifo 从最早的批次开始消耗，lifo 从最近的批次开始消耗
     * @return 配对结果，openQty/openCost 为当前剩余持仓
     */
    public static TradeFlow match(List<Transaction> transactions, String method) {
        boolean lifo = isLifo(method);
        TradeFlow flow = new TradeFlow();
        if (transactions == null || transactions.isEmpty()) {
            return flow;
        }

        // 同日多笔按流水 id 排序，和后端 rebuild() 的 trade_date + id 一致
        List<Transaction> sorted = new ArrayList<>(transactions);
        sorted.sort(Comparator
                .comparing((Transaction t) -> t.tradeDate == null ? "" : t.tradeDate)
                .thenComparingLong(t -> t.id));

        List<Lot> lots = new ArrayList<>();
        for (Transaction t : sorted) {
            if (t.quantity <= EPS) {
                continue;
            }
            Row row = new Row();
            row.tx = t;
            flow.rows.add(row);

            if (t.isBuy()) {
                Lot lot = new Lot();
                lot.qty = t.quantity;
                lot.remaining = t.quantity;
                lot.price = t.price;
                lot.fees = t.fees;
                lot.row = row;
                lots.add(lot);
                continue;
            }

            double need = t.quantity;
            double entryValue = 0d;
            double entryQty = 0d;
            double entryFees = 0d;
            while (need > EPS && !lots.isEmpty()) {
                int index = lifo ? lots.size() - 1 : 0;
                Lot lot = lots.get(index);
                double take = Math.min(need, lot.remaining);
                if (take <= EPS) {
                    lots.remove(index);
                    continue;
                }
                entryValue += lot.price * take;
                entryQty += take;
                if (lot.qty > EPS) {
                    entryFees += lot.fees * (take / lot.qty);
                }
                // 记下配对关系，两边都存一份，点任意一边都能高亮另一边
                if (!row.related.contains(lot.row)) {
                    row.related.add(lot.row);
                }
                if (!lot.row.related.contains(row)) {
                    lot.row.related.add(row);
                }
                lot.remaining -= take;
                need -= take;
                if (lot.remaining <= EPS) {
                    lots.remove(index);
                }
            }
            if (entryQty <= EPS) {
                continue;
            }

            double avgEntry = entryValue / entryQty;
            // 卖出费按实际配对到的数量摊：超卖时只对已配对部分计费，剩余数量没有买入批次可配
            double exitFees = t.quantity > EPS ? t.fees * (entryQty / t.quantity) : 0d;
            double totalFees = entryFees + exitFees;
            row.pnl = (t.price - avgEntry) * entryQty - totalFees;
            row.realized = true;
            double costBase = entryValue + totalFees;
            row.pnlPct = costBase != 0d ? row.pnl / costBase * 100d : 0d;
        }

        double qty = 0d;
        double cost = 0d;
        for (Lot lot : lots) {
            if (lot.remaining <= EPS) {
                continue;
            }
            lot.row.open = true;
            lot.row.remaining = lot.remaining;
            lot.row.openCost = lot.price + (lot.qty > EPS ? lot.fees / lot.qty : 0d);
            qty += lot.remaining;
            cost += lot.price * lot.remaining
                    + (lot.qty > EPS ? lot.fees * (lot.remaining / lot.qty) : 0d);
        }
        flow.openQty = qty;
        flow.openCost = qty > EPS ? cost / qty : 0d;
        return flow;
    }

    /**
     * 汇总口径和 Web 端一致：金额用流水的实际收付（买入含费、卖出已扣费），
     * 均价按成交价算，累计盈亏 = 已实现 + 当前持仓浮盈。
     *
     * @param currentPrice 现价；小于等于 0 表示拿不到行情，浮盈相关字段返回 null 由界面显示 --
     * @return 汇总指标
     */
    public Stats stats(double currentPrice) {
        Stats s = new Stats();
        double buyTurnover = 0d;
        double sellTurnover = 0d;

        for (Row r : rows) {
            Transaction t = r.tx;
            if (t.isBuy()) {
                s.buyCount++;
                s.buyAmount += t.amount;
                s.buyQty += t.quantity;
                buyTurnover += t.price * t.quantity;
            } else {
                s.sellCount++;
                s.sellAmount += t.amount;
                s.sellQty += t.quantity;
                sellTurnover += t.price * t.quantity;
                if (r.realized) {
                    s.realized += r.pnl;
                }
            }
        }
        s.buyAvg = s.buyQty > EPS ? buyTurnover / s.buyQty : 0d;
        s.sellAvg = s.sellQty > EPS ? sellTurnover / s.sellQty : 0d;

        if (openQty > EPS) {
            s.unrealized = currentPrice > 0d ? (currentPrice - openCost) * openQty : null;
        } else {
            s.unrealized = 0d;
        }
        s.total = s.unrealized == null ? null : s.realized + s.unrealized;
        s.pnlPct = s.total == null ? null : (s.buyAmount != 0d ? s.total / s.buyAmount * 100d : 0d);

        double qty = 0d;
        for (Row r : rows) {
            double before = qty;
            qty += r.tx.isBuy() ? r.tx.quantity : -r.tx.quantity;
            if (before > EPS && qty <= EPS) {
                s.closeCount++;
            }
        }

        List<String> dates = new ArrayList<>();
        for (Row r : rows) {
            String d = day(r.tx.tradeDate);
            if (!d.isEmpty()) {
                dates.add(d);
            }
        }
        if (!dates.isEmpty()) {
            dates.sort(String::compareTo);
            s.firstDate = dates.get(0);
            String last = dates.get(dates.size() - 1);
            s.endDate = qty > EPS ? LocalDate.now().toString() : last;
            LocalDate from = parseDay(s.firstDate);
            LocalDate to = parseDay(s.endDate);
            if (from != null && to != null) {
                s.holdDays = (int) Math.max(0, ChronoUnit.DAYS.between(from, to));
            }
        }
        return s;
    }

    /**
     * 从 ISO 时间串里截出 yyyy-MM-dd；空值返回空串。
     *
     * @param iso 时间串
     * @return 日期部分
     */
    public static String day(String iso) {
        if (iso == null || iso.isBlank()) {
            return "";
        }
        return iso.length() > 10 ? iso.substring(0, 10) : iso;
    }

    private static LocalDate parseDay(String day) {
        try {
            return day == null || day.isEmpty() ? null : LocalDate.parse(day);
        } catch (Exception e) {
            return null;
        }
    }
}
