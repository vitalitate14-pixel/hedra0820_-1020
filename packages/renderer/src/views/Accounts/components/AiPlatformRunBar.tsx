import React, { useMemo, useState } from 'react';
import { Checkbox, Input, Popover, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { Icon } from '@iconify/react';
import {
  AI_PLATFORMS,
  type AiPlatformItem,
  type RunIconSource,
  getEmailKind,
  loadPinnedPlatformIds,
  savePinnedPlatformIds,
} from '../config/aiPlatforms';

export function renderPlatformIcon(icon: RunIconSource, size = 16): React.ReactNode {
  if (icon.type === 'iconify') {
    return (
      <Icon
        icon={icon.name}
        width={size}
        height={size}
        style={icon.color ? { color: icon.color, flexShrink: 0 } : { flexShrink: 0 }}
      />
    );
  }
  return (
    <img
      src={icon.src}
      alt={icon.alt}
      style={{ width: size, height: size, objectFit: 'contain', flexShrink: 0, borderRadius: 3 }}
    />
  );
}

interface AiPlatformRunBarProps {
  runFlag: boolean;
  disabled?: boolean;
  selectedEmails: string[];
  onRun: (type: string) => void;
  /** 是否使用紧凑风格（用于底部批量栏），默认 true */
  compact?: boolean;
}

type PickerTab = 'google' | 'email' | 'compare';

export const AiPlatformRunBar: React.FC<AiPlatformRunBarProps> = ({
  runFlag,
  disabled = false,
  selectedEmails,
  onRun,
  compact = true,
}) => {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>('google');
  const [search, setSearch] = useState('');
  const [onlyPinned, setOnlyPinned] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedPlatformIds());

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const pinnedPlatforms = useMemo(
    () => AI_PLATFORMS.filter((p) => pinnedSet.has(p.id)),
    [pinnedSet],
  );

  const emailStats = useMemo(() => {
    let gmail = 0;
    let nonGmail = 0;
    for (const email of selectedEmails) {
      if (getEmailKind(email) === 'gmail') gmail++;
      else nonGmail++;
    }
    return { total: selectedEmails.length, gmail, nonGmail };
  }, [selectedEmails]);

  const nonGmailOnly = emailStats.total > 0 && emailStats.gmail === 0;
  const emailPlatformCount = useMemo(
    () => AI_PLATFORMS.filter((p) => Boolean(p.emailRunType)).length,
    [],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen && emailStats.total > 0) {
      if (emailStats.gmail > 0 && emailStats.nonGmail === 0) setTab('google');
      else if (emailStats.nonGmail > 0 && emailStats.gmail === 0) setTab('email');
      else setTab('compare');
    }
  };

  const togglePin = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      savePinnedPlatformIds(next);
      return next;
    });
  };

  const triggerRun = (runType?: string) => {
    if (!runType || !runFlag || disabled) return;
    setOpen(false);
    onRun(runType);
  };

  const filteredPlatforms = useMemo(() => {
    const q = search.trim().toLowerCase();
    return AI_PLATFORMS.filter((p) => {
      if (onlyPinned && !pinnedSet.has(p.id)) return false;
      if (tab === 'email' && !p.emailRunType) return false;
      if (tab === 'google' && !p.googleRunType) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.shortName.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.note.toLowerCase().includes(q)
      );
    });
  }, [search, onlyPinned, pinnedSet, tab]);

  const isDisabled = !runFlag || disabled;

  const popoverContent = (
    <div className="nv-ai-popover">
      {/* 顶部模式切换：强隔离 谷歌登录 vs 邮箱注册/登录 */}
      <div className="nv-ai-popover-head">
        <div className="nv-ai-tabs">
          <button
            type="button"
            className={`nv-ai-tab ${tab === 'google' ? 'nv-ai-tab--google-active' : ''}`}
            onClick={() => setTab('google')}
          >
            <span className="nv-ai-dot nv-ai-dot--g">G</span>
            <span>谷歌登录 ({AI_PLATFORMS.length})</span>
          </button>
          <button
            type="button"
            className={`nv-ai-tab ${tab === 'email' ? 'nv-ai-tab--email-active' : ''}`}
            onClick={() => setTab('email')}
          >
            <span className="nv-ai-dot nv-ai-dot--e">✉</span>
            <span>邮箱注册/登录 ({emailPlatformCount})</span>
          </button>
          <button
            type="button"
            className={`nv-ai-tab ${tab === 'compare' ? 'nv-ai-tab--compare-active' : ''}`}
            onClick={() => setTab('compare')}
          >
            <span>全部对照</span>
          </button>
        </div>

        {/* 智能提示条 */}
        {emailStats.total > 0 && (
          <div
            className={`nv-ai-smart-banner ${
              emailStats.gmail > 0 && emailStats.nonGmail === 0
                ? 'nv-ai-smart-banner--google'
                : emailStats.nonGmail > 0 && emailStats.gmail === 0
                  ? 'nv-ai-smart-banner--email'
                  : 'nv-ai-smart-banner--mixed'
            }`}
          >
            {emailStats.gmail > 0 && emailStats.nonGmail === 0 ? (
              <span>已选 {emailStats.gmail} 个 Gmail，已自动切至「谷歌登录」</span>
            ) : emailStats.nonGmail > 0 && emailStats.gmail === 0 ? (
              <span>已选 {emailStats.nonGmail} 个非 Gmail 邮箱，已自动切至「邮箱注册/登录」</span>
            ) : (
              <span>
                已混选 {emailStats.gmail} 个 Gmail + {emailStats.nonGmail} 个非 Gmail（点谷歌登录时将二次确认防误触）
              </span>
            )}
          </div>
        )}

        <div className="nv-ai-search-row">
          <Input
            size="small"
            allowClear
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索平台（grok / runway / heygen / kling / 即梦...）"
            prefix={<Icon icon="mdi:magnify" width={14} style={{ color: '#94a3b8' }} />}
          />
          <Checkbox checked={onlyPinned} onChange={(e) => setOnlyPinned(e.target.checked)}>
            <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>★ 仅看置顶</span>
          </Checkbox>
        </div>
      </div>

      {/* 主体：卡片网格 / 双列对照 */}
      <div className="nv-ai-popover-body">
        {filteredPlatforms.length === 0 ? (
          <div className="nv-ai-empty">没有匹配的平台</div>
        ) : tab === 'compare' ? (
          <div className="nv-ai-compare-list">
            {filteredPlatforms.map((p) => {
              const starred = pinnedSet.has(p.id);
              return (
                <div key={p.id} className="nv-ai-compare-row">
                  <div className="nv-ai-compare-left">
                    <button
                      type="button"
                      className={`nv-ai-star-btn ${starred ? 'nv-ai-star-btn--on' : ''}`}
                      title={starred ? '取消置顶' : '置顶到外面快捷栏'}
                      onClick={(e) => togglePin(e, p.id)}
                    >
                      {starred ? '★' : '☆'}
                    </button>
                    {renderPlatformIcon(p.icon, 16)}
                    <span className="nv-ai-compare-name">{p.name}</span>
                    <span className="nv-ai-compare-note">{p.note}</span>
                  </div>
                  <div className="nv-ai-compare-actions">
                    {p.googleRunType ? (
                      <button
                        type="button"
                        disabled={isDisabled}
                        className="nv-ai-mode-btn nv-ai-mode-btn--google"
                        onClick={() => triggerRun(p.googleRunType)}
                      >
                        G 谷歌登录
                      </button>
                    ) : (
                      <span className="nv-ai-mode-none">—</span>
                    )}
                    {p.emailRunType ? (
                      <button
                        type="button"
                        disabled={isDisabled}
                        className="nv-ai-mode-btn nv-ai-mode-btn--email"
                        onClick={() => triggerRun(p.emailRunType)}
                      >
                        ✉ 邮箱注册
                      </button>
                    ) : (
                      <span className="nv-ai-mode-none">仅谷歌</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="nv-ai-card-grid">
            {filteredPlatforms.map((p) => {
              const starred = pinnedSet.has(p.id);
              const runType = tab === 'google' ? p.googleRunType : p.emailRunType;
              return (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  className={`nv-ai-card ${isDisabled ? 'nv-ai-card--disabled' : ''}`}
                  onClick={() => triggerRun(runType)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      triggerRun(runType);
                    }
                  }}
                >
                  <div className="nv-ai-card-top">
                    <div className="nv-ai-card-title">
                      {renderPlatformIcon(p.icon, 18)}
                      <div className="nv-ai-card-text">
                        <div className="nv-ai-card-name">{p.name}</div>
                        <div className="nv-ai-card-note">{p.note}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`nv-ai-star-btn ${starred ? 'nv-ai-star-btn--on' : ''}`}
                      title={starred ? '取消置顶' : '置顶到外面快捷栏'}
                      onClick={(e) => togglePin(e, p.id)}
                    >
                      {starred ? '★' : '☆'}
                    </button>
                  </div>
                  <div className="nv-ai-card-foot">
                    <span
                      className={`nv-ai-mode-tag ${
                        tab === 'google' ? 'nv-ai-mode-tag--google' : 'nv-ai-mode-tag--email'
                      }`}
                    >
                      {tab === 'google' ? 'G 谷歌授权登录' : '✉ 邮箱注册/登录'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="nv-ai-popover-foot">
        <span>点卡片右上角 ★ 可自定义外面显示的常用平台</span>
        <span>共 {filteredPlatforms.length} 个</span>
      </div>
    </div>
  );

  return (
    <div className={`nv-ai-bar ${compact ? 'nv-ai-bar--compact' : ''}`}>
      {pinnedPlatforms.map((p: AiPlatformItem) => {
        if (p.googleRunType && p.emailRunType) {
          return (
            <div key={p.id} className="nv-ai-capsule">
              <span className="nv-ai-capsule-label">
                {renderPlatformIcon(p.icon, 14)}
                <span>{p.shortName}</span>
              </span>
              <Tooltip title={`${p.name} · 谷歌登录`}>
                <button
                  type="button"
                  disabled={isDisabled}
                  className={`nv-ai-capsule-btn nv-ai-capsule-btn--g ${nonGmailOnly ? 'nv-ai-dim' : ''}`}
                  onClick={() => triggerRun(p.googleRunType)}
                >
                  G
                </button>
              </Tooltip>
              <Tooltip title={`${p.name} · 普通邮箱注册/登录`}>
                <button
                  type="button"
                  disabled={isDisabled}
                  className="nv-ai-capsule-btn nv-ai-capsule-btn--e"
                  onClick={() => triggerRun(p.emailRunType)}
                >
                  ✉
                </button>
              </Tooltip>
            </div>
          );
        }

        const singleType = p.googleRunType || p.emailRunType;
        const isGoogleOnly = Boolean(p.googleRunType);
        return (
          <Tooltip
            key={p.id}
            title={`${p.name} · ${isGoogleOnly ? '谷歌登录' : '邮箱注册/登录'}`}
          >
            <button
              type="button"
              disabled={isDisabled}
              className={`nv-ai-single-btn ${
                isGoogleOnly ? 'nv-ai-single-btn--g' : 'nv-ai-single-btn--e'
              } ${isGoogleOnly && nonGmailOnly ? 'nv-ai-dim' : ''}`}
              onClick={() => triggerRun(singleType)}
            >
              {renderPlatformIcon(p.icon, 14)}
              <span>{p.shortName}</span>
              <span className="nv-ai-single-badge">{isGoogleOnly ? 'G' : '✉'}</span>
            </button>
          </Tooltip>
        );
      })}

      <Popover
        content={popoverContent}
        trigger="click"
        placement="topLeft"
        open={open}
        onOpenChange={handleOpenChange}
        overlayInnerStyle={{ padding: 0 }}
      >
        <button type="button" className="nv-ai-more-btn">
          <Icon icon="mdi:apps" width={14} />
          <span>全部 AI 平台 ({AI_PLATFORMS.length})</span>
          <Icon icon={open ? 'mdi:chevron-up' : 'mdi:chevron-down'} width={14} />
        </button>
      </Popover>
    </div>
  );
};

/**
 * 构建单行下拉运行菜单：按「谷歌登录 / 邮箱注册 / Muse / 邮箱与安全」分二级子菜单，
 * 并根据当前行邮箱后缀，把更匹配的登录方式排到第一项。
 */
export function buildGroupedRunMenuItems(params: {
  email?: string;
  runConfig: Record<string, { label?: string; shortLabel?: string; tooltip?: string; icon?: RunIconSource }>;
  runFlag: boolean;
  onRun: (type: string) => void;
}): MenuProps['items'] {
  const { email, runConfig, runFlag, onRun } = params;
  const isGmail = getEmailKind(email) === 'gmail';

  const googleItems: MenuProps['items'] = AI_PLATFORMS.filter((p) => p.googleRunType).map((p) => ({
    key: p.googleRunType!,
    disabled: !runFlag,
    label: (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        {renderPlatformIcon(p.icon, 14)}
        <span>{p.name}</span>
        <span style={{ fontSize: 11, color: '#2563eb', fontWeight: 600 }}>G</span>
      </span>
    ),
    onClick: () => onRun(p.googleRunType!),
  }));

  const emailItems: MenuProps['items'] = AI_PLATFORMS.filter((p) => p.emailRunType).map((p) => ({
    key: p.emailRunType!,
    disabled: !runFlag,
    label: (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        {renderPlatformIcon(p.icon, 14)}
        <span>{p.name}</span>
        <span style={{ fontSize: 11, color: '#ea580c', fontWeight: 600 }}>✉</span>
      </span>
    ),
    onClick: () => onRun(p.emailRunType!),
  }));

  const googleGroup = {
    key: 'grp_google_ai',
    label: (
      <span style={{ color: '#2563eb', fontWeight: 600 }}>
        G 谷歌授权登录 ({googleItems.length}){isGmail ? ' ★' : ''}
      </span>
    ),
    children: googleItems,
  };

  const emailGroup = {
    key: 'grp_email_ai',
    label: (
      <span style={{ color: '#ea580c', fontWeight: 600 }}>
        ✉ 邮箱注册/登录 ({emailItems.length}){!isGmail ? ' ★' : ''}
      </span>
    ),
    children: emailItems,
  };

  const museTypes = [
    'muse',
    'muse_invite',
    'muse_collect',
    'muse_connect',
    'muse_disconnect',
    'muse_privacy',
    'muse_reset',
  ];
  const museGroup = {
    key: 'grp_muse',
    label: <span style={{ fontWeight: 600 }}>Muse 全家桶</span>,
    children: museTypes
      .filter((t) => runConfig[t])
      .map((t) => ({
        key: t,
        disabled: !runFlag,
        label: runConfig[t]?.label || t,
        onClick: () => onRun(t),
      })),
  };

  const secTypes = ['gmail', 'firefox_gmail', 'outlook', 'google_2fa', 'google_pwd'];
  const secGroup = {
    key: 'grp_sec',
    label: <span style={{ fontWeight: 600 }}>邮箱与安全</span>,
    children: secTypes
      .filter((t) => runConfig[t])
      .map((t) => ({
        key: t,
        disabled: !runFlag,
        label: runConfig[t]?.label || t,
        onClick: () => onRun(t),
      })),
  };

  return isGmail
    ? [googleGroup, emailGroup, { type: 'divider' as const }, museGroup, secGroup]
    : [emailGroup, googleGroup, { type: 'divider' as const }, museGroup, secGroup];
}
