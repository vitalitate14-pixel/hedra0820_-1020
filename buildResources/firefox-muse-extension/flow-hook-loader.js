/* eslint-disable no-undef */
/**
 * 在 document_start 阶段将 flow-page-hook.js 注入到 https://flow.google.com/* 页面主世界。
 * Firefox MV2 中通过 browser.runtime.getURL 注入的 moz-extension:// 外链脚本不受页面 CSP 限制，
 * 且本地加载速度远快于远程 Angular bundle，确保在 default_AiSandboxAngularFrontend 初始化前完成 Proxy 挂载。
 */
(() => {
  try {
    const url = browser.runtime.getURL('flow-page-hook.js');
    const s = document.createElement('script');
    s.src = url;
    s.async = false;
    s.onload = () => {
      try { s.remove(); } catch {}
    };
    const root = document.documentElement || document.head || document;
    if (root) {
      root.prepend(s);
    }
  } catch {}
})();
