package com.panwatch.idea.model;

/**
 * 后端 AI 建议池里的一条建议；正文优先取 aiResponse，没有时退回 reason。
 */
public final class Suggestion {

    public long id;
    public String stockSymbol;
    public String stockName;
    /** 原始动作标识（buy/sell/hold 等），界面优先用 actionLabel */
    public String action;
    /** 后端给的中文动作文案 */
    public String actionLabel;
    /** 触发信号说明 */
    public String signal;
    /** 简短原因，aiResponse 为空时作为正文 */
    public String reason;
    /** AI 完整回复，优先作为正文 */
    public String aiResponse;
    /** 产生这条建议的 Agent 名称 */
    public String agentLabel;
    /** 建议生成时间（ISO 串） */
    public String createdAt;
    /** 是否已过期 */
    public boolean expired;

    /**
     * 界面上显示的动作文案：优先用后端给的中文标签，没有就退回原始 action。
     *
     * @return 动作文案，不会是 null
     */
    public String displayAction() {
        if (actionLabel != null && !actionLabel.isBlank()) {
            return actionLabel;
        }
        return action == null ? "" : action;
    }

    /**
     * 建议正文：优先用 AI 的完整回复，没有就退回简短 reason。
     *
     * @return 正文，不会是 null
     */
    public String body() {
        if (aiResponse != null && !aiResponse.isBlank()) {
            return aiResponse;
        }
        return reason == null ? "" : reason;
    }
}
