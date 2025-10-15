import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, Space, Tooltip, message, Popconfirm, Card } from 'antd';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { getGroupList, setGroupList, getGroupUrlMap, setGroupUrlMap } from '@renderer/utils/storage';

type Row = { key: string; name: string; url?: string };

function readLocal(): string[] { return getGroupList(); }
function writeLocal(tags: string[]): boolean { try { setGroupList(tags); return true; } catch { return false; } }

export default function GroupTags() {
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [api, ctx] = (message as any).useMessage ? (message as any).useMessage() : [message, null];

  function reload() {
    setLoading(true);
    try {
      const detail = getGroupUrlMap();
      const list = readLocal().map((name, idx) => ({ key: String(idx), name: String(name || ''), url: String(detail[name] || '') }));
      setRows(list);
    } finally { setLoading(false); }
  }

  useEffect(() => { reload(); }, []);


  function addRow() { setRows(prev => [...prev, { key: String(Date.now()), name: '', url: '' }]); }
  function delRow(key: string) { setRows(prev => prev.filter(r => r.key !== key)); }
  function clearAll() { setRows([]); }
  // 新的拖拽处理函数
  const handleDragEnd = React.useCallback((result: any) => {
    const { destination, source } = result;
    
    // 没有拖拽到有效位置或拖拽到相同位置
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
      rows.forEach(r => { const n = String((r.name||'').trim()); if (n) kv[n] = String((r.url||'').trim()); });
      setGroupUrlMap(kv);
      api.success('分组标签已保存（本地）');
    } finally { setSaving(false); }
  }

  // 自动保存（防抖），避免忘记点击保存导致为空
  React.useEffect(() => {
    const t = setTimeout(() => {
      try {
        const entries = rows.map(r => String((r.name || '').trim())).filter(Boolean);
        writeLocal(entries);
        const kv: Record<string, string> = {};
        rows.forEach(r => { const n = String((r.name||'').trim()); if (n) kv[n] = String((r.url||'').trim()); });
        setGroupUrlMap(kv);
      } catch {}
    }, 500);
    return () => clearTimeout(t);
  }, [rows]);

  // 更新行数据的辅助函数
  const updateRow = (index: number, field: 'name' | 'url', value: string) => {
    setRows(prev => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  };

  return (
    <>
      {ctx}
      <Space wrap style={{ marginBottom: 8 }}>
        <Button className="btn-plain btn-compact" onClick={addRow}>新增一行</Button>
        <Popconfirm title="清空所有分组？" okText="清空" cancelText="取消" onConfirm={clearAll}>
          <Button danger className="btn-danger-plain btn-compact">清空</Button>
        </Popconfirm>
        <Button type="primary" className="btn-compact" loading={saving} onClick={saveAll}>保存</Button>
        <Button className="btn-plain btn-compact" loading={loading} onClick={reload}>重新读取</Button>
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
                borderRadius: '6px'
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
                      <Card
                        ref={provided.innerRef}
                        {...provided.draggableProps}
                        size="small"
                        bodyStyle={{ padding: '8px' }}
                        style={{
                          ...provided.draggableProps.style,
                          marginBottom: '4px',
                          backgroundColor: snapshot.isDragging ? '#e6f7ff' : 'white',
                          border: snapshot.isDragging ? '2px solid #1890ff' : '1px solid #d9d9d9',
                          boxShadow: snapshot.isDragging 
                            ? '0 8px 16px rgba(24,144,255,0.2)' 
                            : '0 2px 4px rgba(0,0,0,0.05)',
                          transform: snapshot.isDragging 
                            ? provided.draggableProps.style?.transform
                            : 'none',
                          cursor: snapshot.isDragging ? 'grabbing' : 'default'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <div 
                            {...provided.dragHandleProps} 
                            style={{ 
                              cursor: 'grab', 
                              padding: '2px',
                              color: '#999',
                              fontSize: '14px',
                              lineHeight: 1
                            }}
                            title="拖拽排序"
                          >
                            ⋮⋮
                          </div>
                          <Input 
                            size="small"
                            placeholder="用于分组显示的标签名" 
                            value={row.name} 
                            onChange={(e) => updateRow(index, 'name', e.target.value)}
                            style={{ flex: 1, minWidth: '200px' }}
                          />
                          <Input 
                            size="small"
                            placeholder="https://example.com（打开账号时自动进入）" 
                            value={row.url || ''} 
                            onChange={(e) => updateRow(index, 'url', e.target.value)}
                            style={{ flex: 2, minWidth: '300px' }}
                          />
                          <Popconfirm 
                            title="删除该行？" 
                            okText="删除" 
                            cancelText="取消" 
                            onConfirm={() => delRow(row.key)}
                          >
                            <Button size="small" danger className="btn-danger-plain btn-compact">
                              删除
                            </Button>
                          </Popconfirm>
                        </div>
                      </Card>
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


