import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, Space, Tooltip, message, Popconfirm } from 'antd';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { getGroupList, setGroupList, getGroupUrlMap, setGroupUrlMap } from '@renderer/utils/storage';

type Row = { key: string; name: string; url?: string };
const QUICK_GROUP_TARGET_STORAGE_KEY = '__QUICK_GROUP_TARGET__';
const QUICK_GROUP_TARGET_UPDATED_EVENT = 'QUICK_GROUP_TARGET_UPDATED';

function readLocal(): string[] { return getGroupList(); }
function writeLocal(tags: string[]): boolean { try { setGroupList(tags); return true; } catch { return false; } }

export default function GroupTags() {
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [quickGroupTarget, setQuickGroupTarget] = useState('');
  const [api, ctx] = (message as any).useMessage ? (message as any).useMessage() : [message, null];

  function reload() {
    setLoading(true);
    try {
      const detail = getGroupUrlMap();
      const list = readLocal().map((name, idx) => ({ key: String(idx), name: String(name || ''), url: String(detail[name] || '') }));
      setRows(list);
      setQuickGroupTarget(localStorage.getItem(QUICK_GROUP_TARGET_STORAGE_KEY) || '');
    } finally { setLoading(false); }
  }

  useEffect(() => { reload(); }, []);


  function addRow() { setRows(prev => [...prev, { key: String(Date.now()), name: '', url: '' }]); }
  function delRow(key: string) {
    setRows(prev => {
      const row = prev.find((item) => item.key === key);
      const next = prev.filter(r => r.key !== key);
      const deletedName = String(row?.name || '').trim();
      if (deletedName && deletedName === quickGroupTarget) {
        try {
          localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
          window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group: '' } }));
        } catch { }
        setQuickGroupTarget('');
      }
      return next;
    });
  }
  function clearAll() { setRows([]); }
  const handleDragEnd = React.useCallback((result: any) => {
    const { destination, source } = result;

    if (!destination || destination.index === source.index) return;

    setRows(prev => {
      const newRows = Array.from(prev);
      const [draggedRow] = newRows.splice(source.index, 1);
      newRows.splice(destination.index, 0, draggedRow);
      return newRows;
    });
  }, []);

  async function saveAll() {
    setSaving(true);
    try {
      const entries = rows.map(r => String((r.name || '').trim())).filter(Boolean);
      writeLocal(entries);
      const kv: Record<string, string> = {};
      rows.forEach(r => { const n = String((r.name || '').trim()); if (n) kv[n] = String((r.url || '').trim()); });
      setGroupUrlMap(kv);
      if (quickGroupTarget && !entries.includes(quickGroupTarget)) {
        localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
        setQuickGroupTarget('');
        window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group: '' } }));
      }
      api.success('分组标签已保存（本地）');
    } finally { setSaving(false); }
  }

  React.useEffect(() => {
    const t = setTimeout(() => {
      try {
        const entries = rows.map(r => String((r.name || '').trim())).filter(Boolean);
        writeLocal(entries);
        const kv: Record<string, string> = {};
        rows.forEach(r => { const n = String((r.name || '').trim()); if (n) kv[n] = String((r.url || '').trim()); });
        setGroupUrlMap(kv);
      } catch { }
    }, 500);
    return () => clearTimeout(t);
  }, [rows]);

  const updateRow = (index: number, field: 'name' | 'url', value: string) => {
    setRows(prev => {
      const next = [...prev];
      const oldName = String(next[index]?.name || '').trim();
      next[index] = { ...next[index], [field]: value };
      if (field === 'name' && oldName && oldName === quickGroupTarget) {
        const newName = String(value || '').trim();
        try {
          if (newName) {
            localStorage.setItem(QUICK_GROUP_TARGET_STORAGE_KEY, newName);
          } else {
            localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
          }
          window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group: newName } }));
        } catch { }
        setQuickGroupTarget(newName);
      }
      return next;
    });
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
    } catch { }
    setQuickGroupTarget(group);
    api.success(`已设「${group}」为快捷分组`);
  };

  return (
    <>
      {ctx}
      <Space wrap style={{ marginBottom: 8 }}>
        <Button className="btn-compact" onClick={addRow}>新增一行</Button>
        <Popconfirm title="清空所有分组？" okText="清空" cancelText="取消" onConfirm={clearAll}>
          <Button danger className="btn-danger-plain btn-compact">清空</Button>
        </Popconfirm>
        <Button type="primary" className="btn-compact" loading={saving} onClick={saveAll}>保存</Button>
        <Button className="btn-compact" loading={loading} onClick={reload}>重新读取</Button>
        <span style={{ color: '#666', fontSize: 12 }}>
          当前快捷分组：{quickGroupTarget || '未设置'}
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
                rows.map((row, index) => (
                  <Draggable key={row.key} draggableId={row.key} index={index}>
                    {(provided, snapshot) => (
                      <div
                        ref={provided.innerRef}
                        {...provided.draggableProps}
                        style={{
                          ...provided.draggableProps.style,
                          marginBottom: '4px',
                          padding: '6px 8px',
                          backgroundColor: snapshot.isDragging ? '#e6f7ff' : 'white',
                          border: snapshot.isDragging ? '2px solid #1890ff' : '1px solid #d9d9d9',
                          borderRadius: '6px',
                          boxShadow: snapshot.isDragging
                            ? '0 8px 16px rgba(24,144,255,0.2)'
                            : '0 1px 2px rgba(0,0,0,0.04)',
                          cursor: snapshot.isDragging ? 'grabbing' : 'default',
                          overflow: 'hidden',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', overflow: 'hidden' }}>
                          <div
                            {...provided.dragHandleProps}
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
                            placeholder="标签名"
                            value={row.name}
                            onChange={(e) => updateRow(index, 'name', e.target.value)}
                            style={{ flex: '1 1 0', minWidth: 0 }}
                          />
                          <Input
                            size="small"
                            placeholder="URL（可选）"
                            value={row.url || ''}
                            onChange={(e) => updateRow(index, 'url', e.target.value)}
                            style={{ flex: '2 1 0', minWidth: 0 }}
                          />
                          <Tooltip title={String((row.name || '').trim()) === quickGroupTarget ? '当前快捷分组' : '设为快捷分组'}>
                            <Button
                              size="small"
                              type={String((row.name || '').trim()) === quickGroupTarget ? 'primary' : 'default'}
                              style={{ flexShrink: 0 }}
                              onClick={() => setAsQuickGroup(row.name)}
                            >
                              快捷
                            </Button>
                          </Tooltip>
                          <Popconfirm
                            title="删除该行？"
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
                ))
              )}
              {provided.placeholder}
            </div>
          )}
        </Droppable>
      </DragDropContext>
    </>
  );
}
