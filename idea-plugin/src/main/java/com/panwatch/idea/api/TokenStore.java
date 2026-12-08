package com.panwatch.idea.api;

import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.components.Service;

/**
 * token 的内存缓存。
 * PasswordSafe 属于慢操作，不能在 EDT 上读写，所以 UI 只读这里的 volatile 字段，
 * 真正的加载/落盘都在后台线程完成。
 */
@Service(Service.Level.APP)
public final class TokenStore {

    private volatile String token;
    private volatile boolean loaded;

    public static TokenStore getInstance() {
        return ApplicationManager.getApplication().getService(TokenStore.class);
    }

    /** 只在后台线程调用；双检锁避免并发刷新时多次读 PasswordSafe（慢操作） */
    public void init() {
        if (loaded) {
            return;
        }
        synchronized (this) {
            if (loaded) {
                return;
            }
            token = Credentials.getToken();
            loaded = true;
        }
    }

    /**
     * 读当前 token，EDT 可安全调用（只读 volatile 字段，不碰磁盘）。
     *
     * @return token，未登录或已过期清空后为 null
     */
    public String get() {
        return token;
    }

    /**
     * 更新 token 并落盘，只在后台线程调用。
     *
     * @param newToken 新 token
     */
    public void set(String newToken) {
        token = newToken;
        loaded = true;
        Credentials.setToken(newToken);
    }

    /** 清空内存和 PasswordSafe 里的 token，只在后台线程调用 */
    public void clear() {
        token = null;
        loaded = true;
        Credentials.clearToken();
    }
}
