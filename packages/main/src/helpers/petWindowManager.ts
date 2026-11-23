import { app, BrowserWindow, ipcMain, Notification, screen } from 'electron';
import path from 'node:path';
import { lowDb } from '../lowdb';
import { IPC } from '../IPC';
import { authSheetMonitor, type AuthSheetChangeEvent } from '../musePool/authSheetMonitor';
import { musePoolManager } from '../musePool/manager';
import type {
  DesktopPetBubbleMode,
  DesktopPetColor,
  DesktopPetMood,
  DesktopPetSettings,
  DesktopPetState,
  PetAlertItem,
  PetAlertSeverity,
  PetAlertSource,
} from '../musePool/authSheetTypes';

const AVATAR_ONLY_SIZE = { width: 92, height: 92 };
const BUBBLE_COMPACT_SIZE = { width: 252, height: 116 };
const EXPANDED_SIZE = { width: 392, height: 548 };

let petWindow: BrowserWindow | null = null;
let expanded = false;
let bubbleDismissed = false;
let isResizingWindow = false;
let isQuitting = false;
let initialized = false;
let saveTimer: NodeJS.Timeout | null = null;
let musePollTimer: NodeJS.Timeout | null = null;
let celebrateUntil = 0;
let soundSeq = 0;
let lastSoundKind: 'pending' | 'urgent' | 'success' | undefined;
let alerts: PetAlertItem[] = [];

const museApprovalFirstSeenAt = new Map<string, number>();
const museApprovalLastAlertAt = new Map<string, number>();
const nativeNotifyCooldownAt = new Map<string, number>();

const petColors: DesktopPetColor[] = ['blue', 'purple', 'pink', 'mint', 'gold', 'navy'];
function validPetColor(value: unknown): value is DesktopPetColor {
  return typeof value === 'string' && petColors.includes(value as DesktopPetColor);
}

const bubbleModes: DesktopPetBubbleMode[] = ['on_alert', 'always', 'never'];
function validBubbleMode(value: unknown): value is DesktopPetBubbleMode {
  return typeof value === 'string' && bubbleModes.includes(value as DesktopPetBubbleMode);
}

function readPetSettings(): DesktopPetSettings {
  const raw = (lowDb.get('desktopPet').value() as any) || {};
  return {
    autoOpenOnLaunch: Boolean(raw.autoOpenOnLaunch),
    soundEnabled: typeof raw.soundEnabled === 'boolean' ? raw.soundEnabled : true,
    nativeNotificationEnabled:
      typeof raw.nativeNotificationEnabled === 'boolean' ? raw.nativeNotificationEnabled : true,
    bubbleMode: validBubbleMode(raw.bubbleMode) ? raw.bubbleMode : 'on_alert',
    idleColor: validPetColor(raw.idleColor) ? raw.idleColor : 'blue',
    alertColor: validPetColor(raw.alertColor) ? raw.alertColor : 'blue',
    x: typeof raw.x === 'number' && Number.isFinite(raw.x) ? raw.x : undefined,
    y: typeof raw.y === 'number' && Number.isFinite(raw.y) ? raw.y : undefined,
    anchorRight:
      typeof raw.anchorRight === 'number' && Number.isFinite(raw.anchorRight)
        ? raw.anchorRight
        : undefined,
    anchorBottom:
      typeof raw.anchorBottom === 'number' && Number.isFinite(raw.anchorBottom)
        ? raw.anchorBottom
        : undefined,
  };
}

function writePetSettings(patch: Partial<DesktopPetSettings>): DesktopPetSettings {
  const prev = readPetSettings();
  const next: DesktopPetSettings = {
    ...prev,
    ...(patch || {}),
    bubbleMode: validBubbleMode(patch?.bubbleMode) ? patch.bubbleMode : prev.bubbleMode,
    idleColor: validPetColor(patch?.idleColor) ? patch.idleColor : prev.idleColor,
    alertColor: validPetColor(patch?.alertColor) ? patch.alertColor : prev.alertColor,
  };
  try {
    lowDb.set('desktopPet', next).write();
  } catch (err) {
    console.error('[DesktopPet] save settings failed:', err);
  }
  return next;
}

function getTargetSize(isExpanded: boolean, bubbleVisible: boolean) {
  if (isExpanded) return EXPANDED_SIZE;
  return bubbleVisible ? BUBBLE_COMPACT_SIZE : AVATAR_ONLY_SIZE;
}

function clampPositionToDisplay(
  x: number,
  y: number,
  width: number,
  height: number,
): { x: number; y: number } {
  const area = screen.getDisplayNearestPoint({ x, y }).workArea;
  const clampedX = Math.max(area.x + 8, Math.min(x, area.x + area.width - width - 8));
  const clampedY = Math.max(area.y + 8, Math.min(y, area.y + area.height - height - 8));
  return { x: Math.round(clampedX), y: Math.round(clampedY) };
}

function getDefaultBottomRight(width: number, height: number): { x: number; y: number } {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(area.x + area.width - width - 20),
    y: Math.round(area.y + area.height - height - 24),
  };
}

function saveCurrentPetAnchor(): void {
  if (!petWindow || petWindow.isDestroyed()) return;
  const bounds = petWindow.getBounds();
  // 保存右下角锚点，确保小窗显隐或面板展开/收起时小宠停靠位置稳固不漂移
  const anchorRight = Math.round(bounds.x + bounds.width);
  const anchorBottom = Math.round(bounds.y + bounds.height);
  writePetSettings({
    anchorRight,
    anchorBottom,
    x: Math.round(anchorRight - AVATAR_ONLY_SIZE.width),
    y: Math.round(anchorBottom - AVATAR_ONLY_SIZE.height),
  });
}

function loadPetRenderer(win: BrowserWindow): void {
  const devURL = process.env.VITE_DEV_SERVER_URL || import.meta.env.VITE_DEV_SERVER_URL;
  if (!app.isPackaged && devURL) {
    const url = new URL(devURL);
    url.searchParams.set('pet', '1');
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(app.getAppPath(), 'packages/renderer/dist/index.html'), {
      query: { pet: '1' },
    });
  }
}

function maybeShowNativeNotification(
  dedupeKey: string,
  title: string,
  body: string,
): void {
  const settings = readPetSettings();
  if (!settings.nativeNotificationEnabled) return;
  const now = Date.now();
  if (now - (nativeNotifyCooldownAt.get(dedupeKey) || 0) < 45_000) return;
  nativeNotifyCooldownAt.set(dedupeKey, now);
  try {
    if (Notification.isSupported()) {
      new Notification({
        title,
        body: body.slice(0, 180),
        silent: !settings.soundEnabled,
      }).show();
    }
  } catch {}
}

function addPetAlert(params: {
  source: PetAlertSource;
  severity: PetAlertSeverity;
  title: string;
  detail: string;
  employeeId?: string;
  workerKey?: string;
  email?: string;
  rowKey?: string;
  reportKey?: string;
  soundKind?: 'pending' | 'urgent' | 'success';
  nativeNotify?: boolean;
}): void {
  const now = Date.now();
  // 短时间内同源同目标仅更新不刷屏
  const existingIdx = alerts.findIndex(
    (a) =>
      a.source === params.source &&
      ((params.rowKey && a.rowKey === params.rowKey) ||
        (params.reportKey && a.reportKey === params.reportKey) ||
        (params.workerKey && a.workerKey === params.workerKey) ||
        (params.email && a.email === params.email)) &&
      now - a.at < 60_000,
  );
  const item: PetAlertItem = {
    id:
      existingIdx >= 0
        ? alerts[existingIdx].id
        : `pet_${now}_${Math.random().toString(36).slice(2, 6)}`,
    at: now,
    source: params.source,
    severity: params.severity,
    title: params.title,
    detail: params.detail,
    employeeId: params.employeeId,
    workerKey: params.workerKey,
    email: params.email,
    rowKey: params.rowKey,
    reportKey: params.reportKey,
    acknowledged: false,
  };
  if (existingIdx >= 0) {
    alerts.splice(existingIdx, 1);
  } else {
    bubbleDismissed = false;
  }
  alerts = [item, ...alerts].slice(0, 30);

  if (params.soundKind) {
    soundSeq += 1;
    lastSoundKind = params.soundKind;
  }
  if (params.nativeNotify) {
    const dedupeKey = `${params.source}:${params.rowKey || params.reportKey || params.workerKey || params.email || params.title}`;
    maybeShowNativeNotification(dedupeKey, params.title, params.detail);
  }
}

export function getPetState(): DesktopPetState {
  const settings = readPetSettings();
  const authState = authSheetMonitor.getState();
  const pendingRows = authState.rows.filter(
    (r) => r.sheetStatus === '待授权' && r.localState !== 'approved',
  );
  const reports = authState.reports || [];
  const unreadReportCount = authState.unreadReportCount || 0;
  const latestUnreadReport = reports.find((r) => !r.read);
  const now = Date.now();
  const activeAuthCount = authState.activeCount;
  const pendingAuthCount = pendingRows.length;

  // 若 24表 已由表内改为已授权，自动消除对应的未读待授权提醒
  const activePendingRowKeys = new Set(pendingRows.map((r) => r.rowKey));
  const unreadAlerts = alerts.filter((a) => !a.acknowledged);
  const urgentUnreadCount = unreadAlerts.filter(
    (a) =>
      a.severity === 'urgent' ||
      (a.source === 'auth_pending' && (!a.rowKey || activePendingRowKeys.has(a.rowKey))),
  ).length;

  let mood: DesktopPetMood = 'chill';
  if (
    urgentUnreadCount > 0 ||
    (pendingAuthCount > 0 && !authState.config.enabled && activeAuthCount === 0)
  ) {
    mood = 'alert';
  } else if (activeAuthCount > 0) {
    mood = 'working';
  } else if (now < celebrateUntil) {
    mood = 'celebrate';
  }

  let headline = authState.config.enabled ? '🛡️ 24表自动值守中' : '🐾 小宠值班待命中';
  let subline = '点击小宠展开控制面板';

  if (mood === 'working') {
    const activeRow = authState.rows.find((r) =>
      ['opening', 'prompting', 'guarding', 'closing'].includes(r.localState),
    );
    headline = `⚡ 正在帮 ${activeRow?.employeeId || '员工'} 授权…`;
    subline = activeRow?.localDetail || '精准开窗盯梢中';
  } else if (mood === 'alert') {
    const firstUrgent = unreadAlerts.find(
      (a) => a.severity === 'urgent' || a.severity === 'warn',
    );
    if (firstUrgent) {
      headline = firstUrgent.title;
      subline = firstUrgent.detail;
    } else if (pendingRows[0]) {
      headline = `🚨 待授权 ${pendingAuthCount} 项`;
      subline = `${pendingRows[0].employeeId}：${pendingRows[0].issue.slice(0, 34)}`;
    }
  } else if (latestUnreadReport) {
    headline = `📋 总管新汇报 · ${latestUnreadReport.reportId}`;
    subline = latestUnreadReport.title;
  } else if (mood === 'celebrate') {
    headline = '✨ 刚刚已自动帮点允许！';
    subline = `累计已协助点允许 ${authState.totalApprovedClicks} 次`;
  } else if (authState.lastPollError) {
    headline = '⚠️ 读表受限（点击查看）';
    subline = authState.lastPollError.slice(0, 42);
  } else if (authState.task17) {
    const t = authState.task17;
    subline = `✅${t.doneCount} · 🎬${t.makingCount} · ⚠️${t.problemCount}`;
  }

  const badgeCount = Math.max(pendingAuthCount, urgentUnreadCount) + unreadReportCount;
  const hasActiveNotice =
    activeAuthCount > 0 ||
    pendingAuthCount > 0 ||
    unreadReportCount > 0 ||
    unreadAlerts.length > 0 ||
    now < celebrateUntil ||
    Boolean(authState.lastPollError);

  let bubbleVisible = false;
  if (!expanded && settings.bubbleMode !== 'never') {
    bubbleVisible = settings.bubbleMode === 'always' ? !bubbleDismissed : hasActiveNotice && !bubbleDismissed;
  }

  return {
    open: Boolean(petWindow && !petWindow.isDestroyed() && petWindow.isVisible()),
    expanded,
    bubbleVisible,
    settings,
    mood,
    headline,
    subline,
    badgeCount,
    soundSeq,
    lastSoundKind,
    authEnabled: authState.config.enabled,
    pendingAuthCount,
    activeAuthCount,
    task17: authState.task17,
    unreadReportCount,
    reports: reports.slice(0, 30),
    pendingRows: pendingRows.slice(0, 8),
    alerts: alerts.slice(0, 20),
  };
}

function syncPetWindowSize(st: DesktopPetState): void {
  if (!petWindow || petWindow.isDestroyed()) return;
  const nextSize = getTargetSize(st.expanded, st.bubbleVisible);
  const oldBounds = petWindow.getBounds();
  if (oldBounds.width === nextSize.width && oldBounds.height === nextSize.height) return;
  const anchorRight = oldBounds.x + oldBounds.width;
  const anchorBottom = oldBounds.y + oldBounds.height;
  const clamped = clampPositionToDisplay(
    anchorRight - nextSize.width,
    anchorBottom - nextSize.height,
    nextSize.width,
    nextSize.height,
  );
  isResizingWindow = true;
  try {
    petWindow.setBounds({
      x: clamped.x,
      y: clamped.y,
      width: nextSize.width,
      height: nextSize.height,
    });
  } finally {
    setTimeout(() => {
      isResizingWindow = false;
    }, 80);
  }
}

function broadcastPetState(): DesktopPetState {
  const st = getPetState();
  syncPetWindowSize(st);
  try {
    IPC.send('petStateChange', st);
  } catch {}
  return st;
}

function handleAuthMonitorEvent(ev: AuthSheetChangeEvent): void {
  const newReports = ev.newlyArrivedReports || [];
  if (
    ev.newlyPendingRows.length > 0 ||
    ev.newlyApprovedRows.length > 0 ||
    ev.newlyFailedRows.length > 0 ||
    newReports.length > 0
  ) {
    bubbleDismissed = false;
  }
  for (const row of ev.newlyPendingRows) {
    if (ev.state.config.enabled) {
      addPetAlert({
        source: 'auth_working',
        severity: 'info',
        title: `⚡ 捕获待授权 · ${row.employeeId}`,
        detail: row.issue || '正在准备自动开窗授权…',
        employeeId: row.employeeId,
        rowKey: row.rowKey,
      });
    } else {
      addPetAlert({
        source: 'auth_pending',
        severity: 'urgent',
        title: `🚨 ${row.employeeId} 待人工/自动授权`,
        detail: row.issue || '24-授权处理总表发现新待授权项',
        employeeId: row.employeeId,
        rowKey: row.rowKey,
        soundKind: 'pending',
        nativeNotify: true,
      });
    }
  }

  for (const rep of newReports) {
    addPetAlert({
      source: 'supervisor_report',
      severity: 'info',
      title: `📋 总管新汇报 · ${rep.reportId}`,
      detail: rep.title || rep.progressSummary || rep.fullContent.slice(0, 80),
      reportKey: rep.reportKey,
      soundKind: 'pending',
      nativeNotify: true,
    });
  }

  if (ev.readReportKeysUpdated?.length) {
    const readSet = new Set(ev.readReportKeysUpdated);
    for (const a of alerts) {
      if (a.source === 'supervisor_report' && a.reportKey && readSet.has(a.reportKey)) {
        a.acknowledged = true;
      }
    }
  }

  for (const row of ev.manuallyHandledRows || []) {
    for (const a of alerts) {
      if (
        a.rowKey === row.rowKey ||
        (a.employeeId === row.employeeId &&
          (a.source === 'auth_pending' ||
            a.source === 'auth_working' ||
            a.source === 'muse_approval')) ||
        (row.matchedWorkerKey && a.workerKey === row.matchedWorkerKey && a.source === 'muse_approval')
      ) {
        a.acknowledged = true;
      }
    }
  }

  for (const row of ev.newlyApprovedRows) {
    for (const a of alerts) {
      if (
        (a.rowKey === row.rowKey &&
          (a.source === 'auth_pending' || a.source === 'auth_working')) ||
        (a.source === 'muse_approval' &&
          (a.employeeId === row.employeeId ||
            (row.matchedWorkerKey && a.workerKey === row.matchedWorkerKey)))
      ) {
        a.acknowledged = true;
      }
    }
    celebrateUntil = Date.now() + 8000;
    addPetAlert({
      source: 'auth_done',
      severity: 'success',
      title: `✅ 已帮 ${row.employeeId} 点击允许`,
      detail: row.localDetail || `第 ${row.rowNumber} 行授权成功（×${row.approvedCount}）`,
      employeeId: row.employeeId,
      workerKey: row.matchedWorkerKey,
      email: row.matchedEmail,
      rowKey: row.rowKey,
      soundKind: 'success',
    });
  }

  for (const row of ev.newlyFailedRows) {
    addPetAlert({
      source: 'auth_pending',
      severity: 'urgent',
      title: `⚠️ ${row.employeeId} 自动授权未成功`,
      detail: row.localDetail || row.issue || '请打开窗口或查看详情处理',
      employeeId: row.employeeId,
      workerKey: row.matchedWorkerKey,
      email: row.matchedEmail,
      rowKey: row.rowKey,
      soundKind: 'urgent',
      nativeNotify: true,
    });
  }

  broadcastPetState();
}

async function pollOpenMuseApprovalsForPet(): Promise<void> {
  if (!petWindow || petWindow.isDestroyed()) return;
  const pendingList = await musePoolManager.getOpenApprovalAlertWorkers().catch(() => []);
  const now = Date.now();
  const presentKeys = new Set(pendingList.map((w) => w.key));

  for (const k of [...museApprovalFirstSeenAt.keys()]) {
    if (!presentKeys.has(k)) {
      museApprovalFirstSeenAt.delete(k);
    }
  }

  let added = false;
  for (const w of pendingList) {
    if (!museApprovalFirstSeenAt.has(w.key)) {
      museApprovalFirstSeenAt.set(w.key, now);
      continue;
    }
    const heldMs = now - (museApprovalFirstSeenAt.get(w.key) || now);
    const lastAlert = museApprovalLastAlertAt.get(w.key) || 0;
    if (heldMs >= 8000 && now - lastAlert >= 3 * 60 * 1000) {
      museApprovalLastAlertAt.set(w.key, now);
      addPetAlert({
        source: 'muse_approval',
        severity: 'urgent',
        title: `🖐️ ${w.employeeName} 弹窗待批准`,
        detail: w.approvalDetail || w.approvalHint || '已在网页弹出允许请求，点击切窗处理',
        employeeId: w.employeeName,
        workerKey: w.key,
        email: w.email,
        soundKind: 'pending',
        nativeNotify: true,
      });
      added = true;
    }
  }
  if (added) {
    broadcastPetState();
  }
}

function startMuseApprovalPoll(): void {
  if (musePollTimer) return;
  musePollTimer = setInterval(() => {
    void pollOpenMuseApprovalsForPet().catch(() => {});
  }, 8000);
  musePollTimer.unref?.();
}

function stopMuseApprovalPoll(): void {
  if (musePollTimer) {
    clearInterval(musePollTimer);
    musePollTimer = null;
  }
}

function ensurePetIpcRegistered(): void {
  if (initialized) return;
  initialized = true;

  authSheetMonitor.subscribe(handleAuthMonitorEvent);

  ipcMain.handle('pet:drag-move', (event, delta: { dx: number; dy: number }) => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return;
    if (!delta || !Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return;
    const b = petWindow.getBounds();
    petWindow.setPosition(Math.round(b.x + delta.dx), Math.round(b.y + delta.dy));
  });

  ipcMain.handle('pet:set-expanded', (event, nextExpanded: boolean) => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return;
    const targetExpanded = Boolean(nextExpanded);
    if (expanded === targetExpanded) return;
    expanded = targetExpanded;
    broadcastPetState();
  });

  ipcMain.handle('pet:reset-position', () => {
    const st = getPetState();
    const size = getTargetSize(st.expanded, st.bubbleVisible);
    const pos = getDefaultBottomRight(size.width, size.height);
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.setPosition(pos.x, pos.y);
      saveCurrentPetAnchor();
    } else {
      const compactDef = getDefaultBottomRight(AVATAR_ONLY_SIZE.width, AVATAR_ONLY_SIZE.height);
      writePetSettings({
        x: compactDef.x,
        y: compactDef.y,
        anchorRight: compactDef.x + AVATAR_ONLY_SIZE.width,
        anchorBottom: compactDef.y + AVATAR_ONLY_SIZE.height,
      });
    }
    return broadcastPetState();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    closePetWindow();
  });
}

export function openPetWindow(): DesktopPetState {
  ensurePetIpcRegistered();

  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.showInactive();
    authSheetMonitor.setPetWatching(true);
    startMuseApprovalPoll();
    return broadcastPetState();
  }

  expanded = false;
  const settings = readPetSettings();
  const initialState = getPetState();
  const size = getTargetSize(false, initialState.bubbleVisible);

  const savedAnchorRight = Number.isFinite(settings.anchorRight)
    ? settings.anchorRight!
    : Number.isFinite(settings.x)
      ? settings.x! + 244
      : undefined;
  const savedAnchorBottom = Number.isFinite(settings.anchorBottom)
    ? settings.anchorBottom!
    : Number.isFinite(settings.y)
      ? settings.y! + 142
      : undefined;

  const initialPos =
    savedAnchorRight !== undefined && savedAnchorBottom !== undefined
      ? clampPositionToDisplay(
          savedAnchorRight - size.width,
          savedAnchorBottom - size.height,
          size.width,
          size.height,
        )
      : getDefaultBottomRight(size.width, size.height);

  petWindow = new BrowserWindow({
    width: size.width,
    height: size.height,
    x: initialPos.x,
    y: initialPos.y,
    resizable: false,
    modal: false,
    focusable: true,
    skipTaskbar: process.platform !== 'darwin',
    acceptFirstMouse: true,
    hasShadow: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    fullscreenable: false,
    maximizable: false,
    title: 'Hedra 桌面小宠提醒',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(app.getAppPath(), 'packages/preload/dist/index.cjs'),
      sandbox: false,
    },
  });

  petWindow.setAlwaysOnTop(true, 'floating');
  petWindow.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });

  loadPetRenderer(petWindow);

  petWindow.once('ready-to-show', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    petWindow.showInactive();
    broadcastPetState();
  });

  petWindow.on('move', () => {
    if (isResizingWindow) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!isResizingWindow) saveCurrentPetAnchor();
    }, 300);
  });

  petWindow.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    petWindow = null;
    expanded = false;
    stopMuseApprovalPoll();
    authSheetMonitor.setPetWatching(false);
    if (!isQuitting) {
      broadcastPetState();
    }
  });

  authSheetMonitor.setPetWatching(true);
  startMuseApprovalPoll();
  return broadcastPetState();
}

export function closePetWindow(): DesktopPetState {
  if (petWindow && !petWindow.isDestroyed()) {
    try {
      petWindow.close();
    } catch {}
  }
  petWindow = null;
  expanded = false;
  stopMuseApprovalPoll();
  authSheetMonitor.setPetWatching(false);
  return isQuitting ? getPetState() : broadcastPetState();
}

export function togglePetWindow(): DesktopPetState {
  if (petWindow && !petWindow.isDestroyed() && petWindow.isVisible()) {
    return closePetWindow();
  }
  return openPetWindow();
}

export function dismissDesktopPetBubble(): DesktopPetState {
  bubbleDismissed = true;
  return broadcastPetState();
}

export function showDesktopPetBubble(): DesktopPetState {
  bubbleDismissed = false;
  return broadcastPetState();
}

export function updateDesktopPetSettings(patch: Partial<DesktopPetSettings>): DesktopPetState {
  const next = writePetSettings(patch);
  if (patch?.bubbleMode === 'always') {
    bubbleDismissed = false;
  }
  if (next.bubbleMode === 'never') {
    bubbleDismissed = true;
  }
  return broadcastPetState();
}

export function ackDesktopPetAlerts(alertId?: string): DesktopPetState {
  let targetReportKey: string | undefined;
  let shouldMarkAllReports = false;
  for (const a of alerts) {
    if (!alertId || a.id === alertId) {
      a.acknowledged = true;
      if (alertId && a.source === 'supervisor_report' && a.reportKey) {
        targetReportKey = a.reportKey;
      }
    }
  }
  if (!alertId) {
    celebrateUntil = 0;
    shouldMarkAllReports = true;
  }
  if (shouldMarkAllReports || targetReportKey) {
    void authSheetMonitor.markReportsRead(targetReportKey).catch(() => {});
  }
  return broadcastPetState();
}

export function pushExternalPetAlert(alert: {
  source: 'flow_alert' | 'manual_verify' | 'test';
  severity: PetAlertSeverity;
  title: string;
  detail: string;
  email?: string;
  workerKey?: string;
}): DesktopPetState {
  ensurePetIpcRegistered();
  celebrateUntil = 0;
  bubbleDismissed = false;
  addPetAlert({
    ...alert,
    soundKind: 'urgent',
    nativeNotify: alert.source !== 'test',
  });
  return broadcastPetState();
}

export function triggerPetTestAlert(): DesktopPetState {
  return pushExternalPetAlert({
    source: 'test',
    severity: 'urgent',
    title: '🔔 桌面宠物测试提醒',
    detail: '有新待授权或人工验证时，小宠会这样跳动并响铃提醒你！',
  });
}

export function initAuthSheetAndPetOnBoot(): void {
  ensurePetIpcRegistered();
  authSheetMonitor.startIfNeeded();
  const settings = readPetSettings();
  if (settings.autoOpenOnLaunch) {
    openPetWindow();
  }
}
