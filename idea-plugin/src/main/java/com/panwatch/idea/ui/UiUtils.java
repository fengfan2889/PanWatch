package com.panwatch.idea.ui;

import com.intellij.ui.JBColor;

import java.awt.Color;
import java.time.OffsetDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Locale;

public final class UiUtils {

    /** A 股习惯：涨红跌绿 */
    public static final Color UP = new JBColor(new Color(0xD32F2F), new Color(0xEF5350));
    public static final Color DOWN = new JBColor(new Color(0x2E7D32), new Color(0x66BB6A));
    public static final Color LINK = new JBColor(new Color(0x1565C0), new Color(0x64B5F6));
    public static final Color MUTED = JBColor.GRAY;

    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("HH:mm:ss");

    private UiUtils() {
    }

    public static String money(double value) {
        return String.format(Locale.ROOT, "%.2f", value);
    }

    public static String signedMoney(double value) {
        return String.format(Locale.ROOT, "%+.2f", value);
    }

    /** 带千分位的金额，和 Web 端的 toLocaleString 观感一致 */
    public static String amount(double value) {
        return String.format(Locale.ROOT, "%,.2f", value);
    }

    public static String signedAmount(double value) {
        return String.format(Locale.ROOT, "%+,.2f", value);
    }

    /** 价格：4 位小数，A 股习惯 */
    public static String price(double value) {
        return value == 0d ? "—" : String.format(Locale.ROOT, "%.4f", value);
    }

    public static String pct(double value) {
        return String.format(Locale.ROOT, "%+.2f%%", value);
    }

    public static String qty(double value) {
        if (Math.abs(value - Math.rint(value)) < 0.0001) {
            return String.format(Locale.ROOT, "%.0f", value);
        }
        return String.format(Locale.ROOT, "%.2f", value);
    }

    public static String now() {
        return OffsetDateTime.now().format(TIME);
    }

    /** 把 System.currentTimeMillis() 格式化成 HH:mm:ss */
    public static String timeOf(long epochMillis) {
        return java.time.Instant.ofEpochMilli(epochMillis)
                .atZone(java.time.ZoneId.systemDefault())
                .format(TIME);
    }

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

    public static String escapeHtml(String text) {
        if (text == null) {
            return "";
        }
        return text.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;");
    }

    public static String textToHtml(String text) {
        String escaped = escapeHtml(text == null ? "" : text);
        return escaped.replace("\r\n", "\n").replace("\n", "<br>");
    }
}
