package com.panwatch.idea.ui;

import com.panwatch.idea.model.Position;

import javax.swing.table.AbstractTableModel;
import java.util.ArrayList;
import java.util.List;

/** 列是动态的（支持显示/隐藏），所以列数、列名、取值都从 {@link PositionColumns.Column} 现取。 */
public final class PositionTableModel extends AbstractTableModel {

    private List<Position> data = new ArrayList<>();
    private List<PositionColumns.Column> columns = PositionColumns.defaults();

    public void setData(List<Position> positions) {
        data = positions == null ? new ArrayList<>() : positions;
        fireTableDataChanged();
    }

    public void setColumns(List<PositionColumns.Column> cols) {
        columns = cols == null || cols.isEmpty() ? PositionColumns.defaults() : cols;
        fireTableStructureChanged();
    }

    public List<PositionColumns.Column> columns() {
        return columns;
    }

    public PositionColumns.Column columnAt(int index) {
        return index >= 0 && index < columns.size() ? columns.get(index) : null;
    }

    public Position get(int row) {
        return row >= 0 && row < data.size() ? data.get(row) : null;
    }

    @Override
    public int getRowCount() {
        return data.size();
    }

    @Override
    public int getColumnCount() {
        return columns.size();
    }

    @Override
    public String getColumnName(int column) {
        return column >= 0 && column < columns.size() ? columns.get(column).title : "";
    }

    @Override
    public Class<?> getColumnClass(int columnIndex) {
        PositionColumns.Column c = columnAt(columnIndex);
        return c != null && c.numeric ? Double.class : String.class;
    }

    @Override
    public boolean isCellEditable(int rowIndex, int columnIndex) {
        return false;
    }

    @Override
    public Object getValueAt(int rowIndex, int columnIndex) {
        PositionColumns.Column c = columnAt(columnIndex);
        Position p = get(rowIndex);
        if (c == null || p == null) {
            return null;
        }
        // 返回排序用的原始值（数值列是 Double，文本列是 String），显示由渲染器负责格式化
        return c.sortValue.apply(p);
    }
}
