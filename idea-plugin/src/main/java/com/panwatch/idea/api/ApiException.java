package com.panwatch.idea.api;

public class ApiException extends Exception {

    private final int status;
    private final String errorCode;

    public ApiException(int status, String errorCode, String message) {
        super(message);
        this.status = status;
        this.errorCode = errorCode;
    }

    public int getStatus() {
        return status;
    }

    public String getErrorCode() {
        return errorCode;
    }

    /**
     * 后端解析失败时也会把 401/403 包成 auth_required，
     * 两种都要认，否则登录过期后不会跳登录框。
     */
    public boolean isUnauthorized() {
        return status == 401 || "auth_required".equals(errorCode);
    }

    /** 网络错误没有 HTTP 状态码，客户端统一用 0 表示 */
    public boolean isNetwork() {
        return status == 0;
    }

    public static ApiException network(String message) {
        return new ApiException(0, "network_error", message);
    }
}
