import React from 'react';
import { Button, Space } from 'antd';

type Props = {
  name: string;
  count: number;
  collapsed: boolean;
  onToggleCollapse: (name: string, isCollapsed: boolean) => void;
  onSelectAll: (name: string) => void;
  onInvert: (name: string) => void;
  onClear: (name: string) => void;
  onHeaderDrop?: (from: string, to: string) => void;
};

export default function GroupHeader({ name, count, collapsed, onToggleCollapse, onSelectAll, onInvert, onClear, onHeaderDrop }: Props) {
  const isCol = !!collapsed;
  return (
    <div
      className={"group-header-click flex items-center justify-between py-1s px-1s border-t-weak border-b"}
      draggable={true}
      onDragStart={(ev) => { try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', name); } catch {} }}
      onDragOver={(ev) => { try { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; } catch {} }}
      onDrop={(ev) => { try { const from = ev.dataTransfer.getData('text/plain'); if (from && from !== name && onHeaderDrop) onHeaderDrop(from, name); } catch {} }}
      onClick={() => onToggleCollapse(name, isCol)}
      style={{ cursor: 'pointer', background: 'var(--color-primary-weak)' }}
    >
      <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
        {(isCol ? '▸' : '▾') + ' ' + name + '（' + count + '）' + (isCol ? ' 👊' : ' 🖐️')}
      </div>
      <Space onClick={(ev) => ev.stopPropagation()}>
        <Button size="small" className="btn-plain btn-compact" onClick={() => onSelectAll(name)}>本组全选</Button>
        <Button size="small" className="btn-plain btn-compact" onClick={() => onInvert(name)}>本组反选</Button>
        <Button size="small" className="btn-plain btn-compact" onClick={() => onClear(name)}>清除选择</Button>
      </Space>
    </div>
  );
}


