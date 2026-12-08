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

    /**
     * 读取某个用户名保存的密码，用于 token 失效后的自动重登。
     *
     * @param username 用户名；为空时直接返回 null
     * @return 密码，未保存过则为 null
     */
    public static String getPassword(String username) {
        if (username == null || username.isBlank()) {
            return null;
        }
        return PasswordSafe.getInstance().getPassword(attrs("password/" + username));
    }

    /**
     * 保存密码到 PasswordSafe；用户名为空时忽略，避免写出无主的凭据。
     *
     * @param username 用户名
     * @param password 密码
     */
    public static void setPassword(String username, String password) {
        if (username == null || username.isBlank()) {
            return;
        }
        PasswordSafe.getInstance().setPassword(attrs("password/" + username), password);
    }

    /**
     * 读取上次登录留下的 token，用于插件启动时免登录。
     *
     * @return token，没有则为 null
     */
    public static String getToken() {
        return PasswordSafe.getInstance().getPassword(attrs("token"));
    }

    /**
     * 登录成功后落盘 token，下次启动直接复用。
     *
     * @param token 服务端签发的 token
     */
    public static void setToken(String token) {
        PasswordSafe.getInstance().setPassword(attrs("token"), token);
    }

    /** 清掉 token（登录过期或被用户主动登出时调用） */
    public static void clearToken() {
        PasswordSafe.getInstance().setPassword(attrs("token"), null);
    }
}
