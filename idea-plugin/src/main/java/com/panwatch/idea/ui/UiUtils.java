package com.panwatch.idea.ui;

import com.intellij.ui.JBColor;

import java.awt.Color;
import java.time.OffsetDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Locale;

/**
 * 界面共用的格式化工具：金额/价格/数量/百分比、HTML 转义、时间显示。
 * 统一在这里处理，避免各面板各写一套导致数字口径不一致。
 */
public final class UiUtils {

    /** A 股习惯：涨红跌绿 */
    public static final Color UP = new JBColor(new Color(0xD32F2F), new Color(0xEF5350));
    public static final Color DOWN = new JBColor(new Color(0x2E7D32), new Color(0x66BB6A));
    public static final Color LINK = new JBColor(new Color(0x1565C0), new Color(0x64B5F6));
    public static final Color MUTED = JBColor.GRAY;

    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("HH:mm:ss");

    private UiUtils() {
    }

    /**
     * 两位小数金额，不带千分位（表格窄列用）。
     *
     * @param value 金额
     * @return 格式化结果
     */
    public static String money(double value) {
        return String.format(Locale.ROOT, "%.2f", value);
    }

    /**
     * 带正负号的两位小数金额。
     *
     * @param value 金额
     * @return 形如 +12.34 的结果
     */
    public static String signedMoney(double value) {
        return String.format(Locale.ROOT, "%+.2f", value);
    }

    /** 带千分位的金额，和 Web 端的 toLocaleString 观感一致 */
    public static String amount(double value) {
        return String.format(Locale.ROOT, "%,.2f", value);
    }

    /**
     * 带正负号和千分位的金额，用于盈亏。
     *
     * @param value 金额
     * @return 形如 +1,234.56 的结果
     */
    public static String signedAmount(double value) {
        return String.format(Locale.ROOT, "%+,.2f", value);
    }

    /** 价格：4 位小数，A 股习惯 */
    public static String price(double value) {
        return value == 0d ? "—" : String.format(Locale.ROOT, "%.4f", value);
    }

    /**
     * 带正负号的百分比。
     *
     * @param value 百分比数值（12.34 表示 12.34%）
     * @return 形如 +12.34% 的结果
     */
    public static String pct(double value) {
        return String.format(Locale.ROOT, "%+.2f%%", value);
    }

    /**
     * 股数：整数不显示小数，非整数保留两位（ETF 等场景）。
     *
     * @param value 股数
     * @return 格式化结果
     */
    public static String qty(double value) {
        if (Math.abs(value - Math.rint(value)) < 0.0001) {
            return String.format(Locale.ROOT, "%.0f", value);
        }
        return String.format(Locale.ROOT, "%.2f", value);
    }

    /**
     * @return 当前时间的 HH:mm:ss
     */
    public static String now() {
        return OffsetDateTime.now().format(TIME);
    }

    /** 把 System.currentTimeMillis() 格式化成 HH:mm:ss */
    public static String timeOf(long epochMillis) {
        return java.time.Instant.ofEpochMilli(epochMillis)
                .atZone(java.time.ZoneId.systemDefault())
                .format(TIME);
    }

    /**
     * 把 ISO 时间转成 yyyy-MM-dd HH:mm；解析不了就退化成截断字符串。
     *
     * @param iso ISO 时间串
     * @return 短时间显示
     */
    public static String shortTime(String iso) {
        if (iso == null || iso.isBlank()) {
            return "";
        }
        try {
            return OffsetDateTime.parse(iso).format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"));
        } catch (Exception e) {
            return iso.length() > 16 ? iso.substring(0, 16).replace('T', ' ') : iso;
        }
    }

    /**
     * HTML 转义，防止股票名等外部文本破坏标签结构。
     *
     * @param text 原始文本
     * @return 转义结果，null 当空串
     */
    public static String escapeHtml(String text) {
        if (text == null) {
            return "";
        }
        return text.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;");
    }

    /**
     * 纯文本转 HTML：先转义，再把换行变成 br。
     *
     * @param text 原始文本
     * @return HTML 片段
     */
    public static String textToHtml(String text) {
        String escaped = escapeHtml(text == null ? "" : text);
        return escaped.replace("\r\n", "\n").replace("\n", "<br>");
    }
}
