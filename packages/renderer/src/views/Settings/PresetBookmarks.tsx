import React, { useEffect, useMemo, useState } from 'react';
import { Button, Flex, Input, Space, Typography, message, Tooltip, Divider, Popconfirm } from 'antd';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import type { ColumnsType } from 'antd/es/table';
import { PlusOutlined, SaveOutlined, UploadOutlined, DeleteOutlined, ReloadOutlined } from '@ant-design/icons';
import { IPC } from '@renderer/IPC';

type Entry = { key: string; name: string; url: string };

export default function PresetBookmarks() {
  const [msg, msgCtx] = message.useMessage();
  const [where, setWhere] = useState<string>('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);

  async function loadTemplate() {
    setLoading(true);
    try {
      const r = await IPC.send('getPresetBookmarks');
      const list: Entry[] = ((r?.data?.roots?.bookmark_bar?.children || []) as any[])
        .filter((x) => x && x.type === 'url' && (x.url || x.name))
        .map((x: any, i: number) => ({
          key: String(x.id ?? x.guid ?? i),
          name: String(x.name ?? ''),
          url: String(x.url ?? ''),
        }));
      setWhere(r?.where || '');
      setEntries(list);
    } catch (e: any) {
      msg.error(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTemplate();
  }, []);

  async function handleSave() {
    setSaving(true);
    try {
      const clean = entries
        .map((e) => ({ name: e.name.trim(), url: e.url.trim() }))
        .filter((e) => e.name && e.url);
      const r: any = await IPC.send('savePresetBookmarks', { entries: clean });
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      setWhere(r?.where || where);
      msg.success('模板书签已保存');
    } catch (e: any) {
      msg.error(e?.message || String(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleImport() {
    try {
      const r: any = await IPC.send('importPresetBookmarks');
      if (r?.ok) {
        msg.success(`导入成功：${r.count || 0} 条`);
        await loadTemplate();
      } else if (r?.error && r.error !== 'canceled') {
        msg.error(`导入失败：${r.error}`);
      }
    } catch (e: any) {
      msg.error(e?.message || String(e));
    }
  }

  function addRow() {
    const k = String(Date.now());
    setEntries((prev) => [...prev, { key: k, name: '', url: '' }]);
  }
  function removeRow(key: string) {
    setEntries((prev) => prev.filter((x) => x.key !== key));
  }
  function clearAll() {
    setEntries([]);
  }

  const handleDragEnd = React.useCallback((result: any) => {
    const { destination, source } = result;

    if (!destination || destination.index === source.index) return;

    setEntries(prev => {
      const newEntries = Array.from(prev);
      const [draggedEntry] = newEntries.splice(source.index, 1);
      newEntries.splice(destination.index, 0, draggedEntry);
      return newEntries;
    });
  }, []);

  const updateEntry = (index: number, field: 'name' | 'url', value: string) => {
    setEntries(prev => {
      const copy = [...prev];
      copy[index] = { ...copy[index], [field]: value };
      return copy;
    });
  };

  return (
    <>
      {msgCtx}
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Flex align="center" justify="space-between" wrap>
          <Space wrap>
            <Typography.Title level={5} style={{ margin: 0 }}>
              预设书签模板
            </Typography.Title>
            {where ? (
              <Typography.Text type="secondary">文件位置：{where}</Typography.Text>
            ) : null}
          </Space>

          <Space wrap>
            <Tooltip title="从浏览器导出的书签文件导入（HTML 或 Chrome JSON）">
              <Button className="btn-plain btn-compact" icon={<UploadOutlined />} onClick={handleImport}>
                从浏览器导入
              </Button>
            </Tooltip>

            <Tooltip title="重新读取模板文件">
              <Button className="btn-plain btn-compact" icon={<ReloadOutlined />} onClick={loadTemplate} loading={loading}>
                重新读取
              </Button>
            </Tooltip>

            <Tooltip title="保存当前列表为模板（会覆盖模板文件）">
              <Button type="primary" className="btn-compact" icon={<SaveOutlined />} onClick={handleSave} loading={saving}>
                保存模板
              </Button>
            </Tooltip>
          </Space>
        </Flex>

        <Divider style={{ margin: '8px 0' }} />

        <Space style={{ marginBottom: 8 }} wrap>
          <Button className="btn-plain btn-compact" icon={<PlusOutlined />} onClick={addRow}>
            新增一行
          </Button>
          <Popconfirm title="清空所有行？" okText="清空" cancelText="取消" onConfirm={clearAll}>
            <Button danger className="btn-danger-plain btn-compact" icon={<DeleteOutlined />}>清空</Button>
          </Popconfirm>
        </Space>

        <DragDropContext onDragEnd={handleDragEnd}>
          <Droppable droppableId="preset-bookmarks">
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
                ) : entries.length === 0 ? (
                  <div style={{ textAlign: 'center', padding: '40px', color: '#999' }}>
                    暂无书签，请点击"新增一行"或"从浏览器导入"
                  </div>
                ) : (
                  entries.map((entry, index) => (
                    <Draggable key={entry.key} draggableId={entry.key} index={index}>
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
                              placeholder="名称"
                              value={entry.name}
                              onChange={(e) => updateEntry(index, 'name', e.target.value)}
                              style={{ flex: '1 1 0', minWidth: 0 }}
                            />
                            <Input
                              size="small"
                              placeholder="https://example.com"
                              value={entry.url}
                              onChange={(e) => updateEntry(index, 'url', e.target.value)}
                              style={{ flex: '2 1 0', minWidth: 0 }}
                            />
                            <Tooltip title="删除该行">
                              <Button
                                size="small"
                                danger
                                type="text"
                                icon={<DeleteOutlined />}
                                onClick={() => removeRow(entry.key)}
                                style={{ flexShrink: 0 }}
                              />
                            </Tooltip>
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
      </Space>
    </>
  );
}
