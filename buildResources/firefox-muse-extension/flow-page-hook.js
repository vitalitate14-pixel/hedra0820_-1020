/* eslint-disable no-undef */
/**
 * Flow Page Hook (MAIN world, injected at document_start on https://flow.google.com/*)
 *
 * 借鉴参考插件对 Flow Angular 前端的轻量级钩子，仅在页面主世界捕获核心实例与方法，
 * 不篡改 window.fetch / XMLHttpRequest（网络监听仍由扩展层 webRequest.filterResponseData 无侵入完成）：
 *  1) promptBoxInstance.submit({ isTrusted: true }) —— 解决 Firefox 下合成点击被 Flow isTrusted 校验拦截的问题
 *  2) pageInstance / stateStore —— 支持精准写入提示词信号、查询项目已上传素材库、直接挂载/上传参考图（零弹窗、零重复上传）
 *  3) UPSAMPLE_IMAGE mutationFn —— 支持直接触发 2K/4K 高清重塑并获取高清图链接（无需悬停点菜单）
 *  4) Web Locks + 本地回环 DataChannel 保活 —— 防止后台标签页在多账号并发时被浏览器冻结
 */
(() => {
  if (window.__flowCueHookInstalled) return;
  try {
    Object.defineProperty(window, '__flowCueHookInstalled', {
      value: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    window.__flowCueHookInstalled = true;
  }

  let pageInst = null;
  let promptBoxInst = null;
  let upsampleFn = null;
  let upsampleIdKey = null;
  let upsampleResKey = null;
  let upsample2kVal = 1;
  let upsample4kVal = 2;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function parseUpsampleBlock(blockSrc) {
    const pairs = blockSrc.match(/\w+\s*:\s*\w+/g) || [];
    let resKey = null;
    let resVal = null;
    let idKey = null;
    for (const pair of pairs) {
      const [k, v] = pair.split(':').map((s) => s.trim());
      if (!k || !v) continue;
      if (/^\d+$/.test(v)) {
        resKey = k;
        resVal = Number(v);
      } else if (k !== 'description' && k !== 'resolution') {
        idKey = k;
      }
    }
    return { resKey, resVal, idKey };
  }

  function wrapAngularExport(fn) {
    if (typeof fn !== 'function') return fn;
    try {
      const src = fn.toString();
      if (src.startsWith('class')) {
        if (src.includes('("pageContainer"') && src.includes('("tilesContainer"')) {
          const Base = fn;
          return class extends Base {
            constructor(...args) {
              super(...args);
              pageInst = this;
              // SPA 路由切换 / 新建项目时会构造全新 pageInst，必须同步清空旧实例缓存，
              // 否则 getLibraryGetter / getSelectImageFn / getStateStore 会一直读到已销毁的旧页面！
              cachedStateStore = null;
              cachedPromptSignal = null;
              cachedLibraryGetter = null;
              cachedSelectImageFn = null;
              cachedUploadFn = null;
              cachedSelectedRefsGetter = null;
            }
          };
        }
        if (src.includes('this.references().length')) {
          const Base = fn;
          return class extends Base {
            constructor(...args) {
              super(...args);
              promptBoxInst = this;
            }
          };
        }
      } else if (/function\(\w+,\w+\)\{return \w+\[\w+\]=\w+\}/.test(src)) {
        const orig = fn;
        return function (a, c) {
          if (typeof c === 'function') {
            try {
              const s = c.toString();
              if (s.includes('resolution') && s.includes('case "2K":')) {
                const m2k = s.match(/case\s+"2K":[^;]+\{[^}]+\}/);
                if (m2k) {
                  const parsed = parseUpsampleBlock(m2k[0]);
                  if (parsed.resKey) {
                    upsampleResKey = parsed.resKey;
                    if (typeof parsed.resVal === 'number') upsample2kVal = parsed.resVal;
                  }
                  if (parsed.idKey) upsampleIdKey = parsed.idKey;
                }
                const m4k = s.match(/case\s+"4K":[^;]+\{[^}]+\}/);
                if (m4k) {
                  const parsed4 = parseUpsampleBlock(m4k[0]);
                  if (typeof parsed4.resVal === 'number') upsample4kVal = parsed4.resVal;
                }
              }
            } catch {}
          }
          return orig.call(this, a, c);
        };
      } else if (src.includes('().getCurrentResult()')) {
        const orig = fn;
        return function (a) {
          if (typeof a === 'function') {
            try {
              const cfg = a();
              if (cfg && Array.isArray(cfg.mutationKey) && cfg.mutationKey[0] === 'UPSAMPLE_IMAGE' && typeof cfg.mutationFn === 'function') {
                upsampleFn = cfg.mutationFn;
              }
            } catch {}
          }
          return orig.apply(this, arguments);
        };
      }
    } catch {}
    return fn;
  }

  try {
    const baseObj = window.default_AiSandboxAngularFrontend ?? {};
    window.default_AiSandboxAngularFrontend = new Proxy(baseObj, {
      set(target, prop, value, receiver) {
        const wrapped = wrapAngularExport(value);
        return Reflect.set(target, prop, wrapped, receiver);
      },
    });
  } catch {}

  // ───────── Angular 内部辅助解析器 ─────────
  let cachedStateStore = null;
  let cachedPromptSignal = null;
  let cachedLibraryGetter = null;
  let cachedSelectImageFn = null;
  let cachedUploadFn = null;
  let cachedSelectedRefsGetter = null;

  function getStateStore() {
    if (!pageInst) return null;
    if (cachedStateStore) return cachedStateStore;
    try {
      for (const k in pageInst) {
        const v = pageInst[k];
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const keys = Object.keys(v);
          if (keys.includes('firstFrame') && keys.includes('aspectRatio')) {
            cachedStateStore = v;
            break;
          }
        }
      }
    } catch {}
    return cachedStateStore;
  }

  function findSignalInStore(predicate) {
    const store = getStateStore();
    if (!store) return null;
    for (const k in store) {
      const fn = store[k];
      if (typeof fn === 'function' && typeof fn.set === 'function' && typeof fn.update === 'function') {
        try {
          if (predicate(fn())) return fn;
        } catch {}
      }
    }
    return null;
  }

  function getPromptSignal() {
    if (cachedPromptSignal) return cachedPromptSignal;
    cachedPromptSignal = findSignalInStore((val) => {
      if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
      const vals = Object.values(val);
      return vals.length === 1 && Array.isArray(vals[0]);
    });
    return cachedPromptSignal;
  }

  function getLibraryGetter() {
    if (!pageInst) return null;
    if (cachedLibraryGetter) return cachedLibraryGetter;
    try {
      const protoSrc = Object.getPrototypeOf(pageInst.constructor).toString();
      const mIdx = protoSrc.match(/\?\s*\[\.\.\.[\s\S]+filters/)?.index;
      if (typeof mIdx === 'number' && mIdx >= 0) {
        const matches = [...protoSrc.matchAll(/this\.(\w+)=/g)];
        let propName = '';
        for (let i = 0; i < matches.length; i++) {
          if (matches[i].index > mIdx) {
            propName = matches[i - 1]?.[1] || '';
            break;
          }
        }
        if (propName && typeof pageInst[propName] === 'function') {
          cachedLibraryGetter = pageInst[propName].bind(pageInst);
        }
      }
    } catch {}
    return cachedLibraryGetter;
  }

  function getLibraryItems() {
    const getter = getLibraryGetter();
    if (!getter) return [];
    try {
      const list = getter();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function getSelectImageFn() {
    if (!pageInst) return null;
    if (cachedSelectImageFn) return cachedSelectImageFn;
    try {
      const tokens = ['VIDEO_FRAMES', 'VIDEO_REFERENCES', 'VIDEO_TILE_REFERENCE'];
      const proto = Object.getPrototypeOf(Object.getPrototypeOf(pageInst));
      for (const k of Reflect.ownKeys(proto)) {
        if (k === 'constructor' || typeof k !== 'string') continue;
        const fn = pageInst[k];
        if (typeof fn === 'function') {
          try {
            const s = fn.toString();
            if (tokens.every((t) => s.includes(t))) {
              cachedSelectImageFn = fn.bind(pageInst);
              break;
            }
          } catch {}
        }
      }
    } catch {}
    return cachedSelectImageFn;
  }

  function getUploadFn() {
    if (!pageInst) return null;
    if (cachedUploadFn) return cachedUploadFn;
    try {
      let uploaderProp = '';
      for (const k of Object.keys(pageInst)) {
        const fn = pageInst[k];
        if (typeof fn === 'function') {
          try {
            if (fn.toString().includes('mutate')) continue;
            const res = fn();
            if (res && res.source && res.accept) {
              uploaderProp = k;
              break;
            }
          } catch {}
        }
      }
      if (!uploaderProp) return null;
      const uploaderObj = pageInst[uploaderProp]();
      const proto = Object.getPrototypeOf(uploaderObj);
      for (const k of Reflect.ownKeys(proto)) {
        if (k === 'constructor' || typeof k !== 'string') continue;
        const m = uploaderObj[k];
        if (typeof m === 'function') {
          try {
            if (m.toString().includes('Failed to upload media')) {
              cachedUploadFn = (files) => pageInst[uploaderProp]()[k]({ files });
              break;
            }
          } catch {}
        }
      }
    } catch {}
    return cachedUploadFn;
  }

  function getSelectedRefs() {
    const store = getStateStore();
    if (!store) return [];
    if (!cachedSelectedRefsGetter) {
      try {
        const m = store.constructor.toString().match(/this\.(\w+)=[^;]+\(\[\]\);/);
        if (m && m[1] && typeof store[m[1]] === 'function') {
          cachedSelectedRefsGetter = store[m[1]];
        }
      } catch {}
    }
    try {
      const v = cachedSelectedRefsGetter ? cachedSelectedRefsGetter() : [];
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }

  function isAssetLoading(asset) {
    if (!asset || typeof asset !== 'object') return true;
    if (asset.isLoading === true || asset.loading === true || asset.uploading === true || asset.isUploading === true) {
      return true;
    }
    const st = String(asset.status || asset.state || asset.uploadState || '').toUpperCase();
    if (st && /(LOAD|UPLOAD|PEND|PROCESS|IN_PROGRESS)/.test(st)) return true;
    return false;
  }

  function scanAssetUrls(asset, depth = 0, seen = new Set()) {
    let hasHttps = false;
    let hasBlob = false;
    if (!asset || typeof asset !== 'object' || depth > 4 || seen.has(asset)) {
      return { hasHttps, hasBlob };
    }
    seen.add(asset);
    try {
      const vals = Array.isArray(asset) ? asset : Object.values(asset);
      for (const v of vals) {
        if (typeof v === 'string') {
          if (v.startsWith('https://')) hasHttps = true;
          else if (v.startsWith('blob:')) hasBlob = true;
        } else if (v && typeof v === 'object') {
          const sub = scanAssetUrls(v, depth + 1, seen);
          if (sub.hasHttps) hasHttps = true;
          if (sub.hasBlob) hasBlob = true;
        }
        if (hasHttps) break;
      }
    } catch {}
    return { hasHttps, hasBlob };
  }

  function findMatchesInLibrary(items, fileName) {
    const targetLower = String(fileName || '').trim().toLowerCase();
    const targetStem = targetLower.replace(/\.[^.]+$/, '');
    if (!targetLower || !Array.isArray(items)) return { ready: null, candidate: null, any: null };
    const matched = items.filter((it) => {
      const dn = String(it?.displayName || '').trim().toLowerCase();
      if (!dn) return false;
      return dn === targetLower || dn === targetStem || dn.replace(/\.[^.]+$/, '') === targetStem;
    });
    if (!matched.length) return { ready: null, candidate: null, any: null };
    // 1) 强就绪：非 loading 且带真实 https 图片 URL（绝不会是转圈占位）
    const readyWithUrl = matched.find((it) => {
      if (isAssetLoading(it)) return false;
      const u = scanAssetUrls(it);
      return u.hasHttps;
    });
    if (readyWithUrl) return { ready: readyWithUrl, candidate: readyWithUrl, any: matched[0] };
    // 2) 候选就绪：非 loading 且无 blob 占位且有 id（仅在确认后通过 selectFn 安全探测，绝不因此重复上传）
    const candidate = matched.find((it) => {
      if (isAssetLoading(it)) return false;
      const u = scanAssetUrls(it);
      return !u.hasBlob && Boolean(it?.id);
    }) || null;
    return { ready: null, candidate, any: matched[0] };
  }

  function isAssetSelected(asset) {
    const refs = getSelectedRefs();
    if (!refs.length || !asset) return false;
    const vals = Object.values(asset);
    return refs.some((r) => r && r.id && vals.includes(r.id));
  }

  // ───────── 后台保活（Web Locks + 本地回环 DataChannel） ─────────
  function startAntiFreeze() {
    try {
      if (navigator.locks && typeof navigator.locks.request === 'function') {
        navigator.locks
          .request('__flowcue_bg_keep_awake__', { mode: 'shared' }, () => new Promise(() => {}))
          .catch(() => {});
      }
    } catch {}
    try {
      if (typeof window.RTCPeerConnection === 'function') {
        const pc1 = new RTCPeerConnection();
        const pc2 = new RTCPeerConnection();
        pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate).catch(() => {}); };
        pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate).catch(() => {}); };
        const dc = pc1.createDataChannel('__flowcue_ka__');
        dc.onopen = () => {
          setInterval(() => {
            if (dc.readyState === 'open') {
              try { dc.send('p'); } catch {}
            }
          }, 30000);
        };
        pc1.createOffer()
          .then((offer) => pc1.setLocalDescription(offer).then(() => pc2.setRemoteDescription(offer)))
          .then(() => pc2.createAnswer())
          .then((ans) => pc2.setLocalDescription(ans).then(() => pc1.setRemoteDescription(ans)))
          .catch(() => {});
      }
    } catch {}
  }
  startAntiFreeze();

  // ───────── 暴露给扩展脚本的 JSON 协议接口（避免 XrayVision 跨世界对象访问限制） ─────────
  const api = {
    statusJson() {
      const store = getStateStore();
      return JSON.stringify({
        ok: true,
        hasPage: Boolean(pageInst),
        hasPromptBox: Boolean(promptBoxInst),
        hasSubmit: Boolean(promptBoxInst && typeof promptBoxInst.submit === 'function'),
        hasStateStore: Boolean(store),
        hasPromptSignal: Boolean(getPromptSignal()),
        hasLibrary: Boolean(getLibraryGetter()),
        hasSelectImage: Boolean(getSelectImageFn()),
        hasUpload: Boolean(getUploadFn()),
        hasUpsample: Boolean(upsampleFn && upsampleIdKey && upsampleResKey),
        upsampleKeys: { id: upsampleIdKey, res: upsampleResKey, v2k: upsample2kVal, v4k: upsample4kVal },
      });
    },

    clearRefsJson() {
      try {
        const store = getStateStore();
        if (store && typeof store.clear === 'function') {
          store.clear();
          return JSON.stringify({ ok: true });
        }
        return JSON.stringify({ ok: false, error: 'no_state_store' });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e?.message || e) });
      }
    },

    setPromptJson(text) {
      try {
        const sig = getPromptSignal();
        if (!sig) return JSON.stringify({ ok: false, error: 'no_prompt_signal' });
        const cur = sig();
        const key = Object.keys(cur || {})[0];
        if (!key) return JSON.stringify({ ok: false, error: 'no_prompt_key' });
        sig.set({ [key]: [{ type: 'text', content: String(text || '') }] });
        return JSON.stringify({ ok: true, method: 'angular_signal' });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e?.message || e) });
      }
    },

    submitJson() {
      try {
        if (!promptBoxInst || typeof promptBoxInst.submit !== 'function') {
          return JSON.stringify({ ok: false, error: 'no_prompt_box_instance' });
        }
        promptBoxInst.submit({ isTrusted: true });
        return JSON.stringify({ ok: true, method: 'promptBox_submit_trusted' });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e?.message || e) });
      }
    },

    listLibraryJson() {
      try {
        const items = getLibraryItems().map((it) => ({
          id: String(it?.id || ''),
          displayName: String(it?.displayName || ''),
          type: String(it?.type || ''),
        }));
        return JSON.stringify({ ok: true, items });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e?.message || e), items: [] });
      }
    },

    async attachOrUploadImageJson(fileName, mimeType, base64Data) {
      let didTriggerUpload = false;
      try {
        const selectFn = getSelectImageFn();
        const libGetter = getLibraryGetter();
        if (!selectFn || !libGetter) {
          return JSON.stringify({ ok: false, fallback: true, error: 'hook_missing_upload_or_select' });
        }

        const beforeChips = document.querySelectorAll('flow-image-ingredient-chip').length;
        const trySelectAsset = async (targetAsset, waitMs = 1800) => {
          if (!targetAsset) return false;
          try {
            selectFn(targetAsset);
          } catch {
            return false;
          }
          const dl = Date.now() + waitMs;
          while (Date.now() < dl) {
            await sleep(220);
            const curChips = document.querySelectorAll('flow-image-ingredient-chip').length;
            if (curChips > beforeChips || isAssetSelected(targetAsset)) return true;
          }
          return false;
        };

        const checkUploadToastError = () => {
          try {
            const toastTxt = Array.from(document.querySelectorAll('[role="alert"], [role="status"], .mat-mdc-snack-bar-container, simple-snack-bar'))
              .map((n) => (n.innerText || n.textContent || '').trim())
              .filter(Boolean)
              .join(' ');
            if (!toastTxt) return null;
            if (/拒绝上传|违反|政策|名人|公众人物|未成年|无法使用此图片|violat|policy|prominent|unsafe|harmful/i.test(toastTxt)) {
              return { errorKind: 'upload_policy', error: 'Flow 拒绝上传参考图：' + toastTxt.slice(0, 140) };
            }
            if (/上传失败|无法上传|上传出错|文件过大|不支持.*格式|Failed to upload|Upload failed|Unable to upload|File too large/i.test(toastTxt)) {
              return { errorKind: 'other', error: 'Flow 提示参考图上传失败：' + toastTxt.slice(0, 140) };
            }
          } catch {}
          return null;
        };

        const waitUntilReadyOrAttached = async (maxWaitMs) => {
          const startedAt = Date.now();
          const deadline = startedAt + maxWaitMs;
          let lastProbeAt = 0;
          while (Date.now() < deadline) {
            await sleep(700);
            const toastErr = checkUploadToastError();
            if (toastErr) {
              return { asset: null, attached: false, match: findMatchesInLibrary(getLibraryItems(), fileName), toastErr };
            }
            const curItems = getLibraryItems();
            const curMatch = findMatchesInLibrary(curItems, fileName);
            if (curMatch.ready) {
              return { asset: curMatch.ready, attached: false, match: curMatch, toastErr: null };
            }
            // 若暂无 https URL 但非 loading 且带 id，等待至少 2.4s 后每 3s 安全试挂载一次（绝不重复上传）
            if (curMatch.candidate && Date.now() - startedAt >= 2400 && Date.now() - lastProbeAt >= 3000) {
              lastProbeAt = Date.now();
              const okNow = await trySelectAsset(curMatch.candidate, 1200);
              if (okNow) {
                return { asset: curMatch.candidate, attached: true, match: curMatch, toastErr: null };
              }
            }
          }
          const finalMatch = findMatchesInLibrary(getLibraryItems(), fileName);
          return { asset: finalMatch.ready, attached: false, match: finalMatch, toastErr: null };
        };

        let items = getLibraryItems();
        let match = findMatchesInLibrary(items, fileName);
        let asset = match.ready;
        let reused = Boolean(asset || match.any);
        let alreadyAttached = false;
        let uploadErr = '';

        if (!asset && match.candidate) {
          // 已有候选条目（非 loading）：先直接轻试挂载一次
          if (await trySelectAsset(match.candidate, 1600)) {
            asset = match.candidate;
            alreadyAttached = true;
          }
        }

        if (!asset && match.any) {
          // 同名图已经在项目素材库中处于上传转圈态：严禁再次触发上传，耐心等待现有条目就绪（最长 120 秒）！
          const waited = await waitUntilReadyOrAttached(120000);
          asset = waited.asset;
          alreadyAttached = waited.attached;
          match = waited.match;
          if (!asset) {
            return JSON.stringify({
              ok: false,
              fallback: false,
              errorKind: waited.toastErr?.errorKind || 'other',
              error: waited.toastErr?.error || ('参考图已在素材库持续转圈超时（120秒未就绪，已禁止重复上传）：' + fileName),
            });
          }
        } else if (!asset) {
          const uploadFn = getUploadFn();
          if (!uploadFn) {
            return JSON.stringify({ ok: false, fallback: true, error: 'hook_missing_upload_fn' });
          }
          const bin = atob(String(base64Data || ''));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const file = new File([bytes], fileName, { type: mimeType || 'image/png', lastModified: Date.now() });
          didTriggerUpload = true;
          try {
            await uploadFn([file]);
          } catch (ue) {
            uploadErr = String(ue?.message || ue || '');
            if (/拒绝|违反|政策|名人|公众人物|未成年|violat|policy|prominent|unsafe|harmful/i.test(uploadErr)) {
              return JSON.stringify({
                ok: false,
                fallback: false,
                errorKind: 'upload_policy',
                error: 'Flow 拒绝上传参考图：' + uploadErr.slice(0, 140),
              });
            }
          }
          // 检查页面是否有政策拒绝或明确上传失败 toast
          const earlyToastErr = checkUploadToastError();
          if (earlyToastErr) {
            return JSON.stringify({
              ok: false,
              fallback: false,
              errorKind: earlyToastErr.errorKind,
              error: earlyToastErr.error,
            });
          }
          // 等待上传完成并变为就绪态（最长 120 秒；严禁失败后回退到 DOM 二次上传！）
          const waited = await waitUntilReadyOrAttached(120000);
          asset = waited.asset;
          alreadyAttached = waited.attached;
          match = waited.match;
          if (!asset) {
            if (waited.toastErr) {
              return JSON.stringify({
                ok: false,
                fallback: false,
                errorKind: waited.toastErr.errorKind,
                error: waited.toastErr.error,
              });
            }
            const detail = uploadErr ? '（' + uploadErr.slice(0, 100) + '）' : '';
            return JSON.stringify({
              ok: false,
              fallback: false,
              error: match.any
                ? '上传参考图持续转圈超时（120秒未就绪，已禁止重复上传）：' + fileName + detail
                : '上传文件后未出现在素材库（120秒超时）：' + fileName + detail,
            });
          }
        }

        // 挂载到提示词（刚上传完毕时 Angular 状态可能延迟几百毫秒，最多轻试 3 次）
        let attached = alreadyAttached;
        for (let attempt = 0; attempt < 3 && !attached; attempt++) {
          attached = await trySelectAsset(asset, 2400);
          if (!attached && attempt < 2) {
            await sleep(500);
            const fresh = findMatchesInLibrary(getLibraryItems(), fileName);
            if (fresh.ready) asset = fresh.ready;
          }
        }
        if (!attached) {
          return JSON.stringify({
            ok: false,
            fallback: !didTriggerUpload && !match.any,
            error: '参考图未挂载到提示框（可能仍在云端处理或状态异常）：' + fileName,
          });
        }

        return JSON.stringify({
          ok: true,
          reused,
          id: String(asset.id || ''),
          displayName: String(asset.displayName || fileName),
        });
      } catch (e) {
        return JSON.stringify({ ok: false, fallback: !didTriggerUpload, error: String(e?.message || e) });
      }
    },

    async upsampleImageJson(mediaId, resLabel) {
      try {
        if (!upsampleFn || !upsampleIdKey || !upsampleResKey) {
          return JSON.stringify({
            ok: false,
            error: 'no_upsample_hook',
            detail: { hasFn: Boolean(upsampleFn), idKey: upsampleIdKey, resKey: upsampleResKey },
          });
        }
        const resVal = resLabel === '4K' ? upsample4kVal : upsample2kVal;
        const payload = { [upsampleIdKey]: String(mediaId), [upsampleResKey]: resVal };
        const result = await upsampleFn(payload);
        // 提取返回对象里的 https 图片链接或 base64 图片数据（Flow SPrCad/UPSAMPLE_IMAGE 可能返回 URL 或 base64）
        let foundUrl = '';
        let foundBase64 = '';
        const scan = (obj, depth = 0) => {
          if (!obj || depth > 6 || foundUrl || foundBase64) return;
          if (typeof obj === 'string') {
            if (obj.startsWith('https://')) {
              foundUrl = obj;
              return;
            }
            if (obj.startsWith('data:image/') && obj.includes('base64,')) {
              foundBase64 = obj.slice(obj.indexOf('base64,') + 7);
              return;
            }
            if (obj.length > 4000 && /^(?:iVBORw0KGgo|\/9j\/4AAQ|UklGR|R0lGOD)/.test(obj)) {
              foundBase64 = obj;
              return;
            }
            return;
          }
          if (Array.isArray(obj)) {
            for (const x of obj) {
              scan(x, depth + 1);
              if (foundUrl || foundBase64) return;
            }
            return;
          }
          if (typeof obj === 'object') {
            for (const v of Object.values(obj)) {
              scan(v, depth + 1);
              if (foundUrl || foundBase64) return;
            }
          }
        };
        scan(result);
        if (foundUrl) {
          return JSON.stringify({ ok: true, url: foundUrl });
        }
        if (foundBase64) {
          return JSON.stringify({ ok: true, base64: foundBase64 });
        }
        const sample = (() => {
          try { return JSON.stringify(result).slice(0, 220); } catch { return typeof result; }
        })();
        return JSON.stringify({ ok: false, error: 'upsample_no_media', sample });
      } catch (e) {
        return JSON.stringify({ ok: false, error: String(e?.message || e) });
      }
    },
  };

  try {
    Object.defineProperty(window, '__flowCueHook', {
      value: api,
      enumerable: false,
      configurable: true,
    });
  } catch {
    window.__flowCueHook = api;
  }
})();
