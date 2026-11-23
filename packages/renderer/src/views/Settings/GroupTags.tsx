import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Dropdown, Input, Space, Tooltip, message, Popconfirm, Tag } from 'antd';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import {
  getGroupList,
  setGroupList,
  getGroupUrlMap,
  setGroupUrlMap,
  removeLegacyGroupUrlKeys,
} from '@renderer/utils/storage';
import { stripOrdTags } from '@renderer/utils/tags';
import { IPC } from '@renderer/IPC';

type Row = {
  key: string;
  /** 加载或上次保存时的原始分组名；新建行为空 */
  originalName?: string;
  name: string;
  url?: string;
};

const QUICK_GROUP_TARGET_STORAGE_KEY = '__QUICK_GROUP_TARGET__';
const QUICK_GROUP_TARGET_UPDATED_EVENT = 'QUICK_GROUP_TARGET_UPDATED';

export default function GroupTags() {
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [groupCounts, setGroupCounts] = useState<Record<string, number>>({});
  const [quickGroupTarget, setQuickGroupTarget] = useState('');
  const [api, ctx] = (message as any).useMessage ? (message as any).useMessage() : [message, null];
  const loadedGroupNamesRef = useRef<string[]>([]);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const loadGroupCounts = useCallback(async () => {
    try {
      const accounts: any[] = (await (window as any).db?.Account?.getAllAccounts?.()) || [];
      const ids = accounts
        .map((a) => Number(a?.id))
        .filter((id) => Number.isFinite(id));
      if (!ids.length) {
        setGroupCounts({});
        return;
      }
      const metaMap = (await IPC.send('getAccountMeta', ids)) || {};
      const counts: Record<string, number> = {};
      for (const m of Object.values(metaMap)) {
        const uniqueTags = new Set(
          stripOrdTags((m as any)?.tags || [])
            .map((t: any) => String(t || '').trim())
            .filter(Boolean),
        );
        for (const tag of uniqueTags) {
          counts[tag] = (counts[tag] || 0) + 1;
        }
      }
      setGroupCounts(counts);
    } catch {}
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      void loadGroupCounts();
      const [remoteGroups, remoteUrls] = await Promise.all([
        IPC.send('getGroups').catch(() => null as string[] | null),
        IPC.send('getGroupUrls').catch(() => null as Record<string, string> | null),
      ]);
      const finalGroups =
        Array.isArray(remoteGroups) && remoteGroups.length > 0
          ? remoteGroups
          : Array.isArray(remoteGroups) && getGroupList().length === 0
            ? []
            : remoteGroups ?? getGroupList();
      const localUrls = getGroupUrlMap();
      const finalUrls =
        remoteUrls && Object.keys(remoteUrls).length > 0
          ? { ...localUrls, ...remoteUrls }
          : localUrls;

      if (Array.isArray(remoteGroups)) {
        setGroupList(finalGroups, { sync: false });
      }
      if (remoteUrls && Object.keys(remoteUrls).length > 0) {
        setGroupUrlMap(finalUrls, { sync: false });
      }

      loadedGroupNamesRef.current = [...finalGroups];
      setRows(
        finalGroups.map((name, idx) => ({
          key: `grp_${idx}_${name}`,
          originalName: String(name || ''),
          name: String(name || ''),
          url: String(finalUrls[name] || ''),
        })),
      );
      setDirty(false);
      setQuickGroupTarget(localStorage.getItem(QUICK_GROUP_TARGET_STORAGE_KEY) || '');
    } finally {
      setLoading(false);
    }
  }, [loadGroupCounts]);

  useEffect(() => {
    void reload();
    let countRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleCountRefresh = () => {
      if (countRefreshTimer) clearTimeout(countRefreshTimer);
      countRefreshTimer = setTimeout(() => {
        void loadGroupCounts();
      }, 200);
    };
    const removerGroups = IPC.on('groupsChange', () => {
      // 若当前没有未保存编辑，自动跟随其他窗口/页面的分组变更刷新
      if (!dirtyRef.current) {
        void reload();
      }
    });
    const removerMeta = IPC.on('accountMetaChange', scheduleCountRefresh);
    const removerData = IPC.on('accountDataChange', scheduleCountRefresh);
    return () => {
      if (countRefreshTimer) clearTimeout(countRefreshTimer);
      removerGroups();
      removerMeta();
      removerData();
    };
  }, [reload, loadGroupCounts]);

  function addRow() {
    setRows((prev) => [...prev, { key: `new_${Date.now()}_${Math.random()}`, name: '', url: '' }]);
    setDirty(true);
  }

  function delRow(key: string) {
    setRows((prev) => {
      const row = prev.find((item) => item.key === key);
      const next = prev.filter((r) => r.key !== key);
      const deletedName = String(row?.name || row?.originalName || '').trim();
      if (deletedName && deletedName === quickGroupTarget) {
        try {
          localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
          window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group: '' } }));
        } catch {}
        setQuickGroupTarget('');
      }
      return next;
    });
    setDirty(true);
  }

  function clearAll() {
    setRows([]);
    setDirty(true);
  }

  const handleDragEnd = useCallback((result: any) => {
    const { destination, source } = result;
    if (!destination || destination.index === source.index) return;
    setRows((prev) => {
      const newRows = Array.from(prev);
      const [draggedRow] = newRows.splice(source.index, 1);
      newRows.splice(destination.index, 0, draggedRow);
      return newRows;
    });
    setDirty(true);
  }, []);

  async function saveAll() {
    const activeRows = rows
      .map((r) => ({
        ...r,
        cleanName: String(r.name || '').trim(),
        cleanUrl: String(r.url || '').trim(),
      }))
      .filter((r) => r.cleanName.length > 0);

    // 校验保留字与重名
    const seen = new Set<string>();
    for (const r of activeRows) {
      if (['全部', '未分组'].includes(r.cleanName)) {
        api.warning(`「${r.cleanName}」是系统保留分组名，请更换名称`);
        return;
      }
      if (seen.has(r.cleanName)) {
        api.warning(`存在重复的分组名称：「${r.cleanName}」，请修改后再保存`);
        return;
      }
      seen.add(r.cleanName);
    }

    setSaving(true);
    try {
      const survivingOriginals = new Set(
        activeRows.map((r) => r.originalName).filter((x): x is string => Boolean(x)),
      );
      const survivingFinalNames = new Set(activeRows.map((r) => r.cleanName));

      // 1) 找出被删除的旧分组（原行被删或被清空，且新列表中也没有同名分组），同步清理所有账号身上的该分组标签
      const deletedGroups = loadedGroupNamesRef.current.filter(
        (oldName) => oldName && !survivingOriginals.has(oldName) && !survivingFinalNames.has(oldName),
      );
      let deletedTagAccountCount = 0;
      if (deletedGroups.length > 0) {
        const delRes = await IPC.send('deleteAccountGroup', deletedGroups);
        deletedTagAccountCount = delRes?.count || 0;
        deletedGroups.forEach((g) => removeLegacyGroupUrlKeys(g));
      }

      // 2) 找出被改名的旧分组，同步迁移所有账号身上的分组标签（支持链式/互换改名）
      const renamePairs = activeRows
        .filter((r) => r.originalName && r.originalName !== r.cleanName)
        .map((r) => ({ from: r.originalName!, to: r.cleanName }));

      let renamedAccountCount = 0;
      if (renamePairs.length > 0) {
        const pendingFromSet = new Set(renamePairs.map((p) => p.from));
        const stagedTemps: Array<{ temp: string; to: string }> = [];
        const stamp = Date.now();

        for (let i = 0; i < renamePairs.length; i++) {
          const { from, to } = renamePairs[i];
          if (pendingFromSet.has(to)) {
            const temp = `__tmp_grp_${stamp}_${i}__`;
            const res = await IPC.send('renameAccountGroup', from, temp);
            renamedAccountCount += res?.count || 0;
            pendingFromSet.delete(from);
            stagedTemps.push({ temp, to });
          } else {
            const res = await IPC.send('renameAccountGroup', from, to);
            renamedAccountCount += res?.count || 0;
            pendingFromSet.delete(from);
          }
          removeLegacyGroupUrlKeys(from);
        }

        for (const { temp, to } of stagedTemps) {
          await IPC.send('renameAccountGroup', temp, to);
        }
      }

      // 3) 保存最终分组顺序与默认网址映射（全量同步到主进程与所有窗口）
      const entries = activeRows.map((r) => r.cleanName);
      setGroupList(entries, { allowEmpty: true, sync: true });

      const kv: Record<string, string> = {};
      activeRows.forEach((r) => {
        kv[r.cleanName] = r.cleanUrl;
      });
      setGroupUrlMap(kv, { replace: true, sync: true });

      // 4) 同步快捷分组状态
      let nextQuick = quickGroupTarget;
      if (nextQuick && !entries.includes(nextQuick)) {
        const renamedQuick = renamePairs.find((p) => p.from === nextQuick);
        nextQuick = renamedQuick ? renamedQuick.to : '';
        try {
          if (nextQuick) localStorage.setItem(QUICK_GROUP_TARGET_STORAGE_KEY, nextQuick);
          else localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
          window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group: nextQuick } }));
        } catch {}
        setQuickGroupTarget(nextQuick);
      }

      loadedGroupNamesRef.current = [...entries];
      setRows(
        activeRows.map((r, idx) => ({
          key: `grp_${idx}_${r.cleanName}`,
          originalName: r.cleanName,
          name: r.cleanName,
          url: r.cleanUrl,
        })),
      );
      setDirty(false);
      void loadGroupCounts();

      const details: string[] = [];
      if (renamePairs.length > 0) {
        details.push(`重命名 ${renamePairs.length} 个分组（已迁移 ${renamedAccountCount} 个账号标签）`);
      }
      if (deletedGroups.length > 0) {
        details.push(`删除 ${deletedGroups.length} 个分组（已移出 ${deletedTagAccountCount} 个账号标签）`);
      }
      api.success(details.length > 0 ? `保存成功：${details.join('，')}` : '分组设置已全局保存');
    } catch (e: any) {
      api.error(e?.message || '保存分组设置失败');
    } finally {
      setSaving(false);
    }
  }

  const updateRow = (index: number, field: 'name' | 'url', value: string) => {
    setRows((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
    setDirty(true);
  };

  const setAsQuickGroup = (name: string) => {
    const group = String(name || '').trim();
    if (!group) {
      api.warning('请先填写分组名称');
      return;
    }
    try {
      localStorage.setItem(QUICK_GROUP_TARGET_STORAGE_KEY, group);
      window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group } }));
    } catch {}
    setQuickGroupTarget(group);
    api.success(`已设「${group}」为快捷分组`);
  };

  const getRowAccountCount = useCallback(
    (row: Row): number => {
      if (row.originalName) {
        return groupCounts[row.originalName] ?? 0;
      }
      const clean = String(row.name || '').trim();
      return clean ? (groupCounts[clean] ?? 0) : 0;
    },
    [groupCounts],
  );

  const handleSort = useCallback(
    (mode: 'name_asc' | 'name_desc' | 'count_desc' | 'count_asc' | 'reverse') => {
      const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
      const getName = (r: Row) => String(r.name || '').trim();
      setRows((prev) => {
        const namedRows = prev.filter((r) => getName(r).length > 0);
        const emptyRows = prev.filter((r) => getName(r).length === 0);
        let sortedNamed: Row[];
        if (mode === 'reverse') {
          sortedNamed = [...namedRows].reverse();
        } else {
          sortedNamed = [...namedRows].sort((a, b) => {
            const aName = getName(a);
            const bName = getName(b);
            if (mode === 'name_asc') return collator.compare(aName, bName);
            if (mode === 'name_desc') return collator.compare(bName, aName);
            const aCount = getRowAccountCount(a);
            const bCount = getRowAccountCount(b);
            if (mode === 'count_desc') return bCount - aCount || collator.compare(aName, bName);
            return aCount - bCount || collator.compare(aName, bName);
          });
        }
        return [...sortedNamed, ...emptyRows];
      });
      setDirty(true);
      const labelMap: Record<typeof mode, string> = {
        name_asc: '按名称升序',
        name_desc: '按名称降序',
        count_desc: '按账号数从多到少',
        count_asc: '按账号数从少到多',
        reverse: '倒序翻转',
      };
      api.info(`已${labelMap[mode]}排列，点击「保存修改 *」后全局生效`);
    },
    [getRowAccountCount, api],
  );

  const moveRowToTop = useCallback((index: number) => {
    if (index <= 0) return;
    setRows((prev) => {
      if (index >= prev.length) return prev;
      const next = Array.from(prev);
      const [moved] = next.splice(index, 1);
      next.unshift(moved);
      return next;
    });
    setDirty(true);
  }, []);

  const { namedCount, emptyCount } = useMemo(() => {
    const namedRows = rows.filter((r) => String(r.name || '').trim().length > 0);
    const empties = namedRows.filter((r) => getRowAccountCount(r) === 0).length;
    return { namedCount: namedRows.length, emptyCount: empties };
  }, [rows, getRowAccountCount]);

  return (
    <>
      {ctx}
      <Space wrap style={{ marginBottom: 8 }}>
        <Button className="btn-compact" onClick={addRow}>新增一行</Button>
        <Popconfirm
          title="清空所有分组？（点保存后才会生效，并移出对应分组标签）"
          okText="清空"
          cancelText="取消"
          onConfirm={clearAll}
        >
          <Button danger className="btn-danger-plain btn-compact">清空</Button>
        </Popconfirm>
        <Button type="primary" className="btn-compact" loading={saving} onClick={saveAll}>
          {dirty ? '保存修改 *' : '保存'}
        </Button>
        <Button className="btn-compact" loading={loading} onClick={() => void reload()}>重新读取</Button>
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              { key: 'name_asc', label: '按名称升序 (0-9 / A-Z)' },
              { key: 'name_desc', label: '按名称降序 (Z-A / 9-0)' },
              { type: 'divider' },
              { key: 'count_desc', label: '按账号数：多 → 少' },
              { key: 'count_asc', label: '按账号数：少 → 多（空组在前）' },
              { type: 'divider' },
              { key: 'reverse', label: '倒序翻转当前列表' },
            ],
            onClick: ({ key }) => handleSort(key as any),
          }}
        >
          <Button className="btn-compact" disabled={rows.length < 2}>排序 ▾</Button>
        </Dropdown>
        {dirty && <Tag color="warning" style={{ margin: 0 }}>有未保存修改（点保存后同步更新账号标签）</Tag>}
        <span style={{ color: '#666', fontSize: 12 }}>
          共 {namedCount} 组（空组 {emptyCount}） · 当前快捷分组：{quickGroupTarget || '未设置'}
        </span>
      </Space>
      <DragDropContext onDragEnd={handleDragEnd}>
        <Droppable droppableId="group-tags">
          {(provided, snapshot) => (
            <div
              ref={provided.innerRef}
              {...provided.droppableProps}
              style={{
                backgroundColor: snapshot.isDraggingOver ? '#f0f8ff' : 'transparent',
                transition: 'background-color 0.2s ease',
                minHeight: '200px',
                padding: '8px',
                border: '1px solid #d9d9d9',
                borderRadius: '6px',
                overflow: 'hidden',
                width: '100%',
                boxSizing: 'border-box',
              }}
            >
              {loading ? (
                <div style={{ textAlign: 'center', padding: '40px', color: '#999' }}>
                  加载中...
                </div>
              ) : rows.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px', color: '#999' }}>
                  暂无分组标签，请点击"新增一行"
                </div>
              ) : (
                rows.map((row, index) => {
                  const cleanCurrent = String(row.name || '').trim();
                  const isRenamed = Boolean(row.originalName && cleanCurrent && row.originalName !== cleanCurrent);
                  const count = getRowAccountCount(row);
                  return (
                    <Draggable key={row.key} draggableId={row.key} index={index}>
                      {(provided2, snapshot2) => (
                        <div
                          ref={provided2.innerRef}
                          {...provided2.draggableProps}
                          style={{
                            ...provided2.draggableProps.style,
                            marginBottom: '4px',
                            padding: '6px 8px',
                            backgroundColor: snapshot2.isDragging ? '#e6f7ff' : 'white',
                            border: snapshot2.isDragging ? '2px solid #1890ff' : '1px solid #d9d9d9',
                            borderRadius: '6px',
                            boxShadow: snapshot2.isDragging
                              ? '0 8px 16px rgba(24,144,255,0.2)'
                              : '0 1px 2px rgba(0,0,0,0.04)',
                            cursor: snapshot2.isDragging ? 'grabbing' : 'default',
                            overflow: 'hidden',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', overflow: 'hidden' }}>
                            <div
                              {...provided2.dragHandleProps}
                              style={{
                                cursor: 'grab',
                                padding: '2px',
                                color: '#bbb',
                                fontSize: '12px',
                                lineHeight: 1,
                                flexShrink: 0,
                              }}
                              title="拖拽排序"
                            >
                              ⋮⋮
                            </div>
                            <Input
                              size="small"
                              placeholder="分组名称"
                              value={row.name}
                              onChange={(e) => updateRow(index, 'name', e.target.value)}
                              style={{ flex: '1 1 0', minWidth: 0 }}
                            />
                            {isRenamed && (
                              <Tooltip title={`原组名「${row.originalName}」保存后将自动把组内账号标签更新为「${cleanCurrent}」`}>
                                <Tag color="processing" style={{ margin: 0, flexShrink: 0 }}>改名</Tag>
                              </Tooltip>
                            )}
                            {count > 0 ? (
                              <Tag color="blue" style={{ margin: 0, flexShrink: 0, minWidth: 58, textAlign: 'center' }}>
                                {count} 账号
                              </Tag>
                            ) : (
                              <Tag style={{ margin: 0, flexShrink: 0, minWidth: 58, textAlign: 'center', color: '#94a3b8' }}>
                                0 空组
                              </Tag>
                            )}
                            <Input
                              size="small"
                              placeholder="默认链接 URL（可选）"
                              value={row.url || ''}
                              onChange={(e) => updateRow(index, 'url', e.target.value)}
                              style={{ flex: '2 1 0', minWidth: 0 }}
                            />
                            <Tooltip title={index === 0 ? '已在最顶部' : '一键移到最顶部'}>
                              <Button
                                size="small"
                                disabled={index === 0}
                                style={{ flexShrink: 0 }}
                                onClick={() => moveRowToTop(index)}
                              >
                                置顶
                              </Button>
                            </Tooltip>
                            <Tooltip title={cleanCurrent === quickGroupTarget ? '当前快捷分组' : '设为快捷分组'}>
                              <Button
                                size="small"
                                type={cleanCurrent === quickGroupTarget ? 'primary' : 'default'}
                                style={{ flexShrink: 0 }}
                                onClick={() => setAsQuickGroup(row.name)}
                              >
                                快捷
                              </Button>
                            </Tooltip>
                            <Popconfirm
                              title="删除该分组？（点保存后会将账号移出该分组，不影响其他分组）"
                              okText="删除"
                              cancelText="取消"
                              onConfirm={() => delRow(row.key)}
                            >
                              <Button size="small" danger type="text" style={{ flexShrink: 0 }}>
                                删除
                              </Button>
                            </Popconfirm>
                          </div>
                        </div>
                      )}
                    </Draggable>
                  );
                })
              )}
              {provided.placeholder}
            </div>
          )}
        </Droppable>
      </DragDropContext>
    </>
  );
}
