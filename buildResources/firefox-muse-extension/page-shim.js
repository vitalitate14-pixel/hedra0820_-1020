/* eslint-disable no-undef */
// 后台标签页保活补丁（document_start，在 Muse 自己的代码运行前执行）
// 实测：Muse 网页依赖 requestAnimationFrame 一帧一帧推进加载；浏览器对后台标签页不刷新画面，
// 导致后台标签页一直卡在转圈、状态不出来，必须手动切过去才继续。
// 这里在页面环境里：① 告诉网页「你在前台」；② 真正处于后台时，用定时器代替画面刷新回调。
// 真正在前台时仍走浏览器原生的 requestAnimationFrame，不影响正常显示。
(() => {
  const realHidden = () => {
    try {
      return document.hidden; // 内容脚本看到的是浏览器真实值（不受下面页面侧改写影响）
    } catch (_) {
      return false;
    }
  };

  try {
    const pw = window.wrappedJSObject;
    if (pw && !pw.__museBgShimInstalled && typeof exportFunction === 'function') {
      const docProto = pw.Document && pw.Document.prototype;
      if (docProto) {
        Reflect.defineProperty(docProto, 'visibilityState', {
          configurable: true,
          get: exportFunction(function () {
            return 'visible';
          }, window),
        });
        Reflect.defineProperty(docProto, 'hidden', {
          configurable: true,
          get: exportFunction(function () {
            return false;
          }, window),
        });
        docProto.hasFocus = exportFunction(function () {
          return true;
        }, window);
      }

      const nativeRaf = pw.requestAnimationFrame;
      const nativeCaf = pw.cancelAnimationFrame;
      const pageSetTimeout = pw.setTimeout;
      const pageClearTimeout = pw.clearTimeout;
      const pagePerf = pw.performance;
      // 后台帧间隔：页面刚打开的前 20 秒用 16ms（约 60 帧/秒，让 Muse 尽快加载完），之后降到 100ms（约 10 帧/秒），
      // 开几十个后台标签页时大幅降低 CPU 占用，同时保证 Muse 仍能持续更新状态与消息
      const shimStartAt = Date.now();
      const bgFrameDelay = () => (Date.now() - shimStartAt < 20000 ? 16 : 100);
      if (typeof nativeRaf === 'function' && typeof pageSetTimeout === 'function') {
        pw.requestAnimationFrame = exportFunction(function (cb) {
          if (!realHidden()) return nativeRaf.call(pw, cb);
          const tid = pageSetTimeout.call(
            pw,
            exportFunction(function () {
              try {
                cb(pagePerf.now());
              } catch (_) {}
            }, window),
            bgFrameDelay(),
          );
          // 用负数区分「定时器代替的帧」，取消时走 clearTimeout
          return -tid;
        }, window);
        pw.cancelAnimationFrame = exportFunction(function (id) {
          if (typeof id === 'number' && id < 0) return pageClearTimeout.call(pw, -id);
          return nativeCaf.call(pw, id);
        }, window);
      }
      pw.__museBgShimInstalled = true;
    }
  } catch (_) {}

  // 拦掉「切到后台」通知，避免网页收到后暂停加载/轮询（切回前台的通知照常放行）
  const stopWhenHidden = (e) => {
    try {
      if (realHidden()) e.stopImmediatePropagation();
    } catch (_) {}
  };
  try {
    document.addEventListener('visibilitychange', stopWhenHidden, true);
    window.addEventListener('visibilitychange', stopWhenHidden, true);
  } catch (_) {}
})();
