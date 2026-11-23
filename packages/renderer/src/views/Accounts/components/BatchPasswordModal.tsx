import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Space,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { Icon } from '@iconify/react';
import dayjs from 'dayjs';
import type { PasswordBackupBatch } from '@main/modules/PasswordBackupStore';

export interface BatchPasswordAccountItem {
  id: number;
  email: string;
  password: string;
}

interface Google2FABackupUiRecord {
  ts: string;
  accountId?: number;
  email: string;
  oldSecret: string;
  newSecret: string;
  status: 'staged' | 'committed' | 'failed';
  note?: string;
  dbMatchesNew?: boolean;
  dbMatchesOld?: boolean;
}

interface BatchPasswordModalProps {
  open: boolean;
  initialTab?: 'edit' | 'backups' | 'twofa';
  initialActionMode?: 'local' | 'google_auto';
  accounts: BatchPasswordAccountItem[];
  IPC: any;
  msg: any;
  onClose: () => void;
  onSaved?: () => void;
  onConfirmAutoChange?: (updates: Array<{ id: number; password: string }>) => Promise<void> | void;
}

export const BatchPasswordModal: React.FC<BatchPasswordModalProps> = ({
  open,
  initialTab = 'edit',
  initialActionMode = 'local',
  accounts,
  IPC,
  msg,
  onClose,
  onSaved,
  onConfirmAutoChange,
}) => {
  const [activeTab, setActiveTab] = useState<'edit' | 'backups' | 'twofa'>(initialTab);
  const [actionMode, setActionMode] = useState<'local' | 'google_auto'>(initialActionMode);
  const [mode, setMode] = useState<'unified' | 'individual'>('unified');
  const [unifiedPassword, setUnifiedPassword] = useState('');
  const [note, setNote] = useState('');
  const [individualMap, setIndividualMap] = useState<Record<number, string>>({});
  const [pasteText, setPasteText] = useState('');
  const [showPlaintext, setShowPlaintext] = useState(false);
  const [saving, setSaving] = useState(false);

  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupFilePath, setBackupFilePath] = useState('');
  const [batches, setBatches] = useState<PasswordBackupBatch[]>([]);
  const [expandedBatchIds, setExpandedBatchIds] = useState<Record<string, boolean>>({});
  const [showBackupPlain, setShowBackupPlain] = useState(false);
  const [restoringKey, setRestoringKey] = useState<string | null>(null);

  const [twofaFilePath, setTwofaFilePath] = useState('');
  const [twofaRecords, setTwofaRecords] = useState<Google2FABackupUiRecord[]>([]);
  const [showTwofaPlain, setShowTwofaPlain] = useState(false);

  const loadBackups = useCallback(async () => {
    setBackupsLoading(true);
    try {
      const [res, res2fa] = await Promise.all([
        IPC.send('listPasswordBackups'),
        IPC.send('listGoogle2FABackups').catch(() => ({ backupFilePath: '', records: [] })),
      ]);
      setBackupFilePath(res?.backupFilePath || '');
      const list: PasswordBackupBatch[] = Array.isArray(res?.batches) ? res.batches : [];
      setBatches(list);
      if (list.length > 0) {
        setExpandedBatchIds((prev) =>
          Object.keys(prev).length > 0 ? prev : { [list[0].batchId]: true },
        );
      }
      setTwofaFilePath(res2fa?.backupFilePath || '');
      setTwofaRecords(Array.isArray(res2fa?.records) ? res2fa.records : []);
    } catch (e: any) {
      msg?.error?.(`读取备份记录失败：${e?.message || String(e)}`);
    } finally {
      setBackupsLoading(false);
    }
  }, [IPC, msg]);

  useEffect(() => {
    if (!open) return;
    setActiveTab(accounts.length > 0 ? initialTab : 'backups');
    setActionMode(initialActionMode);
    setUnifiedPassword('');
    setNote('');
    setIndividualMap({});
    setPasteText('');
    setShowPlaintext(false);
    void loadBackups();
  }, [open, initialTab, initialActionMode, accounts.length, loadBackups]);

  const pendingUpdates = useMemo(() => {
    if (mode === 'unified') {
      const pwd = unifiedPassword.trim();
      if (!pwd) return [];
      return accounts.map((acc) => ({ id: acc.id, email: acc.email, oldPassword: acc.password || '', password: pwd }));
    }
    return accounts
      .map((acc) => ({
        id: acc.id,
        email: acc.email,
        oldPassword: acc.password || '',
        password: (individualMap[acc.id] || '').trim(),
      }))
      .filter((item) => item.password.length > 0);
  }, [mode, unifiedPassword, accounts, individualMap]);

  const handleApplyPaste = () => {
    const lines = pasteText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) {
      msg?.warning?.('请先粘贴内容');
      return;
    }
    const emailToId = new Map<string, number>(
      accounts.map((a) => [String(a.email || '').trim().toLowerCase(), a.id]),
    );
    const next: Record<number, string> = { ...individualMap };
    let matched = 0;

    const hasPairSeparator = lines.some((l) => /----|\t/.test(l) || /^[^\s@]+@[^\s@]+\.[^\s@]+[\s,:]+/.test(l));
    if (hasPairSeparator) {
      for (const line of lines) {
        let email = '';
        let pwd = '';
        if (line.includes('----')) {
          const parts = line.split('----');
          email = (parts[0] || '').trim().toLowerCase();
          pwd = (parts[1] || '').trim();
        } else if (line.includes('\t')) {
          const parts = line.split('\t');
          email = (parts[0] || '').trim().toLowerCase();
          pwd = (parts[1] || '').trim();
        } else {
          const m = line.match(/^([^\s@]+@[^\s@]+\.[^\s@]+)[\s,:]+(.+)$/);
          if (m) {
            email = m[1].trim().toLowerCase();
            pwd = m[2].trim();
          }
        }
        const id = emailToId.get(email);
        if (id != null && pwd) {
          next[id] = pwd;
          matched++;
        }
      }
    } else {
      lines.forEach((line, idx) => {
        if (idx < accounts.length) {
          next[accounts[idx].id] = line;
          matched++;
        }
      });
    }

    setIndividualMap(next);
    if (matched > 0) {
      msg?.success?.(`已解析并填入 ${matched} 个账号的新密码`);
    } else {
      msg?.warning?.('未匹配到任何已选账号，请检查格式（邮箱----新密码 / 邮箱 Tab 新密码 / 每行一个新密码）');
    }
  };

  const handleSave = async () => {
    if (!pendingUpdates.length) {
      msg?.warning?.(mode === 'unified' ? '请输入统一新密码' : '请至少为一个账号填写新密码');
      return;
    }
    if (actionMode === 'google_auto') {
      const tooShort = pendingUpdates.find((u) => u.password.length < 8);
      if (tooShort) {
        msg?.warning?.(`Google 要求密码至少 8 个字符（${tooShort.email} 当前填写不足 8 位）`);
        return;
      }
      const sameItems = pendingUpdates.filter((u) => u.oldPassword && u.oldPassword === u.password);
      const validUpdates = pendingUpdates.filter((u) => !u.oldPassword || u.oldPassword !== u.password);
      if (!validUpdates.length) {
        msg?.warning?.('所填新密码与当前老密码完全相同，无需修改');
        return;
      }
      if (sameItems.length > 0) {
        msg?.info?.(`已自动跳过 ${sameItems.length} 个新旧密码相同的账号`);
      }
      if (!onConfirmAutoChange) {
        msg?.error?.('未配置自动改密任务调度回调');
        return;
      }
      setSaving(true);
      try {
        await onConfirmAutoChange(validUpdates.map((u) => ({ id: u.id, password: u.password })));
        onClose();
      } catch (e: any) {
        msg?.error?.(`启动自动改密码任务失败：${e?.message || String(e)}`);
      } finally {
        setSaving(false);
      }
      return;
    }

    setSaving(true);
    try {
      const res = await IPC.send('batchUpdateAccountPasswords', {
        updates: pendingUpdates.map((u) => ({ id: u.id, password: u.password })),
        note: note.trim() || (mode === 'unified' ? '批量统一改密' : '批量逐个改密'),
      });
      msg?.success?.(`已更新 ${res?.updatedCount ?? pendingUpdates.length} 个账号密码，并自动备份全部老密码`);
      await loadBackups();
      onSaved?.();
      setActiveTab('backups');
      setUnifiedPassword('');
      setIndividualMap({});
      setPasteText('');
    } catch (e: any) {
      msg?.error?.(`批量修改密码失败：${e?.message || String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (batchId: string, accountIds?: number[]) => {
    const key = accountIds?.length === 1 ? `${batchId}:${accountIds[0]}` : batchId;
    setRestoringKey(key);
    try {
      const res = await IPC.send('restorePasswordBackup', { batchId, accountIds });
      msg?.success?.(`已恢复 ${res?.restoredCount ?? 0} 个账号的老密码（当前密码也已先自动备份）`);
      await loadBackups();
      onSaved?.();
    } catch (e: any) {
      msg?.error?.(`恢复老密码失败：${e?.message || String(e)}`);
    } finally {
      setRestoringKey(null);
    }
  };

  const handleRestore2FA = async (rec: Google2FABackupUiRecord) => {
    const key = `2fa:${rec.ts}:${rec.email}`;
    setRestoringKey(key);
    try {
      await IPC.send('restoreGoogle2FABackup', {
        accountId: rec.accountId,
        email: rec.email,
        secretToRestore: rec.oldSecret,
        note: `从 ${rec.ts ? dayjs(rec.ts).format('MM-DD HH:mm') : ''} 记录恢复旧 2FA`,
      });
      msg?.success?.(`已为 ${rec.email} 恢复旧 2FA 密钥`);
      await loadBackups();
      onSaved?.();
    } catch (e: any) {
      msg?.error?.(`恢复旧 2FA 失败：${e?.message || String(e)}`);
    } finally {
      setRestoringKey(null);
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      if (IPC?.send) {
        await IPC.send('writeToClipboard', text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      msg?.success?.(`已复制${label}`);
    } catch {
      try {
        await navigator.clipboard.writeText(text);
        msg?.success?.(`已复制${label}`);
      } catch {
        msg?.error?.('复制失败');
      }
    }
  };

  const maskPwd = (pwd: string, show: boolean) => {
    if (!pwd) return '（空）';
    if (show) return pwd;
    if (pwd.length <= 4) return '••••';
    return `${pwd.slice(0, 2)}••••${pwd.slice(-2)}`;
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={780}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon icon="mdi:key-change" width={18} style={{ color: '#2563eb' }} />
          <span>批量修改密码与老密码备份</span>
          {accounts.length > 0 && <Tag color="blue">已选 {accounts.length} 个账号</Tag>}
        </div>
      }
      footer={
        activeTab === 'edit' ? (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: '#64748b' }}>
              {actionMode === 'google_auto'
                ? '提交前自动先备份老密码；仅在 Google 确认生效后才更新数据库'
                : '将自动先备份老密码再写入数据库，随时可一键回滚'}
            </span>
            <Space>
              <Button onClick={onClose}>取消</Button>
              <Button
                type="primary"
                loading={saving}
                disabled={pendingUpdates.length === 0}
                onClick={handleSave}
              >
                {actionMode === 'google_auto'
                  ? `开始自动上 Google 改密码（${pendingUpdates.length} 个）`
                  : `备份老密码并保存（${pendingUpdates.length} 个）`}
              </Button>
            </Space>
          </div>
        ) : (
          <Space>
            {(activeTab === 'twofa' ? twofaFilePath : backupFilePath) && (
              <Button
                icon={<Icon icon="mdi:folder-open-outline" width={15} />}
                onClick={() => IPC.send('showFileInFinder', activeTab === 'twofa' ? twofaFilePath : backupFilePath)}
              >
                在访达中查看备份文件
              </Button>
            )}
            <Button onClick={() => void loadBackups()} loading={backupsLoading}>
              刷新记录
            </Button>
            <Button type="primary" onClick={onClose}>
              完成
            </Button>
          </Space>
        )
      }
      destroyOnClose
    >
      <Tabs
        activeKey={activeTab}
        onChange={(k) => setActiveTab(k as 'edit' | 'backups' | 'twofa')}
        items={[
          {
            key: 'edit',
            label: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Icon icon="mdi:pencil-lock-outline" width={15} />
                修改已选密码 ({accounts.length})
              </span>
            ),
            children: accounts.length === 0 ? (
              <Empty description="当前未勾选任何账号，请先在表格中勾选要修改密码的账号" />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <Radio.Group
                    value={actionMode}
                    onChange={(e) => setActionMode(e.target.value)}
                    optionType="button"
                    buttonStyle="solid"
                    options={[
                      { label: '仅改本地密码记录（我已手动改完）', value: 'local' },
                      { label: '🌐 自动登录 Google 改密码 + 更新本地', value: 'google_auto' },
                    ]}
                  />
                </div>

                <Alert
                  type={actionMode === 'google_auto' ? 'warning' : 'info'}
                  showIcon
                  message={
                    actionMode === 'google_auto'
                      ? '将按当前并发数自动打开浏览器登录 Google → 进入改密页完成二次验证 → 修改为你下方指定的新密码（至少 8 位）。提交前先落盘备份老密码，且仅在 Google 确认改密成功后才更新本地数据库并记入「老密码备份与回滚」。'
                      : '仅更新本软件保存的密码记录，不会自动改动 Google 网页端；保存前会自动永久备份每个账号的老密码，改错了可到「老密码备份与回滚」一键恢复。'
                  }
                />

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <Radio.Group
                    value={mode}
                    onChange={(e) => setMode(e.target.value)}
                    optionType="button"
                    buttonStyle="solid"
                    size="small"
                    options={[
                      { label: '统一改为同一个新密码', value: 'unified' },
                      { label: '逐个修改 / 粘贴导入', value: 'individual' },
                    ]}
                  />
                  <Button
                    size="small"
                    type="text"
                    icon={<Icon icon={showPlaintext ? 'mdi:eye-off-outline' : 'mdi:eye-outline'} width={15} />}
                    onClick={() => setShowPlaintext((v) => !v)}
                  >
                    {showPlaintext ? '隐藏密码明文' : '显示密码明文'}
                  </Button>
                </div>

                {mode === 'unified' ? (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <Input.Password
                      style={{ flex: 2, minWidth: 240 }}
                      placeholder="输入新的统一密码（将应用到全部已选账号）"
                      value={unifiedPassword}
                      onChange={(e) => setUnifiedPassword(e.target.value)}
                      visibilityToggle
                    />
                    <Input
                      style={{ flex: 1, minWidth: 160 }}
                      placeholder="备注（可选，如：1120手动换密）"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <Input.TextArea
                        rows={3}
                        style={{ flex: 1 }}
                        placeholder={
                          '可选快速粘贴：支持「邮箱----新密码」「邮箱 Tab 新密码」，或每行一个新密码（按下方顺序填入）'
                        }
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                      />
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: 140 }}>
                        <Button size="small" type="primary" ghost onClick={handleApplyPaste}>
                          解析填入下方
                        </Button>
                        <Input
                          size="small"
                          placeholder="备份备注(可选)"
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>
                )}

                <div
                  style={{
                    border: '1px solid #e2e8f0',
                    borderRadius: 6,
                    maxHeight: 300,
                    overflow: 'auto',
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1.4fr 1fr 1.2fr',
                      padding: '6px 10px',
                      background: '#f8fafc',
                      borderBottom: '1px solid #e2e8f0',
                      fontSize: 12,
                      fontWeight: 600,
                      color: '#475569',
                      position: 'sticky',
                      top: 0,
                      zIndex: 1,
                    }}
                  >
                    <span>邮箱 ({accounts.length})</span>
                    <span>当前老密码（自动备份）</span>
                    <span>修改为新密码</span>
                  </div>
                  {accounts.map((acc) => {
                    const nextPwd = mode === 'unified' ? unifiedPassword.trim() : individualMap[acc.id] || '';
                    return (
                      <div
                        key={acc.id}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '1.4fr 1fr 1.2fr',
                          alignItems: 'center',
                          gap: 8,
                          padding: '6px 10px',
                          borderBottom: '1px solid #f1f5f9',
                          fontSize: 12,
                        }}
                      >
                        <span
                          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          title={acc.email}
                        >
                          {acc.email}
                        </span>
                        <span
                          style={{
                            color: '#64748b',
                            fontFamily: 'monospace',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={showPlaintext ? acc.password : '点击上方“显示密码明文”查看'}
                        >
                          {maskPwd(acc.password || '', showPlaintext)}
                        </span>
                        {mode === 'unified' ? (
                          <span
                            style={{
                              color: nextPwd ? '#16a34a' : '#94a3b8',
                              fontFamily: 'monospace',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {nextPwd ? maskPwd(nextPwd, showPlaintext) : '等待输入新密码…'}
                          </span>
                        ) : (
                          <Input
                            size="small"
                            placeholder="留空则不改此号"
                            type={showPlaintext ? 'text' : 'password'}
                            value={individualMap[acc.id] || ''}
                            onChange={(e) =>
                              setIndividualMap((prev) => ({ ...prev, [acc.id]: e.target.value }))
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ),
          },
          {
            key: 'backups',
            label: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Icon icon="mdi:history" width={15} />
                老密码备份与回滚 ({batches.length})
              </span>
            ),
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    备份文件：<code>{backupFilePath || 'password-change-backups.json'}</code>
                  </Typography.Text>
                  <Button
                    size="small"
                    type="text"
                    icon={<Icon icon={showBackupPlain ? 'mdi:eye-off-outline' : 'mdi:eye-outline'} width={15} />}
                    onClick={() => setShowBackupPlain((v) => !v)}
                  >
                    {showBackupPlain ? '隐藏明文' : '显示明文'}
                  </Button>
                </div>

                {batches.length === 0 ? (
                  <Empty description="暂无老密码备份记录（首次使用批量改密码后会自动生成）" />
                ) : (
                  <div style={{ maxHeight: 400, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {batches.map((batch) => {
                      const expanded = !!expandedBatchIds[batch.batchId];
                      return (
                        <div
                          key={batch.batchId}
                          style={{
                            border: '1px solid #e2e8f0',
                            borderRadius: 6,
                            overflow: 'hidden',
                            background: '#fff',
                          }}
                        >
                          <div
                            onClick={() =>
                              setExpandedBatchIds((prev) => ({ ...prev, [batch.batchId]: !prev[batch.batchId] }))
                            }
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              padding: '8px 10px',
                              background: '#f8fafc',
                              cursor: 'pointer',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            <Space size={6} wrap>
                              <Icon icon={expanded ? 'mdi:chevron-down' : 'mdi:chevron-right'} width={16} />
                              <span style={{ fontWeight: 600, fontSize: 12 }}>
                                {dayjs(batch.ts).format('YYYY-MM-DD HH:mm:ss')}
                              </span>
                              <Tag color="blue" style={{ margin: 0 }}>{batch.items.length} 个账号</Tag>
                              {batch.note && <Tag style={{ margin: 0 }}>{batch.note}</Tag>}
                            </Space>
                            <Space size={6} onClick={(e) => e.stopPropagation()}>
                              <Tooltip title="复制本批次全部「邮箱 + 老密码」">
                                <Button
                                  size="small"
                                  icon={<Icon icon="mdi:content-copy" width={13} />}
                                  onClick={() =>
                                    void handleCopyText(
                                      batch.items.map((it) => `${it.email}\t${it.oldPassword}`).join('\n'),
                                      `${batch.items.length} 条老密码`,
                                    )
                                  }
                                >
                                  复制老密码
                                </Button>
                              </Tooltip>
                              <Popconfirm
                                title={`确定将这 ${batch.items.length} 个账号全部恢复为该批次的老密码？`}
                                description="恢复前同样会自动备份当前密码，不用担心丢失。"
                                okText="确认恢复"
                                cancelText="取消"
                                onConfirm={() => void handleRestore(batch.batchId)}
                              >
                                <Button
                                  size="small"
                                  danger
                                  loading={restoringKey === batch.batchId}
                                  icon={<Icon icon="mdi:backup-restore" width={14} />}
                                >
                                  恢复整批老密码
                                </Button>
                              </Popconfirm>
                            </Space>
                          </div>

                          {expanded && (
                            <div style={{ borderTop: '1px solid #e2e8f0' }}>
                              <div
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: '1.4fr 1fr 1fr 78px',
                                  padding: '5px 10px',
                                  background: '#fafafa',
                                  fontSize: 11,
                                  color: '#64748b',
                                  borderBottom: '1px solid #f1f5f9',
                                }}
                              >
                                <span>邮箱</span>
                                <span>老密码（点击复制）</span>
                                <span>改后的新密码</span>
                                <span>操作</span>
                              </div>
                              {batch.items.map((it) => (
                                <div
                                  key={`${batch.batchId}-${it.accountId}`}
                                  style={{
                                    display: 'grid',
                                    gridTemplateColumns: '1.4fr 1fr 1fr 78px',
                                    alignItems: 'center',
                                    gap: 6,
                                    padding: '5px 10px',
                                    borderBottom: '1px solid #f1f5f9',
                                    fontSize: 12,
                                  }}
                                >
                                  <span
                                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                    title={it.email}
                                  >
                                    {it.email}
                                  </span>
                                  <Tooltip title="点击复制老密码">
                                    <span
                                      onClick={() => void handleCopyText(it.oldPassword, '老密码')}
                                      style={{
                                        fontFamily: 'monospace',
                                        color: '#0f172a',
                                        cursor: 'pointer',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      {maskPwd(it.oldPassword, showBackupPlain)}
                                    </span>
                                  </Tooltip>
                                  <span
                                    style={{
                                      fontFamily: 'monospace',
                                      color: '#64748b',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {maskPwd(it.newPassword, showBackupPlain)}
                                  </span>
                                  <Popconfirm
                                    title={`恢复 ${it.email} 的老密码？`}
                                    okText="恢复"
                                    cancelText="取消"
                                    onConfirm={() => void handleRestore(batch.batchId, [it.accountId])}
                                  >
                                    <Button
                                      size="small"
                                      type="link"
                                      style={{ padding: 0, height: 'auto' }}
                                      loading={restoringKey === `${batch.batchId}:${it.accountId}`}
                                    >
                                      恢复老密
                                    </Button>
                                  </Popconfirm>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ),
          },
          {
            key: 'twofa',
            label: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Icon icon="mdi:shield-key-outline" width={15} />
                2FA 更换核对 ({twofaRecords.filter((r) => r.status === 'committed').length} 成功)
              </span>
            ),
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    备份文件：<code>{twofaFilePath || 'google-2fa-backup.jsonl'}</code>（自动实时核对数据库当前 2FA 是否已更新为新密钥）
                  </Typography.Text>
                  <Button
                    size="small"
                    type="text"
                    icon={<Icon icon={showTwofaPlain ? 'mdi:eye-off-outline' : 'mdi:eye-outline'} width={15} />}
                    onClick={() => setShowTwofaPlain((v) => !v)}
                  >
                    {showTwofaPlain ? '隐藏密钥明文' : '显示密钥明文'}
                  </Button>
                </div>

                {twofaRecords.length === 0 ? (
                  <Empty description="暂无 2FA 更换记录（执行「换2FA」后会自动记录新旧密钥与校验结果）" />
                ) : (
                  <div style={{ border: '1px solid #e2e8f0', borderRadius: 6, maxHeight: 400, overflow: 'auto' }}>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '112px 1.2fr 112px 1fr 1fr 66px',
                        padding: '6px 10px',
                        background: '#f8fafc',
                        borderBottom: '1px solid #e2e8f0',
                        fontSize: 12,
                        fontWeight: 600,
                        color: '#475569',
                        position: 'sticky',
                        top: 0,
                        zIndex: 1,
                      }}
                    >
                      <span>时间</span>
                      <span>邮箱</span>
                      <span>状态 / 核对</span>
                      <span>旧密钥（点击复制）</span>
                      <span>新密钥（点击复制）</span>
                      <span>操作</span>
                    </div>
                    {twofaRecords
                      .filter((r) => r.status !== 'staged')
                      .map((r, idx) => (
                        <div
                          key={`${r.ts}-${r.email}-${idx}`}
                          style={{
                            display: 'grid',
                            gridTemplateColumns: '112px 1.2fr 112px 1fr 1fr 66px',
                            alignItems: 'center',
                            gap: 6,
                            padding: '6px 10px',
                            borderBottom: '1px solid #f1f5f9',
                            fontSize: 12,
                          }}
                        >
                          <span style={{ color: '#64748b', fontSize: 11 }}>
                            {r.ts ? dayjs(r.ts).format('MM-DD HH:mm:ss') : '—'}
                          </span>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.email}>
                            {r.email}
                          </span>
                          <span>
                            {r.status === 'committed' ? (
                              <Tag color={r.dbMatchesNew ? 'green' : 'gold'} style={{ margin: 0 }}>
                                {r.dbMatchesNew ? '✅ 已入库生效' : '已提交(库已变)'}
                              </Tag>
                            ) : (
                              <Tooltip title={r.note || 'Google 未确认，数据库已保留旧密钥'}>
                                <Tag color="red" style={{ margin: 0 }}>
                                  ❌ 失败(保旧码)
                                </Tag>
                              </Tooltip>
                            )}
                          </span>
                          <Tooltip title="点击复制旧密钥">
                            <span
                              onClick={() => void handleCopyText(r.oldSecret, '旧 2FA 密钥')}
                              style={{ fontFamily: 'monospace', color: '#64748b', cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            >
                              {maskPwd(r.oldSecret, showTwofaPlain)}
                            </span>
                          </Tooltip>
                          <Tooltip title="点击复制新密钥">
                            <span
                              onClick={() => void handleCopyText(r.newSecret, '新 2FA 密钥')}
                              style={{ fontFamily: 'monospace', color: r.status === 'committed' ? '#15803d' : '#94a3b8', cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            >
                              {maskPwd(r.newSecret, showTwofaPlain)}
                            </span>
                          </Tooltip>
                          <span>
                            {r.oldSecret ? (
                              <Popconfirm
                                title={`将 ${r.email} 恢复为旧 2FA 密钥？`}
                                okText="恢复"
                                cancelText="取消"
                                onConfirm={() => void handleRestore2FA(r)}
                              >
                                <Button
                                  size="small"
                                  type="link"
                                  style={{ padding: 0, height: 'auto', fontSize: 12 }}
                                  loading={restoringKey === `2fa:${r.ts}:${r.email}`}
                                >
                                  恢复旧码
                                </Button>
                              </Popconfirm>
                            ) : '—'}
                          </span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />
    </Modal>
  );
};
