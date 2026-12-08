package com.panwatch.idea;

import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.components.PersistentStateComponent;
import com.intellij.openapi.components.Service;
import com.intellij.openapi.components.State;
import com.intellij.openapi.components.Storage;
import org.jetbrains.annotations.NotNull;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * 插件配置。密码与 token 不放这里，统一走 PasswordSafe。
 */
@Service(Service.Level.APP)
@State(name = "PanWatchSettings", storages = @Storage("panwatch.xml"))
public final class PanWatchSettings implements PersistentStateComponent<PanWatchSettings.State> {

    public static final String DEFAULT_BASE_URL = "https://192.168.0.1/panwatch";

    public static final class State {
        public String baseUrl = DEFAULT_BASE_URL;
        public String username = "";
        public int accountId = -1;
        public int refreshSeconds = 60;
        public boolean autoRelogin = false;
        /** 持仓表可见列，逗号分隔的列 key */
        public String visibleColumns = "code,name,qty,cost,price,value,pnl,pnlPct";
        /** 列配置结构版本，用来把新列塞进老用户已保存的配置 */
        public int columnsVersion = 2;
        /** 成本结转方式：fifo / lifo，默认后进先出 */
        public String costMethod = "lifo";
    }

    private State state = new State();

    /**
     * @return 应用级单例
     */
    public static PanWatchSettings getInstance() {
        return ApplicationManager.getApplication().getService(PanWatchSettings.class);
    }

    @Override
    public @NotNull State getState() {
        return state;
    }

    @Override
    public void loadState(@NotNull State state) {
        this.state = state;
        // 空地址 / 本地调试地址回到默认服务器
        if (isLegacyBaseUrl(this.state.baseUrl)) {
            this.state.baseUrl = DEFAULT_BASE_URL;
        }
        // v1 的用户配置里还没有「市值」列，插到「现价」后面并升到 v2
        if (this.state.columnsVersion < 2) {
            this.state.visibleColumns = insertColumn(this.state.visibleColumns, "value", "price");
            this.state.columnsVersion = 2;
        }
        // 老配置没有这个字段，反序列化后是 null，统一按后进先出处理
        this.state.costMethod = normalizeCostMethod(this.state.costMethod);
    }

    private static boolean isLegacyBaseUrl(String raw) {
        if (raw == null || raw.isBlank()) {
            return true;
        }
        String value = raw.trim().toLowerCase();
        try {
            String host = java.net.URI.create(value).getHost();
            return host != null && ("127.0.0.1".equals(host) || "localhost".equals(host));
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * 把配置里的成本结转方式收敛成 fifo / lifo，未知值按后进先出。
     *
     * @param raw 原始配置值，可能为 null
     * @return 规范化结果
     */
    public static String normalizeCostMethod(String raw) {
        String value = raw == null ? "" : raw.trim().toLowerCase();
        // 空值（包括老配置里没有这个字段）按插件默认：后进先出
        return "fifo".equals(value) ? "fifo" : "lifo";
    }

    private static String insertColumn(String csv, String key, String after) {
        if (csv == null || csv.isBlank()) {
            return csv;
        }
        List<String> keys = new ArrayList<>(Arrays.asList(csv.split(",")));
        if (keys.contains(key)) {
            return csv;
        }
        int index = keys.indexOf(after);
        if (index >= 0) {
            keys.add(index + 1, key);
        } else {
            keys.add(key);
        }
        return String.join(",", keys);
    }

    public String getBaseUrl() {
        return normalizeBaseUrl(state.baseUrl);
    }

    public String getUsername() {
        return state.username == null ? "" : state.username;
    }

    public int getAccountId() {
        return state.accountId;
    }

    public int getRefreshSeconds() {
        return state.refreshSeconds;
    }

    public String getCostMethod() {
        return normalizeCostMethod(state.costMethod);
    }

    public void setCostMethod(String method) {
        state.costMethod = normalizeCostMethod(method);
    }

    public boolean isAutoRelogin() {
        return state.autoRelogin;
    }

    /**
     * 一次性写入设置页的所有字段，内部会做规范化和边界收敛。
     *
     * @param baseUrl        服务器地址
     * @param username       用户名
     * @param accountId      账户 id，-1 表示全部账户
     * @param refreshSeconds 自动刷新间隔，负数会收敛到 0（关闭）
     * @param autoRelogin    token 失效时是否用保存的密码自动重登
     * @param costMethod     成本结转方式 fifo / lifo
     */
    public void update(String baseUrl, String username, int accountId, int refreshSeconds,
                       boolean autoRelogin, String costMethod) {
        state.baseUrl = normalizeBaseUrl(baseUrl);
        state.username = username == null ? "" : username.trim();
        state.accountId = accountId;
        state.refreshSeconds = Math.max(0, refreshSeconds);
        state.autoRelogin = autoRelogin;
        state.costMethod = normalizeCostMethod(costMethod);
    }

    public void setAccountId(int accountId) {
        state.accountId = accountId;
    }

    public String getVisibleColumns() {
        return state.visibleColumns == null || state.visibleColumns.isBlank()
                ? "code,name,qty,cost,price,value,pnl,pnlPct"
                : state.visibleColumns;
    }

    public void setVisibleColumns(String keys) {
        state.visibleColumns = keys == null ? "" : keys;
    }

    /**
     * 去掉首尾空格和末尾斜杠，空值回退到默认服务器。
     *
     * @param raw 原始地址
     * @return 规范化后的地址
     */
    public static String normalizeBaseUrl(String raw) {
        if (raw == null || raw.isBlank()) {
            return DEFAULT_BASE_URL;
        }
        String url = raw.trim();
        while (url.endsWith("/")) {
            url = url.substring(0, url.length() - 1);
        }
        return url;
    }
}
