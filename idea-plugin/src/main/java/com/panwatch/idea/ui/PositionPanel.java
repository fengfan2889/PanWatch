package com.panwatch.idea.ui;

import com.intellij.openapi.Disposable;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.options.ShowSettingsUtil;
import com.intellij.openapi.project.Project;
import com.intellij.ui.components.JBLabel;
import com.intellij.ui.components.JBScrollPane;
import com.intellij.ui.table.JBTable;
import com.intellij.util.ui.JBUI;
import com.panwatch.idea.PanWatchConfigurable;
import com.panwatch.idea.PanWatchSettings;
import com.panwatch.idea.api.ApiException;
import com.panwatch.idea.api.PanWatchClient;
import com.panwatch.idea.api.TokenStore;
import com.panwatch.idea.model.Position;

import javax.swing.JButton;
import javax.swing.JCheckBox;
import javax.swing.JCheckBoxMenuItem;
import javax.swing.JComboBox;
import javax.swing.JLabel;
import javax.swing.JMenuItem;
import javax.swing.JPanel;
import javax.swing.JPopupMenu;
import javax.swing.JSplitPane;
import javax.swing.JTable;
import javax.swing.ListSelectionModel;
import javax.swing.Timer;
import javax.swing.table.TableColumnModel;
import javax.swing.table.TableRowSorter;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.FlowLayout;
import java.awt.event.MouseAdapter;
import java.awt.event.MouseEvent;
import java.net.URI;
import java.text.Collator;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

/**
 * 工具窗口的主面板：上方持仓表，下方详情区（交易历史 / AI 分析）。
 * 定时刷新与倒计时都在自己手里，dispose 时必须停掉，防止窗口关闭后还在请求。
 */
public class PositionPanel extends JPanel implements Disposable {

    private final Project project;
    private final PositionTableModel model = new PositionTableModel();
    private final JBTable table = new JBTable(model);
    private final TableRowSorter<PositionTableModel> sorter = new TableRowSorter<>(model);
    private final DetailPane detailPane = new DetailPane();
    private final JSplitPane split;
    private final JBLabel statusLabel = new JBLabel(" ");
    private final JBLabel refreshLabel = new JBLabel(" ");
    private final JBLabel serverLabel = new JBLabel(" ");
    private final JComboBox<AccountItem> accountBox = new JComboBox<>();
    private final JComboBox<CostItem> costBox = new JComboBox<>(new CostItem[]{
            new CostItem("lifo", "后进先出"),
            new CostItem("fifo", "先进先出")});
    private final JButton refreshButton = new JButton("刷新");
    private final JButton loginButton = new JButton("登录");
    private final JButton columnsButton = new JButton("列");
    private final JButton settingsButton = new JButton("设置");
    private final JCheckBox detailCheck = new JCheckBox("详情", true);
    private final Timer timer;
    private final Timer clockTimer;

    private volatile boolean loading;
    private volatile long lastRefresh;
    private boolean accountsLoaded;
    /** 代码设置下拉框选中项也会触发 ActionListener，用标记位挡掉，避免程序自己改值又发起一次刷新 */
    private boolean suppressAccountEvents;
    private boolean suppressCostEvents;
    private boolean dividerInitialized;
    /** 用户自己拖过分隔条后就不再自动调整比例 */
    private boolean dividerTouched;

    private static final Comparator<Object> NUMERIC_COMPARATOR = (a, b) -> {
        if (a == null && b == null) {
            return 0;
        }
        if (a == null) {
            return 1;
        }
        if (b == null) {
            return -1;
        }
        return Double.compare(((Number) a).doubleValue(), ((Number) b).doubleValue());
    };

    private static final Collator COLLATOR = Collator.getInstance(Locale.CHINA);

    private static final Comparator<Object> TEXT_COMPARATOR = (a, b) -> {
        if (a == null && b == null) {
            return 0;
        }
        if (a == null) {
            return 1;
        }
        if (b == null) {
            return -1;
        }
        return COLLATOR.compare(String.valueOf(a), String.valueOf(b));
    };

    public PositionPanel(Project project) {
        super(new BorderLayout());
        this.project = project;
        setBorder(JBUI.Borders.empty(6));

        JPanel toolbar = new JPanel(new FlowLayout(FlowLayout.LEFT, 6, 2));
        toolbar.add(refreshButton);
        toolbar.add(new JLabel("账户"));
        accountBox.setPreferredSize(new Dimension(150, accountBox.getPreferredSize().height));
        toolbar.add(accountBox);
        toolbar.add(new JLabel("成本"));
        costBox.setToolTipText("交易历史的成本结转方式，默认后进先出");
        costBox.setPreferredSize(new Dimension(92, costBox.getPreferredSize().height));
        toolbar.add(costBox);
        toolbar.add(loginButton);
        columnsButton.setToolTipText("显示 / 隐藏列");
        toolbar.add(columnsButton);
        detailCheck.setToolTipText("显示表格下方的详情区");
        toolbar.add(detailCheck);
        settingsButton.setToolTipText("服务器地址、用户名、刷新间隔、成本结转");
        toolbar.add(settingsButton);
        add(toolbar, BorderLayout.NORTH);

        // 底栏：左边是状态，右边是刷新时间 + 倒计时
        refreshLabel.setForeground(UiUtils.MUTED);
        refreshLabel.setBorder(JBUI.Borders.emptyRight(4));
        serverLabel.setForeground(UiUtils.MUTED);
        serverLabel.setBorder(JBUI.Borders.emptyLeft(8));
        JPanel statusBar = new JPanel(new BorderLayout());
        statusBar.add(statusLabel, BorderLayout.WEST);
        statusBar.add(serverLabel, BorderLayout.CENTER);
        statusBar.add(refreshLabel, BorderLayout.EAST);
        add(statusBar, BorderLayout.SOUTH);

        table.setSelectionMode(ListSelectionModel.SINGLE_SELECTION);
        table.setRowHeight(26);
        table.setStriped(true);
        table.setShowGrid(false);
        table.setIntercellSpacing(new Dimension(0, 0));
        table.setAutoResizeMode(JTable.AUTO_RESIZE_SUBSEQUENT_COLUMNS);
        table.setFillsViewportHeight(true);
        PositionCellRenderer renderer = new PositionCellRenderer(model);
        table.setDefaultRenderer(Object.class, renderer);
        table.setDefaultRenderer(Double.class, renderer);
        table.setDefaultRenderer(String.class, renderer);
        table.getTableHeader().setReorderingAllowed(false);
        table.getTableHeader().setToolTipText("点击列头排序");
        table.getEmptyText().setText("暂无持仓");
        table.setRowSorter(sorter);
        sorter.setSortsOnUpdates(true);

        JBScrollPane tableScroll = new JBScrollPane(table);
        tableScroll.setBorder(JBUI.Borders.empty());

        split = new JSplitPane(JSplitPane.VERTICAL_SPLIT, tableScroll, detailPane);
        split.setResizeWeight(0.6);
        split.setBorder(JBUI.Borders.empty());
        split.setDividerSize(6);
        split.setContinuousLayout(true);
        split.setOneTouchExpandable(false);
        add(split, BorderLayout.CENTER);

        applyColumns(PositionColumns.parse(PanWatchSettings.getInstance().getVisibleColumns()));

        refreshButton.addActionListener(e -> refreshAsync(true));
        loginButton.addActionListener(e -> {
            if (LoginDialog.ensureLogin()) {
                refreshAsync(true);
            }
        });
        columnsButton.addActionListener(e -> showColumnsPopup());
        settingsButton.addActionListener(e -> {
            ShowSettingsUtil.getInstance().showSettingsDialog(project, PanWatchConfigurable.class);
            updateServerLabel();
        });
        detailCheck.addActionListener(e -> setDetailVisible(detailCheck.isSelected()));
        detailPane.setOnClose(() -> setDetailVisible(false));
        accountBox.addActionListener(e -> {
            if (!accountsLoaded || suppressAccountEvents) {
                return;
            }
            AccountItem selected = (AccountItem) accountBox.getSelectedItem();
            int id = selected == null ? -1 : selected.id;
            PanWatchSettings.getInstance().setAccountId(id);
            refreshAsync(true);
        });
        suppressCostEvents = true;
        String savedMethod = PanWatchSettings.getInstance().getCostMethod();
        for (int i = 0; i < costBox.getItemCount(); i++) {
            if (costBox.getItemAt(i).key.equals(savedMethod)) {
                costBox.setSelectedIndex(i);
                break;
            }
        }
        suppressCostEvents = false;
        costBox.addActionListener(e -> {
            if (suppressCostEvents) {
                return;
            }
            CostItem item = (CostItem) costBox.getSelectedItem();
            if (item == null) {
                return;
            }
            PanWatchSettings.getInstance().setCostMethod(item.key);
            detailPane.refreshCostMethod();
        });
        table.addMouseListener(new MouseAdapter() {
            @Override
            public void mouseClicked(MouseEvent e) {
                if (e.getClickCount() != 1 || !javax.swing.SwingUtilities.isLeftMouseButton(e)) {
                    return;
                }
                int viewRow = table.rowAtPoint(e.getPoint());
                int viewCol = table.columnAtPoint(e.getPoint());
                if (viewRow < 0 || viewCol < 0) {
                    return;
                }
                PositionColumns.Column def = model.columnAt(table.convertColumnIndexToModel(viewCol));
                Position p = model.get(table.convertRowIndexToModel(viewRow));
                if (def == null || p == null) {
                    return;
                }
                if ("code".equals(def.key)) {
                    openDetail(p, true);
                } else if ("name".equals(def.key)) {
                    openDetail(p, false);
                }
            }
        });

        timer = new Timer(5000, e -> maybeAutoRefresh());
        timer.start();

        // 每秒只刷新右上角的「刷新时间 / 倒计时」，开销可以忽略
        clockTimer = new Timer(1000, e -> updateRefreshLabel());
        clockTimer.start();
        updateRefreshLabel();
        updateServerLabel();

        // 用户在分隔条上按下鼠标就认为他手动调过比例，之后不再自动改
        split.addMouseListener(new MouseAdapter() {
            @Override
            public void mousePressed(MouseEvent e) {
                if (onDivider(e)) {
                    dividerTouched = true;
                }
            }
        });
        split.addMouseMotionListener(new java.awt.event.MouseMotionAdapter() {
            @Override
            public void mouseDragged(MouseEvent e) {
                if (onDivider(e)) {
                    dividerTouched = true;
                }
            }
        });
        split.addComponentListener(new java.awt.event.ComponentAdapter() {
            @Override
            public void componentResized(java.awt.event.ComponentEvent e) {
                applyAdaptiveDivider();
            }
        });

        // PasswordSafe 是慢操作，放到后台线程加载后再刷新
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            TokenStore.getInstance().init();
            ApplicationManager.getApplication().invokeLater(() -> refreshAsync(false));
        });
    }

    @Override
    public void addNotify() {
        super.addNotify();
        if (dividerInitialized) {
            return;
        }
        dividerInitialized = true;
        ApplicationManager.getApplication().invokeLater(() -> {
            updateServerLabel();
            applyAdaptiveDivider();
        });
    }

    /** 底栏中间始终显示当前服务器，避免访问了 127.0.0.1 却不知道 */
    private void updateServerLabel() {
        String url = PanWatchSettings.getInstance().getBaseUrl();
        String text = "服务器 " + hostOf(url);
        if (!text.equals(serverLabel.getText())) {
            serverLabel.setText(text);
        }
        serverLabel.setToolTipText(url);
    }

    private static String hostOf(String url) {
        if (url == null || url.isBlank()) {
            return "未设置";
        }
        try {
            URI uri = URI.create(url);
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                return url;
            }
            return host + (uri.getPort() > 0 ? ":" + uri.getPort() : "");
        } catch (Exception e) {
            return url;
        }
    }

    private void updateRefreshLabel() {
        int seconds = PanWatchSettings.getInstance().getRefreshSeconds();
        String text;
        if (loading) {
            text = "刷新中…";
        } else if (lastRefresh <= 0) {
            text = seconds > 0 ? "每 " + seconds + "s 刷新" : "自动刷新已关闭";
        } else if (seconds <= 0) {
            text = "刷新 " + UiUtils.timeOf(lastRefresh) + " · 自动刷新已关闭";
        } else {
            long next = lastRefresh + seconds * 1000L;
            long remain = Math.max(0, (next - System.currentTimeMillis()) / 1000L);
            text = "刷新 " + UiUtils.timeOf(lastRefresh) + " · " + remain + "s 后刷新";
        }
        if (!text.equals(refreshLabel.getText())) {
            refreshLabel.setText(text);
        }
    }

    /** 鼠标是不是落在分隔条上；留 2px 容差，细分隔条才点得中 */
    private boolean onDivider(MouseEvent e) {
        int location = split.getDividerLocation();
        return e.getY() >= location - 2 && e.getY() <= location + split.getDividerSize() + 2;
    }

    /** 表格按内容高度给位置，剩下的都给详情区；窗口很高时详情约占 2/3 */
    private void applyAdaptiveDivider() {
        if (dividerTouched || !detailPane.isVisible()) {
            return;
        }
        int height = split.getHeight();
        if (height < 200) {
            return;
        }
        int content = table.getTableHeader().getPreferredSize().height
                + Math.max(1, model.getRowCount()) * table.getRowHeight() + 4;
        int tableShare = Math.min(content, (int) (height * 0.62));
        int divider = Math.max(tableShare, height / 3);
        divider = Math.min(divider, height - 140);
        setDividerLocation(divider);
    }

    private void setDividerLocation(int location) {
        if (split.getDividerLocation() == location) {
            return;
        }
        split.setDividerLocation(location);
    }

    private void openDetail(Position p, boolean history) {
        setDetailVisible(true);
        if (history) {
            detailPane.showHistory(p);
        } else {
            detailPane.showAnalysis(p);
        }
    }

    private void setDetailVisible(boolean visible) {
        if (detailCheck.isSelected() != visible) {
            detailCheck.setSelected(visible);
        }
        if (visible) {
            if (!detailPane.isVisible()) {
                detailPane.setVisible(true);
                split.setDividerSize(6);
                int height = split.getHeight();
                if (height > 240) {
                    if (dividerTouched) {
                        setDividerLocation(height - 230);
                    } else {
                        applyAdaptiveDivider();
                    }
                }
            }
        } else {
            detailPane.setVisible(false);
            split.setDividerSize(0);
        }
        split.revalidate();
        split.repaint();
    }

    // ---------- 列显示 / 隐藏 ----------

    private void showColumnsPopup() {
        JPopupMenu menu = new JPopupMenu();
        List<PositionColumns.Column> visible = model.columns();
        for (PositionColumns.Column c : PositionColumns.ALL) {
            JCheckBoxMenuItem item = new JCheckBoxMenuItem(c.title, visible.contains(c));
            item.addActionListener(e -> {
                List<PositionColumns.Column> next = new ArrayList<>(model.columns());
                if (item.isSelected()) {
                    // 按 ALL 的顺序插回去，避免列顺序乱掉
                    next.clear();
                    for (PositionColumns.Column all : PositionColumns.ALL) {
                        if (all == c || model.columns().contains(all)) {
                            next.add(all);
                        }
                    }
                } else {
                    if (next.size() <= 1) {
                        item.setSelected(true);
                        return;
                    }
                    next.remove(c);
                }
                persistColumns(next);
            });
            menu.add(item);
        }
        menu.addSeparator();
        JMenuItem all = new JMenuItem("全部显示");
        all.addActionListener(e -> persistColumns(new ArrayList<>(PositionColumns.ALL)));
        menu.add(all);
        JMenuItem reset = new JMenuItem("恢复默认");
        reset.addActionListener(e -> persistColumns(PositionColumns.defaults()));
        menu.add(reset);

        menu.show(columnsButton, 0, columnsButton.getHeight());
    }

    private void persistColumns(List<PositionColumns.Column> columns) {
        PanWatchSettings.getInstance().setVisibleColumns(PositionColumns.keys(columns));
        applyColumns(columns);
    }

    private void applyColumns(List<PositionColumns.Column> columns) {
        model.setColumns(columns);
        TableColumnModel cm = table.getColumnModel();
        for (int i = 0; i < cm.getColumnCount() && i < model.getColumnCount(); i++) {
            PositionColumns.Column c = model.columnAt(i);
            if (c != null) {
                cm.getColumn(i).setPreferredWidth(c.width);
            }
        }
        installComparators();
    }

    /** 结构变化后 TableRowSorter 会重置，排序口径要重新装一遍 */
    private void installComparators() {
        sorter.setSortKeys(null);
        for (int i = 0; i < model.getColumnCount(); i++) {
            PositionColumns.Column c = model.columnAt(i);
            sorter.setSortable(i, true);
            sorter.setComparator(i, c != null && c.numeric ? NUMERIC_COMPARATOR : TEXT_COMPARATOR);
        }
    }

    // ---------- 数据刷新 ----------

    private void maybeAutoRefresh() {
        int seconds = PanWatchSettings.getInstance().getRefreshSeconds();
        if (seconds <= 0) {
            return;
        }
        if (System.currentTimeMillis() - lastRefresh < seconds * 1000L) {
            return;
        }
        if (TokenStore.getInstance().get() == null) {
            return;
        }
        refreshAsync(false);
    }

    private int selectedAccountId() {
        AccountItem item = (AccountItem) accountBox.getSelectedItem();
        return item == null ? -1 : item.id;
    }

    private void refreshAsync(boolean userInitiated) {
        String token = TokenStore.getInstance().get();
        if (token == null || token.isBlank()) {
            statusLabel.setForeground(UiUtils.MUTED);
            statusLabel.setText("未登录，请先登录");
            loginButton.setVisible(true);
            if (userInitiated) {
                LoginDialog dialog = new LoginDialog();
                if (dialog.showAndGet()) {
                    refreshAsync(true);
                }
            }
            return;
        }
        if (loading) {
            return;
        }
        loading = true;
        loginButton.setVisible(false);
        statusLabel.setForeground(UiUtils.MUTED);
        statusLabel.setText("正在刷新…");

        PanWatchSettings settings = PanWatchSettings.getInstance();
        String baseUrl = settings.getBaseUrl();
        int accountId = settings.getAccountId() > 0 ? settings.getAccountId() : selectedAccountId();

        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                PanWatchClient client = new PanWatchClient(baseUrl, token);
                List<Position> positions = client.positions(accountId);
                fillQuotes(client, positions);
                List<PanWatchClient.Account> accounts = accountsLoaded ? null : client.accounts();
                ApplicationManager.getApplication().invokeLater(() -> {
                    applyAccounts(accounts);
                    applyPositions(positions);
                    lastRefresh = System.currentTimeMillis();
                    statusLabel.setForeground(UiUtils.MUTED);
                    statusLabel.setText(positions.size() + " 只持仓");
                });
            } catch (ApiException ex) {
                if (ex.isUnauthorized()) {
                    TokenStore.getInstance().clear();
                }
                ApplicationManager.getApplication().invokeLater(() -> {
                    if (ex.isUnauthorized()) {
                        loginButton.setVisible(true);
                        statusLabel.setText("登录已过期，请重新登录");
                    } else {
                        statusLabel.setText(ex.getMessage());
                    }
                    statusLabel.setForeground(UiUtils.UP);
                });
            } catch (Exception ex) {
                ApplicationManager.getApplication().invokeLater(() -> {
                    statusLabel.setForeground(UiUtils.UP);
                    statusLabel.setText("刷新失败：" + ex.getMessage());
                });
            } finally {
                loading = false;
            }
        });
    }

    /** 后端持仓的现价可能为空，这里补一次行情并重算浮盈。 */
    private void fillQuotes(PanWatchClient client, List<Position> positions) {
        if (positions == null || positions.isEmpty()) {
            return;
        }
        boolean needQuote = false;
        for (Position p : positions) {
            if (p.currentPrice <= 0d) {
                needQuote = true;
                break;
            }
        }
        if (!needQuote) {
            return;
        }
        try {
            java.util.Map<String, com.panwatch.idea.model.Quote> quotes = client.quotes(positions);
            for (Position p : positions) {
                com.panwatch.idea.model.Quote q = quotes.get(p.stockSymbol);
                if (q == null || q.currentPrice <= 0d) {
                    continue;
                }
                p.currentPrice = q.currentPrice;
                p.unrealizedPnl = (p.currentPrice - p.costPrice) * p.quantity;
                if ((p.stockName == null || p.stockName.isBlank()) && q.name != null) {
                    p.stockName = q.name;
                }
            }
        } catch (Exception ignored) {
            // 行情补不上时保留原始数据，不影响持仓展示
        }
    }

    private void applyAccounts(List<PanWatchClient.Account> accounts) {
        if (accounts == null) {
            return;
        }
        accountsLoaded = true;
        suppressAccountEvents = true;
        try {
            int saved = PanWatchSettings.getInstance().getAccountId();
            accountBox.removeAllItems();
            accountBox.addItem(new AccountItem(-1, "全部账户"));
            for (PanWatchClient.Account a : accounts) {
                accountBox.addItem(new AccountItem(a.id, a.name));
            }
            for (int i = 0; i < accountBox.getItemCount(); i++) {
                if (accountBox.getItemAt(i).id == saved) {
                    accountBox.setSelectedIndex(i);
                    break;
                }
            }
        } finally {
            suppressAccountEvents = false;
        }
    }

    private void applyPositions(List<Position> positions) {
        model.setData(positions);
        detailPane.syncPositions(positions);
        updateServerLabel();
        if (positions.isEmpty()) {
            statusLabel.setText("暂无持仓");
        }
        applyAdaptiveDivider();
        updateRefreshLabel();
    }

    @Override
    public void dispose() {
        timer.stop();
        clockTimer.stop();
    }

    private static final class AccountItem {
        final int id;
        final String name;

        AccountItem(int id, String name) {
            this.id = id;
            this.name = name;
        }

        @Override
        public String toString() {
            return name;
        }
    }

    private static final class CostItem {
        final String key;
        final String label;

        CostItem(String key, String label) {
            this.key = key;
            this.label = label;
        }

        @Override
        public String toString() {
            return label;
        }
    }
}
