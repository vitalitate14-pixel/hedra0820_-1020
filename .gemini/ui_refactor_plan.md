# UI 重构计划 - 新增视图模式

## 核心原则
- **不动现有 UI**，只新增视图模式
- 用户通过工具栏图标切换：经典视图 ↔ 全宽表格 ↔ 三栏详情

## 新增文件
1. `views/Accounts/layouts/AccountTableView.tsx` — 全宽表格视图 (模式B)
2. `views/Accounts/layouts/AccountDetailView.tsx` — 三栏详情视图 (模式A)
3. `views/Accounts/layouts/AccountSidebar.tsx` — 共享左侧分组栏
4. `views/Accounts/layouts/AccountDetailPanel.tsx` — 右侧详情面板
5. `styles/new-views.less` — 新视图的样式

## 修改文件
1. `views/Accounts/index.tsx` — 添加 layoutMode 状态和切换逻辑

## layoutMode 值
- `'classic'` — 现有 UI（默认，不做任何改动）
- `'table'` — 全宽表格 + 左侧分组 + 每行内联操作
- `'detail'` — 三栏详情 + 左侧分组 + 右侧详情面板

## 实施步骤
1. 创建 AccountSidebar（左侧分组栏组件）
2. 创建 AccountDetailPanel（右侧详情面板）
3. 创建 AccountTableView（全宽表格视图）
4. 创建 AccountDetailView（三栏详情视图）
5. 在 index.tsx 添加 layoutMode 切换
6. 添加样式
