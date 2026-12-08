package com.panwatch.idea.model;

/**
 * 批量行情接口返回的一只标的报价，用于给后端没带现价的持仓补价。
 */
public final class Quote {

    /** 股票代码，作为报价表的键 */
    public String symbol;
    /** 市场标识 */
    public String market;
    /** 名称；持仓本身没名字时可拿来补 */
    public String name;
    /** 现价 */
    public double currentPrice;
    /** 当日涨跌幅（百分比数值） */
    public double changePct;
}
