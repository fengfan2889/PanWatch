package com.panwatch.idea.ui;

import com.intellij.openapi.application.ApplicationManager;
import com.intellij.ui.components.JBLabel;
import com.intellij.ui.components.JBScrollPane;
import com.intellij.util.ui.JBUI;
import com.intellij.util.ui.UIUtil;
import com.panwatch.idea.PanWatchSettings;
import com.panwatch.idea.api.ApiException;
import com.panwatch.idea.api.PanWatchClient;
import com.panwatch.idea.api.TokenStore;
import com.panwatch.idea.model.Position;
import com.panwatch.idea.model.Suggestion;
import com.panwatch.idea.model.Transaction;

import javax.swing.JButton;
import javax.swing.JEditorPane;
import javax.swing.JPanel;
import javax.swing.SwingUtilities;
import javax.swing.text.Document;
import javax.swing.text.Element;
import javax.swing.text.html.HTML;
import javax.swing.text.html.HTMLDocument;
import java.awt.BorderLayout;
import java.awt.Cursor;
import java.awt.Dimension;
import java.awt.FlowLayout;
import java.awt.Insets;
import java.awt.Point;
import java.awt.event.MouseAdapter;
import java.awt.event.MouseEvent;
import java.awt.event.MouseMotionAdapter;
import java.util.List;

/**
 * 表格下方的内联详情区：点代码看交易历史、点名称看 AI 分析。
 * 不弹窗，内容用 HTML 渲染，观感对齐 Web 端。
 */
public final class DetailPane extends JPanel {

    public static final int MODE_NONE = 0;
    public static final int MODE_HISTORY = 1;
    public static final int MODE_ANALYSIS = 2;

    private final JEditorPane content = new JEditorPane();
    private final JBScrollPane scroll;
    private final JBLabel title = new JBLabel();
    private final JButton historyButton = smallButton("交易历史");
    private final JButton analysisButton = smallButton("AI 分析");
    private final JButton closeButton = smallButton("×");

    private Position position;
    private int mode = MODE_NONE;
    /** 异步请求的代次，切股票后旧请求的回包直接丢掉 */
    private int generation;
    /** 交易历史数据留一份，点行高亮时直接重绘，不重新请求 */
    private List<Transaction> historyTxs;
    private String historySymbol;
    private long selectedTxId = -1;

    public DetailPane() {
        super(new BorderLayout());

        content.setContentType("text/html");
        content.setEditable(false);
        content.putClientProperty(JEditorPane.HONOR_DISPLAY_PROPERTIES, Boolean.TRUE);
        content.setFont(UIUtil.getLabelFont());
        content.setBackground(UIUtil.getPanelBackground());
        content.setBorder(JBUI.Borders.empty(2, 10, 6, 10));

        scroll = new JBScrollPane(content);
        scroll.setBorder(JBUI.Borders.empty());
        scroll.setViewportBorder(null);

        add(buildHeader(), BorderLayout.NORTH);
        add(scroll, BorderLayout.CENTER);

        installRowSelection();

        historyButton.addActionListener(e -> {
            if (position != null) {
                showHistory(position);
            }
        });
        analysisButton.addActionListener(e -> {
            if (position != null) {
                showAnalysis(position);
            }
        });

        setPreferredSize(new Dimension(0, 220));
        setMinimumSize(new Dimension(0, 120));
        clear();
    }

    /** 点交易历史里的任意一行：选中它，并高亮与它有成本结转配对关系的买卖行 */
    private void installRowSelection() {
        content.addMouseListener(new MouseAdapter() {
            @Override
            public void mouseClicked(MouseEvent e) {
                if (mode != MODE_HISTORY || !SwingUtilities.isLeftMouseButton(e)) {
                    return;
                }
                long id = rowIdAt(e.getPoint());
                if (id <= 0) {
                    return;
                }
                selectedTxId = selectedTxId == id ? -1L : id;
                renderHistory();
            }
        });
        content.addMouseMotionListener(new MouseMotionAdapter() {
            @Override
            public void mouseMoved(MouseEvent e) {
                if (mode != MODE_HISTORY) {
                    content.setCursor(Cursor.getDefaultCursor());
                    return;
                }
                content.setCursor(rowIdAt(e.getPoint()) > 0
                        ? Cursor.getPredefinedCursor(Cursor.HAND_CURSOR) : Cursor.getDefaultCursor());
            }
        });
    }

    /** JEditorPane 不能直接给 <tr> 加点击监听，靠 id 属性从文档元素反查 */
    private long rowIdAt(Point point) {
        int offset = content.viewToModel2D(point);
        if (offset < 0) {
            return -1L;
        }
        Document document = content.getDocument();
        if (!(document instanceof HTMLDocument doc)) {
            return -1L;
        }
        Element element = doc.getCharacterElement(offset);
        while (element != null) {
            Object value = element.getAttributes().getAttribute(HTML.Attribute.ID);
            if (value != null) {
                String id = value.toString();
                if (id.startsWith("r")) {
                    try {
                        return Long.parseLong(id.substring(1));
                    } catch (NumberFormatException ignored) {
                        return -1L;
                    }
                }
            }
            element = element.getParentElement();
        }
        return -1L;
    }

    private void renderHistory() {
        if (historyTxs == null || position == null) {
            return;
        }
        // setText 会把滚动条重置到顶部；点行高亮只是重绘，得把位置还原，否则每次点击都跳回开头
        int scrollValue = scroll.getVerticalScrollBar().getValue();
        content.setText(TradeHistoryHtml.build(position, historyTxs, selectedTxId,
                PanWatchSettings.getInstance().getCostMethod()));
        content.setCaretPosition(0);
        final int restore = scrollValue;
        SwingUtilities.invokeLater(() -> scroll.getVerticalScrollBar().setValue(restore));
    }

    private JPanel buildHeader() {
        title.setBorder(JBUI.Borders.empty(0, 10, 0, 0));

        JPanel buttons = new JPanel(new FlowLayout(FlowLayout.RIGHT, 4, 2));
        buttons.add(historyButton);
        buttons.add(analysisButton);
        buttons.add(closeButton);

        JPanel header = new JPanel(new BorderLayout());
        header.setBorder(JBUI.Borders.empty(2, 0, 2, 4));
        header.add(title, BorderLayout.CENTER);
        header.add(buttons, BorderLayout.EAST);
        return header;
    }

    private static JButton smallButton(String text) {
        JButton button = new JButton(text);
        button.setMargin(new Insets(1, 7, 1, 7));
        button.setFocusable(false);
        return button;
    }

    /**
     * @return 当前模式：MODE_NONE / MODE_HISTORY / MODE_ANALYSIS
     */
    public int getMode() {
        return mode;
    }

    /**
     * @return 详情区当前指向的持仓，未选中时为 null
     */
    public Position getPosition() {
        return position;
    }

    /** 关闭按钮交给外层处理（收起详情区） */
    public void setOnClose(Runnable action) {
        for (java.awt.event.ActionListener l : closeButton.getActionListeners()) {
            closeButton.removeActionListener(l);
        }
        closeButton.addActionListener(e -> action.run());
    }

    /**
     * 收起详情并作废在途请求：generation 自增后，旧回包回来会被丢弃。
     */
    public void clear() {
        generation++;
        position = null;
        mode = MODE_NONE;
        historyTxs = null;
        historySymbol = null;
        selectedTxId = -1L;
        title.setText("<html><font color='" + HtmlTheme.muted() + "'>点击代码查看交易历史，点击名称查看 AI 分析</font></html>");
        content.setText(placeholder());
        content.setCaretPosition(0);
        updateButtons();
    }

    /**
     * 展示某只股票的交易历史；同一只股票重复点会复用已拉到的流水，不重复请求。
     *
     * @param p 目标持仓
     */
    public void showHistory(Position p) {
        if (p == null) {
            return;
        }
        position = p;
        mode = MODE_HISTORY;
        if (p.stockSymbol == null || !p.stockSymbol.equals(historySymbol)) {
            selectedTxId = -1L;
            historyTxs = null;
            historySymbol = p.stockSymbol;
        }
        title.setText(titleHtml(p, "交易历史"));
        updateButtons();
        content.setText(TradeHistoryHtml.loading());
        content.setCaretPosition(0);

        int gen = ++generation;
        String token = TokenStore.getInstance().get();
        if (token == null || token.isBlank()) {
            content.setText(TradeHistoryHtml.error("未登录，请先登录"));
            return;
        }
        String baseUrl = PanWatchSettings.getInstance().getBaseUrl();
        int accountId = p.accountId > 0 ? p.accountId : PanWatchSettings.getInstance().getAccountId();
        String symbol = p.stockSymbol;

        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                PanWatchClient client = new PanWatchClient(baseUrl, token);
                List<Transaction> list = client.transactions(symbol, accountId);
                ApplicationManager.getApplication().invokeLater(() -> {
                    if (gen != generation) {
                        return;
                    }
                    historyTxs = list;
                    renderHistory();
                });
            } catch (ApiException e) {
                fail(gen, TradeHistoryHtml.error(e.getMessage()));
            } catch (Exception e) {
                fail(gen, TradeHistoryHtml.error(e.getMessage()));
            }
        });
    }

    /**
     * 展示某只股票的 AI 分析，每次切换都会重新请求建议。
     *
     * @param p 目标持仓
     */
    public void showAnalysis(Position p) {
        if (p == null) {
            return;
        }
        position = p;
        mode = MODE_ANALYSIS;
        title.setText(titleHtml(p, "AI 分析"));
        updateButtons();
        content.setText(AnalysisHtml.loading());
        content.setCaretPosition(0);

        int gen = ++generation;
        String token = TokenStore.getInstance().get();
        if (token == null || token.isBlank()) {
            content.setText(AnalysisHtml.error("未登录，请先登录"));
            return;
        }
        String baseUrl = PanWatchSettings.getInstance().getBaseUrl();
        String symbol = p.stockSymbol;
        String market = p.stockMarket;

        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                PanWatchClient client = new PanWatchClient(baseUrl, token);
                List<Suggestion> list = client.suggestions(symbol, market);
                ApplicationManager.getApplication().invokeLater(() -> {
                    if (gen != generation) {
                        return;
                    }
                    content.setText(AnalysisHtml.build(position, list));
                    content.setCaretPosition(0);
                });
            } catch (ApiException e) {
                if (e.isUnauthorized()) {
                    TokenStore.getInstance().clear();
                }
                fail(gen, AnalysisHtml.error(e.getMessage()));
            } catch (Exception e) {
                fail(gen, AnalysisHtml.error(e.getMessage()));
            }
        });
    }

    /** 切换 FIFO / LIFO 后用新口径重算，配对关系变了所以清掉选中行 */
    public void refreshCostMethod() {
        if (mode == MODE_HISTORY && historyTxs != null) {
            selectedTxId = -1L;
            renderHistory();
        }
    }

    /** 持仓刷新后同步详情区标题里的现价/浮动 */
    public void refreshHeader() {
        if (position != null && mode != MODE_NONE) {
            title.setText(titleHtml(position, mode == MODE_HISTORY ? "交易历史" : "AI 分析"));
        }
    }

    /** 刷新拿到的是一批新对象，把详情区指向的那只股票换成新数据，标题里的现价才不会停在上一次 */
    public void syncPositions(List<Position> positions) {
        if (position == null || positions == null || positions.isEmpty()) {
            return;
        }
        for (Position p : positions) {
            if (p.stockSymbol != null && p.stockSymbol.equals(position.stockSymbol)) {
                position = p;
                refreshHeader();
                // 现价变了，持仓段的预计盈亏也要跟着变
                if (mode == MODE_HISTORY && historyTxs != null) {
                    renderHistory();
                }
                return;
            }
        }
    }

    private void fail(int gen, String html) {
        ApplicationManager.getApplication().invokeLater(() -> {
            if (gen != generation) {
                return;
            }
            content.setText(html);
            content.setCaretPosition(0);
        });
    }

    private void updateButtons() {
        historyButton.setEnabled(mode != MODE_HISTORY);
        analysisButton.setEnabled(mode != MODE_ANALYSIS);
        boolean has = position != null;
        historyButton.setVisible(has);
        analysisButton.setVisible(has);
    }

    private static String titleHtml(Position p, String what) {
        StringBuilder sb = new StringBuilder("<html><b>");
        sb.append(UiUtils.escapeHtml(p.stockName == null || p.stockName.isBlank() ? p.stockSymbol : p.stockName));
        sb.append("</b>　<font color='").append(HtmlTheme.muted()).append("'>")
                .append(UiUtils.escapeHtml(p.stockSymbol == null ? "" : p.stockSymbol))
                .append("</font>　<font color='").append(HtmlTheme.muted()).append("'>").append(what).append("</font>");
        if (p.currentPrice > 0d) {
            sb.append("　<font color='").append(HtmlTheme.muted()).append("'>现价 ")
                    .append(UiUtils.money(p.currentPrice)).append("</font>");
        }
        if (p.unrealizedPnl != 0d) {
            sb.append("　<font color='").append(HtmlTheme.sign(p.unrealizedPnl)).append("'>")
                    .append(UiUtils.signedMoney(p.unrealizedPnl))
                    .append("（").append(UiUtils.pct(p.pnlPct())).append("）</font>");
        }
        return sb.append("</html>").toString();
    }

    private static String placeholder() {
        return HtmlTheme.open()
                + "<p style='margin:8px 0'><font color='" + HtmlTheme.muted() + "'>"
                + "点表格里的<b>代码</b>看交易历史，点<b>名称</b>看 AI 分析；点列头可排序，右上角齿轮可增减列。"
                + "</font></p>" + HtmlTheme.close();
    }
}
