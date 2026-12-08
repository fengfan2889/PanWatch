package com.panwatch.idea.api;

/**
 * 后端请求失败：status 为 0 表示根本没连上（网络错误），
 * errorCode 用机器可读的原因，message 给界面直接展示。
 */
public class ApiException extends Exception {

    private final int status;
    private final String errorCode;

    public ApiException(int status, String errorCode, String message) {
        super(message);
        this.status = status;
        this.errorCode = errorCode;
    }

    /**
     * @return HTTP 状态码；0 表示网络层失败
     */
    public int getStatus() {
        return status;
    }

    /**
     * @return 机器可读的错误码，如 auth_required / network_error
     */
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

    /**
     * 构造一个网络层异常（状态码固定为 0）。
     *
     * @param message 给用户看的错误描述
     * @return 网络异常
     */
    public static ApiException network(String message) {
        return new ApiException(0, "network_error", message);
    }
}
