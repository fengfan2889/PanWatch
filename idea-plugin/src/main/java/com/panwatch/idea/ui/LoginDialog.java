package com.panwatch.idea.ui;

import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.ui.DialogWrapper;
import com.intellij.openapi.ui.Messages;
import com.intellij.ui.components.JBLabel;
import com.intellij.ui.components.JBPasswordField;
import com.intellij.ui.components.JBTextField;
import com.intellij.util.ui.FormBuilder;
import com.intellij.util.ui.JBUI;
import com.panwatch.idea.PanWatchSettings;
import com.panwatch.idea.api.ApiException;
import com.panwatch.idea.api.Credentials;
import com.panwatch.idea.api.TokenStore;
import com.panwatch.idea.api.PanWatchClient;
import org.jetbrains.annotations.Nullable;

import javax.swing.JComponent;
import javax.swing.JPanel;
import java.awt.BorderLayout;
import java.awt.Dimension;

/**
 * 登录弹窗：拿用户名密码换 token，成功后写 PasswordSafe 并回填设置。
 * 网络请求放后台线程，避免卡住 EDT；失败时把后端错误直接显示在弹窗里。
 */
public class LoginDialog extends DialogWrapper {

    private final JBTextField baseUrlField = new JBTextField();
    private final JBTextField usernameField = new JBTextField();
    private final JBPasswordField passwordField = new JBPasswordField();
    private final JBLabel errorLabel = new JBLabel(" ");

    private String token;

    public LoginDialog() {
        super(true);
        setTitle("PanWatch 登录");
        PanWatchSettings.State state = PanWatchSettings.getInstance().getState();
        baseUrlField.setText(state.baseUrl);
        usernameField.setText(state.username);
        errorLabel.setForeground(UiUtils.UP);
        init();
    }

    public @Nullable String getToken() {
        return token;
    }

    @Override
    protected JComponent createCenterPanel() {
        baseUrlField.setPreferredSize(new Dimension(320, baseUrlField.getPreferredSize().height));
        usernameField.setPreferredSize(new Dimension(320, usernameField.getPreferredSize().height));
        passwordField.setPreferredSize(new Dimension(320, passwordField.getPreferredSize().height));

        JPanel form = FormBuilder.createFormBuilder()
                .addLabeledComponent(new JBLabel("服务器地址"), baseUrlField, 1, false)
                .addLabeledComponent(new JBLabel("用户名"), usernameField, 1, false)
                .addLabeledComponent(new JBLabel("密码"), passwordField, 1, false)
                .addComponentToRightColumn(new JBLabel("地址含 context path，例如 https://域名/pw"))
                .addComponent(errorLabel)
                .getPanel();
        form.setBorder(JBUI.Borders.empty(8, 0));

        JPanel root = new JPanel(new BorderLayout());
        root.add(form, BorderLayout.CENTER);
        return root;
    }

    @Override
    protected void doOKAction() {
        String baseUrl = PanWatchSettings.normalizeBaseUrl(baseUrlField.getText());
        String username = usernameField.getText() == null ? "" : usernameField.getText().trim();
        String password = String.valueOf(passwordField.getPassword());

        if (username.isEmpty()) {
            errorLabel.setText("请输入用户名");
            return;
        }
        if (password.isEmpty()) {
            errorLabel.setText("请输入密码");
            return;
        }

        errorLabel.setText("正在登录…");
        setOKActionEnabled(false);

        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                PanWatchClient client = new PanWatchClient(baseUrl, null);
                String newToken = client.login(username, password);
                TokenStore.getInstance().set(newToken);
                Credentials.setPassword(username, password);
                PanWatchSettings.getInstance().update(
                        baseUrl,
                        username,
                        PanWatchSettings.getInstance().getAccountId(),
                        PanWatchSettings.getInstance().getRefreshSeconds(),
                        PanWatchSettings.getInstance().isAutoRelogin(),
                        PanWatchSettings.getInstance().getCostMethod()
                );
                token = newToken;
                ApplicationManager.getApplication().invokeLater(() -> close(OK_EXIT_CODE));
            } catch (ApiException e) {
                ApplicationManager.getApplication().invokeLater(() -> {
                    errorLabel.setText(e.getMessage());
                    setOKActionEnabled(true);
                });
            } catch (Exception e) {
                ApplicationManager.getApplication().invokeLater(() -> {
                    errorLabel.setText("登录失败：" + e.getMessage());
                    setOKActionEnabled(true);
                });
            }
        });
    }

    public static boolean ensureLogin() {
        String token = TokenStore.getInstance().get();
        if (token != null && !token.isBlank()) {
            return true;
        }
        LoginDialog dialog = new LoginDialog();
        if (!dialog.showAndGet()) {
            return false;
        }
        return dialog.getToken() != null;
    }

    static void showError(String message) {
        Messages.showErrorDialog(message, "PanWatch");
    }
}
