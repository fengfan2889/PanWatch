package com.panwatch.idea;

import com.intellij.openapi.project.Project;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.openapi.wm.ToolWindowFactory;
import com.intellij.ui.content.Content;
import com.intellij.ui.content.ContentFactory;
import com.panwatch.idea.ui.PositionPanel;
import org.jetbrains.annotations.NotNull;

/**
 * 注册 IDEA 右侧工具窗口，把 {@link PositionPanel} 挂进去。
 * Content 的 disposer 指向面板，窗口关闭时定时任务才会一起停掉。
 */
public class PanWatchToolWindowFactory implements ToolWindowFactory {

    @Override
    public void createToolWindowContent(@NotNull Project project, @NotNull ToolWindow toolWindow) {
        PositionPanel panel = new PositionPanel(project);
        Content content = ContentFactory.getInstance().createContent(panel, "", false);
        content.setDisposer(panel);
        toolWindow.getContentManager().addContent(content);
    }
}
