import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '#preload';
import { IPC } from '@renderer/IPC';
import type {
  AuthSheetRowItem,
  DesktopPetMood,
  DesktopPetState,
  SupervisorReportItem,
  TaskEmployeeFilterKey,
  TaskEmployeeStatItem,
} from '@mainTypes';
import { petImages } from '@renderer/assets/desktop-pet/images';
import './DesktopPet.css';

const STATUS_FILTER_META: Record<
  TaskEmployeeFilterKey,
  { label: string; color: string }
> = {
  problem: { label: '⚠️ 有问题', color: '#f87171' },
  making: { label: '🎬 制作中', color: '#38bdf8' },
  pending: { label: '⏳ 待制作', color: '#cbd5e1' },
  modified: { label: '🔧 已修改', color: '#fbbf24' },
  done: { label: '✅ 已完成', color: '#4ade80' },
  all: { label: '👥 全部涉及员工', color: '#e2e8f0' },
};

function playPetChime(kind: 'pending' | 'urgent' | 'success' | undefined) {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes =
      kind === 'success'
        ? [523.25, 659.25, 783.99, 1046.5]
        : kind === 'urgent'
          ? [880, 1174.66, 987.77]
          : [587.33, 880];

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === 'urgent' ? 'triangle' : 'sine';
      const t0 = now + idx * 0.11;
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.14, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.22);
    });
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 900);
  } catch {}
}

function formatShortTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default function DesktopPet() {
  const [state, setState] = useState<DesktopPetState | null>(null);
  const [scanning, setScanning] = useState(false);
  const [switchingFilter, setSwitchingFilter] = useState(false);
  const [empStatusFilter, setEmpStatusFilter] = useState<TaskEmployeeFilterKey | null>(null);
  const [triggeringKey, setTriggeringKey] = useState<string>('');
  const [markingKey, setMarkingKey] = useState<string>('');
  const [viewingReportKey, setViewingReportKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string>('');
  const feedbackTimerRef = useRef<number | null>(null);
  const lastSoundSeqRef = useRef<number | null>(null);

  const showFeedback = useCallback((msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback('');
      feedbackTimerRef.current = null;
    }, 6000);
  }, []);

  useEffect(() => {
    document.body.classList.add('desktop-pet-body');
    let active = true;
    IPC.sendWithoutErrorPopup('petGetState')
      .then((st) => {
        if (!active) return;
        lastSoundSeqRef.current = st.soundSeq || 0;
        setState(st);
      })
      .catch(() => {});

    const off = IPC.on('petStateChange', (nextState: DesktopPetState) => {
      if (!active) return;
      if (
        lastSoundSeqRef.current !== null &&
        nextState.soundSeq > lastSoundSeqRef.current &&
        nextState.settings?.soundEnabled
      ) {
        playPetChime(nextState.lastSoundKind);
      }
      lastSoundSeqRef.current = nextState.soundSeq;
      setState(nextState);
    });

    return () => {
      active = false;
      off?.();
      document.body.classList.remove('desktop-pet-body');
    };
  }, []);

  const startDrag = useCallback(
    (event: React.MouseEvent, onPlainClick?: () => void) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, select, option, input, a, .pet-no-drag')) return;

      let lastX = event.screenX;
      let lastY = event.screenY;
      let moved = false;

      const onMove = (e: MouseEvent) => {
        const dx = e.screenX - lastX;
        const dy = e.screenY - lastY;
        if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
        moved = true;
        lastX = e.screenX;
        lastY = e.screenY;
        void invoke('pet:drag-move', { dx, dy });
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove, true);
        window.removeEventListener('mouseup', onUp, true);
        if (!moved && onPlainClick) {
          onPlainClick();
        }
      };

      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mouseup', onUp, true);
    },
    [],
  );

  const toggleExpanded = useCallback(() => {
    const next = !(state?.expanded ?? false);
    void invoke('pet:set-expanded', next);
  }, [state?.expanded]);

  const handleScanNow = useCallback(async () => {
    if (scanning) return;
    setScanning(true);
    try {
      await IPC.sendWithoutErrorPopup('authSheetScanNow', {});
    } catch {} finally {
      setScanning(false);
    }
  }, [scanning]);

  const handleToggleAuthMonitor = useCallback(async () => {
    if (!state) return;
    await IPC.sendWithoutErrorPopup('authSheetUpdateConfig', {
      enabled: !state.authEnabled,
    }).catch(() => {});
  }, [state]);

  const handleTaskFilterChange = useCallback(
    async (patch: { tab?: string; batch?: string }) => {
      setSwitchingFilter(true);
      try {
        const nextAuth = await IPC.sendWithoutErrorPopup('authSheetSelectTaskFilter', patch);
        if (nextAuth?.task17) {
          setState((prev) => (prev ? { ...prev, task17: nextAuth.task17 } : prev));
        }
      } catch (err: unknown) {
        showFeedback(`⚠️ 切换筛选失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSwitchingFilter(false);
      }
    },
    [showFeedback],
  );

  const handleCopyEmployees = useCallback(
    async (list: TaskEmployeeStatItem[], sep: ' ' | '\n', label: string) => {
      const ids = list.map((x) => x.employeeId).filter(Boolean);
      if (ids.length === 0) {
        showFeedback(`ℹ️ 「${label}」暂无可复制的员工编号`);
        return;
      }
      const text = ids.join(sep);
      try {
        await IPC.sendWithoutErrorPopup('writeToClipboard', text);
      } catch {
        try {
          await navigator.clipboard?.writeText(text);
        } catch {}
      }
      showFeedback(`📋 已复制 ${ids.length} 位「${label}」员工编号`);
    },
    [showFeedback],
  );

  const handleCopySingleEmployee = useCallback(
    async (employeeId: string) => {
      try {
        await IPC.sendWithoutErrorPopup('writeToClipboard', employeeId);
      } catch {
        try {
          await navigator.clipboard?.writeText(employeeId);
        } catch {}
      }
      showFeedback(`📋 已复制员工编号：${employeeId}`);
    },
    [showFeedback],
  );

  const handleToggleEmpStatus = useCallback((key: TaskEmployeeFilterKey) => {
    setEmpStatusFilter((prev) => (prev === key ? null : key));
  }, []);

  const handleTriggerRow = useCallback(
    async (row: AuthSheetRowItem) => {
      setTriggeringKey(row.rowKey);
      showFeedback(`🚀 正在打开 ${row.employeeId} 浏览器执行授权…`);
      try {
        const res = await IPC.sendWithoutErrorPopup('authSheetTriggerRow', {
          rowKey: row.rowKey,
          force: true,
        });
        if (res?.state) {
          setState((prev) =>
            prev ? { ...prev, pendingAuthCount: res.state.pendingCount } : prev,
          );
        }
        showFeedback(res?.ok ? `✅ ${res.message}` : `⚠️ ${res?.message || '触发未成功'}`);
      } catch (err: unknown) {
        showFeedback(`❌ 触发异常：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setTriggeringKey('');
      }
    },
    [showFeedback],
  );

  const handleMarkRowManual = useCallback(
    async (row: AuthSheetRowItem) => {
      setMarkingKey(row.rowKey);
      try {
        const res = await IPC.sendWithoutErrorPopup('authSheetMarkRowManual', {
          rowKey: row.rowKey,
        });
        if (res?.state) {
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  pendingAuthCount: res.state.pendingCount,
                  pendingRows: res.state.rows
                    .filter((r) => r.sheetStatus === '待授权' && r.localState !== 'approved')
                    .slice(0, 8),
                }
              : prev,
          );
        }
        showFeedback(res?.ok ? `✓ 已归档 ${row.employeeId}（本地不再提醒）` : `⚠️ ${res?.message || '归档失败'}`);
      } catch (err: unknown) {
        showFeedback(`❌ 归档失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setMarkingKey('');
      }
    },
    [showFeedback],
  );

  const handleFocusWorker = useCallback(async (workerKey?: string) => {
    if (!workerKey) return;
    await IPC.sendWithoutErrorPopup('musePoolFocusWindow', workerKey).catch(() => {});
  }, []);

  const reports = state?.reports || [];
  const unreadReportCount = state?.unreadReportCount || 0;
  const viewingReportIndex = viewingReportKey
    ? reports.findIndex((r) => r.reportKey === viewingReportKey)
    : -1;
  const viewingReport: SupervisorReportItem | null =
    viewingReportIndex >= 0 ? reports[viewingReportIndex] : null;

  const handleOpenReport = useCallback(
    async (rep?: SupervisorReportItem | null) => {
      const target = rep || reports.find((r) => !r.read) || reports[0] || null;
      if (!target) {
        showFeedback('暂无总管汇报记录（可点 ↻ 立即同步 25表）');
        return;
      }
      setViewingReportKey(target.reportKey);
      if (!state?.expanded) {
        await invoke('pet:set-expanded', true).catch(() => {});
      }
      if (!target.read) {
        await IPC.sendWithoutErrorPopup('authSheetMarkReportsRead', {
          reportKey: target.reportKey,
        }).catch(() => {});
      }
    },
    [reports, state?.expanded, showFeedback],
  );

  const handleCopyReport = useCallback(
    async (rep: SupervisorReportItem) => {
      const text = [
        `【${rep.reportId}｜${rep.reportedAt}】${rep.title}`,
        rep.progressSummary ? `关键进度：${rep.progressSummary}` : '',
        rep.actionItems ? `待办/裁定：${rep.actionItems}` : '',
        '',
        rep.fullContent,
        rep.ownerReply ? `\n负责人回复与指示：${rep.ownerReply}` : '',
      ]
        .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
        .join('\n');
      try {
        await navigator.clipboard.writeText(text);
        showFeedback(`📋 已复制 ${rep.reportId} 完整汇报`);
      } catch {
        showFeedback('❌ 复制失败，请直接选中正文复制');
      }
    },
    [showFeedback],
  );

  const handleMarkAllReportsRead = useCallback(async () => {
    await IPC.sendWithoutErrorPopup('authSheetMarkReportsRead', {}).catch(() => {});
    showFeedback('✓ 已将所有总管汇报标为已读');
  }, [showFeedback]);

  const mood: DesktopPetMood = state?.mood || 'chill';
  const task17 = state?.task17;
  const donePct =
    task17 && task17.totalValid > 0
      ? Math.min(100, Math.round((task17.doneCount / task17.totalValid) * 100))
      : 0;
  const availableTabs = task17?.availableTabs || [];
  const summaryTabs = availableTabs.filter((t) => t.kind === 'summary');
  const taskTabs = availableTabs.filter((t) => t.kind === 'task');
  const resultTabs = availableTabs.filter((t) => t.kind === 'result');
  const availableBatches = task17?.availableBatches || [];
  const selectedTab = task17?.selectedTab || '17-短口播任务表';
  const selectedBatch = task17?.selectedBatch || '__ALL__';
  const tabTitleDisplay =
    selectedTab === '__ALL_TASKS__'
      ? '全部成片主任务'
      : selectedTab === '__ALL_TABS__'
        ? '全部任务+结果'
        : selectedTab;
  const problemEmpList = task17?.employeesByStatus?.problem || [];
  const allEmpList = task17?.employeesByStatus?.all || [];
  const activeEmpList =
    empStatusFilter && task17?.employeesByStatus
      ? task17.employeesByStatus[empStatusFilter] || []
      : [];
  const activeUnassigned =
    empStatusFilter && task17?.unassignedCountByStatus
      ? task17.unassignedCountByStatus[empStatusFilter] || 0
      : 0;

  return (
    <div className="pet-shell">
      {state?.expanded && (
        <div className="pet-drawer">
          <div className="pet-drawer-header" onMouseDown={(e) => startDrag(e)}>
            <div className="pet-drawer-title">
              <span>🐾 Hedra 桌面值班小宠</span>
            </div>
            <div className="pet-drawer-actions">
              <button
                className={`pet-pill-toggle pet-report-pill ${unreadReportCount > 0 ? 'has-unread' : ''}`}
                title="查看「25-总管汇报给负责人」完整汇报记录"
                onClick={() => {
                  if (viewingReport) {
                    setViewingReportKey(null);
                  } else {
                    void handleOpenReport(reports.find((r) => !r.read) || reports[0] || null);
                  }
                }}
              >
                {viewingReport
                  ? '← 返回总览'
                  : unreadReportCount > 0
                    ? `📋 汇报(${unreadReportCount})`
                    : `📋 汇报(${reports.length})`}
              </button>
              <button
                className={`pet-pill-toggle ${state.authEnabled ? 'active' : ''}`}
                title="一键开关「24-授权处理总表」自动按需开窗点允许"
                onClick={handleToggleAuthMonitor}
              >
                {state.authEnabled ? '● 24表自动授权中' : '○ 开启自动授权'}
              </button>
              <button
                className="pet-icon-btn"
                title={state.settings.soundEnabled ? '声音提醒：已开启' : '声音提醒：已静音'}
                onClick={() =>
                  void IPC.sendWithoutErrorPopup('petUpdateSettings', {
                    soundEnabled: !state.settings.soundEnabled,
                  })
                }
              >
                {state.settings.soundEnabled ? '🔔' : '🔕'}
              </button>
              <button
                className="pet-icon-btn"
                title="打开主界面 · 24表精准授权与总管汇报记录"
                onClick={() =>
                  void IPC.sendWithoutErrorPopup('petOpenMainConsole', { openAuthModal: true })
                }
              >
                ⚙️
              </button>
              <button
                className="pet-icon-btn"
                title="收起面板"
                onClick={() => void invoke('pet:set-expanded', false)}
              >
                ▾
              </button>
              <button
                className="pet-icon-btn danger"
                title="关闭桌面宠物"
                onClick={() => void IPC.sendWithoutErrorPopup('petClose')}
              >
                ✕
              </button>
            </div>
          </div>

          {feedback && (
            <div
              style={{
                fontSize: 10.5,
                padding: '4px 8px',
                borderRadius: 7,
                background: 'rgba(14, 165, 233, 0.2)',
                border: '1px solid rgba(56, 189, 248, 0.45)',
                color: '#e0f2fe',
              }}
            >
              {feedback}
            </div>
          )}

          <div className="pet-scroll-area">
            {viewingReport ? (
              <div className="pet-report-reader pet-no-drag" onMouseDown={(e) => e.stopPropagation()}>
                <div className="pet-report-reader-nav">
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <button
                      className="pet-mini-link-btn"
                      onClick={() => setViewingReportKey(null)}
                    >
                      ← 返回列表
                    </button>
                    <button
                      className="pet-mini-link-btn"
                      disabled={viewingReportIndex <= 0}
                      onClick={() => {
                        const newer = reports[viewingReportIndex - 1];
                        if (newer) void handleOpenReport(newer);
                      }}
                    >
                      ‹ 较新
                    </button>
                    <button
                      className="pet-mini-link-btn"
                      disabled={viewingReportIndex < 0 || viewingReportIndex >= reports.length - 1}
                      onClick={() => {
                        const older = reports[viewingReportIndex + 1];
                        if (older) void handleOpenReport(older);
                      }}
                    >
                      较早 ›
                    </button>
                  </div>
                  <button
                    className="pet-mini-link-btn"
                    onClick={() => void handleCopyReport(viewingReport)}
                  >
                    📋 复制全文
                  </button>
                </div>

                <div className="pet-report-reader-meta">
                  <div className="pet-report-reader-sub">
                    <span>
                      {viewingReport.reportId}（第 {viewingReportIndex + 1}/{reports.length} 份）
                    </span>
                    <span>{viewingReport.reportedAt || `第${viewingReport.rowIndex}行`}</span>
                  </div>
                  <div className="pet-report-reader-title">{viewingReport.title}</div>
                </div>

                {viewingReport.progressSummary && (
                  <div className="pet-report-reader-chip">
                    <strong style={{ color: '#7dd3fc' }}>关键进度：</strong>
                    {viewingReport.progressSummary}
                  </div>
                )}

                {viewingReport.actionItems && (
                  <div className="pet-report-reader-chip action">
                    <strong style={{ color: '#fcd34d' }}>待办与裁定：</strong>
                    {viewingReport.actionItems}
                  </div>
                )}

                <div className="pet-report-reader-body">{viewingReport.fullContent}</div>

                {viewingReport.ownerReply ? (
                  <div className="pet-report-reader-chip" style={{ borderColor: 'rgba(96, 165, 250, 0.45)' }}>
                    <strong style={{ color: '#93c5fd' }}>负责人回复（G列）：</strong>
                    {viewingReport.ownerReply}
                  </div>
                ) : (
                  <div style={{ fontSize: 10, color: '#94a3b8', lineHeight: 1.4 }}>
                    💡 如需向总管下达指令，可回对话找我或直接填写「25-总管汇报给负责人」第 {viewingReport.rowIndex} 行 G 列，下一轮巡检会自动读取执行。
                  </div>
                )}
              </div>
            ) : (
              <>
            {/* 多分页 + 批次号实时进度 */}
            <div className="pet-section">
              <div className="pet-section-head">
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  📊 {tabTitleDisplay}
                </span>
                <span style={{ color: '#94a3b8', fontWeight: 500, flexShrink: 0 }}>
                  {switchingFilter
                    ? '切换读取中…'
                    : task17
                      ? `总 ${task17.totalValid} 单 · ${donePct}%`
                      : '等待扫描…'}
                </span>
              </div>
              {task17 ? (
                <>
                  <div className="pet-filter-row pet-no-drag" onMouseDown={(e) => e.stopPropagation()}>
                    <select
                      className="pet-select"
                      title="切换任务或成品分页（支持汇总或单表）"
                      value={selectedTab}
                      disabled={switchingFilter}
                      onChange={(e) => void handleTaskFilterChange({ tab: e.target.value })}
                    >
                      {summaryTabs.length > 0 && (
                        <optgroup label="汇总视图">
                          {summaryTabs.map((t) => (
                            <option key={t.key} value={t.key}>
                              {t.label}
                              {typeof t.totalValid === 'number' ? ` (${t.totalValid})` : ''}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {taskTabs.length > 0 && (
                        <optgroup label="成片主任务表">
                          {taskTabs.map((t) => (
                            <option key={t.key} value={t.key}>
                              {t.label}
                              {typeof t.totalValid === 'number' ? ` (${t.totalValid})` : ''}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {resultTabs.length > 0 && (
                        <optgroup label="子片段结果表">
                          {resultTabs.map((t) => (
                            <option key={t.key} value={t.key}>
                              {t.label}
                              {typeof t.totalValid === 'number' ? ` (${t.totalValid})` : ''}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {availableTabs.length === 0 && (
                        <option value={selectedTab}>{selectedTab}</option>
                      )}
                    </select>

                    <select
                      className="pet-select"
                      title="按批次号筛选进度与对应员工"
                      value={selectedBatch}
                      disabled={switchingFilter}
                      onChange={(e) => void handleTaskFilterChange({ batch: e.target.value })}
                    >
                      <option value="__ALL__">
                        全部批次 ({availableBatches.reduce((s, b) => s + b.totalValid, 0) || task17.totalValid}单)
                      </option>
                      {availableBatches.map((b) => (
                        <option key={b.batchId} value={b.batchId}>
                          {b.batchId} ({b.totalValid}单{b.problemCount > 0 ? ` · ⚠️${b.problemCount}` : ''})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="pet-stats-grid">
                    <button
                      type="button"
                      className={`pet-stat-box clickable ${empStatusFilter === 'done' ? 'active' : ''}`}
                      title="点击查看并复制「已完成」涉及的员工编号"
                      onClick={() => handleToggleEmpStatus('done')}
                    >
                      <strong style={{ color: '#4ade80' }}>{task17.doneCount}</strong>
                      <span>已完成</span>
                    </button>
                    <button
                      type="button"
                      className={`pet-stat-box clickable ${empStatusFilter === 'making' ? 'active' : ''}`}
                      title="点击查看并复制「制作中」涉及的员工编号"
                      onClick={() => handleToggleEmpStatus('making')}
                    >
                      <strong style={{ color: '#38bdf8' }}>{task17.makingCount}</strong>
                      <span>制作中</span>
                    </button>
                    <button
                      type="button"
                      className={`pet-stat-box clickable ${empStatusFilter === 'problem' ? 'active-problem' : ''}`}
                      title="点击查看并一键复制「有问题」涉及的员工编号"
                      onClick={() => handleToggleEmpStatus('problem')}
                    >
                      <strong style={{ color: '#f87171' }}>{task17.problemCount}</strong>
                      <span>有问题</span>
                    </button>
                    <button
                      type="button"
                      className={`pet-stat-box clickable ${empStatusFilter === 'modified' ? 'active' : ''}`}
                      title="点击查看并复制「已修改」涉及的员工编号"
                      onClick={() => handleToggleEmpStatus('modified')}
                    >
                      <strong style={{ color: '#fbbf24' }}>{task17.modifiedCount}</strong>
                      <span>已修改</span>
                    </button>
                    <button
                      type="button"
                      className={`pet-stat-box clickable ${empStatusFilter === 'pending' ? 'active' : ''}`}
                      title="点击查看并复制「待制作」涉及的员工编号"
                      onClick={() => handleToggleEmpStatus('pending')}
                    >
                      <strong style={{ color: '#cbd5e1' }}>{task17.pendingMakeCount}</strong>
                      <span>待制作</span>
                    </button>
                  </div>

                  <div className="pet-progress-track">
                    <div className="pet-progress-fill" style={{ width: `${donePct}%` }} />
                  </div>

                  <div className="pet-emp-quickbar">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`pet-emp-pill ${empStatusFilter === 'all' ? 'active' : ''}`}
                        onClick={() => handleToggleEmpStatus('all')}
                      >
                        👥 全部员工 ({allEmpList.length}人)
                      </button>
                      {problemEmpList.length > 0 && (
                        <button
                          type="button"
                          className="pet-emp-pill danger"
                          title="直接空格分隔复制全部「有问题」员工编号"
                          onClick={() => {
                            setEmpStatusFilter('problem');
                            void handleCopyEmployees(problemEmpList, ' ', '有问题');
                          }}
                        >
                          📋 复制有问题({problemEmpList.length}人)
                        </button>
                      )}
                    </div>
                    <span style={{ fontSize: 9.5, color: '#94a3b8' }}>点击上方数字查对应员工</span>
                  </div>

                  {empStatusFilter && (
                    <div className="pet-emp-drawer">
                      <div className="pet-emp-drawer-head">
                        <span style={{ color: STATUS_FILTER_META[empStatusFilter].color, fontWeight: 700 }}>
                          {STATUS_FILTER_META[empStatusFilter].label} · {activeEmpList.length} 人
                          {activeUnassigned > 0 ? `（另${activeUnassigned}单未填人名）` : ''}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            className="pet-mini-link-btn"
                            disabled={activeEmpList.length === 0}
                            onClick={() =>
                              void handleCopyEmployees(
                                activeEmpList,
                                ' ',
                                STATUS_FILTER_META[empStatusFilter].label,
                              )
                            }
                          >
                            📋 空格复制
                          </button>
                          <button
                            type="button"
                            className="pet-mini-link-btn"
                            disabled={activeEmpList.length === 0}
                            onClick={() =>
                              void handleCopyEmployees(
                                activeEmpList,
                                '\n',
                                STATUS_FILTER_META[empStatusFilter].label,
                              )
                            }
                          >
                            📄 换行复制
                          </button>
                          <button
                            type="button"
                            className="pet-mini-link-btn"
                            onClick={() => setEmpStatusFilter(null)}
                          >
                            收起
                          </button>
                        </div>
                      </div>

                      {activeEmpList.length === 0 ? (
                        <div className="pet-empty-note" style={{ padding: '3px 0' }}>
                          当前筛选下暂无对应员工编号
                          {activeUnassigned > 0 ? `（有 ${activeUnassigned} 条暂未填写制作人）` : ''}
                        </div>
                      ) : (
                        <div className="pet-emp-chips">
                          {activeEmpList.map((emp) => (
                            <button
                              type="button"
                              key={emp.employeeId}
                              className="pet-emp-chip"
                              title={`点击复制 ${emp.employeeId}${
                                emp.sampleTaskIds.length > 0
                                  ? ` · 涉及单号：${emp.sampleTaskIds.join(', ')}`
                                  : ''
                              }`}
                              onClick={() => void handleCopySingleEmployee(emp.employeeId)}
                            >
                              {emp.employeeId}
                              {emp.count > 1 && <em>×{emp.count}</em>}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="pet-empty-note">点击下方「立即扫描」同步工作总表数据</div>
              )}
            </div>

            {/* 24表待授权队列 */}
            <div className="pet-section">
              <div className="pet-section-head">
                <span>
                  🛡️ 24-授权处理总表
                  {state.pendingAuthCount > 0 ? `（待处理 ${state.pendingAuthCount}）` : ''}
                </span>
                <button
                  className="pet-mini-link-btn"
                  disabled={scanning}
                  onClick={handleScanNow}
                >
                  {scanning ? '扫描中…' : '🔄 立即扫描'}
                </button>
              </div>
              {state.pendingRows.length === 0 ? (
                <div className="pet-empty-note">✨ 当前无「待授权」行</div>
              ) : (
                state.pendingRows.map((row) => (
                  <div className="pet-row-card" key={row.rowKey}>
                    <div className="pet-row-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span className="pet-emp-badge">{row.employeeId}</span>
                        <span style={{ fontSize: 10, color: '#94a3b8' }}>第{row.rowNumber}行</span>
                      </div>
                      <div className="pet-row-actions">
                        {row.matchedWorkerKey && (
                          <button
                            className="pet-mini-link-btn"
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={() => void handleFocusWorker(row.matchedWorkerKey)}
                          >
                            切窗
                          </button>
                        )}
                        <button
                          className="pet-manual-done-btn"
                          title="已在网页手动点过允许？点此本地立即归档，不再提醒"
                          onMouseDown={(e) => e.stopPropagation()}
                          disabled={markingKey === row.rowKey}
                          onClick={() => void handleMarkRowManual(row)}
                        >
                          {markingKey === row.rowKey ? '归档中…' : '✓ 已手动处理'}
                        </button>
                        <button
                          className="pet-action-btn"
                          onMouseDown={(e) => e.stopPropagation()}
                          disabled={
                            triggeringKey === row.rowKey ||
                            markingKey === row.rowKey ||
                            ['queued', 'opening', 'prompting', 'guarding', 'closing'].includes(
                              row.localState,
                            )
                          }
                          onClick={() => void handleTriggerRow(row)}
                        >
                          {['queued', 'opening', 'prompting', 'guarding', 'closing'].includes(
                            row.localState,
                          )
                            ? '执行中…'
                            : '⚡ 立即授权'}
                        </button>
                      </div>
                    </div>
                    <div className="pet-row-desc" title={row.issue}>
                      {row.issue || '（无具体问题描述）'}
                    </div>
                    {row.localDetail && (
                      <div style={{ fontSize: 10, color: '#7dd3fc', marginTop: 2 }}>
                        {row.localDetail}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {/* 总管汇报给负责人（25表） */}
            <div className="pet-section pet-no-drag" onMouseDown={(e) => e.stopPropagation()}>
              <div className="pet-section-head">
                <span>
                  📋 总管汇报给负责人 (
                  {unreadReportCount > 0 ? `${unreadReportCount} 未读` : `共 ${reports.length} 份`}
                  )
                </span>
                {unreadReportCount > 0 && (
                  <button
                    className="pet-mini-link-btn"
                    onClick={() => void handleMarkAllReportsRead()}
                  >
                    ✓ 全部已读
                  </button>
                )}
              </div>
              {reports.length === 0 ? (
                <div className="pet-empty-note">暂无汇报记录，可点底部 ↻ 刷新 25表</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {reports.slice(0, 6).map((rep) => (
                    <div
                      key={rep.reportKey}
                      className={`pet-report-item ${rep.read ? '' : 'unread'}`}
                      onClick={() => void handleOpenReport(rep)}
                    >
                      <div className="pet-report-item-top">
                        <span className="pet-report-id">
                          {!rep.read && <span className="pet-report-unread-dot" />}
                          {rep.reportId}
                        </span>
                        <span className="pet-report-time">{rep.reportedAt || `第${rep.rowIndex}行`}</span>
                      </div>
                      <div className="pet-report-title">{rep.title}</div>
                      {rep.progressSummary && (
                        <div className="pet-report-snapshot">{rep.progressSummary}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 提醒通知列表 */}
            <div className="pet-section">
              <div className="pet-section-head">
                <span>🔔 异常与授权提醒 ({state.alerts.filter((a) => !a.acknowledged).length} 未读)</span>
                {state.alerts.length > 0 && (
                  <button
                    className="pet-mini-link-btn"
                    onClick={() => void IPC.sendWithoutErrorPopup('petAckAlerts')}
                  >
                    ✓ 全部已读
                  </button>
                )}
              </div>
              {state.alerts.length === 0 ? (
                <div className="pet-empty-note">暂无提醒，小宠正安静值守中</div>
              ) : (
                state.alerts.slice(0, 10).map((al) => (
                  <div
                    key={al.id}
                    className={`pet-alert-item ${al.severity === 'urgent' ? 'urgent' : al.severity === 'success' ? 'success' : ''} ${al.acknowledged ? 'read' : ''}`}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: '#f8fafc' }}>
                        {al.title}{' '}
                        <span style={{ fontSize: 9.5, color: '#94a3b8', fontWeight: 400 }}>
                          {formatShortTime(al.at)}
                        </span>
                      </div>
                      <div style={{ fontSize: 10, color: '#cbd5e1', marginTop: 1 }}>{al.detail}</div>
                    </div>
                    {al.source === 'supervisor_report' && al.reportKey && (
                      <button
                        className="pet-mini-link-btn"
                        onClick={() =>
                          void handleOpenReport(
                            reports.find((r) => r.reportKey === al.reportKey) || reports[0] || null,
                          )
                        }
                      >
                        看汇报
                      </button>
                    )}
                    {al.workerKey && (
                      <button
                        className="pet-mini-link-btn"
                        onClick={() => void handleFocusWorker(al.workerKey)}
                      >
                        切窗
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 底部紧凑宠物 + 可按规则显示/独立关闭的左侧提醒小窗 */}
      <div
        className={`pet-compact-dock mood-${mood}`}
        title={
          state?.bubbleVisible
            ? '按住可拖动位置；单击小宠展开/收起控制面板'
            : '按住可拖动小宠；单击展开完整进度与待授权队列'
        }
        onMouseDown={(e) => startDrag(e, toggleExpanded)}
      >
        {state?.bubbleVisible && !state?.expanded && (
          <div className="pet-bubble">
            <div className="pet-bubble-top">
              <span className="pet-bubble-headline">{state?.headline || '🐾 小宠启动中…'}</span>
            </div>
            <div className="pet-bubble-subline">{state?.subline || '正在同步 24表 / 任务表…'}</div>
            <div className="pet-bubble-footer">
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <span
                  className={`pet-status-tag ${(state?.pendingAuthCount || 0) > 0 ? 'pending' : state?.authEnabled ? 'on' : ''}`}
                >
                  {(state?.pendingAuthCount || 0) > 0
                    ? `待授权 ${state?.pendingAuthCount}`
                    : state?.authEnabled
                      ? '24表自动护航'
                      : '只读监控'}
                </span>
                {(state?.unreadReportCount || 0) > 0 && (
                  <button
                    className="pet-bubble-report-btn pet-no-drag"
                    title="展开查看完整总管汇报"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleOpenReport(reports.find((r) => !r.read) || reports[0] || null);
                    }}
                  >
                    📖 看汇报({state?.unreadReportCount})
                  </button>
                )}
              </div>
              <div className="pet-quick-btns">
                <button
                  className="pet-tiny-btn"
                  title="立即扫描 24表 与任务进度"
                  disabled={scanning}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleScanNow();
                  }}
                >
                  ↻
                </button>
                <button
                  className="pet-tiny-btn"
                  title="展开详情面板"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpanded();
                  }}
                >
                  ▴
                </button>
                <button
                  className="pet-tiny-btn"
                  title="收起左侧提醒小窗（保留桌面小宠；新提醒来到会自动弹出）"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void IPC.sendWithoutErrorPopup('petDismissBubble');
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="pet-avatar-wrap">
          {(state?.badgeCount || 0) > 0 && (
            <span className="pet-badge">{state!.badgeCount > 99 ? '99+' : state!.badgeCount}</span>
          )}
          <img
            className="pet-image"
            src={
              petImages[
                (state?.pendingAuthCount || 0) > 0 ||
                state?.alerts.some((alert) => !alert.acknowledged)
                  ? state?.settings.alertColor || 'blue'
                  : state?.settings.idleColor || 'blue'
              ]
            }
            alt="星星桌面宠物"
            draggable={false}
          />
        </div>
      </div>
    </div>
  );
}
