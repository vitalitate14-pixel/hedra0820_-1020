import React, { useMemo } from 'react';
import { Checkbox, Tag, Tooltip } from 'antd';
import type { FlowRow, PromptVersionEntry } from '../../../../main/src/flowPool/types';
import { getRowPromptVersions } from '../../../../main/src/flowPool/promptVersions';

const VERSION_BADGE_COLORS = ['#64748b', '#7c3aed', '#0891b2', '#d97706', '#059669'];

export function getVersionBadgeColor(version: number): string {
  return VERSION_BADGE_COLORS[(Math.max(1, version) - 1) % VERSION_BADGE_COLORS.length];
}

/** 获取某个版本号已关联生成的视频数量 */
function countVideosForVersion(row: FlowRow | undefined, version: number): number {
  if (!row?.videoPromptVersions) return 0;
  let n = 0;
  for (const rec of Object.values(row.videoPromptVersions)) {
    if (rec?.version === version) n++;
  }
  return n;
}

/**
 * 改词/编辑弹窗内的「描述词版本切换条 + 保留旧视频对比勾选框」
 * 同时支持审核界面（dark）与主表弹窗（light）。
 */
export const PromptVersionBar: React.FC<{
  row?: FlowRow;
  currentInputPrompt: string;
  onSelectVersion: (entry: PromptVersionEntry) => void;
  keepOldVideo: boolean;
  onChangeKeepOldVideo: (checked: boolean) => void;
  hasExistingVideo?: boolean;
  isSplitNew?: boolean;
  theme?: 'light' | 'dark';
}> = ({
  row,
  currentInputPrompt,
  onSelectVersion,
  keepOldVideo,
  onChangeKeepOldVideo,
  hasExistingVideo,
  isSplitNew,
  theme = 'light',
}) => {
  const { versions, activeVersion } = useMemo(() => getRowPromptVersions(row), [row]);
  const trimmedInput = String(currentInputPrompt || '').trim();
  const matchedExisting = useMemo(
    () => versions.find((v) => v.prompt === trimmedInput),
    [versions, trimmedInput],
  );
  const nextVersion = useMemo(
    () => versions.reduce((m, v) => Math.max(m, v.version), 0) + 1,
    [versions],
  );
  const willCreateNew = Boolean(!isSplitNew && trimmedInput && versions.length > 0 && !matchedExisting);

  const isDark = theme === 'dark';

  if (isSplitNew) return null;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '8px 10px',
        borderRadius: 8,
        background: isDark ? 'rgba(30, 41, 59, 0.7)' : '#f8fafc',
        border: isDark ? '1px solid #334155' : '1px solid #e2e8f0',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: isDark ? '#e2e8f0' : '#334155' }}>
            🧬 描述词版本：
          </span>
          {versions.map((v) => {
            const isSelectedInBox = matchedExisting?.version === v.version;
            const isActiveRowVer = activeVersion === v.version;
            const videoCount = countVideosForVersion(row, v.version);
            const color = getVersionBadgeColor(v.version);
            return (
              <Tooltip
                key={v.version}
                title={
                  <div style={{ maxWidth: 340, whiteSpace: 'pre-wrap', fontSize: 12 }}>
                    <div style={{ fontWeight: 700, marginBottom: 4 }}>
                      V{v.version}
                      {isActiveRowVer ? '（当前任务生效中）' : ''}
                      {v.note ? ` · ${v.note}` : ''}
                    </div>
                    {v.prompt}
                  </div>
                }
              >
                <button
                  type="button"
                  onClick={() => onSelectVersion(v)}
                  style={{
                    padding: '2px 8px',
                    fontSize: 11.5,
                    fontWeight: 700,
                    borderRadius: 5,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    background: isSelectedInBox ? color : isDark ? '#0f172a' : '#ffffff',
                    color: isSelectedInBox ? '#ffffff' : isDark ? '#cbd5e1' : '#334155',
                    border: `1px solid ${isSelectedInBox ? color : isDark ? '#475569' : '#cbd5e1'}`,
                  }}
                >
                  <span>V{v.version}</span>
                  {isActiveRowVer && (
                    <span style={{ fontSize: 10, opacity: isSelectedInBox ? 0.95 : 0.75 }}>·当前</span>
                  )}
                  {videoCount > 0 && (
                    <span style={{ fontSize: 10, opacity: 0.85 }}>({videoCount}片)</span>
                  )}
                </button>
              </Tooltip>
            );
          })}
          {willCreateNew && (
            <Tag color="purple" style={{ margin: 0, fontWeight: 700 }}>
              ✨ 保存将新增为 V{nextVersion}（保留 V{activeVersion}）
            </Tag>
          )}
        </div>
      </div>

      {hasExistingVideo && (
        <Checkbox
          checked={keepOldVideo}
          onChange={(e) => onChangeKeepOldVideo(e.target.checked)}
        >
          <span style={{ fontSize: 12, color: isDark ? '#cbd5e1' : '#334155', fontWeight: 600 }}>
            📦 保留旧版视频用于对比（不覆盖历史成片，新视频自动编号并排在审核列表里）
          </span>
        </Checkbox>
      )}
    </div>
  );
};

/**
 * 审核界面片段组内的「V1 / V2 / V3 描述词版本对照面板」
 */
export const PromptVersionComparePanel: React.FC<{
  row: FlowRow;
  busy?: boolean;
  onSwitchVersion: (version: number, mode: 'use' | 'regen') => void;
  onEditFromVersion: (entry: PromptVersionEntry) => void;
}> = ({ row, busy, onSwitchVersion, onEditFromVersion }) => {
  const { versions, activeVersion } = useMemo(() => getRowPromptVersions(row), [row]);
  if (versions.length < 2) return null;

  return (
    <div
      style={{
        margin: '4px 0 8px',
        padding: '8px 10px',
        borderRadius: 6,
        background: 'rgba(15, 23, 42, 0.85)',
        border: '1px solid rgba(139, 92, 246, 0.4)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div style={{ fontSize: 11.5, color: '#ddd6fe', fontWeight: 700 }}>
        🧬 描述词版本对照（共 {versions.length} 版 · 对应下方视频卡片左上角 V1/V2/V3 标签，口播文案不变）：
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {versions.map((v) => {
          const isCurrent = v.version === activeVersion;
          const videoCount = countVideosForVersion(row, v.version);
          const color = getVersionBadgeColor(v.version);
          return (
            <div
              key={v.version}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                padding: '6px 8px',
                borderRadius: 5,
                background: isCurrent ? 'rgba(124, 58, 237, 0.16)' : 'rgba(30, 41, 59, 0.65)',
                border: isCurrent ? '1px solid rgba(167, 139, 250, 0.65)' : '1px solid rgba(51, 65, 85, 0.7)',
              }}
            >
              <span
                style={{
                  flex: 'none',
                  padding: '1px 7px',
                  borderRadius: 4,
                  fontSize: 11,
                  fontWeight: 800,
                  background: color,
                  color: '#ffffff',
                }}
              >
                V{v.version}
              </span>
              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 11.5,
                  color: '#e2e8f0',
                  lineHeight: 1.45,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  userSelect: 'text',
                }}
              >
                {v.prompt}
                <div style={{ marginTop: 2, fontSize: 10.5, color: '#94a3b8' }}>
                  {isCurrent ? '✓ 当前生效词' : '历史版本'}
                  {videoCount > 0 ? ` · 已关联 ${videoCount} 个视频` : ''}
                  {v.note ? ` · ${v.note}` : ''}
                </div>
              </div>
              <div style={{ flex: 'none', display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
                {!isCurrent && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSwitchVersion(v.version, 'use')}
                    style={{
                      padding: '2px 7px',
                      fontSize: 10.5,
                      borderRadius: 4,
                      border: '1px solid rgba(148, 163, 184, 0.45)',
                      background: '#1e293b',
                      color: '#e2e8f0',
                      cursor: 'pointer',
                    }}
                  >
                    切回此版
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSwitchVersion(v.version, 'regen')}
                  style={{
                    padding: '2px 7px',
                    fontSize: 10.5,
                    borderRadius: 4,
                    border: '1px solid rgba(251, 146, 60, 0.55)',
                    background: 'rgba(234, 88, 12, 0.25)',
                    color: '#fed7aa',
                    cursor: 'pointer',
                  }}
                >
                  🚀 用 V{v.version} 重跑
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onEditFromVersion(v)}
                  style={{
                    padding: '2px 7px',
                    fontSize: 10.5,
                    borderRadius: 4,
                    border: '1px solid rgba(96, 165, 250, 0.45)',
                    background: 'rgba(59, 130, 246, 0.16)',
                    color: '#93c5fd',
                    cursor: 'pointer',
                  }}
                >
                  ✏️ 基于此版改词
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
