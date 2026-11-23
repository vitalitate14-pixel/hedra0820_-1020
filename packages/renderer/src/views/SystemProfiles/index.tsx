import { useEffect, useMemo, useState } from 'react';
import { IPC } from '@renderer/IPC';
import { Avatar, Badge, Card, Empty, List, Space, Typography, Tag, Button, Input, Modal, Checkbox, Segmented, Select } from 'antd';
import { getSelectedGroup, setSelectedGroup as setSelectedGroupStorage, getGroupUrlMap, getGroupList, setGroupList, GROUP_LIST_LOCAL_UPDATED_EVENT } from '@renderer/utils/storage';
import { buildUrlMapByGroup } from '@renderer/utils/openStrategy';

type SysProfile = {
  directory: string;
  name?: string;
  gaiaName?: string;
  userName?: string;
};

export default function SystemProfiles() {
  const [loading, setLoading] = useState<boolean>(false);
  const [profiles, setProfiles] = useState<SysProfile[]>([]);
  const [meta, setMeta] = useState<Record<string, { tags: string[]; note: string }>>({});
  const [editing, setEditing] = useState<{ directory: string; tags: string; note: string } | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [states, setStates] = useState<Record<string, boolean>>({});
  const [groupMode, setGroupMode] = useState<'flat' | 'byTag'>('flat');
  const [selectedGroup, setSelectedGroup] = useState<string>(() => getSelectedGroup() || '全部');

  useEffect(() => {
    let mounted = true;
    (async () => {
      setLoading(true);
      try {
        const list = await IPC.send('getSystemChromeProfiles');
        if (mounted) setProfiles(Array.isArray(list) ? list : []);
        const dirs = (Array.isArray(list) ? list : []).map((x) => x.directory);
        const m = await IPC.send('getSystemProfileMeta', dirs);
        if (mounted) setMeta(m || {});
        // 初次状态
        try {
          const st = await IPC.send('getSystemProfileOpenStates', dirs);
          if (mounted) setStates(st || {});
        } catch {}
      } catch {
        if (mounted) {
          setProfiles([]);
          setMeta({});
          setStates({});
        }
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  // 轮询状态（简易版）
  useEffect(() => {
    const dirs = profiles.map((p) => p.directory);
    if (!dirs.length) return;
    const timer = setInterval(async () => {
      try {
        const st = await IPC.send('getSystemProfileOpenStates', dirs);
        setStates(st || {});
      } catch {}
    }, 2000);
    return () => clearInterval(timer);
  }, [profiles]);

  const [groupsTick, setGroupsTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const remote = await IPC.send('getGroups');
        if (!cancelled && Array.isArray(remote) && remote.length > 0) {
          setGroupList(remote, { sync: false });
        }
      } catch {}
    })();
    const onLocalUpdate = () => setGroupsTick((v) => v + 1);
    window.addEventListener(GROUP_LIST_LOCAL_UPDATED_EVENT, onLocalUpdate);
    const remover = IPC.on('groupsChange', (newGroups: any) => {
      if (Array.isArray(newGroups)) {
        setGroupList(newGroups, { sync: false });
      }
    });
    return () => {
      cancelled = true;
      window.removeEventListener(GROUP_LIST_LOCAL_UPDATED_EVENT, onLocalUpdate);
      remover();
    };
  }, []);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const dir of Object.keys(meta)) {
      (meta[dir]?.tags || []).forEach((t) => set.add(t));
    }
    return Array.from(set).sort();
  }, [meta]);

  const grouped = useMemo(() => {
    // 使用与账号页一致的分组标签列表
    const groups = getGroupList();
    const by: Record<string, SysProfile[]> = {};
    for (const g of groups) by[g] = [];
    const rest: SysProfile[] = [];
    for (const p of profiles) {
      const tags = (meta[p.directory]?.tags || []).filter(Boolean);
      let inAny = false;
      for (const g of groups) if (tags.includes(g)) { (by[g] ||= []).push(p); inAny = true; }
      if (!inAny) rest.push(p);
    }
    return { by, rest, groups } as { by: Record<string, SysProfile[]>; rest: SysProfile[]; groups: string[] };
  }, [profiles, meta, groupsTick]);

  return (
    <Card
      title="系统 Chrome 用户"
      loading={loading}
      extra={
        <Space>
          <Segmented
            size="small"
            value={groupMode}
            onChange={(v) => setGroupMode(v as any)}
            options={[{ label: '列表', value: 'flat' }, { label: '按标签分组', value: 'byTag' }]}
          />
          {groupMode === 'byTag' && (
            <Select
              size="small"
              style={{ width: 180 }}
              value={selectedGroup}
              onChange={async (g) => {
                setSelectedGroup(g);
                setSelectedGroupStorage(g);
                // 默认链接打开（与账号页相同规则）
                const map = getGroupUrlMap();
                const url = String(map[g] || '').trim();
                if (url) {
                  try { await IPC.send('openLink', /^https?:\/\//i.test(url) ? url : `https://${url}`); } catch {}
                }
              }}
              options={[{ label: '全部', value: '全部' }, ...grouped.groups.map(g => ({ label: g, value: g })), { label: '未分组', value: '未分组' }]}
            />
          )}
          <Button
            size="small"
            type="primary"
            className="btn-compact"
            onClick={async () => {
              const dirs = Object.keys(selected).filter((k) => selected[k]);
              if (!dirs.length) return;
              // 若选择了分组，尝试按分组默认链接批量打开
              let urlMap: Record<string, string> | undefined = undefined;
              if (selectedGroup && selectedGroup !== '全部' && selectedGroup !== '未分组') {
                const map = getGroupUrlMap();
                const url = String(map[selectedGroup] || '').trim();
                if (url) {
                  urlMap = {};
                  const final = /^https?:\/\//i.test(url) ? url : `https://${url}`;
                  for (const d of dirs) urlMap[d] = final;
                }
              }
              try { await IPC.send('openSystemProfiles', dirs, urlMap); } catch {}
            }}
          >批量打开</Button>
          {/* 移除批量关闭（按需求） */}
        </Space>
      }
    >
      {profiles.length === 0 ? (
        <Empty description="未检测到本机 Chrome 用户配置" />
      ) : (
        <>
          {groupMode === 'flat' && (
              <List<SysProfile>
              dataSource={profiles}
              renderItem={(item: SysProfile) => (
                <List.Item style={{ height: 'var(--row-height-regular)', background: 'white' }}>
                  <Space direction="vertical" size={2} style={{ width: '100%' }}>
                    <Space wrap>
                      <Checkbox
                        checked={!!selected[item.directory]}
                        onChange={(e) => setSelected((p) => ({ ...p, [item.directory]: e.target.checked }))}
                      />
                      <Badge status={states[item.directory] ? 'success' : 'default'} />
                       <Avatar size={24} src={(item as any).avatarUrl} style={{ backgroundColor: '#999' }}>
                         {(item.name || item.directory || '?').slice(0, 1)}
                       </Avatar>
                      <Typography.Text strong>{item.name || item.directory}</Typography.Text>
                      <Tag>{item.directory}</Tag>
                      <Button
                        size="small"
                        className="btn-plain btn-compact"
                        onClick={async () => {
                          try {
                            await IPC.send('openSystemProfiles', [item.directory]);
                          } catch {}
                        }}
                      >打开</Button>
                      {/* 移除单个关闭按钮（按需求） */}
                      <Button
                        size="small"
                        type="link"
                        className="btn-plain btn-compact"
                        onClick={() => {
                          const m = meta[item.directory] || { tags: [], note: '' };
                          setEditing({ directory: item.directory, tags: (m.tags || []).join(','), note: m.note || '' });
                        }}
                      >标签/备注</Button>
                    </Space>
                    <Typography.Text type="secondary">
                      {item.gaiaName ? `Google: ${item.gaiaName}` : ''}
                      {item.userName ? (item.gaiaName ? ' ｜ ' : '') + `用户: ${item.userName}` : ''}
                    </Typography.Text>
                  </Space>
                </List.Item>
              )}
            />
          )}
          {groupMode === 'byTag' && (
              <Space direction="vertical" style={{ width: '100%' }}>
              {allTags.map((tag) => (
                <Card key={tag} size="small" title={`${tag}（${(grouped.by[tag] || []).length}）`}>
                  <List<SysProfile>
                    dataSource={(grouped.by[tag] || []) as SysProfile[]}
                    renderItem={(item: SysProfile) => (
                    <List.Item style={{ height: 'var(--row-height-regular)', background: 'white' }}>
                        <Space wrap>
                          <Checkbox
                            checked={!!selected[item.directory]}
                            onChange={(e) => setSelected((p) => ({ ...p, [item.directory]: e.target.checked }))}
                          />
                          <Badge status={states[item.directory] ? 'success' : 'default'} />
                           <Avatar size={24} src={(item as any).avatarUrl} style={{ backgroundColor: '#999' }}>
                             {(item.name || item.directory || '?').slice(0, 1)}
                           </Avatar>
                          <Typography.Text strong>{item.name || item.directory}</Typography.Text>
                          <Tag>{item.directory}</Tag>
                        </Space>
                      </List.Item>
                    )}
                  />
                </Card>
              ))}
              <Card key="__UN__" size="small" title={`未分组（${(grouped.rest || []).length}）`}>
                <List<SysProfile>
                  dataSource={(grouped.rest || []) as SysProfile[]}
                  renderItem={(item: SysProfile) => (
                    <List.Item>
                      <Space wrap>
                        <Checkbox
                          checked={!!selected[item.directory]}
                          onChange={(e) => setSelected((p) => ({ ...p, [item.directory]: e.target.checked }))}
                        />
                        <Badge status={states[item.directory] ? 'success' : 'default'} />
                         <Avatar size={24} src={(item as any).avatarUrl} style={{ backgroundColor: '#999' }}>
                           {(item.name || item.directory || '?').slice(0, 1)}
                         </Avatar>
                        <Typography.Text strong>{item.name || item.directory}</Typography.Text>
                        <Tag>{item.directory}</Tag>
                      </Space>
                    </List.Item>
                  )}
                />
              </Card>
            </Space>
          )}
        </>
      )}
      <Modal
        open={!!editing}
        title={editing ? `编辑：${editing.directory}` : ''}
        onCancel={() => setEditing(null)}
        onOk={async () => {
          if (!editing) return;
          const tags = editing.tags.split(',').map((s) => s.trim()).filter(Boolean);
          try {
            await IPC.send('setSystemProfileMeta', { directory: editing.directory, tags, note: editing.note });
            const m = await IPC.send('getSystemProfileMeta', [editing.directory]);
            setMeta((prev) => ({ ...prev, ...(m || {}) }));
          } catch (error) {
            console.error('保存系统配置元数据失败:', error);
          }
          setEditing(null);
        }}
      >
        <Space direction="vertical" style={{ width: '100%' }}>
          <div>
            <Typography.Text>标签（逗号分隔）</Typography.Text>
            <Input
              value={editing?.tags || ''}
              onChange={(e) => setEditing((p) => (p ? { ...p, tags: e.target.value } : p))}
            />
          </div>
          <div>
            <Typography.Text>备注</Typography.Text>
            <Input.TextArea
              value={editing?.note || ''}
              onChange={(e) => setEditing((p) => (p ? { ...p, note: e.target.value } : p))}
              rows={4}
            />
          </div>
        </Space>
      </Modal>
    </Card>
  );
}


