package com.panwatch.idea.model;

public final class Suggestion {

    public long id;
    public String stockSymbol;
    public String stockName;
    public String action;
    public String actionLabel;
    public String signal;
    public String reason;
    public String aiResponse;
    public String agentLabel;
    public String createdAt;
    public boolean expired;

    public String displayAction() {
        if (actionLabel != null && !actionLabel.isBlank()) {
            return actionLabel;
        }
        return action == null ? "" : action;
    }

    public String body() {
        if (aiResponse != null && !aiResponse.isBlank()) {
            return aiResponse;
        }
        return reason == null ? "" : reason;
    }
}
