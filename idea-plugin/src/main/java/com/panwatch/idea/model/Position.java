package com.panwatch.idea.model;

public final class Position {

    public long id;
    public int accountId = -1;
    public String accountName;
    public String stockSymbol;
    public String stockMarket;
    public String stockName;
    public double quantity;
    public double costPrice;
    public double currentPrice;
    public double unrealizedPnl;
    /** ISO 时间串，用于算持有天数；老数据可能为空 */
    public String openedAt;

    public double investedAmount() {
        return costPrice * quantity;
    }

    /** 市值：没行情时按成本价估，和 Web 端一致 */
    public double marketValue() {
        double price = currentPrice > 0d ? currentPrice : costPrice;
        return price * quantity;
    }

    public double pnlPct() {
        double cost = investedAmount();
        if (cost == 0d) {
            return 0d;
        }
        return unrealizedPnl / cost * 100d;
    }
}
