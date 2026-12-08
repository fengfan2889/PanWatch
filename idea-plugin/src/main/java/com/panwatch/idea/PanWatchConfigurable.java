package com.panwatch.idea;

import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.options.Configurable;
import com.intellij.openapi.options.ConfigurationException;
import com.intellij.openapi.ui.Messages;
import com.intellij.ui.components.JBLabel;
import com.intellij.ui.components.JBPasswordField;
import com.intellij.ui.components.JBTextField;
import com.intellij.util.ui.FormBuilder;
import com.intellij.util.ui.JBUI;
import com.panwatch.idea.api.ApiException;
import com.panwatch.idea.api.Credentials;
import com.panwatch.idea.api.PanWatchClient;
import org.jetbrains.annotations.Nullable;

import javax.swing.JButton;
import javax.swing.JCheckBox;
import javax.swing.JComboBox;
import javax.swing.JComponent;
import javax.swing.JPanel;
import java.awt.BorderLayout;
import java.awt.FlowLayout;

/**
 * IDEA Settings → Tools → PanWatch 页：服务器、账号、刷新间隔、成本结转等配置。
 * 密码单独存 PasswordSafe，这里只保存用户名；改完地址可先测试连接再保存。
 */
public class PanWatchConfigurable implements Configurable {

    private final JBTextField baseUrlField = new JBTextField();
    private final JBTextField usernameField = new JBTextField();
    private final JBPasswordField passwordField = new JBPasswordField();
    private final JBTextField refreshField = new JBTextField();
    private final JCheckBox autoReloginBox = new JCheckBox("token 失效时用保存的密码自动重新登录");
    private final JComboBox<String> costBox = new JComboBox<>(
            new String[]{"后进先出（LIFO）", "先进先出（FIFO）"});

    private String originalBaseUrl = "";
    private String originalUsername = "";

    /**
     * @return 设置树里显示的页名
     */
    @Override
    public String getDisplayName() {
        return "PanWatch";
    }

    @Override
    public @Nullable JComponent createComponent() {
        JButton testButton = new JButton("测试连接");
        testButton.addActionListener(e -> testConnection());

        JPanel testRow = new JPanel(new FlowLayout(FlowLayout.LEFT, 0, 0));
        testRow.add(testButton);

        JPanel form = FormBuilder.createFormBuilder()
                .addLabeledComponent(new JBLabel("服务器地址"), baseUrlField, 1, false)
                .addComponentToRightColumn(new JBLabel("含 context path" ))
                .addLabeledComponent(new JBLabel("用户名"), usernameField, 1, false)
                .addLabeledComponent(new JBLabel("密码"), passwordField, 1, false)
                .addComponentToRightColumn(new JBLabel("留空表示不修改已保存的密码"))
                .addLabeledComponent(new JBLabel("自动刷新（秒）"), refreshField, 1, false)
                .addComponentToRightColumn(new JBLabel("0 表示关闭自动刷新，建议 30–120"))
                .addLabeledComponent(new JBLabel("成本结转"), costBox, 1, false)
                .addComponentToRightColumn(new JBLabel("交易历史配对方式，默认后进先出"))
                .addComponent(autoReloginBox)
                .addComponent(testRow)
                .getPanel();
        form.setBorder(JBUI.Borders.empty(8, 0));

        JPanel root = new JPanel(new BorderLayout());
        root.add(form, BorderLayout.NORTH);
        return root;
    }

    private void testConnection() {
        String baseUrl = PanWatchSettings.normalizeBaseUrl(baseUrlField.getText());
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                PanWatchClient client = new PanWatchClient(baseUrl, null);
                client.health();
                ApplicationManager.getApplication().invokeLater(
                        () -> Messages.showInfoMessage("连接成功：" + baseUrl, "PanWatch"));
            } catch (ApiException e) {
                ApplicationManager.getApplication().invokeLater(
                        () -> Messages.showErrorDialog(e.getMessage(), "PanWatch 连接失败"));
            }
        });
    }

    /**
     * 只比较能直接看出差异的字段；密码框留空表示沿用旧密码，不参与比较。
     */
    @Override
    public boolean isModified() {
        PanWatchSettings settings = PanWatchSettings.getInstance();
        return !PanWatchSettings.normalizeBaseUrl(baseUrlField.getText()).equals(settings.getBaseUrl())
                || !text(usernameField).equals(settings.getUsername())
                || !text(refreshField).equals(String.valueOf(settings.getRefreshSeconds()))
                || autoReloginBox.isSelected() != settings.isAutoRelogin()
                || !selectedCostMethod().equals(settings.getCostMethod())
                || passwordField.getPassword().length > 0;
    }

    /**
     * 校验并落盘设置。密码留空表示不修改；地址或用户名变了会清 token，
     * 否则新服务器会拿着旧 token 请求，一直 401。
     *
     * @throws ConfigurationException 刷新间隔不是整数/越界，或用户名为空
     */
    @Override
    public void apply() throws ConfigurationException {
        String baseUrl = PanWatchSettings.normalizeBaseUrl(baseUrlField.getText());
        String username = text(usernameField);
        int refresh;
        try {
            refresh = Integer.parseInt(text(refreshField).isEmpty() ? "0" : text(refreshField));
        } catch (NumberFormatException e) {
            throw new ConfigurationException("自动刷新间隔必须是整数秒");
        }
        if (refresh < 0 || refresh > 3600) {
            throw new ConfigurationException("自动刷新间隔需在 0–3600 秒之间");
        }
        if (username.isEmpty()) {
            throw new ConfigurationException("用户名不能为空");
        }

        PanWatchSettings settings = PanWatchSettings.getInstance();
        settings.update(baseUrl, username, settings.getAccountId(), refresh,
                autoReloginBox.isSelected(), selectedCostMethod());

        String password = String.valueOf(passwordField.getPassword());
        if (!password.isEmpty()) {
            Credentials.setPassword(username, password);
        }
        if (!baseUrl.equals(originalBaseUrl) || !username.equals(originalUsername)) {
            Credentials.clearToken();
        }
        passwordField.setText("");
    }

    /**
     * 从配置回填表单，并记下原始地址/用户名，供 apply 时判断是否需要清 token。
     */
    @Override
    public void reset() {
        PanWatchSettings settings = PanWatchSettings.getInstance();
        originalBaseUrl = settings.getBaseUrl();
        originalUsername = settings.getUsername();
        baseUrlField.setText(originalBaseUrl);
        usernameField.setText(originalUsername);
        refreshField.setText(String.valueOf(settings.getRefreshSeconds()));
        autoReloginBox.setSelected(settings.isAutoRelogin());
        costBox.setSelectedIndex("fifo".equals(settings.getCostMethod()) ? 1 : 0);
        passwordField.setText("");
    }

    private String selectedCostMethod() {
        return costBox.getSelectedIndex() == 1 ? "fifo" : "lifo";
    }

    @Override
    public void disposeUIResources() {
    }

    private static String text(JBTextField field) {
        return field.getText() == null ? "" : field.getText().trim();
    }
}
