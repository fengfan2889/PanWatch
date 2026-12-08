package com.panwatch.idea.model;

/**
 * 一笔原始成交流水（买入或卖出），对应 /api/live-trading/transactions。
 * 交易历史按 FIFO/LIFO 用这些流水重新配对，不依赖后端的持仓结果。
 */
public final class Transaction {

    /** 流水 id，同日多笔按它排序，保证配对顺序和后端一致 */
    public long id;
    /** 成交时间（ISO 串），配对按日期升序 */
    public String tradeDate;
    /** 方向：买入/卖出，或 buy/sell */
    public String direction;
    /** 成交价 */
    public double price;
    /** 成交数量（股） */
    public double quantity;
    /** 实际收付金额：买入含费，卖出已扣费 */
    public double amount;
    /** 手续费合计 */
    public double fees;
    public String stockName;
    public String stockSymbol;

    /**
     * 判断是不是买入。后端方向字段可能是中文「买入」也可能是英文 buy，
     * 两种历史数据都存在，所以两个都认。
     *
     * @return 买入返回 true
     */
    public boolean isBuy() {
        return direction != null && (direction.contains("买") || "buy".equalsIgnoreCase(direction));
    }

    /**
     * 按现金流方向取金额：买入是流出记负，卖出是流入记正。
     *
     * @return 带符号的金额
     */
    public double signedAmount() {
        return isBuy() ? amount : -amount;
    }
}
