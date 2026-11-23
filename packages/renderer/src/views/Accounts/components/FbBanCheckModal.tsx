import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Button, InputNumber, Progress, Tag, Space, Typography, Input, Checkbox, Tooltip } from 'antd';
import type { FbBanCheckItem, FbBanCheckProgress, FbBanCheckRecord } from '@main/modules/FbBanEmailChecker';

const { Text } = Typography;

const CONCURRENCY_STORAGE_KEY = 'fbBanCheckConcurrency';
const BAN_TAG_STORAGE_KEY = 'fbBanCheckBanTag';
const VERIFY_TAG_STORAGE_KEY = 'fbBanCheckVerifyTag';
const ENABLE_FB_BAN_STORAGE_KEY = 'fbBanCheckEnableFbBan';
const ENABLE_GMAIL_LOGIN_STORAGE_KEY = 'fbBanCheckEnableGmailLogin';
const ENABLE_MUSE_QUOTA_STORAGE_KEY = 'fbBanCheckEnableMuseQuota';

interface FbBanCheckModalProps {
  open: boolean;
  onClose: () => void;
  selectedIds: number[];
  accounts: Array<{ id: number; email: string }>;
  IPC: any;
  msg: any;
  onAccountTagged?: (accountId: number) => void;
}

const STATUS_META: Record<FbBanCheckItem['status'], { label: string; color: string }> = {
  pending: { label: '等待中', color: 'default' },
  checking: { label: '检测中...', color: 'processing' },
  banned: { label: 'FB封号 (已打标)', color: 'error' },
  clean: { label: 'Gmail已登录，未发现封号邮件', color: 'success' },
  not_logged_in: { label: '需验证（已打标）', color: 'warning' },
  done: { label: '检测完成', color: 'success' },
  skipped_running: { label: '浏览器已打开(跳过)', color: 'orange' },
  error: { label: '失败', color: 'magenta' },
};

function readBoolStorage(key: string, defaultValue: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
  } catch {}
  return defaultValue;
}

function saveBoolStorage(key: string, val: boolean): void {
  try {
    localStorage.setItem(key, val ? '1' : '0');
  } catch {}
}

export default function FbBanCheckModal({
  open,
  onClose,
  selectedIds,
  accounts,
  IPC,
  msg,
  onAccountTagged,
}: FbBanCheckModalProps) {
  const [concurrency, setConcurrency] = useState<number>(() => {
    const saved = Number(localStorage.getItem(CONCURRENCY_STORAGE_KEY));
    return Number.isFinite(saved) && saved >= 1 && saved <= 10 ? Math.floor(saved) : 2;
  });
  const [tagName, setTagName] = useState(() => localStorage.getItem(BAN_TAG_STORAGE_KEY) || 'FB封号');
  const [verificationTagName, setVerificationTagName] = useState(() => localStorage.getItem(VERIFY_TAG_STORAGE_KEY) || '需验证');
  const [checkFbBan, setCheckFbBan] = useState<boolean>(() => readBoolStorage(ENABLE_FB_BAN_STORAGE_KEY, true));
  const [checkGmailLogin, setCheckGmailLogin] = useState<boolean>(() => readBoolStorage(ENABLE_GMAIL_LOGIN_STORAGE_KEY, true));
  const [checkMuseQuota, setCheckMuseQuota] = useState<boolean>(() => readBoolStorage(ENABLE_MUSE_QUOTA_STORAGE_KEY, false));
  const [progress, setProgress] = useState<FbBanCheckProgress | null>(null);
  const [history, setHistory] = useState<FbBanCheckRecord[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [starting, setStarting] = useState(false);
  const notifiedTaggedRef = useRef<Set<number>>(new Set());

  const selectedAccounts = useMemo(() => {
    const map = new Map(accounts.map((a) => [Number(a.id), a]));
    return selectedIds
      .map((id) => map.get(Number(id)))
      .filter((a): a is { id: number; email: string } => Boolean(a?.email));
  }, [accounts, selectedIds]);

  const hasAnyCheckSelected = checkFbBan || checkGmailLogin || checkMuseQuota;
  const allChecksSelected = checkFbBan && checkGmailLogin && checkMuseQuota;

  useEffect(() => {
    if (!open) return;
    let active = true;
    void IPC.send('getFbBanCheckProgress')
      .then((state: FbBanCheckProgress | null) => {
        if (active && state) {
          setProgress(state);
        }
      })
      .catch(() => {});
    void IPC.send('getFbBanCheckHistory')
      .then((records: FbBanCheckRecord[]) => {
        if (active) setHistory(records || []);
      })
      .catch(() => {});

    const removeListener = IPC.on('fbBanCheckProgress', (next: FbBanCheckProgress) => {
      if (!active) return;
      setProgress(next);
      if (!next.running) {
        void IPC.send('getFbBanCheckHistory')
          .then((records: FbBanCheckRecord[]) => {
            if (active) setHistory(records || []);
          })
          .catch(() => {});
      }
      for (const item of next.items || []) {
        const wasTagged =
          item.fbTagged ||
          item.verificationTagged ||
          (!item.checks && (item.status === 'banned' || item.status === 'not_logged_in'));
        if (wasTagged && !notifiedTaggedRef.current.has(item.id)) {
          notifiedTaggedRef.current.add(item.id);
          onAccountTagged?.(item.id);
        }
      }
    });

    return () => {
      active = false;
      removeListener?.();
    };
  }, [open, IPC, onAccountTagged]);

  const isRunning = Boolean(progress?.running);

  const handleConcurrencyChange = (val: number | null) => {
    const next = Math.max(1, Math.min(10, Math.floor(Number(val) || 1)));
    setConcurrency(next);
    try {
      localStorage.setItem(CONCURRENCY_STORAGE_KEY, String(next));
    } catch {}
  };

  const handleToggleAllChecks = (checked: boolean) => {
    setCheckFbBan(checked);
    setCheckGmailLogin(checked);
    setCheckMuseQuota(checked);
    saveBoolStorage(ENABLE_FB_BAN_STORAGE_KEY, checked);
    saveBoolStorage(ENABLE_GMAIL_LOGIN_STORAGE_KEY, checked);
    saveBoolStorage(ENABLE_MUSE_QUOTA_STORAGE_KEY, checked);
  };

  const handleStart = async () => {
    if (!selectedAccounts.length) {
      msg?.warning?.('请先勾选要检测的账号');
      return;
    }
    if (!hasAnyCheckSelected) {
      msg?.warning?.('请至少勾选一项要检测的项目');
      return;
    }
    notifiedTaggedRef.current.clear();
    setShowHistory(false);
    setStarting(true);
    try {
      const res = await IPC.send('startFbBanCheck', {
        accountIds: selectedAccounts.map((a) => a.id),
        concurrency,
        tagName: tagName.trim() || 'FB封号',
        verificationTagName: verificationTagName.trim() || '需验证',
        checkFbBan,
        checkGmailLogin,
        checkMuseQuota,
      });
      if (!res?.started) {
        msg?.warning?.(res?.reason || '无法启动检测');
      }
    } catch (e: any) {
      msg?.error?.(e?.message || '启动检测失败');
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    try {
      await IPC.send('stopFbBanCheck');
      msg?.info?.('已发送停止请求，等待当前窗口关闭');
    } catch {}
  };

  const displayItems: FbBanCheckItem[] = useMemo(() => {
    if (progress && (progress.running || progress.items.length > 0)) {
      return progress.items;
    }
    return selectedAccounts.map((a) => ({
      id: a.id,
      email: a.email,
      status: 'pending',
    }));
  }, [progress, selectedAccounts]);

  const percent = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0;

  const renderItemResultTags = (item: FbBanCheckItem) => {
    const meta = STATUS_META[item.status] || STATUS_META.pending;
    if (item.status === 'pending' || item.status === 'checking') {
      return (
        <Tag color={meta.color} style={{ marginRight: 0 }}>
          {meta.label}
        </Tag>
      );
    }

    if (!item.checks) {
      return (
        <Tag color={meta.color} style={{ marginRight: 0 }}>
          {meta.label}
        </Tag>
      );
    }

    const tags: React.ReactNode[] = [];
    if (item.status === 'skipped_running') {
      tags.push(
        <Tag key="skip" color="orange" style={{ marginRight: 0 }}>
          浏览器已打开(跳过Gmail)
        </Tag>,
      );
    } else {
      if (item.checks.fbBan) {
        if (item.fbBanResult === 'banned') {
          tags.push(
            <Tag key="fb" color="error" style={{ marginRight: 0 }}>
              FB封号{item.fbTagged ? '(已打标)' : ''}
            </Tag>,
          );
        } else if (item.fbBanResult === 'clean') {
          tags.push(
            <Tag key="fb" color="success" style={{ marginRight: 0 }}>
              FB正常
            </Tag>,
          );
        } else if (item.fbBanResult === 'error') {
          tags.push(
            <Tag key="fb" color="magenta" style={{ marginRight: 0 }}>
              FB检测失败
            </Tag>,
          );
        }
      }

      if (item.gmailLoginResult === 'not_logged_in') {
        tags.push(
          <Tag key="mail" color="warning" style={{ marginRight: 0 }}>
            需验证{item.verificationTagged ? '(已打标)' : ''}
          </Tag>,
        );
      } else if (item.checks.gmailLogin && item.gmailLoginResult === 'logged_in' && !item.checks.fbBan) {
        tags.push(
          <Tag key="mail" color="success" style={{ marginRight: 0 }}>
            邮箱已登录
          </Tag>,
        );
      } else if (item.checks.gmailLogin && item.gmailLoginResult === 'error' && !item.checks.fbBan) {
        tags.push(
          <Tag key="mail" color="magenta" style={{ marginRight: 0 }}>
            邮箱检测失败
          </Tag>,
        );
      }
    }

    if (item.checks.museQuota) {
      if (item.quotaText) {
        tags.push(
          <Tag key="quota" color="cyan" style={{ marginRight: 0 }}>
            📊 {item.quotaText}
          </Tag>,
        );
      } else if (item.quotaError) {
        tags.push(
          <Tag key="quota" color="orange" style={{ marginRight: 0 }}>
            额度：{item.quotaError}
          </Tag>,
        );
      }
    }

    if (tags.length === 0) {
      tags.push(
        <Tag key="fallback" color={meta.color} style={{ marginRight: 0 }}>
          {meta.label}
        </Tag>,
      );
    }

    return <>{tags}</>;
  };

  const filteredList = showHistory
    ? history.filter((item) => item.email.toLowerCase().includes(historySearch.trim().toLowerCase()))
    : displayItems;

  return (
    <Modal
      open={open}
      title="检测账号情况"
      onCancel={onClose}
      width={720}
      destroyOnClose={false}
      footer={
        <Space>
          {isRunning ? (
            <>
              <Button onClick={onClose}>后台运行</Button>
              <Button danger type="primary" onClick={handleStop}>
                停止检测
              </Button>
            </>
          ) : (
            <>
              <Button onClick={onClose}>关闭</Button>
              <Button
                type="primary"
                loading={starting}
                disabled={selectedAccounts.length === 0 || !hasAnyCheckSelected}
                onClick={handleStart}
              >
                开始检测 ({selectedAccounts.length} 个)
              </Button>
            </>
          )}
        </Space>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ padding: '10px 12px', background: '#f0f7ff', borderRadius: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text strong>检测项目</Text>
            <Checkbox
              disabled={isRunning}
              checked={allChecksSelected}
              indeterminate={hasAnyCheckSelected && !allChecksSelected}
              onChange={(e) => handleToggleAllChecks(e.target.checked)}
              style={{ fontSize: 12 }}
            >
              全选
            </Checkbox>
          </div>

          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <Checkbox
              disabled={isRunning}
              checked={checkFbBan}
              onChange={(e) => {
                setCheckFbBan(e.target.checked);
                saveBoolStorage(ENABLE_FB_BAN_STORAGE_KEY, e.target.checked);
              }}
            >
              1. FB 封号邮件检测，命中标签：
            </Checkbox>
            <Input
              size="small"
              style={{ width: 140 }}
              disabled={isRunning || !checkFbBan}
              value={tagName}
              placeholder="FB封号"
              onChange={(e) => {
                setTagName(e.target.value);
                try {
                  localStorage.setItem(BAN_TAG_STORAGE_KEY, e.target.value);
                } catch {}
              }}
            />
          </div>

          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <Checkbox
              disabled={isRunning}
              checked={checkGmailLogin}
              onChange={(e) => {
                setCheckGmailLogin(e.target.checked);
                saveBoolStorage(ENABLE_GMAIL_LOGIN_STORAGE_KEY, e.target.checked);
              }}
            >
              2. 邮箱未登录或需验证，标签：
            </Checkbox>
            <Input
              size="small"
              style={{ width: 140 }}
              disabled={isRunning || !checkGmailLogin}
              value={verificationTagName}
              placeholder="需验证"
              onChange={(e) => {
                setVerificationTagName(e.target.value);
                try {
                  localStorage.setItem(VERIFY_TAG_STORAGE_KEY, e.target.value);
                } catch {}
              }}
            />
          </div>

          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <Checkbox
              disabled={isRunning}
              checked={checkMuseQuota}
              onChange={(e) => {
                setCheckMuseQuota(e.target.checked);
                saveBoolStorage(ENABLE_MUSE_QUOTA_STORAGE_KEY, e.target.checked);
              }}
            >
              3. Muse 额度检测
            </Checkbox>
            <Text type="secondary" style={{ fontSize: 12 }}>
              （读取剩余/已用额度并同步更新账号列表「Muse 额度」列）
            </Text>
          </div>

          {!hasAnyCheckSelected ? (
            <Text type="danger" style={{ display: 'block', marginTop: 6, fontSize: 12 }}>
              请至少勾选一项检测项目后再开始检测。
            </Text>
          ) : (
            <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12 }}>
              可自由勾选需要检测的项目（同一次打开窗口依次完成）；标签留空时使用默认值，设置会自动记住。
            </Text>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
            padding: '10px 12px',
            background: '#f8fafc',
            borderRadius: 8,
            border: '1px solid #e2e8f0',
          }}
        >
          <Space size={8}>
            <Text type="secondary">同时打开数：</Text>
            <InputNumber
              min={1}
              max={10}
              size="small"
              value={concurrency}
              disabled={isRunning}
              onChange={handleConcurrencyChange}
              style={{ width: 68 }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              个（依次打开查看并关闭）
            </Text>
          </Space>
        </div>

        {progress && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginBottom: 4, fontSize: 12 }}>
              <span>
                进度：{progress.completed} / {progress.total}
                {progress.aborted && !progress.running ? '（已停止）' : ''}
              </span>
              <Space size={6} wrap>
                {progress.checks?.fbBan !== false && (
                  <Tag color="error" style={{ marginRight: 0 }}>
                    FB封号：{progress.bannedCount}
                  </Tag>
                )}
                {progress.checks?.gmailLogin !== false && (
                  <Tag color="warning" style={{ marginRight: 0 }}>
                    需验证：{progress.verificationCount ?? 0}
                  </Tag>
                )}
                {progress.checks?.museQuota && (
                  <Tag color="cyan" style={{ marginRight: 0 }}>
                    已查额度：{progress.quotaSuccessCount ?? 0}
                  </Tag>
                )}
                {progress.quotaRateLimited && (
                  <Tag color="orange" style={{ marginRight: 0 }}>
                    Muse限流已暂停查额度
                  </Tag>
                )}
              </Space>
            </div>
            <Progress percent={percent} size="small" status={isRunning ? 'active' : 'normal'} />
          </div>
        )}

        <Space wrap>
          <Button size="small" type={!showHistory ? 'primary' : 'default'} onClick={() => setShowHistory(false)}>
            本次检测
          </Button>
          <Button
            size="small"
            type={showHistory ? 'primary' : 'default'}
            onClick={() => {
              setShowHistory(true);
              void IPC.send('getFbBanCheckHistory')
                .then((records: FbBanCheckRecord[]) => setHistory(records || []))
                .catch(() => {});
            }}
          >
            历史记录
          </Button>
          {showHistory && (
            <Input
              size="small"
              allowClear
              placeholder="搜索邮箱"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              style={{ width: 190 }}
            />
          )}
        </Space>

        <div
          style={{
            maxHeight: 320,
            overflowY: 'auto',
            border: '1px solid #f0f0f0',
            borderRadius: 6,
          }}
        >
          {filteredList.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: '#94a3b8' }}>
              {showHistory ? '暂无匹配的历史记录' : '请先在账号列表中勾选要检测的账号'}
            </div>
          ) : (
            filteredList.map((item, index) => {
              const showInlineMsg =
                Boolean(item.message) &&
                item.status !== 'pending' &&
                (!item.checks || item.status === 'checking' || item.status === 'error');
              return (
                <div
                  key={showHistory ? `${item.id}-${(item as FbBanCheckRecord).checkedAt}-${index}` : item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '8px 12px',
                    borderBottom: '1px solid #f5f5f5',
                    fontSize: 13,
                  }}
                >
                  <Tooltip title={item.message || item.email}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                      {item.email}
                    </div>
                  </Tooltip>
                  <Space size={6} style={{ flexShrink: 0 }} wrap>
                    {showHistory && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {new Date((item as FbBanCheckRecord).checkedAt).toLocaleString()}
                      </Text>
                    )}
                    {showInlineMsg && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {item.message}
                      </Text>
                    )}
                    {renderItemResultTags(item)}
                  </Space>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}
