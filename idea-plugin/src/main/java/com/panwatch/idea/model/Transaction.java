package com.panwatch.idea.model;

public final class Transaction {

    public long id;
    public String tradeDate;
    public String direction;
    public double price;
    public double quantity;
    public double amount;
    public double fees;
    public String stockName;
    public String stockSymbol;

    public boolean isBuy() {
        return direction != null && (direction.contains("买") || "buy".equalsIgnoreCase(direction));
    }

    public double signedAmount() {
        return isBuy() ? amount : -amount;
    }
}
