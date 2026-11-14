import { chromium } from 'playwright-core';
import { getAccountMeta, setAccountMeta } from './metaStore';
import { IPC } from '../IPC';
import { lowDb } from '../lowdb';
import { db } from '../db/DBServer';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import logger from '../logsModule/index';

// 注入到网页中的脚本逻辑
const INJECTED_NOTE_SCRIPT = `
(function() {
  // 安全防检测：在所有 frame（包括 iframe）中立即读取并删除 Playwright CDP 暴露的全局方法。
  // 因为 Playwright 会在所有 iframe 中也暴露这些方法，如果不删除，Cloudflare 验证码的 iframe 就会检测到它们并阻止验证！
  const _getNote = window.getNoteFromPage;
  const _saveNote = window.saveNoteFromPage;
  const _fetchImage = window.fetchImageAsBase64;
  try {
    delete window.getNoteFromPage;
    delete window.saveNoteFromPage;
    delete window.fetchImageAsBase64;
  } catch (e) {}

  if (window !== window.top) return; // 仅在顶层窗口运行后续 UI 注入逻辑
  if (window.location.protocol === 'chrome:' || window.location.href === 'about:blank') return;
  if (window.__HEDRA_NOTE_INJECTED__) return;
  window.__HEDRA_NOTE_INJECTED__ = true;

  console.log('[Hedra Note Injected] Initializing note helper...');

  function initNoteHelper() {
    const container = document.createElement('div');
    // 随机 ID 防止被网页反爬虫或反机器人脚本以固定选择器静态扫描检测
    container.id = 'root-nh-' + Math.floor(Math.random() * 1000000);
    container.style.position = 'fixed';
    container.style.top = '0';
    container.style.left = '0';
    container.style.width = '0';
    container.style.height = '0';
    container.style.overflow = 'visible';
    container.style.zIndex = '2147483647';
    container.style.pointerEvents = 'none';
    document.body.appendChild(container);

    const shadow = container.attachShadow({ mode: 'open' });

    // 样式设计
    const style = document.createElement('style');
    style.textContent = \`
      :host {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      }
      .float-btn {
        position: fixed;
        bottom: 24px;
        right: 24px;
        width: 48px;
        height: 48px;
        border-radius: 50%;
        background: #3b82f6; /* 纯色背景，避免 backdrop-filter 重绘导致鼠标指针闪烁 */
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
        cursor: grab;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background 0.2s, box-shadow 0.2s, opacity 0.2s ease; 
        z-index: 2147483647;
        pointer-events: auto;
        border: 1px solid rgba(255, 255, 255, 0.15);
        user-select: none;
        box-sizing: border-box;
        opacity: 1;
      }
      .float-btn:hover {
        background: #2563eb;
        box-shadow: 0 6px 20px rgba(37, 99, 235, 0.35);
      }
      .float-btn:active {
        cursor: grabbing;
      }
      .float-btn.active {
        display: none !important;
      }
      .float-btn svg {
        width: 22px;
        height: 22px;
        fill: #ffffff;
        transition: transform 0.3s ease;
        pointer-events: none;
      }
      .float-btn.active svg {
        transform: rotate(90deg);
      }

      .drawer {
        position: fixed;
        top: 0;
        right: 0;
        width: 380px;
        height: 100vh;
        background: #ffffff;
        box-shadow: -4px 0 24px rgba(0, 0, 0, 0.12);
        z-index: 2147483646;
        display: flex;
        flex-direction: column;
        transform: translateX(100%);
        transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
        pointer-events: auto;
        border-left: 1px solid #e2e8f0;
        will-change: transform;
      }
      .drawer.open {
        transform: translateX(0);
      }

      .header {
        padding: 16px 20px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        border-bottom: 1px solid #f1f5f9;
        background: #f8fafc;
      }
      .header h3 {
        margin: 0;
        font-size: 15px;
        font-weight: 600;
        color: #1e293b;
      }
      .close-btn {
        background: transparent;
        border: none;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 4px;
        color: #64748b;
        border-radius: 4px;
        transition: background 0.2s;
      }
      .close-btn:hover {
        background: #e2e8f0;
        color: #0f172a;
      }

      .toolbar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 12px;
        background: #f8fafc;
        border-bottom: 1px solid #e2e8f0;
        flex-wrap: wrap;
      }
      .tool-btn {
        background: transparent;
        border: none;
        cursor: pointer;
        padding: 4px 8px;
        font-size: 13px;
        font-weight: bold;
        color: #475569;
        border-radius: 4px;
        transition: all 0.2s;
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        height: 24px;
      }
      .tool-btn:hover {
        background: #e2e8f0;
        color: #0f172a;
      }
      .tool-btn.active {
        background: #dbeafe !important;
        color: #1d4ed8 !important;
      }
      .tool-btn.color-picker-wrapper {
        position: relative;
        padding: 0;
      }
      .color-dot {
        width: 14px;
        height: 14px;
        border-radius: 50%;
        border: 1px solid rgba(0,0,0,0.15);
      }
      .color-menu {
        display: none;
        position: absolute;
        bottom: -95px;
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
        width: 16px;
        height: 16px;
        border-radius: 50%;
        cursor: pointer;
        border: 1px solid rgba(0,0,0,0.1);
      }
      .color-option:hover {
        transform: scale(1.15);
      }

      .editor-container {
        flex: 1;
        padding: 16px 20px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
      }
      .editor {
        flex: 1;
        outline: none;
        font-size: 14px;
        line-height: 1.6;
        color: #334155;
        min-height: 200px;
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
      }

      .footer {
        padding: 12px 20px;
        border-top: 1px solid #f1f5f9;
        display: flex;
        align-items: center;
        justify-content: space-between;
        background: #f8fafc;
      }
      .save-btn {
        background: #3b82f6;
        color: #ffffff;
        border: none;
        padding: 8px 16px;
        font-size: 13px;
        font-weight: 500;
        border-radius: 6px;
        cursor: pointer;
        transition: background 0.2s;
      }
      .save-btn:hover {
        background: #2563eb;
      }
      .save-status {
        font-size: 12px;
        color: #22c55e;
        opacity: 0;
        transition: opacity 0.3s;
      }
      .save-status.show {
        opacity: 1;
      }
    \`;

    shadow.appendChild(style);

    // 浮动按钮
    const floatBtn = document.createElement('div');
    floatBtn.className = 'float-btn';
    floatBtn.innerHTML = \`
      <svg viewBox="0 0 24 24">
        <path d="M14.06,9L15,9.94L5.92,19H5V18.08L14.06,9M17.66,3C17.41,3 17.15,3.1 16.96,3.29L15.13,5.12L18.88,8.87L20.71,7.04C21.1,6.65 21.1,6 20.71,5.63L18.37,3.29C18.17,3.09 17.92,3 17.66,3M14.06,6.15L3,17.25V21H6.75L17.85,9.9M5,15.75l7.74-7.74,1.99,1.99L7,17.74H5v-1.99z"/>
      </svg>
    \`;
    shadow.appendChild(floatBtn);

    // 侧边编辑器抽屉
    const drawer = document.createElement('div');
    drawer.className = 'drawer';
    drawer.innerHTML = \`
      <div class="header">
        <h3>备注说明</h3>
        <button class="close-btn" id="hedra-note-close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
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
        <button class="tool-btn" id="btn-capture-img" title="抓取网页图片" style="color: #3b82f6;">📷</button>
      </div>
      <div class="editor-container">
        <div class="editor" contenteditable="true" placeholder="添加富文本备注信息..."></div>
      </div>
      <div class="footer">
        <span class="save-status">保存成功</span>
        <button class="save-btn" id="hedra-note-save">保存</button>
      </div>
    \`;
    shadow.appendChild(drawer);

    const editor = drawer.querySelector('.editor');
    const saveStatus = drawer.querySelector('.save-status');
    let lastSavedContent = '';

    // 拖拽逻辑
    let isDragging = false;
    let startX, startY;
    let initialX, initialY;

    // 从 localStorage 读取保存的位置并应用
    const savedPosition = localStorage.getItem('__hedra_note_btn_pos__');
    if (savedPosition) {
      try {
        const pos = JSON.parse(savedPosition);
        floatBtn.style.bottom = 'auto';
        floatBtn.style.right = 'auto';
        floatBtn.style.left = pos.left + 'px';
        floatBtn.style.top = pos.top + 'px';
      } catch (e) {}
    }

    floatBtn.addEventListener('mousedown', (e) => {
      isDragging = false;
      startX = e.clientX;
      startY = e.clientY;
      
      const rect = floatBtn.getBoundingClientRect();
      initialX = rect.left;
      initialY = rect.top;
      
      const onMouseMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
          if (!isDragging) {
            isDragging = true;
            document.documentElement.style.setProperty('cursor', 'grabbing', 'important');
            document.documentElement.style.setProperty('user-select', 'none', 'important');
            document.documentElement.style.setProperty('-webkit-user-select', 'none', 'important');
          }
        }
        
        if (isDragging) {
          const newLeft = initialX + dx;
          const newTop = initialY + dy;
          
          // 边界限位
          const maxLeft = window.innerWidth - 56;
          const maxTop = window.innerHeight - 56;
          
          const left = Math.min(Math.max(8, newLeft), maxLeft);
          const top = Math.min(Math.max(8, newTop), maxTop);
          
          floatBtn.style.bottom = 'auto';
          floatBtn.style.right = 'auto';
          floatBtn.style.left = left + 'px';
          floatBtn.style.top = top + 'px';
        }
      };
      
      const onMouseUp = () => {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        
        document.documentElement.style.removeProperty('cursor');
        document.documentElement.style.removeProperty('user-select');
        document.documentElement.style.removeProperty('-webkit-user-select');
        
        if (isDragging) {
          const rect = floatBtn.getBoundingClientRect();
          localStorage.setItem('__hedra_note_btn_pos__', JSON.stringify({
            left: rect.left,
            top: rect.top
          }));
        }
      };
      
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    // 窗口尺寸改变时，防止按钮超出视口
    window.addEventListener('resize', () => {
      const rect = floatBtn.getBoundingClientRect();
      const maxLeft = window.innerWidth - 56;
      const maxTop = window.innerHeight - 56;
      
      const left = Math.min(Math.max(8, rect.left), maxLeft);
      const top = Math.min(Math.max(8, rect.top), maxTop);
      
      floatBtn.style.left = left + 'px';
      floatBtn.style.top = top + 'px';
    });

    // 切换打开/关闭抽屉
    const toggleDrawer = async () => {
      const isOpen = drawer.classList.contains('open');
      if (isOpen) {
        if (typeof exitCaptureMode === 'function') exitCaptureMode();
        debouncedSave.cancel();
        await handleSave();
        drawer.classList.remove('open');
        floatBtn.classList.remove('active');
      } else {
        // 打开时读取最新备注
        if (_getNote) {
          try {
            const note = await _getNote();
            editor.innerHTML = note || '';
            lastSavedContent = note || '';
          } catch (e) {
            console.error('获取备注失败:', e);
          }
        }
        drawer.classList.add('open');
        floatBtn.classList.add('active');
        editor.focus();
      }
    };

    floatBtn.addEventListener('click', (e) => {
      if (isDragging) {
        e.preventDefault();
        return;
      }
      toggleDrawer();
    });

    drawer.querySelector('#hedra-note-close').addEventListener('click', toggleDrawer);

    // 点击空白区域关闭侧边抽屉
    document.addEventListener('click', (e) => {
      const path = e.composedPath();
      const clickedInsideRoot = path.includes(container);
      if (drawer.classList.contains('open') && !clickedInsideRoot) {
        toggleDrawer();
      }
    });

    // 富文本操作
    const exec = (cmd, val = null) => {
      document.execCommand(cmd, false, val);
      editor.focus();
    };

    drawer.querySelector('#btn-bold').addEventListener('click', () => exec('bold'));
    drawer.querySelector('#btn-italic').addEventListener('click', () => exec('italic'));
    drawer.querySelector('#btn-underline').addEventListener('click', () => exec('underline'));
    drawer.querySelector('#btn-list-bullet').addEventListener('click', () => exec('insertUnorderedList'));
    drawer.querySelector('#btn-list-number').addEventListener('click', () => exec('insertOrderedList'));
    drawer.querySelector('#btn-clear').addEventListener('click', () => exec('removeFormat'));

    // 颜色选择器
    const colorBtn = drawer.querySelector('#btn-color');
    const colorMenu = drawer.querySelector('#color-menu');
    colorBtn.addEventListener('click', (e) => {
      if (e.target.classList.contains('color-option')) {
        const color = e.target.getAttribute('data-color');
        exec('foreColor', color);
        drawer.querySelector('.color-dot').style.backgroundColor = color;
        colorMenu.classList.remove('show');
      } else {
        colorMenu.classList.toggle('show');
      }
      e.stopPropagation();
    });

    document.addEventListener('click', () => {
      colorMenu.classList.remove('show');
    });

    // 防抖辅助函数
    const debounce = (fn, delay) => {
      let timer = null;
      const debounced = function(...args) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          fn.apply(this, args);
        }, delay);
      };
      debounced.cancel = function() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      return debounced;
    };

    // 保存操作
    const handleSave = async (isManual = false) => {
      if (_saveNote) {
        try {
          const html = editor.innerHTML;
          if (html === lastSavedContent) {
            // 如果是手动保存，即使内容没变也给一个已保存的成功提示，给用户明确的反馈
            if (isManual) {
              saveStatus.textContent = '已保存';
              saveStatus.style.color = '#22c55e';
              saveStatus.classList.add('show');
              setTimeout(() => {
                if (saveStatus.textContent === '已保存') {
                  saveStatus.classList.remove('show');
                }
              }, 1500);
            }
            return;
          }

          saveStatus.textContent = '正在保存...';
          saveStatus.style.color = '#64748b';
          saveStatus.classList.add('show');

          await _saveNote(html);
          lastSavedContent = html;

          saveStatus.textContent = '已保存';
          saveStatus.style.color = '#22c55e';
          setTimeout(() => {
            if (saveStatus.textContent === '已保存') {
              saveStatus.classList.remove('show');
            }
          }, 2000);
        } catch (e) {
          console.error('保存备注失败:', e);
          saveStatus.textContent = '保存失败';
          saveStatus.style.color = '#ef4444';
        }
      }
    };

    const debouncedSave = debounce(() => handleSave(false), 1000);

    // 监听输入自动保存
    editor.addEventListener('input', debouncedSave);

    // 失去焦点立即保存
    editor.addEventListener('blur', () => {
      debouncedSave.cancel();
      handleSave(false);
    });

    drawer.querySelector('#hedra-note-save').addEventListener('click', () => {
      debouncedSave.cancel();
      handleSave(true);
    });

    // 快捷键支持: Ctrl+S 保存
    editor.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        debouncedSave.cancel();
        handleSave(true);
      }
    });

    // 抓取图片逻辑
    let isCaptureMode = false;
    const captureBtn = drawer.querySelector('#btn-capture-img');

    const exitCaptureMode = () => {
      isCaptureMode = false;
      captureBtn.classList.remove('active');
      
      const styleTag = document.getElementById('hedra-capture-mode-styles');
      if (styleTag) styleTag.remove();
      
      const banner = document.getElementById('hedra-capture-banner');
      if (banner) {
        banner.style.transform = 'translateX(-50%) translateY(-50px)';
        banner.style.opacity = '0';
        setTimeout(() => {
          const b = document.getElementById('hedra-capture-banner');
          if (b) b.remove();
        }, 300);
      }
      
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      
      document.querySelectorAll('img.hedra-capture-hover').forEach((img) => {
        img.classList.remove('hedra-capture-hover');
      });
    };

    const onMouseOver = (e) => {
      const target = e.target;
      if (target.tagName === 'IMG') {
        target.classList.add('hedra-capture-hover');
      }
    };

    const onMouseOut = (e) => {
      const target = e.target;
      if (target.tagName === 'IMG') {
        target.classList.remove('hedra-capture-hover');
      }
    };

    const onClick = async (e) => {
      const target = e.target;
      if (target.tagName === 'IMG') {
        e.preventDefault();
        e.stopPropagation();
        
        const src = target.src;
        exitCaptureMode();

        saveStatus.textContent = '抓取图片中...';
        saveStatus.style.color = '#64748b';
        saveStatus.classList.add('show');

        let base64 = null;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = target.naturalWidth || target.width;
          canvas.height = target.naturalHeight || target.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(target, 0, 0);
          base64 = canvas.toDataURL('image/png');
        } catch (err) {
          console.log('Canvas convert failed, fallback to main process fetch:', err);
        }

        if (!base64 || base64.startsWith('data:,') || base64 === 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=') {
          if (_fetchImage) {
            base64 = await _fetchImage(src);
          }
        }

        const finalSrc = base64 || src;
        
        editor.focus();
        document.execCommand('insertHTML', false, '<img src="' + finalSrc + '" />');
        
        saveStatus.textContent = '抓取成功';
        saveStatus.style.color = '#22c55e';
        setTimeout(() => {
          if (saveStatus.textContent === '抓取成功') {
            saveStatus.classList.remove('show');
          }
        }, 2000);

        handleSave();
      } else {
        const path = e.composedPath();
        if (!path.includes(container)) {
          e.preventDefault();
          e.stopPropagation();
          exitCaptureMode();
        }
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        exitCaptureMode();
      }
    };

    captureBtn.addEventListener('click', (e) => {
      if (isCaptureMode) {
        exitCaptureMode();
      } else {
        isCaptureMode = true;
        captureBtn.classList.add('active');
        
        const style = document.createElement('style');
        style.id = 'hedra-capture-mode-styles';
        style.textContent = 'img.hedra-capture-hover { outline: 4px solid #3b82f6 !important; outline-offset: 4px !important; cursor: crosshair !important; box-shadow: 0 0 20px rgba(59, 130, 246, 0.8) !important; filter: brightness(1.15) !important; transition: all 0.15s ease !important; } img { cursor: crosshair !important; }';
        document.documentElement.appendChild(style);

        const banner = document.createElement('div');
        banner.id = 'hedra-capture-banner';
        banner.style.position = 'fixed';
        banner.style.top = '20px';
        banner.style.left = '50%';
        banner.style.transform = 'translateX(-50%) translateY(-50px)';
        banner.style.opacity = '0';
        banner.style.zIndex = '2147483647';
        banner.style.background = 'rgba(37, 99, 235, 0.95)';
        banner.style.color = '#ffffff';
        banner.style.padding = '12px 24px';
        banner.style.borderRadius = '30px';
        banner.style.boxShadow = '0 10px 25px rgba(37, 99, 235, 0.4)';
        banner.style.fontSize = '14px';
        banner.style.fontWeight = '600';
        banner.style.pointerEvents = 'none';
        banner.style.transition = 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)';
        banner.style.display = 'flex';
        banner.style.alignItems = 'center';
        banner.style.gap = '8px';
        banner.innerHTML = '<span>📷</span> <span><strong>图片抓取模式已开启</strong>：请直接点击网页中需要抓取的图片（按 Esc 键退出）</span>';
        document.body.appendChild(banner);
        
        setTimeout(() => {
          banner.style.transform = 'translateX(-50%) translateY(0)';
          banner.style.opacity = '1';
        }, 50);
        
        document.addEventListener('mouseover', onMouseOver, true);
        document.addEventListener('mouseout', onMouseOut, true);
        document.addEventListener('click', onClick, true);
        document.addEventListener('keydown', onKeyDown, true);
      }
      e.stopPropagation();
    });
  }

  // 确保在 DOM 准备就绪时运行
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    initNoteHelper();
  } else {
    document.addEventListener('DOMContentLoaded', initNoteHelper);
  }
})();
`;

// 保存当前正在活跃的 CDP 浏览器 Session
const activeCdpSessions: Map<string, any> = new Map();

// 辅助方法：以 HTTP/HTTPS 请求的形式抓取图片并转化为 base64 Buffer (避开 CORS 限制)
function downloadImageAsBase64(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const reqFn = url.startsWith('https:') ? httpsRequest : httpRequest;
      const req = reqFn(url, { method: 'GET', timeout: 10000 }, (res) => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          const chunks: any[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const contentType = res.headers['content-type'] || 'image/png';
            resolve(`data:${contentType};base64,${buffer.toString('base64')}`);
          });
        } else {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    } catch (e) {
      resolve(null);
    }
  });
}

/**
 * 直接向现有的 Playwright BrowserContext 注入备注辅助工具
 */
export async function injectNoteHelperToContext(context: any, identifier: { email?: string; systemDir?: string }) {
  try {
    // 1. 注册获取备注逻辑
    await context.exposeFunction('getNoteFromPage', async () => {
      try {
        if (identifier.email) {
          const accounts = await db.Account.getAllAccounts();
          const account = accounts.find((a) => a.email === identifier.email);
          if (account) {
            const meta = getAccountMeta([account.id])[account.id];
            return meta?.note || '';
          }
        } else if (identifier.systemDir) {
          const k = `sys:${identifier.systemDir}`;
          const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { note: '' };
          return prev.note || '';
        }
      } catch (e) {
        logger.error('CDP exposeFunction [getNoteFromPage] error:', e);
      }
      return '';
    });

    // 2. 注册保存备注逻辑
    await context.exposeFunction('saveNoteFromPage', async (note: string) => {
      try {
        if (identifier.email) {
          const accounts = await db.Account.getAllAccounts();
          const account = accounts.find((a) => a.email === identifier.email);
          if (account) {
            setAccountMeta(account.id, { note });
            IPC.send('accountMetaChange', account.id);
            IPC.send('accountDataChange');
            logger.info(`[injectNoteHelperToContext] Note saved for account: ${identifier.email}`);
          }
        } else if (identifier.systemDir) {
          const k = `sys:${identifier.systemDir}`;
          const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
          const next = { ...prev, note };
          lowDb.set(`accountMeta.${k}`, next).write();
          IPC.send('accountDataChange');
          logger.info(`[injectNoteHelperToContext] Note saved for system profile: ${identifier.systemDir}`);
        }
      } catch (e) {
        logger.error('CDP exposeFunction [saveNoteFromPage] error:', e);
      }
    });

    // 3. 注册抓取网页图片为 base64 的逻辑
    await context.exposeFunction('fetchImageAsBase64', async (url: string) => {
      try {
        if (!url || typeof url !== 'string') return null;
        if (url.startsWith('data:')) return url;
        return await downloadImageAsBase64(url);
      } catch (e) {
        logger.error('[fetchImageAsBase64] Failed to fetch:', url, e);
        return null;
      }
    });

    // 3. 注册页面载入前执行的脚本
    await context.addInitScript({
      content: INJECTED_NOTE_SCRIPT,
    });

    // 4. 监听新页面诞生事件，保证手动开启的新 tab 页面一定也能挂载注入初始化脚本并动态追补注入
    const isSkippableInternalUrl = (u: string) =>
      !u ||
      u === 'about:blank' ||
      u.startsWith('chrome:') ||
      u.startsWith('chrome-untrusted:') ||
      u.startsWith('chrome-extension:') ||
      u.startsWith('devtools:');

    context.on('page', (page: any) => {
      // 跳过 Chrome 内部 WebUI 弹窗页（如 chrome://sync-confirmation），避免脚本挂载干扰原生对话框
      try {
        const initialUrl = String(page.url?.() || '');
        if (!initialUrl || (!initialUrl.startsWith('chrome:') && !initialUrl.startsWith('chrome-untrusted:') && !initialUrl.startsWith('chrome-extension:') && !initialUrl.startsWith('devtools:'))) {
          page.addInitScript(INJECTED_NOTE_SCRIPT).catch(() => {});
        }
      } catch {}

      // 实时动态评估函数注入（用于兜底，防范 Chrome 手动创建新标签页导航时没赶上 page.addInitScript）
      const injectToPage = async () => {
        try {
          const url = String(page.url?.() || '');
          if (!isSkippableInternalUrl(url)) {
            await page.evaluate(INJECTED_NOTE_SCRIPT).catch(() => {});
          }
        } catch {}
      };

      page.on('framenavigated', (frame: any) => {
        if (frame === page.mainFrame()) {
          injectToPage();
        }
      });
      page.on('domcontentloaded', injectToPage);
    });

    // 5. 兜底：对当前已打开的页面进行即时载入
    const pages = context.pages();
    for (const page of pages) {
      try {
        const u = String(page.url?.() || '');
        if (!isSkippableInternalUrl(u)) {
          await page.evaluate(INJECTED_NOTE_SCRIPT).catch(() => {});
        }
      } catch {}
    }
  } catch (error) {
    logger.error('[injectNoteHelperToContext] Error injecting note helper:', error);
  }
}

/**
 * 链接一个 CDP 并挂载备注服务（用于非自动化启动的普通浏览器）
 * @param port 远程调试端口
 * @param identifier 标识（email 或 systemDir）
 */
export async function attachNoteHelperToCdp(
  port: number,
  identifier: { email?: string; systemDir?: string },
  targetUrl?: string,
) {
  const key = `${port}_${identifier.email || identifier.systemDir}`;
  if (activeCdpSessions.has(key)) {
    logger.info(`[attachNoteHelperToCdp] CDP Note Helper already active for key ${key}`);
    return;
  }

  logger.info(`[attachNoteHelperToCdp] Connecting to CDP port ${port} with ID:`, identifier);
  
  // 延迟连接以确保浏览器已经正常启动并开启监听
  await new Promise((resolve) => setTimeout(resolve, 1500));

  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: 15_000,
    });

    const context = browser.contexts()[0];
    if (!context) {
      logger.warn('[attachNoteHelperToCdp] No browser context available.');
      return;
    }

    activeCdpSessions.set(key, { browser, context });

    await injectNoteHelperToContext(context, identifier);

    // 如果指定了目标 URL，在完成初始化和注入脚本后执行页面导航。
    // 这能确保 addInitScript 能够在新载入页面及其所有子 iframe 中从一开始就正常工作。
    if (targetUrl && targetUrl !== 'about:blank') {
      const pages = context.pages();
      const page = pages[0] || (await context.newPage());
      logger.info(`[attachNoteHelperToCdp] Navigating first tab to: ${targetUrl}`);
      await page.goto(targetUrl).catch((err) => {
        logger.error(`[attachNoteHelperToCdp] Navigation to ${targetUrl} failed: ${err.message}`);
      });
    }

    // 监听断开连接，清理 Session
    browser.on('disconnected', () => {
      logger.info(`[attachNoteHelperToCdp] Browser disconnected for key ${key}`);
      activeCdpSessions.delete(key);
    });

  } catch (error) {
    logger.error(`[attachNoteHelperToCdp] Failed to attach CDP for port ${port}:`, error);
  }
}
