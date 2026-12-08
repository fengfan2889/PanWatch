package com.panwatch.idea.ui;

import com.intellij.ui.JBColor;

/**
 * JEditorPane 里用的是 HTML 3.2 子集，CSS 变量拿不到，
 * 只能按当前主题（明/暗）把颜色算成十六进制字符串塞进标签属性里。
 */
public final class HtmlTheme {

    private HtmlTheme() {
    }

    /**
     * @return 当前 IDEA 主题是否为暗色
     */
    public static boolean dark() {
        return !JBColor.isBright();
    }

    /** 正文 */
    public static String text() {
        return dark() ? "#d6d6d6" : "#222222";
    }

    /** 次要说明文字 */
    public static String muted() {
        return dark() ? "#9d9d9d" : "#888888";
    }

    /** 分隔线 / 卡片描边 */
    public static String border() {
        return dark() ? "#4b4f52" : "#e2e2e2";
    }

    /** 卡片底色 */
    public static String surface() {
        return dark() ? "#33373a" : "#f7f7f7";
    }

    /** 表格表头底色 */
    public static String header() {
        return dark() ? "#3b3f42" : "#f0f0f0";
    }

    /** 斑马纹底色 */
    public static String stripe() {
        return dark() ? "#303437" : "#fafafa";
    }

    /** 行内代码底色 */
    public static String code() {
        return dark() ? "#3c4043" : "#f0f0f0";
    }

    /** A 股习惯：涨红 */
    public static String up() {
        return dark() ? "#ef5350" : "#c62828";
    }

    /** A 股习惯：跌绿 */
    public static String down() {
        return dark() ? "#66bb6a" : "#2e7d32";
    }

    /** 中性强调（观望/链接） */
    public static String info() {
        return dark() ? "#64b5f6" : "#1565c0";
    }

    /** 提示色 */
    public static String warn() {
        return dark() ? "#d9a94a" : "#b8860b";
    }

    /** 交易历史里被点中的那一行 */
    public static String selectedRow() {
        return dark() ? "#4d4222" : "#fff3cd";
    }

    /** 与选中行有买卖配对关系的行 */
    public static String relatedRow() {
        return dark() ? "#2e3c4e" : "#e8f0fe";
    }

    /** 数值按符号取色：正红负绿，零取正文色 */
    public static String sign(Double value) {
        if (value == null || value == 0d) {
            return text();
        }
        return value > 0 ? up() : down();
    }

    /**
     * @return HTML 文档开头，正文颜色跟随主题
     */
    public static String open() {
        return "<html><body text='" + text() + "'>";
    }

    /**
     * @return HTML 文档结尾
     */
    public static String close() {
        return "</body></html>";
    }

    /** 小号灰字 */
    public static String mutedSmall(String content) {
        return "<font size='-1' color='" + muted() + "'>" + UiUtils.escapeHtml(content) + "</font>";
    }
}
