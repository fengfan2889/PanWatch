package com.panwatch.idea.model;

/**
 * 一只股票在当前账户的持仓快照，字段对应 /api/live-trading/positions 的返回。
 * currentPrice 后端可能为空，界面会另拉行情补齐后重算浮盈。
 */
public final class Position {

    public long id;
    /** 所属账户 id，-1 表示未知 */
    public int accountId = -1;
    public String accountName;
    /** 股票代码，交易历史和行情的查询键 */
    public String stockSymbol;
    /** 市场标识（CN/HK/US），补行情时用 */
    public String stockMarket;
    public String stockName;
    /** 持仓数量（股） */
    public double quantity;
    /** 成本价（不含手续费口径，后端计算） */
    public double costPrice;
    /** 现价；后端可能没刷新，0 表示待补行情 */
    public double currentPrice;
    /** 浮动盈亏，补到行情后会按新现价重算 */
    public double unrealizedPnl;
    /** ISO 时间串，用于算持有天数；老数据可能为空 */
    public String openedAt;

    /**
     * 持仓成本总额（成本价 × 数量），不含手续费。
     *
     * @return 投入金额
     */
    public double investedAmount() {
        return costPrice * quantity;
    }

    /**
     * 市值：没行情时按成本价估，和 Web 端一致。
     *
     * @return 当前市值
     */
    public double marketValue() {
        double price = currentPrice > 0d ? currentPrice : costPrice;
        return price * quantity;
    }

    /**
     * 浮动盈亏率，按投入成本算。
     *
     * @return 百分比；成本为 0 时返回 0，避免除零
     */
    public double pnlPct() {
        double cost = investedAmount();
        if (cost == 0d) {
            return 0d;
        }
        return unrealizedPnl / cost * 100d;
    }
}
