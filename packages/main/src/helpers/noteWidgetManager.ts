import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../db/DBServer';
import { getAccountMeta, setAccountMeta } from './metaStore';
import { lowDb } from '../lowdb';
import { IPC } from '../IPC';
import { getStableProfilePath, candidateProfileDirs } from './bookmarksTemplate';
import { emailToPidMap, sysDirToPidMap, isPidAlive } from './chromeOperator';
import { findRunningPidForAccountEmail } from './runningAccountBrowsers';
import { exec } from 'node:child_process';
import { platform } from 'node:process';
import { runBrowserWindowNative } from './browserWindowNative';
import { listWindowsProcesses } from './win32ProcessHelper';

function resolveNoteWidgetPid(identifier: { email?: string; systemDir?: string }): number {
  if (identifier.email) {
    const cached = emailToPidMap.get(identifier.email) || 0;
    if (cached && isPidAlive(cached)) return cached;
    const discovered = findRunningPidForAccountEmail(identifier.email) || 0;
    if (discovered) {
      emailToPidMap.set(identifier.email, discovered);
      return discovered;
    }
    return 0;
  }
  if (identifier.systemDir) {
    const cached = sysDirToPidMap.get(identifier.systemDir) || 0;
    return cached && isPidAlive(cached) ? cached : 0;
  }
  return 0;
}

function isOrderTag(tag: unknown): boolean {
  return typeof tag === 'string' && (tag.startsWith('__ord_') || /^[\s\u200B]*ord:/i.test(tag));
}

function getAllGroups(): string[] {
  if (lowDb.has('groups').value()) {
    const grps = (lowDb.get('groups').value() as string[]) || [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of grps) {
      if (typeof t !== 'string') continue;
      const clean = t.trim();
      if (!clean || ['全部', '未分组'].includes(clean) || isOrderTag(clean)) continue;
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }
  // 仅当 lowDb.groups 从未初始化过时才从 accountMeta 兜底提取一次，绝不把普通标签或残留旧标签反向塞回分组列表
  const metaMap = (lowDb.get('accountMeta').value() as Record<string, any>) || {};
  const found = new Set<string>();
  for (const meta of Object.values(metaMap)) {
    if (Array.isArray(meta?.tags)) {
      meta.tags.forEach((t: string) => {
        if (t && !isOrderTag(t)) found.add(t.trim());
      });
    }
  }
  return Array.from(found).filter(Boolean);
}

function getAllGroupUrls(): Record<string, string> {
  return (lowDb.get('groupUrls').value() as Record<string, string>) || {};
}

// HTML template loaded as a data URL for portability
const WIDGET_HTML = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>备注</title>
  <style>
    body {
      margin: 0;
      padding: 10px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #f8fafc;
      color: #1e293b;
      display: flex;
      flex-direction: column;
      height: 100vh;
      box-sizing: border-box;
      user-select: none;
    }
    .header-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 6px;
      gap: 10px;
    }
    .header {
      font-size: 13px;
      font-weight: 600;
      color: #475569;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      user-select: none;
      margin-bottom: 0;
      flex: 1;
      min-width: 0;
    }
    .thumbs-container {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .thumbs-list {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .thumb-item {
      position: relative;
      width: 24px;
      height: 24px;
      border-radius: 4px;
    }
    .thumb-item img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      border-radius: 4px;
      border: 1px solid rgba(0,0,0,0.08);
      box-shadow: 0 1px 3px rgba(0,0,0,0.05);
      cursor: pointer;
    }
    .thumb-item img:hover {
      outline: 1px solid #3b82f6;
    }
    .thumb-delete-btn {
      position: absolute;
      top: -4px;
      right: -4px;
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: rgba(0,0,0,0.6);
      color: #fff;
      border: none;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      font-size: 8px;
      line-height: 12px;
      z-index: 2;
      transition: background 0.2s;
    }
    .thumb-delete-btn:hover {
      background-color: #ef4444 !important;
    }
    .add-thumb-btn {
      width: 24px;
      height: 24px;
      border: 1px dashed #cbd5e1;
      background: transparent;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #64748b;
      cursor: pointer;
      padding: 0;
      font-size: 14px;
      transition: all 0.2s;
      box-sizing: border-box;
      line-height: 22px;
    }
    .add-thumb-btn:hover {
      border-color: #3b82f6;
      color: #3b82f6;
    }
    .thumb-tooltip {
      display: none;
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      background: #fff;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      box-shadow: 0 10px 25px rgba(0,0,0,0.25);
      padding: 6px;
      z-index: 10001;
      pointer-events: none;
    }
    .thumb-tooltip img {
      max-width: 220px;
      max-height: 220px;
      border-radius: 6px;
      display: block;
    }

    /* Meta Bar: Group, Tags, Quick Tags & Quick Links */
    .meta-bar {
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      padding: 6px 8px;
      margin-bottom: 6px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      position: relative;
    }
    .meta-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .meta-label {
      font-size: 11px;
      font-weight: 600;
      color: #475569;
      display: flex;
      align-items: center;
      gap: 3px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .group-select-wrapper {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
    }
    .group-select {
      width: 100%;
      height: 22px;
      padding: 0 18px 0 6px;
      font-size: 11px;
      font-weight: 500;
      color: #1e293b;
      background: #ffffff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24'%3E%3Cpath fill='%2364748b' d='M7 10l5 5 5-5z'/%3E%3C/svg%3E") no-repeat right 5px center;
      border: 1px solid #cbd5e1;
      border-radius: 4px;
      outline: none;
      appearance: none;
      -webkit-appearance: none;
      cursor: pointer;
      text-overflow: ellipsis;
    }
    .group-select:focus {
      border-color: #3b82f6;
      box-shadow: 0 0 0 2px rgba(59,130,246,0.15);
    }
    .add-group-btn {
      width: 22px;
      height: 22px;
      border: 1px dashed #cbd5e1;
      background: #ffffff;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #64748b;
      cursor: pointer;
      font-size: 13px;
      font-weight: bold;
      flex-shrink: 0;
      padding: 0;
      transition: all 0.2s;
    }
    .add-group-btn:hover {
      border-color: #3b82f6;
      color: #3b82f6;
      background: #eff6ff;
    }

    .tags-container {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
      flex: 1;
      min-width: 0;
    }
    .tags-list {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
    }
    .tag-chip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 6px;
      font-size: 11px;
      font-weight: 500;
      background: #e0f2fe;
      color: #0369a1;
      border: 1px solid #bae6fd;
      border-radius: 10px;
      line-height: 16px;
      transition: all 0.15s;
    }
    .tag-chip:hover {
      background: #bae6fd;
    }
    .tag-close {
      font-size: 11px;
      cursor: pointer;
      color: #0284c7;
      margin-left: 1px;
      font-weight: bold;
      border-radius: 50%;
      width: 12px;
      height: 12px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      line-height: 10px;
    }
    .tag-close:hover {
      background: rgba(3, 105, 161, 0.2);
      color: #ef4444;
    }
    .add-tag-btn {
      font-size: 10px;
      font-weight: 500;
      border: 1px dashed #cbd5e1;
      background: #ffffff;
      color: #64748b;
      border-radius: 10px;
      padding: 1px 7px;
      cursor: pointer;
      line-height: 16px;
      transition: all 0.2s;
    }
    .add-tag-btn:hover {
      border-color: #3b82f6;
      color: #3b82f6;
      background: #eff6ff;
    }

    /* Quick Tags Row */
    .quick-tags-row {
      align-items: flex-start;
      margin-top: 1px;
      padding-top: 4px;
      border-top: 1px dashed #cbd5e1;
    }
    .quick-tags-container {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      flex: 1;
      min-width: 0;
      max-height: 48px;
      overflow-y: auto;
    }
    .quick-tag-btn {
      font-size: 10px;
      padding: 1px 6px;
      border: 1px dashed #cbd5e1;
      background: #ffffff;
      color: #475569;
      border-radius: 10px;
      cursor: pointer;
      line-height: 16px;
      white-space: nowrap;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      transition: all 0.15s;
      user-select: none;
    }
    .quick-tag-btn:hover {
      border-color: #3b82f6;
      color: #2563eb;
      background: #eff6ff;
      border-style: solid;
      transform: translateY(-1px);
    }
    .quick-tag-plus {
      color: #3b82f6;
      font-weight: bold;
      font-size: 11px;
      line-height: 10px;
    }

    /* Quick Links Row */
    .links-row {
      align-items: flex-start;
      margin-top: 1px;
      padding-top: 4px;
      border-top: 1px dashed #cbd5e1;
    }
    .links-container {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      flex: 1;
      min-width: 0;
      max-height: 52px;
      overflow-y: auto;
    }
    .current-group-link-btn {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 7px;
      background: #2563eb;
      color: #ffffff;
      border: none;
      border-radius: 10px;
      cursor: pointer;
      line-height: 16px;
      white-space: nowrap;
      display: none;
      align-items: center;
      gap: 3px;
      box-shadow: 0 1px 2px rgba(37,99,235,0.25);
      transition: all 0.15s;
    }
    .current-group-link-btn:hover {
      background: #1d4ed8;
      transform: translateY(-1px);
    }
    .quick-links-list {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }
    .quick-link-btn {
      font-size: 10px;
      padding: 1px 6px;
      border: 1px solid #cbd5e1;
      background: #ffffff;
      color: #334155;
      border-radius: 10px;
      cursor: pointer;
      line-height: 16px;
      white-space: nowrap;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      transition: all 0.15s;
      user-select: none;
    }
    .quick-link-btn:hover {
      border-color: #3b82f6;
      color: #2563eb;
      background: #eff6ff;
      transform: translateY(-1px);
    }

    /* Tag Popover */
    .tag-popover {
      position: absolute;
      top: 60px;
      left: 8px;
      right: 8px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      box-shadow: 0 10px 25px rgba(0,0,0,0.18);
      padding: 8px;
      z-index: 10002;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .tag-input-row {
      display: flex;
      gap: 4px;
    }
    .tag-input {
      flex: 1;
      height: 24px;
      padding: 0 6px;
      font-size: 11px;
      border: 1px solid #cbd5e1;
      border-radius: 4px;
      outline: none;
      box-sizing: border-box;
    }
    .tag-input:focus {
      border-color: #3b82f6;
    }
    .btn-tag-submit {
      padding: 0 8px;
      font-size: 11px;
      background: #3b82f6;
      color: #fff;
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-weight: 500;
    }
    .btn-tag-submit:hover {
      background: #2563eb;
    }

    /* Modal / Dialog */
    .dialog-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.4);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 20000;
    }
    .dialog-card {
      background: #ffffff;
      border-radius: 8px;
      padding: 14px;
      width: 240px;
      box-shadow: 0 12px 30px rgba(0,0,0,0.25);
      border: 1px solid #cbd5e1;
    }
    .dialog-title {
      font-size: 12px;
      font-weight: 600;
      color: #1e293b;
      margin-bottom: 8px;
    }
    .dialog-input {
      width: 100%;
      height: 28px;
      padding: 0 8px;
      font-size: 12px;
      border: 1px solid #cbd5e1;
      border-radius: 4px;
      outline: none;
      box-sizing: border-box;
      margin-bottom: 12px;
    }
    .dialog-input:focus {
      border-color: #3b82f6;
    }
    .dialog-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
    }
    .dialog-btn {
      padding: 3px 10px;
      font-size: 11px;
      border-radius: 4px;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      color: #475569;
      cursor: pointer;
    }
    .dialog-btn-primary {
      background: #3b82f6;
      border-color: #3b82f6;
      color: #fff;
      font-weight: 500;
    }
    .dialog-btn-primary:hover {
      background: #2563eb;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px;
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      border-bottom: none;
      border-radius: 6px 6px 0 0;
      flex-wrap: wrap;
    }
    .tool-btn {
      background: transparent;
      border: none;
      cursor: pointer;
      padding: 2px 6px;
      font-size: 12px;
      font-weight: bold;
      color: #475569;
      border-radius: 4px;
      transition: all 0.2s;
      min-width: 20px;
      height: 20px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .tool-btn:hover {
      background: #cbd5e1;
      color: #0f172a;
    }
    .tool-btn.color-picker-wrapper {
      position: relative;
      padding: 0;
    }
    .color-dot {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      border: 1px solid rgba(0,0,0,0.15);
    }
    .color-menu {
      display: none;
      position: absolute;
      bottom: -75px;
      left: 50%;
      transform: translateX(-50%);
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.1);
      padding: 4px;
      grid-template-columns: repeat(4, 1fr);
      gap: 4px;
      z-index: 100;
    }
    .color-menu.show {
      display: grid;
    }
    .color-option {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      cursor: pointer;
      border: 1px solid rgba(0,0,0,0.1);
    }
    .color-option:hover {
      transform: scale(1.15);
    }
    .editor-container {
      flex: 1;
      display: flex;
      flex-direction: column;
      border: 1px solid #cbd5e1;
      border-radius: 0 0 6px 6px;
      background-color: #ffffff;
      overflow: hidden;
    }
    .editor {
      flex: 1;
      outline: none;
      font-size: 13px;
      line-height: 1.5;
      color: #334155;
      padding: 8px;
      overflow-y: auto;
      user-select: text;
    }
    .editor[contenteditable]:empty::before {
      content: attr(placeholder);
      color: #94a3b8;
    }
    .editor img {
      max-width: 100%;
      height: auto;
      border-radius: 4px;
      margin: 4px 0;
      display: inline-block;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
      border: 1px solid #cbd5e1;
      box-sizing: border-box;
      cursor: pointer;
      transition: outline 0.15s;
    }
    .editor img:hover {
      outline: 2px solid #3b82f6;
    }
    .footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-top: 6px;
      font-size: 11px;
      color: #64748b;
      user-select: none;
    }
    .status {
      transition: opacity 0.3s;
      opacity: 0;
    }
    .status.show {
      opacity: 1;
    }
    #img-resizer button:hover {
      background: rgba(255, 255, 255, 0.25) !important;
    }
    #btn-set-thumbnail:hover {
      background: #2563eb !important;
    }
  </style>
</head>
<body>
  <div class="header-row">
    <div class="header" id="email-header">加载中...</div>
    <div class="thumbs-container">
      <button id="btn-skip-only" title="仅跳过此账号（关闭浏览器换下一个号，未完成任务退回队列，保留勾选）" style="padding: 2px 6px; font-size: 10px; font-weight: 600; background: #475569; color: #fff; border: none; border-radius: 4px; cursor: pointer;">⏭跳过</button>
      <button id="btn-skip-abnormal" title="标记为【🚨异常账号】+ 从轮换池剔除勾选（重跑不再用）+ 关闭此浏览器换下一个号" style="padding: 2px 6px; font-size: 10px; font-weight: 600; background: #dc2626; color: #fff; border: none; border-radius: 4px; cursor: pointer;">🚫异常跳过</button>
      <div class="thumbs-list" id="thumbs-list"></div>
      <button class="add-thumb-btn" id="btn-add-thumb" title="添加缩略图">+</button>
      <input type="file" id="file-input" accept="image/*" multiple style="display: none;" />
    </div>
  </div>

  <div class="meta-bar">
    <div class="meta-row">
      <div class="meta-label"><span>📁</span> 分组:</div>
      <div class="group-select-wrapper">
        <select id="group-select" class="group-select">
          <option value="">未分组</option>
        </select>
      </div>
      <button class="add-group-btn" id="btn-add-group" title="新建全局分组">+</button>
    </div>

    <div class="meta-row" style="flex-wrap:wrap;">
      <label style="font-size:11px;cursor:pointer;"><input type="checkbox" id="replace-groups" /> 移除原有组（替换）</label>
      <span id="assigned-groups" style="font-size:11px;color:#64748b;"></span>
    </div>

    <!-- Quick Links Direct Click Row -->
    <div class="meta-row links-row" id="links-row">
      <div class="meta-label"><span>🔗</span> 链接:</div>
      <div class="links-container" id="links-container">
        <button class="current-group-link-btn" id="btn-current-group-link">
          <span>🌐</span>
          <span id="current-group-link-text">打开分组链接</span>
        </button>
        <div class="quick-links-list" id="quick-links-list"></div>
      </div>
    </div>

  </div>

  <!-- Create Group Modal Dialog -->
  <div class="dialog-overlay" id="group-dialog" style="display: none;">
    <div class="dialog-card">
      <div class="dialog-title">新建全局分组</div>
      <input type="text" id="new-group-input" class="dialog-input" placeholder="输入分组名称..." maxlength="20" />
      <div class="dialog-actions">
        <button class="dialog-btn" id="btn-cancel-group">取消</button>
        <button class="dialog-btn dialog-btn-primary" id="btn-confirm-group">确定创建</button>
      </div>
    </div>
  </div>

  <div class="toolbar">
    <button class="tool-btn" id="btn-bold" title="加粗">B</button>
    <button class="tool-btn" id="btn-italic" title="斜体" style="font-style: italic;">I</button>
    <button class="tool-btn" id="btn-underline" title="下划线" style="text-decoration: underline;">U</button>
    <button class="tool-btn" id="btn-list-bullet" title="无序列表">•</button>
    <button class="tool-btn" id="btn-list-number" title="有序列表">1.</button>
    <div class="tool-btn color-picker-wrapper" id="btn-color" title="文字颜色">
      <div class="color-dot" style="background-color: #3b82f6;"></div>
      <div class="color-menu" id="color-menu">
        <div class="color-option" style="background-color: #1e293b;" data-color="#1e293b"></div>
        <div class="color-option" style="background-color: #ef4444;" data-color="#ef4444"></div>
        <div class="color-option" style="background-color: #f97316;" data-color="#f97316"></div>
        <div class="color-option" style="background-color: #eab308;" data-color="#eab308"></div>
        <div class="color-option" style="background-color: #22c55e;" data-color="#22c55e"></div>
        <div class="color-option" style="background-color: #3b82f6;" data-color="#3b82f6"></div>
        <div class="color-option" style="background-color: #a855f7;" data-color="#a855f7"></div>
        <div class="color-option" style="background-color: #64748b;" data-color="#64748b"></div>
      </div>
    </div>
    <button class="tool-btn" id="btn-clear" title="清除格式">T×</button>
  </div>
  <div class="editor-container">
    <div class="editor" id="note-editor" contenteditable="true" placeholder="输入账号备注信息..."></div>
  </div>
  <div class="footer">
    <span class="status" id="save-status">已保存</span>
    <span>支持直接粘贴截图</span>
  </div>

  <div id="img-resizer" style="display: none; position: absolute; transform: translateX(-50%); background: rgba(15, 23, 42, 0.95); padding: 3px 5px; border-radius: 6px; gap: 4px; z-index: 1000; align-items: center; box-shadow: 0 4px 12px rgba(0,0,0,0.2); border: 1px solid rgba(255,255,255,0.15); box-sizing: border-box;">
    <button class="resize-btn" data-size="30%" style="background: transparent; border: none; color: #fff; font-size: 11px; font-weight: bold; cursor: pointer; padding: 2px 6px; border-radius: 4px; transition: background 0.2s;">小 (30%)</button>
    <button class="resize-btn" data-size="60%" style="background: transparent; border: none; color: #fff; font-size: 11px; font-weight: bold; cursor: pointer; padding: 2px 6px; border-radius: 4px; transition: background 0.2s;">中 (60%)</button>
    <button class="resize-btn" data-size="100%" style="background: transparent; border: none; color: #fff; font-size: 11px; font-weight: bold; cursor: pointer; padding: 2px 6px; border-radius: 4px; transition: background 0.2s;">原图</button>
    <div style="width: 1px; height: 12px; background: rgba(255, 255, 255, 0.2); margin: 0 2px;"></div>
    <button id="btn-set-thumbnail" style="background: #3b82f6; border: none; color: #fff; font-size: 11px; font-weight: bold; cursor: pointer; padding: 2px 6px; border-radius: 4px; transition: background 0.2s; white-space: nowrap;">设为缩略图</button>
  </div>

  <div id="thumb-tooltip" class="thumb-tooltip">
    <img src="" alt="" />
  </div>

  <script>
    const { ipcRenderer } = require('electron');
    const editor = document.getElementById('note-editor');
    const header = document.getElementById('email-header');
    const status = document.getElementById('save-status');
    const thumbsList = document.getElementById('thumbs-list');
    const tooltip = document.getElementById('thumb-tooltip');
    const tooltipImg = tooltip.querySelector('img');
    const fileInput = document.getElementById('file-input');

    const groupSelect = document.getElementById('group-select');
    const btnAddGroup = document.getElementById('btn-add-group');
    const replaceGroups = document.getElementById('replace-groups');
    const assignedGroups = document.getElementById('assigned-groups');
    const btnCurrentGroupLink = document.getElementById('btn-current-group-link');
    const currentGroupLinkText = document.getElementById('current-group-link-text');
    const quickLinksList = document.getElementById('quick-links-list');


    const groupDialog = document.getElementById('group-dialog');
    const newGroupInput = document.getElementById('new-group-input');
    const btnCancelGroup = document.getElementById('btn-cancel-group');
    const btnConfirmGroup = document.getElementById('btn-confirm-group');

    let email = '';
    let systemDir = '';
    let lastSavedContent = '';
    let currentGroup = '';
    let currentGroupUrl = '';
    let allGroups = [];
    let allGroupUrls = {};
    let presetLinks = [];

    ipcRenderer.on('init-data', async (event, data) => {
      if (email || systemDir) {
        const note = editor.innerHTML;
        if (note !== lastSavedContent) {
          try {
            await ipcRenderer.invoke('save-widget-note', { email, systemDir, note });
          } catch (e) {}
        }
      }

      email = data.email || '';
      systemDir = data.systemDir || '';
      header.textContent = email ? email + ' 的备注' : '系统配置 ' + systemDir + ' 的备注';
      groupDialog.style.display = 'none';
      
      try {
        const dataRes = await ipcRenderer.invoke('get-widget-note', { email, systemDir });
        const note = dataRes.note || '';
        const thumbnails = dataRes.thumbnails || [];
        editor.innerHTML = note;
        lastSavedContent = note;
        renderThumbnails(thumbnails);

        assignedGroups.textContent = '已加入：' + ((dataRes.groups || []).join('、') || '未分组');
        currentGroup = dataRes.group || '';
        currentGroupUrl = dataRes.groupUrl || '';
        allGroups = dataRes.allGroups || [];
        allGroupUrls = dataRes.allGroupUrls || {};
        presetLinks = dataRes.presetLinks || [];

        renderGroupSelect(currentGroup, allGroups);
        renderLinks();
      } catch (err) {
        editor.innerHTML = '';
        lastSavedContent = '';
        renderThumbnails([]);
        renderGroupSelect('', []);
        renderLinks();
      }
    });

    ipcRenderer.on('IPC-bridge', async (event, msg) => {
      if (msg && (msg.name === 'accountDataChange' || msg.name === 'accountMetaChange' || msg.name === 'groupsChange' || msg.name === 'widgetLinksChange')) {
        if (email || systemDir) {
          refreshData();
        }
      }
    });

    async function refreshData() {
      if (!email && !systemDir) return;
      try {
        const dataRes = await ipcRenderer.invoke('get-widget-note', { email, systemDir });
        const note = dataRes.note || '';
        const thumbnails = dataRes.thumbnails || [];
        if (document.activeElement !== editor) {
          if (editor.innerHTML !== note) {
            editor.innerHTML = note;
            lastSavedContent = note;
          }
        }
        renderThumbnails(thumbnails);

        assignedGroups.textContent = '已加入：' + ((dataRes.groups || []).join('、') || '未分组');
        currentGroup = dataRes.group || '';
        currentGroupUrl = dataRes.groupUrl || '';
        allGroups = dataRes.allGroups || [];
        allGroupUrls = dataRes.allGroupUrls || {};
        presetLinks = dataRes.presetLinks || [];

        renderGroupSelect(currentGroup, allGroups);
        renderLinks();
      } catch (err) {
        console.error('Refresh data error:', err);
      }
    }

    function renderGroupSelect(selected, groups) {
      groupSelect.innerHTML = '';
      const optDefault = document.createElement('option');
      optDefault.value = '';
      optDefault.textContent = replaceGroups.checked ? '清空所有分组' : '选择要加入的组';
      groupSelect.appendChild(optDefault);

      (groups || []).forEach(g => {
        if (!g) return;
        const opt = document.createElement('option');
        opt.value = g;
        opt.textContent = g;
        groupSelect.appendChild(opt);
      });

      groupSelect.value = selected || '';
    }

    function renderLinks() {
      if (!quickLinksList || !btnCurrentGroupLink) return;
      quickLinksList.innerHTML = '';

      const curUrl = allGroupUrls[currentGroup] || currentGroupUrl || '';
      if (curUrl && curUrl.trim()) {
        btnCurrentGroupLink.style.display = 'inline-flex';
        currentGroupLinkText.textContent = '当前组: ' + currentGroup;
        btnCurrentGroupLink.title = '打开当前分组绑定网址: ' + curUrl;
        btnCurrentGroupLink.onclick = async (e) => {
          e.stopPropagation();
          showStatus('正在启动浏览器...', '#3b82f6');
          const res = await ipcRenderer.invoke('open-widget-url', { email, systemDir, url: curUrl });
          if (res?.success) showStatus('已打开 ' + currentGroup + ' 网址');
          else showStatus('打开浏览器失败', '#ef4444');
        };
      } else {
        btnCurrentGroupLink.style.display = 'none';
      }

      const entries = (presetLinks || []).filter(link => link && link.url && link.url.trim()).map(link => [link.name || link.url, link.url]);
      Object.entries(allGroupUrls || {}).forEach(([name, url]) => {
        if (url && url.trim() && name !== currentGroup && !entries.some(([n, u]) => n === name && u === url)) entries.push([name, url]);
      });

      if (!entries.length && (!curUrl || !curUrl.trim())) {
        const empty = document.createElement('span');
        empty.style.fontSize = '10px';
        empty.style.color = '#94a3b8';
        empty.textContent = '暂无链接，可在左侧打开链接的配置中添加';
        quickLinksList.appendChild(empty);
        return;
      }

      entries.forEach(([gName, u]) => {
        const btn = document.createElement('button');
        btn.className = 'quick-link-btn';
        btn.textContent = '🌐 ' + gName;
        btn.title = '在当前账号浏览器中打开 ' + gName + ' 网址: ' + u;
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          showStatus('正在打开 ' + gName + '...', '#3b82f6');
          const res = await ipcRenderer.invoke('open-widget-url', { email, systemDir, url: u });
          if (res?.success) showStatus('已打开 ' + gName + ' 网址');
          else showStatus('打开浏览器失败', '#ef4444');
        });
        quickLinksList.appendChild(btn);
      });
    }

    replaceGroups.addEventListener('change', () => renderGroupSelect(currentGroup, allGroups));

    // Group select change
    groupSelect.addEventListener('change', async (e) => {
      const selected = e.target.value;
      const res = await ipcRenderer.invoke('set-widget-group', { email, systemDir, group: selected, replaceGroups: replaceGroups.checked });
      if (res?.success) {
        currentGroup = res.group || '';
        currentGroupUrl = allGroupUrls[currentGroup] || '';
        assignedGroups.textContent = '已加入：' + ((res.groups || []).join('、') || '未分组');
        renderLinks();
        showStatus(replaceGroups.checked ? '已替换分组' : '已保留原有分组');
      } else {
        showStatus('更新分组失败', '#ef4444');
      }
    });

    // Add new group button
    btnAddGroup.addEventListener('click', (e) => {
      e.stopPropagation();
      newGroupInput.value = '';
      groupDialog.style.display = 'flex';
      newGroupInput.focus();
    });

    btnCancelGroup.addEventListener('click', () => {
      groupDialog.style.display = 'none';
    });

    async function handleConfirmNewGroup() {
      const gName = (newGroupInput.value || '').trim();
      if (!gName) return;
      groupDialog.style.display = 'none';
      showStatus('正在创建分组...', '#f59e0b');

      const addRes = await ipcRenderer.invoke('add-widget-group', { group: gName });
      if (addRes?.success) {
        allGroups = addRes.allGroups || [];
        const setRes = await ipcRenderer.invoke('set-widget-group', { email, systemDir, group: gName, replaceGroups: replaceGroups.checked });
        if (!setRes?.success) { showStatus('分组已创建，但加入失败', '#ef4444'); return; }
        assignedGroups.textContent = '已加入：' + ((setRes.groups || []).join('、') || '未分组');
        currentGroup = gName;
        currentGroupUrl = allGroupUrls[currentGroup] || '';
        renderGroupSelect(gName, allGroups);
        renderLinks();
        showStatus('已创建并加入分组: ' + gName);
      } else {
        showStatus('创建分组失败', '#ef4444');
      }
    }

    btnConfirmGroup.addEventListener('click', handleConfirmNewGroup);
    newGroupInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleConfirmNewGroup();
      } else if (e.key === 'Escape') {
        groupDialog.style.display = 'none';
      }
    });

    function renderThumbnails(thumbnails) {
      thumbsList.innerHTML = '';
      if (!thumbnails || !thumbnails.length) {
        return;
      }

      thumbnails.forEach(t => {
        const item = document.createElement('div');
        item.className = 'thumb-item';

        const img = document.createElement('img');
        img.src = t.data;
        img.alt = '';

        img.addEventListener('mouseenter', () => {
          tooltipImg.src = t.data;
          tooltip.style.display = 'block';
        });

        img.addEventListener('mouseleave', () => {
          tooltip.style.display = 'none';
        });

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'thumb-delete-btn';
        deleteBtn.innerHTML = '×';
        deleteBtn.title = '删除缩略图';
        deleteBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          tooltip.style.display = 'none';
          if (confirm('确认删除此缩略图？')) {
            showStatus('正在删除...', '#f59e0b');
            const success = await ipcRenderer.invoke('delete-widget-thumbnail', { email, systemDir, thumbId: t.id });
            if (success) {
              showStatus('已删除');
              refreshData();
            } else {
              showStatus('删除失败', '#ef4444');
            }
          }
        });

        item.appendChild(img);
        item.appendChild(deleteBtn);
        thumbsList.appendChild(item);
      });
    }

    document.getElementById('btn-add-thumb').addEventListener('click', () => {
      fileInput.click();
    });

    fileInput.addEventListener('change', async (e) => {
      const files = e.target.files;
      if (!files || !files.length) return;

      showStatus('正在添加图片...', '#f59e0b');
      let successCount = 0;
      for (const file of files) {
        try {
          const base64Data = await readFileAsDataURL(file);
          const compressedData = await compressImageBase64(base64Data);
          if (compressedData) {
            const success = await ipcRenderer.invoke('add-widget-thumbnail', { email, systemDir, base64Data: compressedData });
            if (success) successCount++;
          }
        } catch (err) {
          console.error(err);
        }
      }
      if (successCount > 0) {
        showStatus('已成功添加 ' + successCount + ' 张图片');
        refreshData();
      } else {
        showStatus('添加图片失败', '#ef4444');
      }
      fileInput.value = '';
    });

    function readFileAsDataURL(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = (err) => reject(err);
        reader.readAsDataURL(file);
      });
    }

    function compressImageBase64(base64) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const maxDim = 120;
          let w = img.naturalWidth || img.width || 120;
          let h = img.naturalHeight || img.height || 120;
          if (w > h) {
            h = Math.round(h * maxDim / w);
            w = maxDim;
          } else {
            w = Math.round(w * maxDim / h);
            h = maxDim;
          }
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          try {
            ctx.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.8));
          } catch (err) {
            resolve(base64.startsWith('data:') ? base64 : null);
          }
        };
        img.onerror = () => resolve(null);
        img.src = base64;
      });
    }

    function showStatus(text, color = '#22c55e') {
      status.textContent = text;
      status.style.color = color;
      status.classList.add('show');
      setTimeout(() => {
        status.classList.remove('show');
      }, 2000);
    }

    async function saveNote() {
      const note = editor.innerHTML;
      if (note === lastSavedContent) return;
      try {
        await ipcRenderer.invoke('save-widget-note', { email, systemDir, note });
        lastSavedContent = note;
        showStatus('已保存');
      } catch (err) {
        showStatus('保存失败', '#ef4444');
      }
    }

    editor.addEventListener('blur', saveNote);

    editor.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        saveNote();
      }
    });

    let debounceTimer = null;
    editor.addEventListener('input', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(saveNote, 1000);
    });

    const exec = (cmd, val = null) => {
      document.execCommand(cmd, false, val);
      editor.focus();
    };

    document.getElementById('btn-bold').addEventListener('click', () => exec('bold'));
    document.getElementById('btn-skip-only')?.addEventListener('click', async () => {
      if (!email) return;
      showStatus('正在跳过并换号...', '#3b82f6');
      await ipcRenderer.invoke('widget-skip-flow', { email, markAbnormal: false });
    });
    document.getElementById('btn-skip-abnormal')?.addEventListener('click', async () => {
      if (!email) return;
      showStatus('已标记异常并剔除，正在换号...', '#ef4444');
      await ipcRenderer.invoke('widget-skip-flow', { email, markAbnormal: true });
    });
    document.getElementById('btn-italic').addEventListener('click', () => exec('italic'));
    document.getElementById('btn-underline').addEventListener('click', () => exec('underline'));
    document.getElementById('btn-list-bullet').addEventListener('click', () => exec('insertUnorderedList'));
    document.getElementById('btn-list-number').addEventListener('click', () => exec('insertOrderedList'));
    document.getElementById('btn-clear').addEventListener('click', () => exec('removeFormat'));

    const colorBtn = document.getElementById('btn-color');
    const colorMenu = document.getElementById('color-menu');
    colorBtn.addEventListener('click', (e) => {
      if (e.target.classList.contains('color-option')) {
        const color = e.target.getAttribute('data-color');
        exec('foreColor', color);
        document.querySelector('.color-dot').style.backgroundColor = color;
        colorMenu.classList.remove('show');
      } else {
        colorMenu.classList.toggle('show');
      }
      e.stopPropagation();
    });

    document.addEventListener('click', () => {
      colorMenu.classList.remove('show');
    });

    editor.addEventListener('paste', (e) => {
      const items = (e.clipboardData || e.originalEvent.clipboardData).items;
      for (const item of items) {
        if (item.type.indexOf('image') === 0) {
          e.preventDefault();
          const file = item.getAsFile();
          const reader = new FileReader();
          reader.onload = (event) => {
            document.execCommand('insertHTML', false, '<img src="' + event.target.result + '" />');
            saveNote();
          };
          reader.readAsDataURL(file);
        }
      }
    });

    const resizer = document.getElementById('img-resizer');
    let activeImg = null;

    document.addEventListener('click', (e) => {
      if (e.target.tagName === 'IMG' && editor.contains(e.target)) {
        activeImg = e.target;
        const rect = activeImg.getBoundingClientRect();
        resizer.style.display = 'flex';
        resizer.style.left = (rect.left + rect.width / 2) + 'px';
        resizer.style.top = (rect.top + window.scrollY - 35) + 'px';
      } else {
        if (resizer.contains(e.target)) return;
        resizer.style.display = 'none';
        activeImg = null;
      }
    });

    editor.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'IMG') {
        e.preventDefault();
      }
    });

    editor.addEventListener('scroll', () => {
      resizer.style.display = 'none';
      activeImg = null;
    });

    resizer.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.classList.contains('resize-btn') && activeImg) {
        const size = e.target.getAttribute('data-size');
        activeImg.style.width = size;
        activeImg.style.height = 'auto';
        saveNote();
        setTimeout(() => {
          if (activeImg) {
            const rect = activeImg.getBoundingClientRect();
            resizer.style.left = (rect.left + rect.width / 2) + 'px';
            resizer.style.top = (rect.top + window.scrollY - 35) + 'px';
          }
        }, 50);
      }
    });

    document.getElementById('btn-set-thumbnail').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!activeImg) return;

      showStatus('正在生成缩略图...', '#f59e0b');

      try {
        const compressedData = compressAndSetThumbnail(activeImg);
        if (!compressedData) {
          showStatus('生成缩略图失败', '#ef4444');
          return;
        }

        const success = await ipcRenderer.invoke('add-widget-thumbnail', { email, systemDir, base64Data: compressedData });
        if (success) {
          showStatus('已成功设为缩略图');
          resizer.style.display = 'none';
          activeImg = null;
          refreshData();
        } else {
          showStatus('设置缩略图失败', '#ef4444');
        }
      } catch (err) {
        console.error('Set thumbnail error:', err);
        showStatus('设置异常', '#ef4444');
      }
    });

    function compressAndSetThumbnail(imgElement) {
      const canvas = document.createElement('canvas');
      const maxDim = 120;
      let w = imgElement.naturalWidth || imgElement.width || 120;
      let h = imgElement.naturalHeight || imgElement.height || 120;
      if (w > h) {
        h = Math.round(h * maxDim / w);
        w = maxDim;
      } else {
        w = Math.round(w * maxDim / h);
        h = maxDim;
      }
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      try {
        ctx.drawImage(imgElement, 0, 0, w, h);
        return canvas.toDataURL('image/jpeg', 0.8);
      } catch (err) {
        console.error('Failed to compress image:', err);
        if (imgElement.src.startsWith('data:')) {
          return imgElement.src;
        }
        return null;
      }
    }
  </script>
</body>
</html>
`;

// Unified Single Note Widget Reference
let unifiedNoteWindow: BrowserWindow | null = null;
let currentActiveIdentifier: { email?: string; systemDir?: string } | null = null;
let monitoringInterval: NodeJS.Timeout | null = null;
let lastCheckedPid = 0;

/**
 * Check which process is currently active/foreground and auto-switch Note widget
 */
function checkActiveProcess() {
  if (!unifiedNoteWindow || unifiedNoteWindow.isDestroyed()) return;

  // If the note window itself is focused, don't auto-switch it away
  if (unifiedNoteWindow.isFocused()) {
    lastCheckedPid = 0; // Reset cache so that when user switches back to browser, it will trigger update
    return;
  }

  const handleCommandLine = async (pid: number, rawCmdLine: string) => {
    const cmdLine = rawCmdLine.toLowerCase();

    // Loosen browser name checks to handle chromium, edge, and helpers
    const isBrowser = cmdLine.includes('chrome') || cmdLine.includes('chromium') || cmdLine.includes('edge') || cmdLine.includes('helper');
    if (!isBrowser) return;

    // Normalize path slashes and strip quotes for reliable comparison
    const normalizedCmdLine = cmdLine.replace(/\\/g, '/').replace(/['"\\]/g, '');

    // 1. Check if it matches a regular account
    try {
      const accounts = await db.Account.getAllAccounts();
      for (const account of accounts) {
        const profilePath = getStableProfilePath(account.email).toLowerCase();
        const normProfilePath = profilePath.replace(/\\/g, '/').replace(/['"\\]/g, '');

        let isMatch = normalizedCmdLine.includes(normProfilePath);
        if (!isMatch) {
          // Fallback: check candidate/legacy directories
          try {
            const candidates = candidateProfileDirs(account.email);
            for (const c of candidates) {
              const normC = c.toLowerCase().replace(/\\/g, '/').replace(/['"\\]/g, '');
              if (normalizedCmdLine.includes(normC)) {
                isMatch = true;
                break;
              }
            }
          } catch (err) {
            console.error('[NoteWidget] Error checking candidate profile dirs:', err);
          }
        }

        if (isMatch) {
          const matchedIdentifier = { email: account.email };
          const isCurrent = currentActiveIdentifier && currentActiveIdentifier.email === account.email;
          if (!isCurrent && unifiedNoteWindow && !unifiedNoteWindow.isDestroyed()) {
            currentActiveIdentifier = matchedIdentifier;
            unifiedNoteWindow.webContents.send('init-data', matchedIdentifier);
          }
          return;
        }
      }
    } catch (e) {
      console.error('[NoteWidget] Error checking regular accounts:', e);
    }

    // 2. Check if it matches a system profile
    for (const sysDir of sysDirToPidMap.keys()) {
      const sysDirLower = sysDir.toLowerCase();
      if (normalizedCmdLine.includes(`--profile-directory=${sysDirLower}`)) {
        const matchedIdentifier = { systemDir: sysDir };
        const isCurrent = currentActiveIdentifier && currentActiveIdentifier.systemDir === sysDir;
        if (!isCurrent && unifiedNoteWindow && !unifiedNoteWindow.isDestroyed()) {
          currentActiveIdentifier = matchedIdentifier;
          unifiedNoteWindow.webContents.send('init-data', matchedIdentifier);
        }
        return;
      }
    }
    void pid;
  };

  if (platform === 'win32') {
    void (async () => {
      try {
        const front = await runBrowserWindowNative(['front-process']);
        const pid = Number(front?.pid);
        if (!Number.isInteger(pid) || pid <= 0 || pid === lastCheckedPid) return;
        lastCheckedPid = pid;
        const procs = await listWindowsProcesses();
        const hit = procs.find((p) => p.pid === pid);
        if (!hit?.commandLine) return;
        await handleCommandLine(pid, hit.commandLine);
      } catch (error) {
        console.error('[NoteWidget] win32 checkActiveProcess error:', error);
      }
    })();
    return;
  }

  if (platform !== 'darwin') return;

  const cmd = `osascript -e 'tell application "System Events" to get the unix id of first process whose frontmost is true'`;
  exec(cmd, (error, stdout) => {
    if (error) {
      console.error('[NoteWidget] getForegroundWindow PID error:', error);
      return;
    }
    const pid = parseInt(stdout.trim(), 10);
    if (isNaN(pid) || pid === 0 || pid === lastCheckedPid) return;
    lastCheckedPid = pid;

    exec(`ps -p ${pid} -o command=`, async (psErr, psStdout) => {
      if (psErr || !psStdout) return;
      await handleCommandLine(pid, psStdout);
    });
  });
}

function startActiveProcessMonitoring() {
  if (monitoringInterval) return;
  monitoringInterval = setInterval(() => {
    checkActiveProcess();
  }, 400);
}

/**
 * Creates and displays a native Electron Note widget for a Chrome window
 */
export function createNoteWidget(pid: number, identifier: { email?: string; systemDir?: string }, opts?: { noFocus?: boolean }) {
  const key = identifier.email || `sys:${identifier.systemDir}`;
  if (!key) return;

  // 后台打开的浏览器不弹置顶备注窗（它是 alwaysOnTop 的，会挡住屏幕）；用户切到该浏览器时再手动打开即可
  if (opts?.noFocus) return;

  lastCheckedPid = 0;

  if (!unifiedNoteWindow || unifiedNoteWindow.isDestroyed()) {
    const primaryDisplay = screen.getPrimaryDisplay();
    const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

    const winWidth = 420;
    const winHeight = 520;
    const x = screenWidth - winWidth - 20;
    const y = screenHeight - winHeight - 40;

    unifiedNoteWindow = new BrowserWindow({
      width: winWidth,
      height: winHeight,
      minWidth: 320,
      minHeight: 320,
      x: x,
      y: y,
      show: !opts?.noFocus,
      alwaysOnTop: true,
      title: '备注',
      frame: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
      },
    });

    unifiedNoteWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(WIDGET_HTML)}`).then(() => {
      if (unifiedNoteWindow && !unifiedNoteWindow.isDestroyed()) {
        if (opts?.noFocus && !unifiedNoteWindow.isVisible()) unifiedNoteWindow.showInactive();
        unifiedNoteWindow.webContents.send('init-data', identifier);
      }
    });

    unifiedNoteWindow.on('closed', () => {
      unifiedNoteWindow = null;
      currentActiveIdentifier = null;
      if (monitoringInterval) {
        clearInterval(monitoringInterval);
        monitoringInterval = null;
      }
    });
  } else {
    unifiedNoteWindow.webContents.send('init-data', identifier);
    if (unifiedNoteWindow.isMinimized()) {
      unifiedNoteWindow.restore();
    }
    if (!opts?.noFocus) {
      unifiedNoteWindow.focus();
    }
  }

  currentActiveIdentifier = identifier;
  startActiveProcessMonitoring();
}

/**
 * Toggles (opens or closes/focuses) the Note Widget manually
 */
export function toggleNoteWidget(identifier: { email?: string; systemDir?: string; onlySwitchIfOpen?: boolean }) {
  const key = identifier.email || `sys:${identifier.systemDir}`;
  if (!key) return;

  const isCurrent = currentActiveIdentifier && (
    (identifier.email && currentActiveIdentifier.email === identifier.email) ||
    (identifier.systemDir && currentActiveIdentifier.systemDir === identifier.systemDir)
  );

  const isWindowOpen = unifiedNoteWindow && !unifiedNoteWindow.isDestroyed();

  if (identifier.onlySwitchIfOpen) {
    if (!isWindowOpen) {
      return;
    }
    if (isCurrent) {
      return;
    }
    const pid = resolveNoteWidgetPid(identifier);
    createNoteWidget(pid, identifier);
    return;
  }

  if (isWindowOpen && isCurrent) {
    unifiedNoteWindow?.close();
    unifiedNoteWindow = null;
    currentActiveIdentifier = null;
    return;
  }

  const pid = resolveNoteWidgetPid(identifier);

  createNoteWidget(pid, identifier);
}

/**
 * Registers IPC handlers for the note widget
 */
export function initNoteWidgetIPCHandlers() {
  ipcMain.handle('get-widget-note', async (event, { email, systemDir }) => {
    try {
      const allGroups = getAllGroups();
      const allGroupUrls = getAllGroupUrls();
      const presetLinks = (lowDb.get('presetOpenLinks').value() as Array<{ id: string; name: string; url: string }>) || [];

      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const meta = getAccountMeta([account.id])[account.id] || { tags: [], note: '' };
          const rawTags = (meta?.tags || []).filter((t: string) => !isOrderTag(t));
          const currentGroup = rawTags.find((t: string) => allGroups.includes(t)) || '';
          const tags = rawTags.filter((t: string) => !allGroups.includes(t));
          const groupUrl = allGroupUrls[currentGroup] || '';

          return {
            note: meta?.note || '',
            thumbnails: Array.isArray(meta?.thumbnails) ? meta.thumbnails : [],
            tags,
            groups: rawTags.filter((t: string) => allGroups.includes(t)),
            group: currentGroup,
            groupUrl,
            allGroups,
            allGroupUrls,
            presetLinks,
          };
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '', thumbnails: [] };
        const rawTags = (prev?.tags || []).filter((t: string) => !isOrderTag(t));
        const currentGroup = rawTags.find((t: string) => allGroups.includes(t)) || '';
        const tags = rawTags.filter((t: string) => !allGroups.includes(t));
        const groupUrl = allGroupUrls[currentGroup] || '';

        return {
          note: prev.note || '',
          thumbnails: Array.isArray(prev.thumbnails) ? prev.thumbnails : [],
          tags,
          groups: rawTags.filter((t: string) => allGroups.includes(t)),
          group: currentGroup,
          groupUrl,
          allGroups,
          allGroupUrls,
          presetLinks,
        };
      }
    } catch (e) {
      console.error('[NoteWidget IPC] get-widget-note error:', e);
    }
    return { note: '', thumbnails: [], tags: [], group: '', groupUrl: '', allGroups: getAllGroups(), allGroupUrls: getAllGroupUrls(), presetLinks: lowDb.get('presetOpenLinks').value() || [] };
  });

  ipcMain.handle('set-widget-group', async (event, { email, systemDir, group, replaceGroups = false }) => {
    try {
      const allGroups = getAllGroups();
      const allGroupUrls = getAllGroupUrls();
      const newGroup = (group || '').trim();
      const groupUrl = allGroupUrls[newGroup] || '';

      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const meta = getAccountMeta([account.id])[account.id] || { tags: [], note: '' };
          const curTags = Array.isArray(meta.tags) ? meta.tags : [];
          const hiddenTags = curTags.filter((t: string) => isOrderTag(t));
          const nonGroupTags = curTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
          const retainedGroups = replaceGroups ? [] : curTags.filter((t: string) => allGroups.includes(t));
          const groups = Array.from(new Set(newGroup ? [newGroup, ...retainedGroups] : retainedGroups));
          const finalTags = [...groups, ...nonGroupTags, ...hiddenTags];

          setAccountMeta(account.id, { tags: finalTags });
          IPC.send('accountMetaChange', account.id);
          IPC.send('accountDataChange');
          return { success: true, group: groups[0] || '', groups, groupUrl, tags: nonGroupTags };
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
        const curTags = Array.isArray(prev.tags) ? prev.tags : [];
        const hiddenTags = curTags.filter((t: string) => isOrderTag(t));
        const nonGroupTags = curTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
        const retainedGroups = replaceGroups ? [] : curTags.filter((t: string) => allGroups.includes(t));
          const groups = Array.from(new Set(newGroup ? [newGroup, ...retainedGroups] : retainedGroups));
          const finalTags = [...groups, ...nonGroupTags, ...hiddenTags];

        lowDb.set(`accountMeta.${k}`, { ...prev, tags: finalTags }).write();
        IPC.send('accountDataChange');
        return { success: true, group: groups[0] || '', groups, groupUrl, tags: nonGroupTags };
      }
    } catch (e) {
      console.error('[NoteWidget IPC] set-widget-group error:', e);
    }
    return { success: false };
  });

  ipcMain.handle('add-widget-group', async (event, { group }) => {
    try {
      const newGroup = (group || '').trim();
      if (!newGroup) return { success: false, error: '分组名不能为空' };
      const currentGroups = (lowDb.get('groups').value() as string[]) || [];
      const updated = currentGroups.includes(newGroup) ? currentGroups : [...currentGroups, newGroup];
      lowDb.set('groups', updated).write();
      IPC.send('groupsChange', updated);
      IPC.send('accountDataChange');
      return { success: true, allGroups: updated };
    } catch (e) {
      console.error('[NoteWidget IPC] add-widget-group error:', e);
    }
    return { success: false };
  });

  ipcMain.handle('add-widget-tag', async (event, { email, systemDir, tag }) => {
    try {
      const cleanTag = (tag || '').trim();
      if (!cleanTag) return { success: false, error: '标签名不能为空' };
      const allGroups = getAllGroups();

      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const meta = getAccountMeta([account.id])[account.id] || { tags: [], note: '' };
          const curTags = Array.isArray(meta.tags) ? meta.tags : [];
          if (!curTags.includes(cleanTag)) {
            const finalTags = [...curTags, cleanTag];
            setAccountMeta(account.id, { tags: finalTags });
            IPC.send('accountMetaChange', account.id);
            IPC.send('accountDataChange');
            const nonGroupTags = finalTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
            return { success: true, tags: nonGroupTags };
          }
          const nonGroupTags = curTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
          return { success: true, tags: nonGroupTags };
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
        const curTags = Array.isArray(prev.tags) ? prev.tags : [];
        if (!curTags.includes(cleanTag)) {
          const finalTags = [...curTags, cleanTag];
          lowDb.set(`accountMeta.${k}`, { ...prev, tags: finalTags }).write();
          IPC.send('accountDataChange');
          const nonGroupTags = finalTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
          return { success: true, tags: nonGroupTags };
        }
        const nonGroupTags = curTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
        return { success: true, tags: nonGroupTags };
      }
    } catch (e) {
      console.error('[NoteWidget IPC] add-widget-tag error:', e);
    }
    return { success: false };
  });

  ipcMain.handle('delete-widget-tag', async (event, { email, systemDir, tag }) => {
    try {
      const cleanTag = (tag || '').trim();
      if (!cleanTag) return { success: false };
      const allGroups = getAllGroups();

      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const meta = getAccountMeta([account.id])[account.id] || { tags: [], note: '' };
          const curTags = Array.isArray(meta.tags) ? meta.tags : [];
          const finalTags = curTags.filter((t: string) => t !== cleanTag);
          setAccountMeta(account.id, { tags: finalTags });
          IPC.send('accountMetaChange', account.id);
          IPC.send('accountDataChange');
          const nonGroupTags = finalTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
          return { success: true, tags: nonGroupTags };
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
        const curTags = Array.isArray(prev.tags) ? prev.tags : [];
        const finalTags = curTags.filter((t: string) => t !== cleanTag);
        lowDb.set(`accountMeta.${k}`, { ...prev, tags: finalTags }).write();
        IPC.send('accountDataChange');
        const nonGroupTags = finalTags.filter((t: string) => !allGroups.includes(t) && !isOrderTag(t));
        return { success: true, tags: nonGroupTags };
      }
    } catch (e) {
      console.error('[NoteWidget IPC] delete-widget-tag error:', e);
    }
    return { success: false };
  });

  ipcMain.handle('open-widget-url', async (event, { email, systemDir, url }) => {
    try {
      if (!url) return { success: false, error: '缺少网址' };
      const normUrl = (/^https?:\/\//i.test(url) ? url : `https://${url}`).trim();

      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const { taskManager } = await import('../modules/taskManager');
          const { spawnFallbackOpen } = await import('./chromeOperator');
          const openMap = await taskManager.openBrowsersByIds([account.id], { [account.id]: normUrl });
          if (!openMap || !openMap[account.id]) {
            await spawnFallbackOpen([account.id], { [account.id]: account.email }, { [account.id]: normUrl });
          }
          return { success: true };
        }
      } else if (systemDir) {
        const { db } = await import('@main/db/DBServer');
        const settings = await db.Settings.getSettings();
        const { guessChromeExecutablePath, launchChromeWithExtensions } = await import('./chromeOperator');
        const chromePath = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
        if (chromePath) {
          const roots: string[] = [];
          if (process.platform === 'win32') {
            const local = process.env.LOCALAPPDATA || '';
            if (local) roots.push(join(local, 'Google', 'Chrome', 'User Data'));
          } else if (process.platform === 'darwin') {
            const home = process.env.HOME || app.getPath('home');
            roots.push(join(home, 'Library', 'Application Support', 'Google', 'Chrome'));
          }
          const root = roots.find((p) => existsSync(p));
          if (root) {
            await launchChromeWithExtensions(chromePath, root, normUrl, systemDir);
            return { success: true };
          }
        }
      }
    } catch (e) {
      console.error('[NoteWidget IPC] open-widget-url error:', e);
    }
    return { success: false };
  });

  ipcMain.handle('save-widget-note', async (event, { email, systemDir, note }) => {
    try {
      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          setAccountMeta(account.id, { note });
          IPC.send('accountMetaChange', account.id);
          IPC.send('accountDataChange');
          return true;
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
        const next = { ...prev, note };
        lowDb.set(`accountMeta.${k}`, next).write();
        IPC.send('accountDataChange');
        return true;
      }
    } catch (e) {
      console.error('[NoteWidget IPC] save-widget-note error:', e);
    }
    return false;
  });

  ipcMain.handle('add-widget-thumbnail', async (event, { email, systemDir, base64Data }) => {
    try {
      const id = 'th_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const newThumb = { id, data: base64Data };

      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const meta = getAccountMeta([account.id])[account.id] || { tags: [], note: '' };
          const thumbnails = Array.isArray(meta.thumbnails) ? [...meta.thumbnails, newThumb] : [newThumb];
          setAccountMeta(account.id, { thumbnails });
          IPC.send('accountMetaChange', account.id);
          IPC.send('accountDataChange');
          return true;
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
        const thumbnails = Array.isArray(prev.thumbnails) ? [...prev.thumbnails, newThumb] : [newThumb];
        const next = { ...prev, thumbnails };
        lowDb.set(`accountMeta.${k}`, next).write();
        IPC.send('accountDataChange');
        return true;
      }
    } catch (e) {
      console.error('[NoteWidget IPC] add-widget-thumbnail error:', e);
    }
    return false;
  });

  ipcMain.handle('delete-widget-thumbnail', async (event, { email, systemDir, thumbId }) => {
    try {
      if (email) {
        const accounts = await db.Account.getAllAccounts();
        const account = accounts.find((a) => a.email === email);
        if (account) {
          const meta = getAccountMeta([account.id])[account.id] || { tags: [], note: '' };
          const thumbnails = Array.isArray(meta.thumbnails) ? meta.thumbnails.filter((t: any) => t.id !== thumbId) : [];
          setAccountMeta(account.id, { thumbnails });
          IPC.send('accountMetaChange', account.id);
          IPC.send('accountDataChange');
          return true;
        }
      } else if (systemDir) {
        const k = `sys:${systemDir}`;
        const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
        const thumbnails = Array.isArray(prev.thumbnails) ? prev.thumbnails.filter((t: any) => t.id !== thumbId) : [];
        const next = { ...prev, thumbnails };
        lowDb.set(`accountMeta.${k}`, next).write();
        IPC.send('accountDataChange');
        return true;
      }
    } catch (e) {
      console.error('[NoteWidget IPC] delete-widget-thumbnail error:', e);
    }
    return false;
  });

  ipcMain.handle('widget-skip-flow', async (_event, { email, markAbnormal }) => {
    try {
      const { flowPoolManager } = await import('../flowPool/manager');
      const markAbn = markAbnormal !== false;
      return await flowPoolManager.skipAndMarkAccount(
        { email },
        { markAbnormal: markAbn, uncheckFromPool: markAbn, reason: markAbn ? '从备注悬浮窗标记异常并跳过' : '从备注悬浮窗手动跳过换号' },
      );
    } catch (e: any) {
      console.error('[NoteWidget IPC] widget-skip-flow error:', e);
      return { ok: false, message: e?.message || String(e) };
    }
  });
}
