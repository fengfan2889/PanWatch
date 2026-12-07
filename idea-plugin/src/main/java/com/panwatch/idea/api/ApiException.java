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

    public boolean isUnauthorized() {
        return status == 401 || "auth_required".equals(errorCode);
    }

    public boolean isNetwork() {
        return status == 0;
    }

    public static ApiException network(String message) {
        return new ApiException(0, "network_error", message);
    }
}
