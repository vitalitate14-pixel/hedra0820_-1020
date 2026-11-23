import React, { useMemo, useCallback, useRef, useState } from 'react';
import { App, Button, Dropdown, Input, Tooltip, Select } from 'antd';
import { Icon } from '@iconify/react';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { stripOrdTags } from '@renderer/utils/tags';
import { getGroupUrlMap, setGroupUrlMap, removeLegacyGroupUrlKeys, parseActivePresetLinkIds, serializeActivePresetLinkIds } from '@renderer/utils/storage';
import { findDuplicateGroups } from '../utils/duplicates';

interface AccountSidebarProps {
    allData: any[];
    groupList: string[];
    selectedGroup: string;
    onSelectGroup: (group: string) => void;
    bookmarkTags: string[];
    tagFilter: string[];
    onTagFilterChange: (tags: string[]) => void;
    metaMap: Record<string, any>;
    openMap: Record<number, boolean>;
    collapsed?: boolean;
    /** 打开分组管理 Modal（复用原有的 quickGroupModal） */
    onManageGroups?: () => void;
    /** 侧边栏分组拖拽排序 */
    onReorderGroups?: (groups: string[]) => void;
    onUpdateGroup?: (oldName: string, newName?: string) => Promise<void>;
    /** 离线登录状态映射 */
    loginStatusMap?: Record<number, { status: string; label: string }>;
    /** 浏览器历史映射 */
    historyMap?: Record<string, { count: number; lastVisit?: number }>;
    activePresetId?: string;
    onActivePresetIdChange?: (val: string) => void;
    presetLinks?: any[];
    setPresetModalOpen?: (open: boolean) => void;
}

const statusGroupConfig = [
    { key: '全部', label: '全部', icon: 'mdi:email-multiple-outline', color: '#64748b' },
    { key: 'recent', label: '最近使用', icon: 'mdi:history', color: '#8b5cf6' },
    { key: 'success', label: '可用', icon: 'mdi:check-circle-outline', color: '#22c55e', statusKey: 'success' },
    { key: 'running', label: '已打开', icon: 'mdi:web', color: '#3b82f6', statusKey: 'running' },
    { key: 'waiting', label: '验证中', icon: 'mdi:clock-outline', color: '#f59e0b', statusKey: 'waiting' },
    { key: 'error', label: '失效', icon: 'mdi:alert-circle-outline', color: '#ef4444', statusKey: 'error' },
];

export default function AccountSidebar({
    allData, groupList, selectedGroup, onSelectGroup,
    bookmarkTags, tagFilter, onTagFilterChange, metaMap, openMap, collapsed,
    onManageGroups, onReorderGroups, onUpdateGroup, loginStatusMap, historyMap,
    activePresetId, onActivePresetIdChange, presetLinks, setPresetModalOpen,
}: AccountSidebarProps) {
    const { modal, message } = App.useApp();
    const handleGroupAction = (action: string, group: string) => {
        const currentDetail = getGroupUrlMap();
        let value = action === 'rename' ? group : (currentDetail[group] || '');
        modal.confirm({
            title: action === 'rename' ? '重命名分组' : action === 'defaultUrl' ? '设置默认链接' : '删除分组',
            content: action === 'delete'
                ? `确定删除分组“${group}”？账号会保留（不影响账号所在的其他分组），并移出该分组。`
                : <Input defaultValue={value} autoFocus placeholder={action === 'rename' ? '分组名称' : '默认链接地址（留空可清除）'} onChange={e => { value = e.target.value; }} />,
            okText: '确定', cancelText: '取消', okButtonProps: { danger: action === 'delete' },
            onOk: async () => {
                const next = value.trim();
                if (action === 'rename' && (!next || (next !== group && (groupList.includes(next) || ['全部', '未分组'].includes(next))))) {
                    message.warning('请输入不重复的有效分组名称');
                    throw new Error('Invalid group name');
                }
                if (action === 'defaultUrl') {
                    const latestDetail = getGroupUrlMap();
                    if (next) latestDetail[group] = next;
                    else delete latestDetail[group];
                    removeLegacyGroupUrlKeys(group);
                    setGroupUrlMap(latestDetail, { replace: true, sync: true });
                } else {
                    await onUpdateGroup?.(group, action === 'rename' ? next : undefined);
                    if (selectedGroup === `group:${group}`) {
                        onSelectGroup(action === 'rename' ? `group:${next}` : '全部');
                    }
                }
                message.success(action === 'rename' ? '分组已重命名' : action === 'delete' ? '分组已删除' : '默认链接已保存');
            },
        });
    };
    const suppressClickUntilRef = useRef(0);
    const [isGroupDragging, setIsGroupDragging] = useState(false);

    const [sidebarWidth, setSidebarWidth] = useState(() => {
        const saved = localStorage.getItem('nv-sidebar-width');
        return saved ? parseInt(saved, 10) : 180;
    });
    const widthRef = useRef(sidebarWidth);
    widthRef.current = sidebarWidth;

    const startResize = useCallback((e: React.MouseEvent) => {
        e.preventDefault();
        const startX = e.clientX;
        const startWidth = widthRef.current;

        const doDrag = (moveEvent: MouseEvent) => {
            const currentWidth = startWidth + (moveEvent.clientX - startX);
            const newWidth = Math.max(140, Math.min(400, currentWidth));
            setSidebarWidth(newWidth);
            localStorage.setItem('nv-sidebar-width', String(newWidth));
        };

        const stopDrag = () => {
            document.removeEventListener('mousemove', doDrag);
            document.removeEventListener('mouseup', stopDrag);
            document.body.style.cursor = '';
        };

        document.body.style.cursor = 'col-resize';
        document.addEventListener('mousemove', doDrag);
        document.addEventListener('mouseup', stopDrag);
    }, []);

    const statusCounts = useMemo(() => {
        const c: Record<string, number> = { '全部': allData.length };
        allData.forEach((d: any) => { c[d.status || 'waiting'] = (c[d.status || 'waiting'] || 0) + 1; });
        c['waiting'] = (c['waiting'] || 0) + (c['waiting_for_action'] || 0);
        // "已打开" 用 openMap 计数
        c['running'] = allData.filter((d: any) => !!openMap[d.id]).length;
        // "未登录" 用 loginStatusMap 计数（expired / no_cookie）
        if (loginStatusMap) {
            c['session_expired'] = allData.filter((d: any) => {
                const s = loginStatusMap[d.id];
                return s && (s.status === 'expired' || s.status === 'no_cookie');
            }).length;
        } else {
            c['session_expired'] = 0;
        }
        // 最近使用：7天内有活动的账号
        const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
        c['recent'] = allData.filter((d: any) => {
            const lastOpen = d.lastOpenedTimestamp || 0;
            const lastVisit = historyMap?.[d.email]?.lastVisit || 0;
            return Math.max(lastOpen, lastVisit) > sevenDaysAgo;
        }).length;
        // 重复账号：共用同一浏览器目录的账号数
        c['duplicates'] = Array.from(findDuplicateGroups(allData).values()).reduce((n, list) => n + list.length, 0);
        return c;
    }, [allData, openMap, loginStatusMap, historyMap]);

    const groupCounts = useMemo(() => {
        const c: Record<string, number> = {};
        groupList.forEach(g => { c[g] = 0; });
        Object.values(metaMap).forEach((m: any) => {
            (m.tags || []).forEach((t: string) => { if (groupList.includes(t)) c[t] = (c[t] || 0) + 1; });
        });
        return c;
    }, [metaMap, groupList]);

    const ungroupedCount = useMemo(() => {
        const groups = new Set(groupList);
        return allData.filter(account =>
            !stripOrdTags(metaMap[account.id]?.tags).some(tag => groups.has(tag))
        ).length;
    }, [allData, metaMap, groupList]);

    const handleTagToggle = (tag: string) => {
        onTagFilterChange(tagFilter.includes(tag) ? tagFilter.filter(t => t !== tag) : [...tagFilter, tag]);
    };
    const handleGroupDragStart = useCallback(() => {
        setIsGroupDragging(true);
    }, []);

    const handleGroupDragEnd = useCallback((result: any) => {
        setIsGroupDragging(false);
        // 释放鼠标后会触发一次 click，短暂屏蔽以避免“拖完跳一下”
        suppressClickUntilRef.current = Date.now() + 220;
        if (!onReorderGroups) return;
        const { destination, source } = result || {};
        if (!destination || destination.index === source.index) return;
        const arr = Array.from(groupList);
        const [moved] = arr.splice(source.index, 1);
        arr.splice(destination.index, 0, moved);
        onReorderGroups(arr);
    }, [groupList, onReorderGroups]);

    const handleGroupSelect = useCallback((group: string) => {
        if (Date.now() < suppressClickUntilRef.current) return;
        onSelectGroup(group);
    }, [onSelectGroup]);

    if (collapsed) return null;

    return (
        <div className="nv-sidebar" style={{ width: sidebarWidth }}>
            {/* 状态分组 */}
            <div className="nv-sidebar-section">
                <div className="nv-sidebar-title">状态</div>
                {statusGroupConfig.map(cfg => {
                    const count = cfg.statusKey ? (statusCounts[cfg.statusKey] || 0) : (statusCounts[cfg.key] ?? statusCounts['全部']);
                    return (
                        <div key={cfg.key}
                            className={`nv-sidebar-item ${selectedGroup === cfg.key ? 'nv-sidebar-item--active' : ''}`}
                            onClick={() => onSelectGroup(cfg.key)}>
                            <Icon icon={cfg.icon} width={16} style={{ color: cfg.color, flexShrink: 0 }}
                                className={cfg.statusKey === 'running' ? 'nv-spin' : ''} />
                            <span className="nv-sidebar-label">{cfg.label}</span>
                            <span className="nv-sidebar-count">{count}</span>
                        </div>
                    );
                })}
                {(statusCounts['duplicates'] || 0) > 0 && (
                    <Tooltip placement="right" title="邮箱相同、仅大小写不同或特殊字符替换后相同的账号会共用同一个浏览器目录，导致迷你窗口无法识别。建议保留一条、删除其余。">
                        <div
                            className={`nv-sidebar-item ${selectedGroup === 'duplicates' ? 'nv-sidebar-item--active' : ''}`}
                            onClick={() => onSelectGroup('duplicates')}>
                            <Icon icon="mdi:content-duplicate" width={16} style={{ color: '#f97316', flexShrink: 0 }} />
                            <span className="nv-sidebar-label">重复账号</span>
                            <span className="nv-sidebar-count" style={{ color: '#f97316' }}>{statusCounts['duplicates']}</span>
                        </div>
                    </Tooltip>
                )}
            </div>

            {/* 预设打开链接（支持直接多选同时打开多个标签页） */}
            {presetLinks && onActivePresetIdChange && setPresetModalOpen && (() => {
                const validIdSet = new Set(presetLinks.map((p: any) => p.id));
                const selectedPresetIds = parseActivePresetLinkIds(activePresetId).filter((id) => validIdSet.has(id));
                const totalSelectedUrls = new Set(
                    selectedPresetIds.flatMap((id) => {
                        const found = presetLinks.find((p: any) => p.id === id);
                        return String(found?.url || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
                    }),
                ).size;
                const commitIds = (nextIds: string[]) => {
                    const serialized = serializeActivePresetLinkIds(nextIds);
                    onActivePresetIdChange(serialized);
                    window.dispatchEvent(new CustomEvent('ACTIVE_PRESET_LINK_CHANGED', { detail: { id: serialized } }));
                };
                return (
                <div className="nv-sidebar-section" style={{ padding: '0 16px', marginBottom: 16 }}>
                    <div className="nv-sidebar-title" style={{ paddingLeft: 0, paddingRight: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <span>打开链接</span>
                            {selectedPresetIds.length > 0 && (
                                <span style={{ fontSize: 10.5, fontWeight: 600, padding: '0 5px', borderRadius: 999, background: '#eff6ff', color: '#2563eb', border: '1px solid #bfdbfe' }}>
                                    已选{selectedPresetIds.length}
                                </span>
                            )}
                        </span>
                        <Tooltip title="配置预设链接">
                            <button
                                className="nv-sidebar-title-btn"
                                onClick={() => setPresetModalOpen(true)}
                            >
                                <Icon icon="mdi:link-plus" width={14} />
                            </button>
                        </Tooltip>
                    </div>
                    <Select
                        mode="multiple"
                        allowClear
                        showSearch
                        optionFilterProp="label"
                        maxTagCount="responsive"
                        placeholder="🔗 跟随分组（默认）"
                        style={{ width: '100%' }}
                        size="small"
                        value={selectedPresetIds}
                        onChange={(vals) => commitIds(Array.isArray(vals) ? vals : [])}
                        dropdownRender={(menu) => (
                            <>
                                {menu}
                                <div
                                    style={{
                                        borderTop: '1px solid #f1f5f9',
                                        marginTop: 4,
                                        padding: '6px 8px 4px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        fontSize: 11.5,
                                        color: '#64748b',
                                    }}
                                >
                                    <span>
                                        {selectedPresetIds.length > 0
                                            ? `共 ${totalSelectedUrls} 个网址（同时打开）`
                                            : '未选时默认跟随分组链接'}
                                    </span>
                                    {selectedPresetIds.length > 0 && (
                                        <button
                                            type="button"
                                            onMouseDown={(e) => e.preventDefault()}
                                            onClick={() => commitIds([])}
                                            style={{
                                                border: 'none',
                                                background: 'transparent',
                                                color: '#2563eb',
                                                cursor: 'pointer',
                                                padding: 0,
                                                fontSize: 11.5,
                                            }}
                                        >
                                            恢复默认
                                        </button>
                                    )}
                                </div>
                            </>
                        )}
                        options={presetLinks.map((p: any) => {
                            const cnt = String(p.url || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).length;
                            return { label: `${p.name}${cnt > 1 ? ` (${cnt}个)` : ''}`, value: p.id };
                        })}
                    />
                </div>
                );
            })()}

            {/* 标签分组 */}
            <div className="nv-sidebar-section">
                <div className="nv-sidebar-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span>分组</span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {onReorderGroups && (
                        <Dropdown trigger={['click']} menu={{ items: [
                            { key: 'asc', label: '按名称升序' },
                            { key: 'desc', label: '按名称降序' },
                        ], onClick: ({ key }) => {
                            const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
                            onReorderGroups([...groupList].sort((a, b) => (key === 'desc' ? -1 : 1) * collator.compare(a, b)));
                        } }}>
                            <button className="nv-sidebar-title-btn" aria-label="按名称排序分组" title="按名称排序分组">
                                <Icon icon="mdi:sort-alphabetical-ascending" width={16} />
                            </button>
                        </Dropdown>
                    )}
                    {onManageGroups && (
                        <Tooltip title="管理分组">
                            <button
                                className="nv-sidebar-title-btn"
                                onClick={onManageGroups}
                            >
                                <Icon icon="mdi:cog-outline" width={14} />
                            </button>
                        </Tooltip>
                    )}
                    </span>
                </div>
                <div
                    className={`nv-sidebar-item ${selectedGroup === 'ungrouped' ? 'nv-sidebar-item--active' : ''}`}
                    onClick={() => onSelectGroup('ungrouped')}
                >
                    <Icon icon="mdi:folder-outline" width={14} style={{ color: '#64748b', flexShrink: 0 }} />
                    <span className="nv-sidebar-label">未分组</span>
                    <span className="nv-sidebar-count">{ungroupedCount}</span>
                </div>
                {groupList.length > 0 ? (
                    <DragDropContext onDragStart={handleGroupDragStart} onDragEnd={handleGroupDragEnd}>
                        <Droppable droppableId="nv-sidebar-group-list">
                            {(provided) => (
                                <div
                                    ref={provided.innerRef}
                                    {...provided.droppableProps}
                                    className={`nv-sidebar-group-list ${isGroupDragging ? 'nv-sidebar-group-list--dragging' : ''}`}
                                >
                                    {groupList.map((g, index) => (
                                        <Draggable key={g} draggableId={`nv-group-${g}`} index={index}>
                                            {(p2, snapshot) => (
                                                <div
                                                    ref={p2.innerRef}
                                                    {...p2.draggableProps}
                                                    className={`nv-sidebar-item ${selectedGroup === `group:${g}` ? 'nv-sidebar-item--active' : ''} ${snapshot.isDragging ? 'nv-sidebar-item--dragging' : ''}`}
                                                    onClick={() => handleGroupSelect(`group:${g}`)}
                                                    style={{
                                                        ...(p2.draggableProps.style || {}),
                                                        ...(snapshot.isDragging ? { willChange: 'transform' } : {}),
                                                    }}
                                                >
                                                    <span
                                                        {...p2.dragHandleProps}
                                                        onClick={(e) => e.stopPropagation()}
                                                        style={{ display: 'inline-flex', alignItems: 'center', cursor: 'grab', color: '#94a3b8', flexShrink: 0 }}
                                                        title="拖拽排序"
                                                    >
                                                        <Icon icon="mdi:drag-vertical" width={14} />
                                                    </span>
                                                    <Icon icon="mdi:tag-outline" width={14} style={{ color: '#6366f1', flexShrink: 0 }} />
                                                    <span className="nv-sidebar-label">{g}</span>
                                                    <span className="nv-sidebar-count">{groupCounts[g] || 0}</span>
                                                    {onUpdateGroup && (
                                                        <span onClick={e => e.stopPropagation()}>
                                                            <Dropdown trigger={['click']} menu={{ items: [
                                                                { key: 'rename', label: '重命名分组' },
                                                                { key: 'defaultUrl', label: '设置默认链接' },
                                                                { key: 'delete', label: '删除分组', danger: true },
                                                            ], onClick: ({ key }) => handleGroupAction(key, g) }}>
                                                                <Button type="text" size="small" aria-label={`设置分组 ${g}`} icon={<Icon icon="mdi:dots-vertical" width={16} />} />
                                                            </Dropdown>
                                                        </span>
                                                    )}
                                                </div>
                                            )}
                                        </Draggable>
                                    ))}
                                    {provided.placeholder}
                                </div>
                            )}
                        </Droppable>
                    </DragDropContext>
                ) : (
                    <div className="nv-sidebar-item nv-sidebar-item--clear" onClick={onManageGroups}>
                        <Icon icon="mdi:plus" width={14} />
                        <span className="nv-sidebar-label">添加分组</span>
                    </div>
                )}
            </div>

            {/* 书签标签筛选 */}
            {bookmarkTags.length > 0 && (
                <div className="nv-sidebar-section">
                    <div className="nv-sidebar-title">服务标签</div>
                    {bookmarkTags.slice(0, 10).map(tag => {
                        const isActive = tagFilter.includes(tag);
                        return (
                            <div key={tag}
                                className={`nv-sidebar-item ${isActive ? 'nv-sidebar-item--tag-on' : ''}`}
                                onClick={() => handleTagToggle(tag)}>
                                <Icon icon={isActive ? 'mdi:checkbox-marked-circle' : 'mdi:checkbox-blank-circle-outline'}
                                    width={14} style={{ color: isActive ? '#3b82f6' : '#94a3b8', flexShrink: 0 }} />
                                <span className="nv-sidebar-label">{tag}</span>
                            </div>
                        );
                    })}
                    {tagFilter.length > 0 && (
                        <div className="nv-sidebar-item nv-sidebar-item--clear" onClick={() => onTagFilterChange([])}>
                            <Icon icon="mdi:filter-off" width={14} />
                            <span className="nv-sidebar-label">清空筛选</span>
                        </div>
                    )}
                </div>
            )}
            {/* 拖拽调节宽度手柄 */}
            <div className="nv-sidebar-resizer" onMouseDown={startResize} />
        </div>
    );
}
