package com.panwatch.idea.ui;

import com.intellij.util.ui.JBUI;
import com.panwatch.idea.model.Position;

import javax.swing.JTable;
import javax.swing.SwingConstants;
import javax.swing.table.DefaultTableCellRenderer;
import java.awt.Color;
import java.awt.Component;
import java.awt.Cursor;

/**
 * 持仓表单元格渲染：显示值、对齐方式、涨跌色都取自列定义，
 * 所以隐藏列、换列顺序都不需要改这里。
 */
public final class PositionCellRenderer extends DefaultTableCellRenderer {

    private final PositionTableModel model;

    public PositionCellRenderer(PositionTableModel model) {
        this.model = model;
    }

    /**
     * 单元格渲染：对齐、涨跌色、链接色都从列定义取；
     * 排序/过滤后的视图坐标先转成模型坐标，再拿对应的列和行。
     */
    @Override
    public Component getTableCellRendererComponent(JTable table, Object value, boolean isSelected,
                                                   boolean hasFocus, int row, int column) {
        super.getTableCellRendererComponent(table, value, isSelected, hasFocus, row, column);

        int modelColumn = table.convertColumnIndexToModel(column);
        int modelRow = table.convertRowIndexToModel(row);
        PositionColumns.Column def = model.columnAt(modelColumn);
        Position p = model.get(modelRow);
        if (def == null || p == null) {
            return this;
        }

        setText(def.display.apply(p));
        setHorizontalAlignment(def.numeric ? SwingConstants.RIGHT : SwingConstants.LEFT);
        setBorder(JBUI.Borders.empty(0, 8));

        Color fg = table.getForeground();
        if (isSelected) {
            fg = table.getSelectionForeground();
        } else if (def.link) {
            fg = UiUtils.LINK;
        } else if (def.tone != null) {
            int tone = def.tone.apply(p);
            if (tone > 0) {
                fg = UiUtils.UP;
            } else if (tone < 0) {
                fg = UiUtils.DOWN;
            }
        }
        setForeground(fg);
        setCursor(def.link ? Cursor.getPredefinedCursor(Cursor.HAND_CURSOR) : Cursor.getDefaultCursor());
        setToolTipText(def.tooltip);
        return this;
    }
}
