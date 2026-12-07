package com.panwatch.idea.api;

import com.intellij.credentialStore.CredentialAttributes;
import com.intellij.credentialStore.CredentialAttributesKt;
import com.intellij.ide.passwordSafe.PasswordSafe;

/**
 * 凭据读写：密码和 token 都存 IDEA 自带的 PasswordSafe，不落到 settings XML。
 */
public final class Credentials {

    private static final String SERVICE = "PanWatch";

    private Credentials() {
    }

    private static CredentialAttributes attrs(String key) {
        return new CredentialAttributes(CredentialAttributesKt.generateServiceName(SERVICE, key));
    }

    public static String getPassword(String username) {
        if (username == null || username.isBlank()) {
            return null;
        }
        return PasswordSafe.getInstance().getPassword(attrs("password/" + username));
    }

    public static void setPassword(String username, String password) {
        if (username == null || username.isBlank()) {
            return;
        }
        PasswordSafe.getInstance().setPassword(attrs("password/" + username), password);
    }

    public static String getToken() {
        return PasswordSafe.getInstance().getPassword(attrs("token"));
    }

    public static void setToken(String token) {
        PasswordSafe.getInstance().setPassword(attrs("token"), token);
    }

    public static void clearToken() {
        PasswordSafe.getInstance().setPassword(attrs("token"), null);
    }
}
