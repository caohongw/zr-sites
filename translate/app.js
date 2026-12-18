/* 中睿盛世 离线翻译 iOS PWA
   推理：@huggingface/transformers v4 + onnxruntime-web(WASM)，模型随站点发布、本机运行。
   原文不出设备：页面不向任何翻译接口发请求。
   设计约束：onnxruntime-web 在同一页面内建第二个会话会卡死，所以「一个页面 = 一个语言方向」，
   切换方向时带参数重载页面（模型走 CacheStorage，重载不重新下载）。 */
/* v1.0.37 轻壳优先：运行时（transformers 898 KB + ORT wasm）不再同步导入。
   5 Mbps 移动网下，同步导入要先把 898 KB 下完再解析，整个 app.js 都执行不了 ——
   表现就是「按键按不动、诊断和导出日志也点不进去」。现在页面骨架先跑起来，
   只有真要用端侧推理时才按需拉运行时；在线走云端服务根本不需要它。 */
let pipeline = null;
let env = { backends: { onnx: { wasm: {} } }, fetch: null };
let rtPromise = null;
function loadRT() {
  if (!rtPromise) {
    rtPromise = import('./vendor/zr-transformers-v2.js').then((m) => {
      pipeline = m.pipeline;
      env = m.env;              // 换成真运行时对象，后续所有 env.xxx 写的是它
      configEnv();              // 站点配置（模型源、wasm 路径、线程数）
      installEnvFetch();        // 模型下载看门狗 + 串行化
      BOOT('A 运行时按需导入完成');
      return env;
    }).catch((e) => {
      rtPromise = null;
      try { logStage('运行时导入失败：' + ((e && e.message) || e)); } catch (_) {}
      throw e;
    });
  }
  return rtPromise;
}

/* 启动里程碑（落 localStorage，真机崩溃/重载后还能读回来定位卡在哪一步） */
const BOOT = (m) => { try { localStorage.setItem('zr_boot', ((localStorage.getItem('zr_boot') || '').split('|').slice(-8).join('|') + '|' + new Date().toTimeString().slice(0, 8) + ' ' + m)); } catch (e) {} };
BOOT('A 运行时导入完成');

/* 资源来源（换托管只改这一块）：
   - 运行时 ORT 分片：npmmirror 国内 CDN（CORS *，实测 7～9 MB/s）
   - 模型：ModelScope 魔搭（国内，CORS *，实测 8 MB/s，支持 Range）
   首次加载后全部进浏览器 CacheStorage，之后断网可用。 */
/* ONNX 运行时 wasm（10 MB）放 CDN：surge 对 >5 MB 二进制会截断，不能同源托管；
   而跨域文件 Service Worker 管不到，断网就丢。所以由页面自己把它抓进 CacheStorage，
   再用 blob: URL 交给 ORT（见 ensureOrtWasm），保证端侧推理离线可启动。 */
const ORT_CDN = 'https://cdn.npmmirror.com/packages/@xenova/transformers/2.17.2/files/dist/';
/* 自发包根：与站点同源（surge 不回 Access-Control-Allow-Origin，跨子域会被 CORS 拦；
   同源放 /pack 下既不花钱、也不用账号）。缺点是 surge 到国内的带宽只有 13～50 KB/s，
   拿到更快的托管（如魔搭仓）后，控制台执行 localStorage.setItem('zr_pack_host','https://…/根') 即可切，无需改代码。 */
const ZR_PACK_HOST = (function () {
  try {
    const o = localStorage.getItem('zr_pack_host');
    if (o) return o.replace(/\/+$/, '');
  } catch (e) {}
  return location.origin + '/pack';
})();
/* 离线包文件导入：导入后按 URL 写进 CacheStorage 桶，断网可用、页面升级不重下。对外版无导入入口。 */
const ZR_IMP_KEY = 'zr_imp_v1';
const ZR_IMP_CACHE = 'zr-pack';
const ZR_IMP_ORIGIN = 'https://zr-pack.local';
function zrImpMeta() {
  try { return JSON.parse(localStorage.getItem(ZR_IMP_KEY) || 'null'); } catch (e) { return null; }
}
/* 一份导入记录里可能有多个方向（合集包 v2）；老的单包记录（v1：{dir,files}）也认 */
function zrImpPacks() {
  const m = zrImpMeta();
  if (!m) return [];
  if (Array.isArray(m.packs)) return m.packs;
  if (m.dir && Array.isArray(m.files)) return [{ dir: m.dir, name: m.name || m.dir, files: m.files }];
  return [];
}
/* 包目录去掉 /resolve/main|master 尾巴，作为匹配基准（同一个模型可能被两种路径请求） */
function zrImpBase(dir) { return String(dir || '').replace(/\/+resolve\/+(main|master)$/i, ''); }
/* 把请求路径映射到导入包的缓存键；映射不上返回空串（则走原来的网络路径） */
function zrImpKeyOf(pathname) {
  const p = String(pathname || '');
  const packs = zrImpPacks();
  for (let i = 0; i < packs.length; i++) {
    const pk = packs[i];
    if (!pk || !pk.dir || !pk.files) continue;
    const base = zrImpBase(pk.dir);
    const tail = '/' + base + '/';
    const at = p.indexOf(tail);
    if (at < 0) continue;
    const rel = p.slice(at + tail.length).replace(/^resolve\/+(main|master)\//i, '');
    for (let k = 0; k < pk.files.length; k++) if (pk.files[k].p === rel) return ZR_IMP_ORIGIN + tail + rel;
  }
  return '';
}
/* 只在「模型文件」这类请求上插一脚，页面自身与接口请求原样放行 */
(function zrPatchFetchForImported() {
  if (window.__zrFetchPatched) return;
  window.__zrFetchPatched = true;
  const orig = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url && /\.(onnx|json|spm|bin|txt)$/i.test(url.split('?')[0])) {
        let pn = '';
        try { pn = new URL(url, location.href).pathname; } catch (e) {}
        const key = pn ? zrImpKeyOf(pn) : '';
        if (key) {
          return caches.open(ZR_IMP_CACHE)
            .then(function (c) { return c.match(key); })
            .then(function (r) {
              if (r) { window.__zrImpHit = (window.__zrImpHit || 0) + 1; return r; }
              return orig(input, init);
            })
            .catch(function () { return orig(input, init); });
        }
      }
    } catch (e) {}
    return orig(input, init);
  };
})();
/* 解析并落盘一个离线包文件。用 File.slice 分片构造 Blob，绝不把整个包读进 ArrayBuffer（iOS 会直接杀页） */
async function zrImportPack(file, onStep) {
  if (!file) throw new Error('没有选文件');
  const headLen = Math.min(8 + 1024 * 1024, file.size);
  const head = await file.slice(0, headLen).arrayBuffer();
  if (head.byteLength < 8) throw new Error('文件太小，不是离线包');
  const dv = new DataView(head);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'ZRM1') throw new Error('文件头不对，不是离线包');
  const mlen = dv.getUint32(4, true);
  if (!mlen || mlen > 4 * 1024 * 1024) throw new Error('包清单异常（长度 ' + mlen + '）');
  let manBuf = head;
  if (8 + mlen > head.byteLength) manBuf = await file.slice(0, 8 + mlen).arrayBuffer();
  const man = JSON.parse(new TextDecoder().decode(new Uint8Array(manBuf, 8, mlen)));
  /* 两种清单都认：v2 合集包 {packs:[{dir,files}]}，v1 单包 {dir,files} */
  const packs = Array.isArray(man.packs) ? man.packs
    : (man.dir && Array.isArray(man.files) ? [{ dir: man.dir, name: man.name, files: man.files }] : []);
  if (!packs.length) throw new Error('包清单损坏');
  const c = await caches.open(ZR_IMP_CACHE);
  let off = 8 + mlen;
  const payload = file.size - off;
  let done = 0;
  const meta = { v: 2, name: man.name || packs[0].dir, at: Date.now(), bytes: file.size, packs: [] };
  for (let q = 0; q < packs.length; q++) {
    const pk = packs[q];
    if (!pk || !pk.dir || !Array.isArray(pk.files) || !pk.files.length) throw new Error('清单第 ' + (q + 1) + ' 组不完整');
    const base = zrImpBase(pk.dir);
    const filesMeta = [];
    for (let i = 0; i < pk.files.length; i++) {
      const f = pk.files[i];
      if (!f || !f.p || !f.n) throw new Error('清单项不完整：' + base + ' / ' + (i + 1));
      const blob = file.slice(off, off + f.n, f.t || 'application/octet-stream');
      off += f.n; done += f.n;
      await c.put(ZR_IMP_ORIGIN + '/' + base + '/' + f.p,
        new Response(blob, { headers: { 'Content-Type': f.t || 'application/octet-stream', 'Content-Length': String(f.n) } }));
      filesMeta.push({ p: f.p, n: f.n, t: f.t });
      if (onStep) onStep(done, payload, (q + 1) + '/' + packs.length + ' ' + (pk.name || base) + ' · ' + f.p);
    }
    meta.packs.push({ dir: base, name: pk.name || base, files: filesMeta });
  }
  if (off !== file.size) throw new Error('包长度对不上（应为 ' + off + ' 字节，实际 ' + file.size + '）');
  localStorage.setItem(ZR_IMP_KEY, JSON.stringify(meta));
  /* v1.0.50：导入成功必须同时写 zr_pack_ok，否则界面与诊断都说「没装包」（2026-12-13 真机踩到） */
  try {
    localStorage.setItem('zr_pack_ok', JSON.stringify({
      dir: meta.packs[0].dir, models: meta.packs.map(function (p) { return p.dir; }),
      packs: meta.packs.length, files: meta.packs.reduce(function (a, p) { return a + p.files.length; }, 0),
      at: Date.now(), src: 'import'
    }));
  } catch (e) {}
  return meta;
}
/* 模型源：默认走自建（云端服务/盒子直出，Range + CORS 实测 7～9 MB/s）；
   想回魔搭就在控制台执行 localStorage.setItem('zr_model_host','https://www.modelscope.cn/models')。 */
const ZR_SELF_HOST = (localStorage.getItem('zr_model_host') || 'https://www.modelscope.cn/models').replace(/\/+$/, '');
/* 云端服务推理接口（iOS WebView 内存放不下 113 MB int8 模型，改由云端服务跑；手机只做界面与授权）。
   地址来源三级：localStorage.zr_api > 站点根 probe.json 下发的现役隧道地址 > 下面的兜底值。
   这样隧道地址轮换时，只改站点上的 probe.json，客户机下次打开自动跟随，不用重装。
   想回到「手机本机推理」就执行 localStorage.setItem('zr_mode','device')。 */
const ZR_API_FALLBACK = '';let ZR_API = (localStorage.getItem('zr_api') || ZR_API_FALLBACK).replace(/\/+$/, '');

/* ---------------- 首次安装源分流（国内源 / 境外源） ----------------
   站点根 mirror.json 决定：cn 填了国内镜像根（例如 https://host/mirror），就先探活，
   通且够快就用它装离线包与大模型权重；探不通（国外用户 / 镜像宕机）就保持现状走境外源。
   镜像目录约定：<cn>/mlc/<repo>/resolve/master/...（MLC 权重）、<cn>/hf/<model>/resolve/main/...（Xenova 包）。 */
const MIRROR = { cn: '', cnPack: '', intl: 'https://www.modelscope.cn/models', intlFallback: 'https://hf-mirror.com', useCn: false, ms: -1 };
let mirrorTask = null;
function loadMirror() {
  if (mirrorTask) return mirrorTask;
  mirrorTask = (async () => {
    try {
      const j = await (await fetch('mirror.json?t=' + Date.now(), { cache: 'no-store' })).json();
      if (j && typeof j === 'object') Object.assign(MIRROR, j);
    } catch (e) {}
    if (!MIRROR.cn) { window.__zrMirror = MIRROR; return MIRROR; }
    const t0 = performance.now();
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 1500);
      const r = await fetch(MIRROR.cn.replace(/\/+$/, '') + '/ping', { cache: 'no-store', signal: ctl.signal });
      clearTimeout(timer);
      MIRROR.ms = Math.round(performance.now() - t0);
      MIRROR.useCn = r.ok;
      logStage('镜像探活 ' + (r.ok ? '通' : '不通') + ' ' + MIRROR.ms + 'ms → ' + (r.ok ? '走国内源' : '走境外源'));
    } catch (e) {
      MIRROR.useCn = false;
      logStage('镜像探活失败，走境外源：' + String((e && e.message) || e).slice(0, 60));
    }
    window.__zrMirror = MIRROR;
    return MIRROR;
  })();
  return mirrorTask;
}
loadMirror();

async function discoverApi() {
  try {
    /* 站点偶发 5xx（surge 冷启动/限流）时最多试 3 次，别一次没读到就退回旧域名 */
    let r = null;
    for (let i = 0; i < 3; i++) {
      try {
        r = await fetch('./probe.json?ts=' + Date.now() + '&n=' + i, { cache: 'no-store' });
        if (r.ok) break;
      } catch (e) { r = null; }
      await new Promise((s) => setTimeout(s, 500 * (i + 1)));
    }
    if (!r || !r.ok) return false;
    const j = await r.json();
    const list = [j && j.api, j && j.api2, ZR_API]
      .map((u) => String(u || '').replace(/\/+$/, ''))
      .filter((u, i, a) => u && a.indexOf(u) === i);
    for (const url of list) {
      try {
        const h = await fetch(url + '/health', { cache: 'no-store' });
        if (!h.ok) continue;
        await h.json().catch(() => ({}));
        if (url !== ZR_API) {
          ZR_API = url;
          try { localStorage.setItem('zr_api', url); } catch (e) {}
          BOOT('API 已跟随 probe.json → ' + url);
        }
        return true;
      } catch (e) { /* 换下一条 */ }
    }
    return false;
  } catch (e) { return false; }
}
/* 三种模式（v1.0.41 换挡）：
   auto（默认）——**离线优先**：先本机离线（专用离线包 → 端侧 1.5B），本机没能力或跑不动才走云端服务；
                  走云端服务时再做术语补译，成品统一回填本机记忆；
   srv —— 只用云端服务（200 语种）；device —— 只用本机离线包。 */
const MODE = () => (localStorage.getItem('zr_mode') || 'auto');
const MODE_CN = () => ({ auto: '自动', srv: '云端服务', device: '本机' }[MODE()] || '自动');
/* 云端服务是否活着：先探现役地址，失败再跟随 probe.json 找一次；超时压到 2.5 s，别让用户干等 */
/* v1.0.42：probe.json 置 offline=true 时记住，语音等依赖云端服务的入口直接给人话 */
let MOTHER_OFF = false;
async function motherAlive(timeoutMs) {
  const t = timeoutMs || 2500;
  /* 离线演练开关：probe.json 里 "offline": true 时，一律当云端服务不在线（用于客户机离线验收，
     不必真关云端服务）。改回 false 即恢复，客户机下次打开自动跟随。 */
  try {
    const rj = await fetch('./probe.json?ts=' + Date.now(), { cache: 'no-store' });
    if (rj.ok) {
      const jj = await rj.json().catch(() => null);
      if (jj && jj.offline === true) { MOTHER_OFF = true; BOOT('云端服务离线开关=on（probe.json）'); return false; }
    }
  } catch (e) {}
  const ping = async (u) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), t);
    try {
      const r = await fetch(u + '/health', { cache: 'no-store', signal: ctl.signal });
      return r.ok;
    } catch (e) { return false; } finally { clearTimeout(timer); }
  };
  if (await ping(ZR_API)) return true;
  const ok = await discoverApi();
  return ok ? await ping(ZR_API) : false;
}
/* 云端服务健康探测缓存（v1.0.27）
   auto 模式是「云端服务优先」，若不缓存，云端服务一掉线就变成每句都先等 2.5 s 超时再兜底，
   客户体感是「整个 App 变慢」而不是「云端服务挂了」。做法：探测结果缓存 5 分钟，
   在线就照常走云端服务，离线就 5 分钟内直接本机，不再逐句干等。 */
const SRV_H = { ok: null, at: 0 };
const SRV_TTL = 5 * 60 * 1000;
async function srvHealthy(force) {
  const now = Date.now();
  if (!force && SRV_H.at && now - SRV_H.at < SRV_TTL) return SRV_H.ok;
  let ok = false;
  try { ok = await motherAlive(2500); } catch (e) { ok = false; }
  SRV_H.ok = ok; SRV_H.at = Date.now();
  BOOT('云端服务健康探测: ' + (ok ? '在线' : '离线') + '（结果缓存 5 分钟）');
  return ok;
}
const srvMark = (ok) => { SRV_H.ok = ok; SRV_H.at = Date.now(); };

/* 机型档位自动判定：一套代码，按能力决定能跑多大的离线包。
   S 档（iPhone 15 Pro / 16 这类，Safari 26+ 有 WebGPU、单块显存 ≥400 MB、配额 ≥2 GB）：留位置给 600M 级大模型；
   A 档（无 WebGPU，但配额够）：跑现有 90 MB 级 opus 小包（12 语种互译）；
   B 档（配额紧张/未知）：只建议按语言对下 1 个包。
   判定只用浏览器公开能力，不上报、不改系统设置。 */
let CAPS = null;
async function detectCaps() {
  const c = { webgpu: false, maxBuffer: 0, quota: 0, simd: false, cores: navigator.hardwareConcurrency || 0, at: Date.now() };
  try {
    c.simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch (e) {}
  try { const est = await navigator.storage.estimate(); c.quota = est.quota || 0; } catch (e) {}
  try {
    if (navigator.gpu) {
      const ad = await navigator.gpu.requestAdapter();
      if (ad) {
        c.webgpu = true;
        const L = ad.limits || {};
        c.maxBuffer = L.maxBufferSize || 0;
        c.adapter = (ad.info && (ad.info.description || ad.info.vendor)) || 'apple';
      }
    }
  } catch (e) {}
  c.tier = (c.webgpu && c.maxBuffer >= 4e8 && c.quota >= 2e9) ? 'S' : (c.quota >= 1e9 ? 'A' : 'B');
  return c;
}
function tierText() {
  if (!CAPS) return '本机档位：检测中…';
  const why = 'WebGPU ' + (CAPS.webgpu ? '有' : '无') +
    ' · 单块显存 ' + (CAPS.maxBuffer ? (CAPS.maxBuffer / 1048576).toFixed(0) + ' MB' : '—') +
    ' · 配额 ' + (CAPS.quota ? (CAPS.quota / 1073741824).toFixed(1) + ' GB' : '—');
  const use = CAPS.tier === 'S' ? '可用 1.5B 端侧大模型（约 1.0 GB，覆盖无包语对）' : (CAPS.tier === 'A' ? '用 90 MB 级离线包' : '只按语言对装 1 个包');
  return '本机档位：<b>' + CAPS.tier + '</b>（' + why + '）· ' + use;
}
const MS_HOST = (localStorage.getItem('zr_model_host') || ZR_SELF_HOST).replace(/\/+$/, '');
const MS_TEMPLATE = '{model}/resolve/master';

/* v1.0.37：配置从「模块顶层立即执行」改成「运行时真加载后执行」，
   否则写进的是占位对象，真 env 一到就被覆盖掉。 */
function configEnv() {
  env.allowRemoteModels = true;
  env.remoteHost = MS_HOST;
  env.remotePathTemplate = MS_TEMPLATE;
  env.allowLocalModels = false;            // 本地不再放模型（站点体积从 281MB 降到 ~1MB）
  env.useBrowserCache = true;              // 模型进 CacheStorage，二次打开不再下载
  env.backends.onnx.wasm.wasmPaths = ORT_CDN;
  env.backends.onnx.wasm.numThreads = 1;   // 静态托管无 COOP/COEP，单线程最稳
  env.backends.onnx.wasm.proxy = false;
  BOOT('B 环境变量就绪');
}

/* 屏上运行日志（真机取证用）：iPhone 上既没有 Web Inspector 也没法远程看 console，
   就把关键阶段直接写到页面上，出错时截图即可定位卡在哪一步。 */
const ZRLOG = (() => {
  const el = document.createElement('div');
  el.id = 'zrlog';
  el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99;max-height:132px;overflow:auto;' +
    'background:rgba(0,0,0,.78);color:#7ef29a;font:11px/1.45 ui-monospace,Menlo,monospace;' +
    'padding:4px 6px calc(4px + env(safe-area-inset-bottom));white-space:pre-wrap;display:none';
  const boot = () => { if (!el.isConnected) (document.body || document.documentElement).appendChild(el); };
  /* 日志落盘（localStorage 环形，最近 250 行）：售后最常遇到「用户说刚才报错了」，
     人一刷新就没了。落盘后即使重开页面也能导出当时的现场。 */
  const KEY = 'zr_log_ring';
  const lines = [];
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '[]');
    if (Array.isArray(saved)) lines.push.apply(lines, saved.slice(-250));
  } catch (e) {}
  const flush = () => { try { localStorage.setItem(KEY, JSON.stringify(lines.slice(-250))); } catch (e) {} };
  function push(msg) {
    const t = new Date().toTimeString().slice(0, 8);
    lines.push(t + ' ' + msg);
    if (lines.length > 250) lines.shift();
    flush();
    boot();
    el.style.display = 'block';
    el.textContent = lines.slice(-6).join('\n');
    el.scrollTop = el.scrollHeight;
  }
  push.on = () => { boot(); el.style.display = lines.length ? 'block' : 'none'; };
  push.clear = () => { lines.length = 0; try { localStorage.removeItem(KEY); } catch (e) {} el.textContent = ''; el.style.display = 'none'; };
  push.all = () => lines.slice();
  window.__zrlog = push;
  return push;
})();
window.addEventListener('error', (e) => ZRLOG('JS错误: ' + (e.message || e.type)));
window.addEventListener('unhandledrejection', (e) => ZRLOG('Promise拒绝: ' + ((e.reason && e.reason.message) || e.reason)));
function logStage(m) { try { ZRLOG(m); } catch (e) {} }
/* 启动就报真实壳版本（取自 version.json，别写死 —— 写死过一次，害得真机看不出跑的是新版） */
setTimeout(function () {
  fetch('version.json', { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (j) { logStage('壳 ' + (j.build || '?') + ' · 运行时 V2 非线程 · 等待操作'); })
    .catch(function () { logStage('壳 未知 · 运行时 V2 非线程'); });
}, 0);
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(label + '（超过 ' + Math.round(ms / 1000) + ' s 无进展）')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/* 下载看门狗（真机实测所得）：iOS Safari 的长连接可能被系统/路由静默掐断，
   fetch 既不会 reject 也不会再收到字节，页面就永远停在「模型文件就绪：xxx」
   ——真机上实测表现为：进程 CPU 0%、网卡流量 0 B，进度条 97% 不动。
   这里给 env.fetch 包一层：连续 45 秒没有新字节就 abort 并自动重试，最多 4 次。 */
const IDLE_TIMEOUT_MS = 45000;
const MAX_FETCH_TRIES = 4;
function withWatchdog(baseFetch) {
  return async function watchdogFetch(input, init) {
    const opts = init || {};
    let lastErr = null, built = null;
  const failReasons = [];
    for (let attempt = 1; attempt <= MAX_FETCH_TRIES; attempt++) {
      const ctl = new AbortController();
      let timer = null;
      const arm = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => ctl.abort(new Error('idle-timeout')), IDLE_TIMEOUT_MS);
      };
      const disarm = () => { if (timer) { clearTimeout(timer); timer = null; } };
      arm();
      try {
        const res = await baseFetch(input, Object.assign({}, opts, { signal: ctl.signal }));
        if (!res || !res.ok || !res.body || typeof res.body.getReader !== 'function') {
          disarm();
          return res;
        }
        const reader = res.body.getReader();
        const body = new ReadableStream({
          start() { arm(); },
          async pull(c) {
            try {
              const r = await reader.read();
              if (r.done) { disarm(); c.close(); return; }
              arm();
              c.enqueue(r.value);
            } catch (e) { disarm(); c.error(e); }
          },
          cancel(reason) { disarm(); return reader.cancel(reason); },
        });
        return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
      } catch (e) {
        disarm();
        lastErr = e;
        if (attempt === MAX_FETCH_TRIES) break;
        const secs = IDLE_TIMEOUT_MS / 1000;
        try {
          setStatus(`下载中断（${secs}s 无数据），正在自动重试 ${attempt}/${MAX_FETCH_TRIES}…`);
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
    throw lastErr || new Error('下载失败：网络反复中断，请检查 Wi-Fi 后重试');
  };
}
/* 分段下载（2026-12-12 真机实测所得）：iPhone 上单条 50–113 MB 的直连下载，
   跑到 17% 左右会被系统静默掐断，fetch 永远不 settle，看门狗 45 s 才动一次，
   用户看到的就是「永远停在 17%」。改成按 2 MB 的 Range 分块：每块 20 s 超时、
   失败重试 3 次，块与块之间重新建连，任何一次断流最多丢 2 MB。 */
const RANGE_CHUNK = 2 * 1024 * 1024;
const RANGE_TIMEOUT_MS = 20000;
const RANGE_TRIES = 3;
async function fetchOnce(url, headers, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(new Error('range-timeout')), ms);
  try {
    return await fetch(url, { headers, signal: ctl.signal, cache: 'no-store' });
  } finally { clearTimeout(t); }
}
async function rangeFetch(url, onProgress) {
  const parts = [];
  let got = 0;
  let total = null;
  while (total === null || got < total) {
    const end = got + RANGE_CHUNK - 1;
    let buf = null;
    let whole = false;
    for (let attempt = 1; attempt <= RANGE_TRIES; attempt++) {
      try {
        const res = await fetchOnce(url, { Range: `bytes=${got}-${end}` }, RANGE_TIMEOUT_MS);
        if (res.status === 206) {
          const cr = res.headers.get('content-range') || '';
          const m = /\/(\d+)$/.exec(cr);
          if (m) total = Number(m[1]);
          buf = new Uint8Array(await res.arrayBuffer());
          if (!buf.length) throw new Error('空块');
          break;
        }
        if (res.status === 200) { /* 服务端不支持 Range：直接把这条流交给调用方，别再整份缓冲一遍 */
          return res;
        }
        throw new Error('HTTP ' + res.status);
      } catch (e) {
        if (attempt === RANGE_TRIES) throw new Error('分段下载失败：' + (e && e.message ? e.message : e));
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
    if (!buf) throw new Error('分段下载失败：无数据');
    parts.push(buf);
    got += buf.length;
    if (whole) break;
    if (onProgress && total) onProgress(got, total);
  }
  const out = new Uint8Array(got);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  parts.length = 0;
  return new Response(out, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(got) },
  });
}
const MODEL_FILE_RE = /\.onnx(\?|$)/;
/* 魔搭「网页直链」(/models/<repo>/resolve/master/<file>) 对 Range 一律回 200 全量，
   而同一文件的 API 直链 (/api/v1/models/<repo>/repo?Revision=master&FilePath=<file>)
   实测回 206 + Content-Range + ACAO:*（2.8 MB/s）。所以下载前统一改写成 API 直链，
   分块续传才真正生效。 */
const MS_WEB = /^https:\/\/www\.modelscope\.cn\/models\/(.+?)\/resolve\/master\/(.+)$/;
function msApiUrl(url) {
  return url; /* 2026-12-12 真机实测：魔搭 API 直链不支持 CORS 预检（OPTIONS 回 404），
                 浏览器里带 Range 头必被拦；hf-mirror 在 iPhone 上同样 Load failed。
                 所以放弃 Range 续传，改用「单连接 + 串行下载两个文件」的稳妥路线。 */
}
/* 两个 .onnx 会被 transformers.js 并发请求（encoder + decoder 共 113 MB），
   iPhone 上双长连接 + 双份 ArrayBuffer 直接把 WebContent 顶爆。这里串行化：
   同一时刻只下载一个模型文件，下载完再取下一个。 */
let onnxChain = Promise.resolve();
function serialOnnx(fn) {
  const p = onnxChain.then(fn, fn);
  onnxChain = p.then(() => {}, () => {});
  return p;
}
/* ---------------- 模型仓：一次下载、换源也认（v1.0.39） ----------------
   transformers.js 的 CacheStorage 以「完整 URL」为键，云端服务/魔搭/HF镜像任一换源或换域名，
   同一条权重就变成新键 → 客户被重新下一遍 100 MB。这里按「模型名 + 相对文件路径」
   建一份索引，跨源命中已有缓存，保证同一模型只下一次。 */
const MODEL_URL_RE = /\/(?:models\/)?(Xenova\/[^/]+)\/resolve\/[^/]+\/(.+?)(?:[?#]|$)/i;
let vaultIndex = null;
function vaultKeyOf(url) {
  const m = MODEL_URL_RE.exec(url);
  return m ? (m[1] + '|' + m[2]) : null;
}
async function vaultLookup(url) {
  const key = vaultKeyOf(url);
  if (!key) return null;
  try {
    if (!vaultIndex) {
      vaultIndex = new Map();
      const c = await caches.open('transformers-cache');
      for (const req of await c.keys()) {
        const k = vaultKeyOf(req.url);
        if (k && !vaultIndex.has(k)) vaultIndex.set(k, req.url);
      }
    }
    try { logStage('模型仓索引：' + vaultIndex.size + ' 条（跨源复用，命中即免下载）'); } catch (e) {}
    const hit = vaultIndex.get(key);
    if (!hit) return null;
    const c = await caches.open('transformers-cache');
    const r = await c.match(hit);
    return (r && r.ok) ? r : null;
  } catch (e) { return null; }
}
function vaultForget() { vaultIndex = null; }
try { window.__zrVault = { key: vaultKeyOf, lookup: vaultLookup, reset: vaultForget }; } catch (e) {}

/* 一条缓存是否「真文件」：有实体字节即可。
   v1.0.39 起不再依赖 content-length —— 分块下载拼出来的 Response 常常没这个头，
   以前按 0 判空会被当成「没下完」，逼着客户重下一遍几十 MB。 */
async function cachedFileOk(cache, req) {
  try {
    const r = await cache.match(req);
    if (!r || !r.ok) return false;
    const cl = r.headers.get('content-length');
    if (cl != null && Number(cl) > 0) return true;
    if (cl != null && Number(cl) === 0) return false;
    /* 没有 content-length：只读第一个分块确认非空，绝不整份缓冲 */
    let reader = null;
    try {
      reader = r.clone().body.getReader();
      const { done, value } = await reader.read();
      return !done && !!value && value.length > 0;
    } finally { try { reader && reader.cancel(); } catch (e) {} }
  } catch (e) { return false; }
}

/* 跨源找同一个模型文件：缓存键是完整 URL，换源后路径相同、域名不同 */
async function findCachedModelFile(model, relPath) {
  try {
    const names = await caches.keys();
    for (const n of names) {
      let c; try { c = await caches.open(n); } catch (e) { continue; }
      const want = '/' + String(model) + '/';
      for (const req of await c.keys()) {
        const u = req.url;
        if (u.indexOf(want) < 0) continue;
        if (u.indexOf('/' + String(relPath)) < 0) continue;
        if (await cachedFileOk(c, req)) return { cache: c, req, url: u };
      }
    }
  } catch (e) {}
  return null;
}

function installEnvFetch() {
  const base = (typeof env.fetch === 'function' && env.fetch) || window.fetch.bind(window);
  try {
    const watched = withWatchdog(base);
    env.fetch = async function (input, init) {
      let url = typeof input === 'string' ? input : (input && input.url) || '';
      const mapped = msApiUrl(url);
      if (mapped !== url) {
        input = mapped;
        url = mapped;
      }
      /* v1.0.39：先查本地模型仓，命中就直接给字节，绝不重下 */
      if (MODEL_URL_RE.test(url)) {
        const hit = await vaultLookup(url);
        if (hit) {
          try { logStage('模型仓命中，免下载：' + url.split('/').slice(-1)[0]); } catch (e) {}
          return hit;
        }
      }
      if (MODEL_FILE_RE.test(url) && url.indexOf(ZR_SELF_HOST) !== 0) {
        const name = url.split('FilePath=').pop().split('/').pop().split('?')[0];
        return serialOnnx(() => rangeFetch(url, (got, total) => {
          const pct = Math.round((got / total) * 100);
          try { localStorage.setItem('zr_dl', name + ' ' + pct + '% ' + Math.round(got / 1048576) + '/' + Math.round(total / 1048576) + 'MB @' + new Date().toTimeString().slice(0, 8)); } catch (e) {}
          try {
            if (ui.barIn) ui.barIn.style.width = pct + '%';
            if (ui.bar) ui.bar.style.display = 'block';
            setStatus(`下载模型 ${name} ${pct}%（${Math.round(got / 1048576)}/${Math.round(total / 1048576)} MB · 分块续传）`);
          } catch (e) {}
        }).then((r) => { vaultForget(); return r; }, (e) => { vaultForget(); throw e; }));
      }
      return watched(input, init);
    };
  } catch (e) { console.warn('下载看门狗未挂上', e); }
}


/* 端侧语言包：12 种常用语言，全部以「英语为枢轴」——有直达模型就用直达，没有就 源→英 再 英→目标。
   命名沿用 Xenova 的 ONNX 导出（int8，每向约 90 MB）。缺 en→ko / en→th / en→pt 的官方 ONNX 导出，
   这三种暂时只能当「源语言」离线（目标方向走云端服务）。 */
const DEV_LANG = {
  zho_Hans: 'zh', eng_Latn: 'en', jpn_Jpan: 'ja', fra_Latn: 'fr', deu_Latn: 'de',
  spa_Latn: 'es', rus_Cyrl: 'ru', arb_Arab: 'ar', vie_Latn: 'vi', ita_Latn: 'it',
  nld_Latn: 'nl', ind_Latn: 'id', hin_Deva: 'hi', kor_Hang: 'ko', tha_Thai: 'th', por_Latn: 'pt',
};
const MODELS = {
  'zh>en': 'Xenova/opus-mt-zh-en', 'en>zh': 'Xenova/opus-mt-en-zh',
  'ja>en': 'Xenova/opus-mt-ja-en',
  /* 英→日不自建失败的那条路走：Helsinki opus-mt-en-jap 基座本身质量差（Good morning → 「よいことは朝である」），
     改用 staka/fugumt-en-ja 自行导出 + int8 量化，包体 95.8 MB，作「自发包」托管（ZR-PACK| 前缀）。 */
  'en>ja': 'ZR-PACK|en-ja',
  'fr>en': 'Xenova/opus-mt-fr-en', 'en>fr': 'Xenova/opus-mt-en-fr',
  'de>en': 'Xenova/opus-mt-de-en', 'en>de': 'Xenova/opus-mt-en-de',
  'es>en': 'Xenova/opus-mt-es-en', 'en>es': 'Xenova/opus-mt-en-es',
  'ru>en': 'Xenova/opus-mt-ru-en', 'en>ru': 'Xenova/opus-mt-en-ru',
  'ar>en': 'Xenova/opus-mt-ar-en', 'en>ar': 'Xenova/opus-mt-en-ar',
  'vi>en': 'Xenova/opus-mt-vi-en', 'en>vi': 'Xenova/opus-mt-en-vi',
  'it>en': 'Xenova/opus-mt-it-en', 'en>it': 'Xenova/opus-mt-en-it',
  'nl>en': 'Xenova/opus-mt-nl-en', 'en>nl': 'Xenova/opus-mt-en-nl',
  'id>en': 'Xenova/opus-mt-id-en', 'en>id': 'Xenova/opus-mt-en-id',
  'hi>en': 'Xenova/opus-mt-hi-en', 'en>hi': 'Xenova/opus-mt-en-hi',
  'ko>en': 'Xenova/opus-mt-ko-en', 'th>en': 'Xenova/opus-mt-th-en',
};
/* curDir 存的是 NLLB 码，先折成短码；返回该语言对需要的模型链（1 个=直达，2 个=经英语转）。 */
function deviceModelsFor(dir) {
  const [s, t] = String(dir || '').split('>');
  const a = DEV_LANG[s], b = DEV_LANG[t];
  if (!a || !b || a === 'auto') return [];
  const direct = MODELS[a + '>' + b];
  if (direct) return [direct];
  const hop1 = MODELS[a + '>en'], hop2 = MODELS['en>' + b];
  if (hop1 && hop2) return [hop1, hop2];
  return [];
}
function deviceModels() { return deviceModelsFor(curDir); }
window.__zrModelsFor = deviceModelsFor;   // 诊断用：给定方向返回模型链
function deviceModelId() {   // 兼容旧调用：主模型
  const m = deviceModels();
  return m[0] || '';
}
/* 这个语言对能不能离线 */
function devicePairOk() { return deviceModels().length > 0; }

/* ONNX 运行时 wasm 的离线化：抓进自有 CacheStorage，再交 blob: URL 给 ORT。
   原因：surge 会把 >5 MB 的二进制截断（实测 10 MB 的 wasm 只发出 212 KB，报
   「WebAssembly.Module doesn't parse」）；跨域 CDN 文件又不受 SW 管辖，断网必挂。 */
const ORT_WASM_NAMES = ['ort-wasm-simd.wasm', 'ort-wasm.wasm'];
const ORT_WASM_CACHE = 'zr-ort-wasm';
let ortWasmPaths = null;
async function ensureOrtWasm() {
  if (ortWasmPaths) return ortWasmPaths;
  const map = {};
  for (const name of ORT_WASM_NAMES) {
    const url = ORT_CDN + name;
    let res = null;
    try { const c = await caches.open(ORT_WASM_CACHE); res = await c.match(url); } catch (e) {}
    if (!res || !res.ok) {
      try {
        res = await fetch(url, { cache: 'force-cache' });
        if (res && res.ok) {
          try { const c = await caches.open(ORT_WASM_CACHE); await c.put(url, res.clone()); } catch (e) {}
        }
      } catch (e) { res = null; }
    }
    if (!res || !res.ok) throw new Error('推理运行时文件取不到（' + name + '）：请联网打开一次再试');
    const buf = await res.arrayBuffer();
    map[name] = URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
  }
  ortWasmPaths = map;
  return map;
}
const LANG = { zh: '中文', en: 'English' };

/* ---------------- 200 语种（与安卓同一份 langs.json） ----------------
   真源：ios-pwa\data\langs.json，从安卓 MainActivity.kt 的 languageDisplayNames + nllbLangCodes 抽取，
   200 条 code 与 NLLB tokenizer 词表一一对应。iOS 端只做选择器，模型在云端服务上跑。
   旧的两语种参数 zh/en 保留映射，老链接 ?d=zh>en 仍然可用（不破坏旧入口）。 */
const LEGACY_CODE = { zh: 'zho_Hans', en: 'eng_Latn' };
const DEVICE_PAIR = { 'zho_Hans>eng_Latn': 'zh>en', 'eng_Latn>zho_Hans': 'en>zh' };
let LANGS = [
  { code: 'zho_Hans', name: '普通话 Chinese (Simplified)' },
  { code: 'yue_Hant', name: '粤语 Cantonese' },
  { code: 'eng_Latn', name: '英语 English' },
];
let LNAME = new Map(LANGS.map((x) => [x.code, x.name]));
function lname(c) { return LNAME.get(c) || c || ''; }

/* 把各种写法归一成 src>tgt：'zh>en'、'中文>英文'、'zho_Hans>eng_Latn'、'auto>jpn_Jpan' */
function normPair(d) {
  if (!d) return '';
  const parts = String(d).split('>');
  if (parts.length !== 2) return '';
  const a = LEGACY_CODE[parts[0]] || parts[0];
  const b = LEGACY_CODE[parts[1]] || parts[1];
  if (a === 'auto') return LNAME.has(b) ? 'auto>' + b : '';
  if (!LNAME.has(a) || !LNAME.has(b)) return '';
  return a + '>' + b;
}


const $ = (id) => document.getElementById(id);
const ui = {
  src: $('src'), dst: $('dst'), swap: $('swap'), input: $('input'), out: $('out'),
  go: $('go'), copy: $('copy'), clear: $('clear'), status: $('status'), bar: $('bar'), mic: $('mic'),
  barIn: document.querySelector('#bar > i'), pair: $('pairTag'), state: $('stateTag'),
  net: $('netTag'), prewarm: $('prewarm'), reset: $('reset'), check: $('check'),
  a2hs: $('a2hs'), a2hsClose: $('a2hsClose'),
  tts: $('tts'), guideSel: $('guideSel'), wm: $('wm'),
};
BOOT('C 界面元素就绪');

let pipe = null;
let busy = false;
let curDir = 'zh>en';
let lic = null;          // 授权载荷（试用态为 null）

/* 授权：启动即本地验签；到期或被改动的授权在这里就被拦下，不进入翻译。
   试用态（无授权）全功能开放，到期拦截激活。 */
function applyLic(payload) {
  lic = payload || null;
  renderWatermark();
  if (!lic) return;
  const d = window.ZRLic ? window.ZRLic.daysLeft(lic) : null;
  if (d !== null && d <= 15) {
    setTimeout(() => setStatus(`授权将于 ${lic.exp} 到期（剩 ${d} 天），请及时联系销售续期。`), 1200);
  }
  document.documentElement.dataset.licExp = lic.exp || '';
  document.documentElement.dataset.licCus = lic.cus || '';
  // 授权后立刻把当前方向校正到被允许的方向
  if (typeof applyDir === 'function') applyDir(curDir);
}

(async function bootLic() {
  const L = window.ZRLic;
  if (!L) return;
  const tok = L.saved();
  if (!tok) return;
  const r = await L.verify(tok);
  if (r.ok) {
    applyLic(r.payload);
    preloadModel();
    return;
  }
  /* 只有「被吊销」才真正抹掉授权；设备码不符/到期/格式问题一律保留原授权，
     留给用户或销售处理——绝不能因为一次校验不通过就把客户的授权清空
     （2026-12-10 用户明确要求：清缓存、重装、换入口都不能丢授权）。 */
  const revoked = /吊销|停用/.test(r.reason);
  if (revoked) {
    L.clear();
    setStatus('授权已停用：' + r.reason);
  } else {
    setStatus('授权待确认：' + r.reason + '（授权已保留，可回门口重新校验）');
  }
})();

// 本次刚在门口输入的授权：直接生效，不必刷新
document.addEventListener('zr:unlocked', (e) => { if (e.detail) applyLic(e.detail); preloadModel(); });

/* 空闲预热（2026-12-12 用户提出「为什么显示模型未加载」）：
   以前只有点开翻译才开始建管道，标签一直挂在「模型未加载」上，客户容易误读成坏了。
   现在授权通过后，等页面空闲（最多 5 s）就把模型拉起来，标签依次变「模型预热中」→「模型就绪」，
   首译也不必再等下载；预热失败不影响使用，点「翻译」时会照常再试一次。 */
let preloadStarted = false;
/* 权重是否已经在本机 CacheStorage 里（= 二次打开，只需读盘 30–40 s，不再花流量）。
   2026-12-12：只要已缓存就自动预热，把「读权重」这 39 s 挪到用户打字/看图的时候；
   首装（还没缓存）仍不自动拉 1 GB，避免把 WebContent 顶到内存上限被系统回收。 */
async function weightsCached() {
  try {
    if (!('caches' in window)) return false;
    const keys = await caches.keys();
    return keys.some((k) => /webllm|mlc/i.test(k));
  } catch (e) { return false; }
}
async function preloadModel() {
  if (preloadStarted || pipe) return;
  let force = false;
  try { force = new URLSearchParams(location.search).get('preload') === '1'; } catch (e) {}
  if (!force) {
    if (!CAPS || !CAPS.webgpu) return;          // 没有 WebGPU 就没有“端侧大模型”这回事
    const cached = await weightsCached();
    if (!cached) {
      /* 首装不自动拉 1 GB，但必须让用户看见“还没下”，否则页面看起来像坏的。 */
      if (ui.state && !llmReady) { ui.state.textContent = '大模型未缓存'; ui.state.className = 'tag'; }
      setStatus('本机大模型还没下载：没离线包的方向点「翻译」会自动下（约 1 GB），也可先点下面「预下载本机模型」。');
      return;
    }
  }
  if (preloadStarted || pipe) return;
  preloadStarted = true;
  const run = () => {
    if (pipe) return;
    if (ui.state) { ui.state.textContent = '模型预热中'; ui.state.className = 'tag'; }
    setStatus('正在从本机缓存载入端侧大模型（约 30–40 秒，只读盘、不耗流量）…');
    showBar(true, 1);
    ensurePipe().then(() => {
      showBar(false);
      if (ui.state) { ui.state.textContent = '模型就绪'; ui.state.className = 'tag ok'; }
      setStatus('端侧大模型已就绪：没离线包的语言对现在就能翻。');
    }).catch((e) => {
      showBar(false);
      if (ui.state) { ui.state.textContent = '模型未加载'; ui.state.className = 'tag'; }
      logStage('预热失败（点翻译会再试一次）：' + (e && e.message ? e.message : e));
      preloadStarted = false;
    });
  };
  try {
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 5000 });
    else setTimeout(run, 2500);
  } catch (e) { setTimeout(run, 2500); }
}
/* gate.js 是普通脚本、先于本模块执行，它的 zr:unlocked 可能在我们的监听器挂上之前就派发完了
   （尤其试用放行这条同步路径）。所以启动后再自查一次门口是否已放行。 */
setTimeout(function () {
  try {
    var g = document.getElementById('gate');
    var hidden = !g || g.hidden || g.style.display === 'none' || getComputedStyle(g).display === 'none';
    if (hidden) preloadModel();
  } catch (e) {}
}, 600);

function dirAllowed(d) {
  if (!lic || !lic.dirs || !lic.dirs.length) return true;
  // 授权里的方向可能是旧写法 zh>en，也可能是 NLLB 码，两种都认
  const p = normPair(d) || d;
  for (const x of lic.dirs) {
    if (x === p) return true;
    const q = normPair(x);
    if (q && q === p) return true;
  }
  return false;
}

/* 模型完整性自检：拿签名清单比对本地缓存里每个模型的 SHA-256。
   能发现「缓存被改、被换成别的模型、下载被截断」，不能防「有人改 app.js 跳过检查」——
   静态前端做到的极限就是这个，对外别声称防拷贝。 */
async function selfCheck() {
  if (!window.ZRLic) return setStatus('自检不可用：缺少 lic.js');
  if (!deviceModelId()) return setStatus('当前语言对没有离线包（云端服务 DSL 走 NLLB-200），端侧没有模型缓存可自检；有离线包的语言对才能自检。');
  const safe = curDir.replace('>', '-');
  const model = deviceModelId();
  setStatus('自检：读取签名清单…');
  let manBytes, sig;
  try {
    const rj = await fetch(`./packs/${safe}.json`, { cache: 'no-cache' });
    const rs = await fetch(`./packs/${safe}.sig`, { cache: 'no-cache' });
    if (!rj.ok || !rs.ok) return setStatus(`自检失败：拿不到签名清单（HTTP ${rj.status}/${rs.status}）`);
    manBytes = new Uint8Array(await rj.arrayBuffer());
    sig = (await rs.text()).trim();
  } catch (e) { return setStatus('自检失败：拿不到清单（离线首次自检需联网一次）'); }
  if (!(await ZRLic.verifyBytes(manBytes, sig))) return setStatus('自检失败：清单签名无效，站点可能被篡改');
  const man = JSON.parse(new TextDecoder().decode(manBytes));

  let ok = 0, miss = 0, bad = 0;
  for (let i = 0; i < man.files.length; i++) {
    const f = man.files[i];
    setStatus(`自检 ${i + 1}/${man.files.length}：${f.p}`);
    /* v1.0.39：任何源下都可以（云端服务 / 魔搭 / 镜像域名轮换过也算命中） */
    const found = await findCachedModelFile(model, f.p);
    if (!found) { miss++; continue; }
    const hit = await found.cache.match(found.req);
    if (!hit) { miss++; continue; }
    const buf = await hit.arrayBuffer();
    const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (h === f.sha256 && buf.byteLength === f.size) ok++; else bad++;
  }
  const msg = `自检完成：${ok}/${man.files.length} 一致` + (miss ? `，${miss} 未下载` : '') + (bad ? `，${bad} 已损坏` : '');
  setStatus(msg + (ok === man.files.length ? '　·　已长期保留，不需要重复下载' : '　·　缺的只补缺的那几个，已下的不会重下'));
  if (ok === man.files.length) {
    try { localStorage.setItem('zr_pack_ok', JSON.stringify({ dir: curDir, models: deviceModels(), at: Date.now() })); } catch (e) {}
  }
  ui.state.textContent = ok === man.files.length ? '完整性通过' : '需补齐';
  ui.state.className = 'tag ' + (ok === man.files.length ? 'ok' : '');
}

const DIR_KEY = 'zr_dir_v1';
const setStatus = (t) => { ui.status.textContent = t; };
const showBar = (on, pct) => {
  ui.bar.style.display = on ? 'block' : 'none';
  ui.barIn.style.width = (on ? (pct || 0) : 0) + '%';
};

function normalizeDir(d) {
  const p = normPair(d);
  if (p && dirAllowed(p)) return p;
  if (lic && lic.dirs && lic.dirs.length) {
    for (const x of lic.dirs) { const q = normPair(x); if (q && dirAllowed(q)) return q; }
  }
  return p || 'zho_Hans>eng_Latn';
}

/* 填两个下拉：源语种第 0 项「自动识别」，目标语种全量 200，与安卓下拉同样的顺序 */
function buildLangSelects() {
  if (!ui.src || !ui.dst) return;
  const keepS = ui.src.value, keepD = ui.dst.value;
  const opt = (v, label) => { const o = document.createElement('option'); o.value = v; o.textContent = label; return o; };
  ui.src.innerHTML = '';
  ui.src.appendChild(opt('auto', '自动识别'));
  ui.dst.innerHTML = '';
  for (const l of LANGS) {
    ui.src.appendChild(opt(l.code, l.name));
    ui.dst.appendChild(opt(l.code, l.name));
  }
  ui.src.value = keepS || 'auto';
  ui.dst.value = keepD || 'eng_Latn';
  if (!ui.src.value) ui.src.value = 'auto';
  if (!ui.dst.value) ui.dst.value = 'eng_Latn';
}

/* 200 语种走云端服务 NLLB；端侧 OPUS 覆盖 12 种常用语（见 MODELS 表）。
   端侧模式下换方向必须重载页面（ORT 同页两会话会卡死），云端服务模式直接切，不用重载。 */
function switchDir(dir) {
  const d = normalizeDir(dir);
  try { localStorage.setItem(DIR_KEY, d); } catch (e) {}
  if (MODE() === 'srv') { applyDir(d); return; }
  const url = new URL(location.href);
  url.searchParams.set('d', d);
  location.replace(url.href);
}

function applyDir(dir) {
  const wanted = normPair(dir) || 'zho_Hans>eng_Latn';
  if (!dirAllowed(wanted)) setStatus('当前授权只含 ' + (lic.dirs || []).join(' / ') + ' 方向，已切换。');
  curDir = normalizeDir(wanted);
  const [s, t] = curDir.split('>');
  if (ui.src) ui.src.value = s;
  if (ui.dst) ui.dst.value = t;
  ui.pair.textContent = (s === 'auto' ? '自动识别' : lname(s)) + ' → ' + lname(t);
  ui.net.textContent = navigator.onLine ? '在线' : '离线';
  ui.net.className = 'tag ' + (navigator.onLine ? '' : 'ok');
  ui.state.textContent = MODE() === 'srv' ? '云端服务就绪' : (pipe ? '模型就绪' : '模型未加载');
  ui.state.className = 'tag ' + ((MODE() === 'srv' || pipe) ? 'ok' : '');
  ui.go.disabled = busy;
}

/* 运行时选型（iPhone X 真机 + iOS 仿真双重取证）：
   v3 版 @huggingface/transformers 内置的 ORT 只有 **pthread 版** wasm（ort-wasm-simd-threaded.asyncify.wasm，
   26 MB，模块声明 shared 内存导入）。shared 内存要跨源隔离（COOP/COEP），surge 静态站给不了 →
   iOS Safari 必抛 RangeError: Out of memory，塞自有非共享内存也只会变成 LinkError（shared 属性不符）。
   v2 版 @xenova/transformers 2.17.2 带 **非线程版** wasm（ort-wasm-simd.wasm，10 MB），
   numThreads=1 时零共享内存请求，iOS 仿真下 7.9 s 建管道、译文正确。故运行时切 v2。 */
const PIPE_STRATEGIES = [
  { name: 'V2 单线程非共享(quantized)', quantized: true },
  { name: 'V2 重试一次', quantized: true, retry: true },
];

/* 多语言包要用到多个管道（枢轴：先源→英，再英→目标）。ORT 在同一页并发建第二个会话会卡死，
   所以所有建管道动作串行排队；已建好的按模型 id 复用。 */
const pipesById = {};
let buildChain = Promise.resolve();
function ensurePipeFor(id) {
  if (pipesById[id]) return Promise.resolve(pipesById[id]);
  buildChain = buildChain.catch(() => null).then(() => pipesById[id] || buildOne(id));
  return buildChain;
}
let pipeTask = null;
function ensurePipe() {
  const id = deviceModelId();
  if (!id) return Promise.reject(new Error('当前语言对没有端侧语言包'));
  if (pipeTask && pipeTask.id === id) return pipeTask.p;
  const p = ensurePipeFor(id);
  pipeTask = { id, p };
  return p;
}

/* 端侧大模型（llm.js，1.5B）主动预热：只建引擎不翻译，供「预下载」按钮与自动预热用。 */
let llmWarm = null, llmReady = false;
function llmOnStatus(m, pct) {
  if (typeof pct === 'number') showBar(true, pct);
  setStatus('端侧大模型：' + m);
}
async function ensureLLM() {
  if (!CAPS || !CAPS.webgpu) throw new Error('本机没有 WebGPU，跑不了端侧大模型');
  if (llmWarm) return llmWarm;
  llmWarm = (async () => {
    if (!window.ZRLLM) {
      setStatus('准备端侧大模型组件…');
      logStage('LLM 载入 llm.js');
      await loadScriptOnce('./llm.js');
    }
    if (!window.ZRLLM) throw new Error('端侧大模型组件没加载起来（离线且未缓存？）');
    await window.ZRLLM.warmup(llmOnStatus);
    llmReady = true;
    if (ui.state) { ui.state.textContent = '大模型就绪'; ui.state.className = 'tag ok'; }
    try { localStorage.setItem('zr_llm_ok', '1'); } catch (e) {}
    logStage('LLM 预热完成');
    return true;
  })().catch((e) => { llmWarm = null; throw e; });
  return llmWarm;
}

async function buildOne(MID) {
  if (!MID) throw new Error('当前语言对没有端侧模型：请切回云端服务推理');
  setStatus('准备端侧推理组件（首次约 0.9 MB）…');
  await loadRT();
  setStatus('正在加载模型（首次约 100 MB，之后走本地缓存）…');
  showBar(true, 2);
  logStage('阶段: 创建翻译管道 ' + curDir + ' → ' + MID);
  BOOT('E1 建管道');
  try {
    setStatus('准备推理运行时…');
    env.backends.onnx.wasm.wasmPaths = await ensureOrtWasm();
    logStage('推理运行时已就绪（本地缓存 + blob）');
  } catch (e) {
    logStage('运行时准备失败，退回 CDN：' + (e && e.message ? e.message : e));
  }
  let lastErr = null, built = null;
  const failReasons = [];
  let purged = false;
  /* v1.0.50：iPhone 上网络抖一下就会在 CacheStorage 里留下半截 json/onnx，
     之后每次启动都拿这份残文件报「JSON Parse error」，客户永远好不了。
     一旦看到解析类错误，就把该模型的缓存整份清掉再试一次（只清这份模型，不动离线包）。 */
  async function purgeModelCache(model) {
    const names = ['transformers-cache', 'transformers', 'zr-pack'];
    for (const nm of names) {
      try {
        const c = await caches.open(nm);
        const ks = await c.keys();
        for (const k of ks) {
          const u = k.url || '';
          if (u.indexOf('/' + model + '/') >= 0 || u.indexOf(model + '/resolve') >= 0) { await c.delete(k); }
        }
      } catch (e) {}
    }
    logStage('已清除 ' + model + ' 的本地缓存（疑似残缺）');
  }
  /* 源站不止一家：魔搭优先（国内快），失败自动换 hf-mirror（同一批 Xenova ONNX 都在）。
     2026-12-12 实测：魔搭对同一台 iPhone 连续大文件读取会 Load failed，换镜像即通。 */
  const PACK_HOSTS = [];
  if (MIRROR.useCn && MIRROR.cn) PACK_HOSTS.push({ host: MIRROR.cn.replace(/\/+$/, '') + '/hf', tpl: '{model}/resolve/main', name: '国内镜像' });
  PACK_HOSTS.push({ host: MS_HOST, tpl: '{model}/resolve/master', name: '魔搭' });
  PACK_HOSTS.push({ host: 'https://hf-mirror.com', tpl: '{model}/resolve/main', name: 'HF镜像' });
  /* 自发包（如 en>ja）：包体已按 transformers.js 目录摆好，模型名就是目录名，不用魔搭那套 resolve 模板。
     托管在自有 surge 子域（2026-12-13 实测 34 MB / 60 MB 两个 ONNX 文件完整可取，Content-Length 与本地字节数一致）。 */
  const ZR_PACK = typeof MID === 'string' && MID.indexOf('ZR-PACK|') === 0 ? MID.slice(8) : '';
  if (ZR_PACK) {
    MID = ZR_PACK;
    PACK_HOSTS.length = 0;
    PACK_HOSTS.push({ host: ZR_PACK_HOST, tpl: '{model}', name: '自发包' });
    logStage('自发包 ' + MID + ' ← ' + ZR_PACK_HOST);
  }
  /* v1.0.39：上次从哪家下成功的，下次先试它。避免「MS 排队超时→换镜像」把时间白耗一遍，
     也让模型仓里已有的文件立刻命中（同一模型不因换源重下）。 */
  try {
    const okHost = localStorage.getItem('zr_model_host_ok');
    if (okHost) {
      const idx = PACK_HOSTS.findIndex((x) => x.host === okHost);
      if (idx > 0) PACK_HOSTS.unshift(PACK_HOSTS.splice(idx, 1)[0]);
    }
  } catch (e) {}
  for (let h = 0; h < PACK_HOSTS.length && !built; h++) {
  const PH = PACK_HOSTS[h];
  try { env.remoteHost = PH.host.replace(/\/+$/, ''); env.remotePathTemplate = PH.tpl; } catch (e) {}
  if (h > 0) logStage('换源重试：' + PH.name + ' ' + PH.host);
  for (let i = 0; i < PIPE_STRATEGIES.length && !built; i++) {
    const st = PIPE_STRATEGIES[i];
    try {
      try {
        env.backends.onnx.wasm.proxy = !!st.proxy;
        env.backends.onnx.wasm.wasmMemory = st.wasmMemory || undefined;
      } catch (e) {}
      logStage(`尝试 ${st.name}`);
      const p = pipeline('translation', MID, {
        quantized: !!st.quantized,
        progress_callback: (e) => {
          if (e.status === 'progress' && e.total) {
            const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
            showBar(true, pct);
            setStatus(`下载模型 ${e.file || ''} ${pct}% （${(e.loaded / 1048576).toFixed(1)} / ${(e.total / 1048576).toFixed(1)} MB）`);
          } else if (e.status === 'done' && e.file) {
            setStatus('模型文件就绪：' + e.file);
          } else if (e.status === 'initiate' && e.file) {
            logStage('开始取 ' + e.file);
            BOOT('E2 取 ' + e.file);
          } else if (e.status === 'ready') {
            setStatus('模型已加载，可以翻译。');
            logStage('运行时 ready');
          }
        },
      });
      built = await withTimeout(p, 180000, '模型初始化超时');
      logStage(`管道就绪（策略 ${st.name}）`);
      try { localStorage.setItem('zr_model_host_ok', PH.host); } catch (e) {}
      BOOT('E5 管道就绪');
      break;
    } catch (err) {
      lastErr = err;
      const msg = (err && err.message ? err.message : String(err));
      failReasons.push(st.name.split(' ')[0] + '=' + msg);
      logStage(`策略 ${st.name} 失败: ` + msg);
      /* v1.0.50：残json/残onnx 留在本地缓存时，每次启动都报同一句，客户永远好不了。
         见到解析类错误，只清这一份模型的缓存再试一次（离线包不动）。 */
      if (!purged && /JSON Parse error|Unexpected end|Unexpected token|Expected/.test(msg)) {
        purged = true;
        try { await purgeModelCache(MID); } catch (e2) {}
        logStage('缓存疑似残缺，已清除后重试');
        i--;
        continue;
      }
      built = null;
      try { env.backends.onnx.wasm.wasmMemory = undefined; } catch (e) {}
    }
  }
  }
  if (!built) {
    showBar(false);
    const all = failReasons.join(' | ');
    logStage('全部策略失败: ' + all);
    try { localStorage.setItem('zr_diag', JSON.stringify({ at: new Date().toISOString(), dir: curDir, model: MID, fails: failReasons, ua: navigator.userAgent, mem: (navigator.deviceMemory || '?') })); } catch (e) {}
    setStatus('模型加载失败 · ' + all.slice(0, 120));
    throw new Error('模型加载失败（' + all + '）');
  }
  pipesById[MID] = built;
  pipe = built;
  showBar(false);
  ui.state.textContent = '模型就绪';
  ui.state.className = 'tag ok';
  return built;
}

/* 长文分块翻译（对齐安卓 blocks()：指南/整段文本逐块送模型，避免长文被截断）
   短句（≤260 字）完全走原来的单次路径，行为不变。 */
function splitBlocks(text, maxLen) {
  const lines = String(text).split('\n');
  const blocks = [];
  let cur = '';
  for (const li of lines) {
    const line = li.trimEnd();
    if (!line.trim()) { if (cur.trim()) { blocks.push(cur.trim()); cur = ''; } continue; }
    if (line.length > maxLen) {
      if (cur.trim()) { blocks.push(cur.trim()); cur = ''; }
      for (let i = 0; i < line.length; i += maxLen) blocks.push(line.slice(i, i + maxLen));
      continue;
    }
    if ((cur + '\n' + line).length > maxLen) { if (cur.trim()) blocks.push(cur.trim()); cur = line; }
    else cur = cur ? cur + '\n' + line : line;
  }
  if (cur.trim()) blocks.push(cur.trim());
  return blocks;
}

async function runOnce(p, text) {
  const res = await p(text, { max_new_tokens: 512 });
  return (Array.isArray(res) ? res[0]?.translation_text : res?.translation_text) || '';
}

async function translateText(p, text) {
  if (text.length <= 260) return await runOnce(p, text);
  const blocks = splitBlocks(text, 220);
  const outs = [];
  for (let i = 0; i < blocks.length; i++) {
    setStatus(`分段翻译 ${i + 1}/${blocks.length}…（共 ${text.length} 字，本机推理）`);
    outs.push(await runOnce(p, blocks[i]));
  }
  return outs.join('\n\n');
}

/* 云端服务推理：一次请求把原文发给云端服务，云端服务在本地跑模型，原文不出内网、不出云端服务。
   手机上零模型、零内存压力，这也是 iOS 端能稳定出译文的路径。 */
async function apiTranslate(text) {
  const [s, t] = curDir.split('>');
  /* 中英这一对在云端服务上有专用 opus-mt 小模型，比通用 NLLB-200 又快又准
     （实测「附近的药店几点关门？」：NLLB 得 "What time is the nearest pharmacy closed?"，
     opus 得 "What time does the pharmacy close?"；耗时 7.3s → 3.5s）。
     所以中英降级成短码先走专用对，其它语种仍走 NLLB。2026-12-11 真机测试后调整。 */
  const SHORT_PAIR = { 'zho_Hans>eng_Latn': ['zh', 'en'], 'eng_Latn>zho_Hans': ['en', 'zh'] };
  const sp = SHORT_PAIR[curDir];
  const body = sp ? { text: text, src: sp[0], tgt: sp[1] } : { text: text, src: s, tgt: t };
  /* 云端服务地址失效（隧道轮换 / 站点偶发 5xx 让 probe.json 没读到）时，
     重新发现一次地址再重试，避免客户机抱着旧域名一直报「Load failed」。 */
  const post = async (payload) => {
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), cache: 'no-store' };
    try {
      const r = await fetch(ZR_API + '/api/translate', opts);
      if (r.status >= 500) { const ok = await discoverApi(); if (ok) return await fetch(ZR_API + '/api/translate', opts); }
      return r;
    } catch (e) {
      const ok = await discoverApi();
      if (!ok) throw e;
      return await fetch(ZR_API + '/api/translate', opts);
    }
  };
  let r = await post(body);
  let j = {};
  try { j = await r.json(); } catch (e) {}
  /* 云端服务还是旧版（只认 zh>en）时自动降级：中英两向走老参数，其它语种直说需要升级云端服务 */
  if (!r.ok || !j.ok) {
    const dp = DEVICE_PAIR[curDir];
    if (dp) {
      r = await post({ text: text, dir: dp });
      try { j = await r.json(); } catch (e) { j = {}; }
    } else if (/400/.test(String(r.status))) {
      throw new Error('在线服务版本过低（不带 200 语种），请联系销售更新');
    }
  }
  if (!r.ok || !j.ok) throw new Error(j.err || ('云端服务返回 HTTP ' + r.status));
  return String(j.out || '');
}

/* 本机端侧翻译：按 deviceModels() 的链逐段跑（枢轴=源→英→目标）
   没有离线包时（英→日/韩/泰/葡 等），S 档机型走端侧大模型（llm.js，1.5B q4f16，约 1.0 GB）。
   路由原则：有专用包先用包（90 MB、秒级、术语准），没包才上大模型（1.8–3.2 s/句，兜覆盖面）。 */
let DEV_ENGINE = '本机离线包';
async function llmTranslate(text) {
  const [s, t] = curDir.split('>');
  if (!CAPS || !CAPS.webgpu) throw new Error('本机没有 WebGPU，跑不了端侧大模型');
  logStage('LLM 路径启动 ' + curDir);
  try {
    if (!window.ZRLLM) {
      setStatus('准备端侧大模型组件…');
      logStage('LLM 载入 llm.js');
      await loadScriptOnce('./llm.js');
    }
    if (!window.ZRLLM) throw new Error('端侧大模型组件没加载起来（离线且未缓存？）');
    logStage('LLM 组件就绪，开始建引擎/翻译');
    window.__zrLLMMissed = null;
    let phase = '';
    const out = await window.ZRLLM.translate(text, {
      src: s, tgt: t,
      onStatus: (m, pct) => {
        if (typeof pct === 'number') showBar(true, pct);
        if (m === phase) return;
        phase = m;
        setStatus('端侧大模型：' + m);
        logStage('LLM ' + m);
      },
    });
    DEV_ENGINE = '端侧大模型 1.5B 离线' + (out.scale > 1 ? '（' + out.scale + ' 段）' : '');
    showBar(false);
    if (window.__zrLLMDiag) logStage('术语诊断 ' + JSON.stringify(window.__zrLLMDiag));
    if (window.__zrLLMMissed && window.__zrLLMMissed.length) logStage('LLM 术语两次都没落实: ' + window.__zrLLMMissed.join(' | '));
    logStage('LLM 完成 ' + out.ms + 'ms');
    return out.text;
  } catch (e) {
    const m = (e && e.message ? e.message : String(e));
    logStage('LLM 失败: ' + m.slice(0, 160));
    throw new Error('端侧大模型失败：' + m);
  }
}
/* v1.0.42：没有离线包时不再偷偷去下 1 GB 大模型。只有用户点过「下载本机模型」
   并且上次确实预热成功（zr_llm_ok=1）才用它兜底，否则给一句人话，别让人干等下载。 */
function llmCached() {
  if (llmReady) return true;
  try { return localStorage.getItem('zr_llm_ok') === '1'; } catch (e) { return false; }
}
function llmHint(dir) {
  return '这个方向（' + dir.replace('>', ' → ') + '）没有离线包。可离线互译的是 中/英/法/德/西/俄/阿/越/意/荷/印尼/印地/日；'
    + '韩/日/泰/葡 只能作原文译成英语。想用大模型兜底，请在下方「离线包」区点「下载本机模型（约 1 GB）」，下载完成后重试。';
}
async function deviceTranslate(text) {
  const chain = deviceModels();
  const [ss] = curDir.split('>');
  if (ss === 'auto') throw new Error('自动识别源语言只在云端服务模式可用，离线请先选好源语言');
  if (!chain.length) {
    if (!CAPS || !CAPS.webgpu) throw new Error('这个语言对没有离线包（可下机的是 中/英/法/德/西/俄/阿/越/意/荷/印尼/印地/日；日语、韩语、泰语可作原文；葡语暂无），本机也不支持端侧大模型');
    if (!llmCached()) throw new Error(llmHint(curDir));
    return await llmTranslate(text);
  }
  let out = text;
  try {
    for (let i = 0; i < chain.length; i++) {
      if (chain.length > 1) setStatus(`本机推理 第 ${i + 1}/${chain.length} 段（经英语转译）…`);
      const p = await ensurePipeFor(chain[i]);
      if (chain.length === 1) setStatus('推理中…（本机 CPU，长句会慢一些）');
      out = await translateText(p, out);
    }
    DEV_ENGINE = '本机离线包';
    return out;
  } catch (e) {
    /* 离线包装不上/跑不动（源站掐断、包损坏、内存不足）时，S 档机型自动退到端侧大模型，
       不让用户卡在“下载失败”上干等。 */
    logStage('离线包失败: ' + String((e && e.message) || e).slice(0, 120));
    if (CAPS && CAPS.webgpu && llmCached()) {
      setStatus('离线包不可用，改用端侧大模型…');
      return await llmTranslate(text);
    }
    throw e;
  }
}

/* 术语确定性回填（2026-12-12 最后一道闸）：模型（NLLB 和 1.5B 都一样）在「发票必须在月底前提交」
   这类句子里会把主语名词整个省掉，只译出「月末までに提出…」。省掉的是韩语/日语的**主语**，
   而这两种语言主语可省、补回去语法完全成立 —— 所以这里做确定性插入：
   命中术语在原文句首（主语位、后接情态词）且译文完全没有该术语时，前置 `术语+助词`。
   韩语助词按有无收音取 은/는，日语取 は。只在原文主语位成立时才动，不改其他措辞。 */
function hasBatchim(s) {
  const ch = String(s || '').trim().slice(-1);
  const c = ch.codePointAt(0) || 0;
  if (c >= 0xac00 && c <= 0xd7a3) return (c - 0xac00) % 28 !== 0;
  return false;
}
/* 语种短码（v1.0.22）：curDir 里既可能是 zh>ja 这种短码，也可能是 zho_Hans>jpn_Jpan 这种 NLLB 长码，
   原来一律 slice(0,2)，长码会被切成 jp/jp 导致 gloss/jp.json 404、整张术语表丢失。 */
const LANG_SHORT = {
  zho: 'zh', eng: 'en', jpn: 'ja', kor: 'ko', fra: 'fr', deu: 'de', spa: 'es', rus: 'ru',
  arb: 'ar', vie: 'vi', ita: 'it', nld: 'nl', ind: 'id', hin: 'hi', por: 'pt', tha: 'th',
  tur: 'tr', pol: 'pl', ukr: 'uk', fas: 'fa', heb: 'he', ell: 'el', swe: 'sv', ces: 'cs',
  ron: 'ro', hun: 'hu', ben: 'bn', tam: 'ta', urd: 'ur', fil: 'fil', msa: 'ms', yue: 'yue',
};
function shortLang(c) {
  const k = String(c || '');
  if (LANG_SHORT[k.slice(0, 3)]) return LANG_SHORT[k.slice(0, 3)];
  const s = k.split(/[_-]/)[0].toLowerCase();
  return s || '';
}
/* 术语串比对（与 llm.js 同一口径）：ASCII 走非字母数字边界 + 忽略大小写，其余直接 indexOf */
const isAscii = (s) => /^[\x20-\x7E]+$/.test(String(s || ''));
function hasTerm(hay, needle) {
  if (!hay || !needle) return false;
  const n = String(needle);
  if (!isAscii(n)) return String(hay).indexOf(n) >= 0;
  const body = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^A-Za-z0-9])' + body + '([^A-Za-z0-9]|$)', 'i').test(String(hay));
}

async function termBackfill(text, out) {
  const parts = String(curDir || '').split('>');
  const sk = shortLang(parts[0]);
  const tk = shortLang(parts[1]);
  if (!out || !sk || tk !== 'ko' && tk !== 'ja') return out;
  try {
    const r = await fetch('gloss/' + tk + '.json', { cache: 'no-store' });
    if (!r.ok) return out;
    const g = await r.json();
    for (const h of g.terms || []) {
      const v = h[sk];
      if (!v) continue;
      const pos = text.indexOf(v);
      if (pos < 0 || pos > 8) continue;                       // 只在句首（主语位）才补
      const after = text.slice(pos + v.length, pos + v.length + 2);
      if (!/^(必须|需|应|要|将|已|须|得|应当)/.test(after)) continue;   // 主语 + 情态，才是“某事必须…”
      const term = h[tk];
      const cands = [term].concat(h[tk + 'Alt'] || []).filter(Boolean);
      if (cands.some((x) => hasTerm(out, x))) continue;
      const particle = tk === 'ko' ? (hasBatchim(term) ? '은' : '는') : 'は';
      logStage('术语主语回填: ' + term + particle);
      window.__zrBF = term + particle;
      const sep = tk === 'ja' ? '' : ' ';   // 日语不空格，韩语用空格分词
      return term + particle + sep + out;
    }
  } catch (e) { /* 静默降级 */ }
  return out;
}

/* 云端服务译文的术语兜底（2026-12-12）：云端服务是 NLLB，没有术语约束，实测中→日/中→韩都把「发票」整词丢掉。
   做法：拿本机 gloss/<tgt>.json 对照原文检查译文有没有落实命中的术语；漏了且本机有 WebGPU，
   就用端侧 1.5B（带术语硬约束 + 重译）补一遍。只在漏词时触发，正常句子不受影响。 */
async function glossMiss(text, out) {
  const parts = String(curDir || '').split('>');
  const sk = shortLang(parts[0]);
  const tk = shortLang(parts[1]);
  if (!out || !sk || !tk) return [];
  try {
    const r = await fetch('gloss/' + tk + '.json', { cache: 'no-store' });
    if (!r.ok) return [];
    const g = await r.json();
    const hits = (g.terms || []).filter((h) => hasTerm(text, h[sk]));
    return hits.filter((h) => {
      const cands = [h[tk]].concat(h[tk + 'Alt'] || []).filter(Boolean);
      return !cands.some((x) => hasTerm(out, x));
    }).map((h) => h[tk]);
  } catch (e) { return []; }
}
async function termRescue(text, out, engineLabel) {
  const miss = await glossMiss(text, out);
  if (!miss.length) return { text: out, engine: engineLabel };
  logStage('云端服务译文漏术语: ' + miss.join('/'));
  if (!CAPS || !CAPS.webgpu) { logStage('本机无 WebGPU，术语无法补译，原样返回'); return { text: out, engine: engineLabel }; }
  try {
    setStatus('云端服务译文缺术语（' + miss.join('/') + '），本机重译…');
    const t2 = await llmTranslate(text);
    const miss2 = t2 ? await glossMiss(text, t2) : miss;
    logStage('补译后仍缺: ' + (miss2.join('/') || '无'));
    /* 只接受“确实更全”的结果，避免本机重译反而丢掉更多术语 */
    if (t2 && miss2.length < miss.length) {
      logStage('术语补译成功');
      return { text: t2, engine: engineLabel + ' + 端侧术语补译' };
    }
    logStage('补译没有改善，保留云端服务译文');
  } catch (e) {
    logStage('术语补译失败（保留云端服务译文）: ' + String((e && e.message) || e).slice(0, 100));
  }
  return { text: out, engine: engineLabel };
}

/* ---------------- 行业整句参考表（v1.0.23） ----------------
   医疗 / 物流 / 单证 三类高频整句，按语种给**人工定稿**译文。命中即直接返回，不调模型——
   这类句子模型（NLLB 与 1.5B）都比不过定稿：术语、语序、助词、量词容易错一处就整句变味。
   表在 refs.json，结构 {items:[{id,cat,zh,en,de,fr,es,it,nl,ru}]}；比对口径：去首尾空白、压缩空格、去句末标点。 */
let REFP = null;
function loadRefs() {
  if (!REFP) REFP = fetch('refs.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return REFP;
}
const normSent = (s) => String(s || '')
  .replace(/[\u2018\u2019\u02bc]/g, "'")     // 弯引号统一（手机复制常见）
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/\u00a0/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/\s+([,.;:!?%])/g, '$1')          // 法语「mot ?」与「mot?」视为同一句
  /* v1.0.31：语音识别常常吞掉逗号（「随货发出关税和增值税另计」），
     比对前把中英标点全部去掉，只比字面，否则定稿表一条都命不中 */
  .replace(/[。．.！!？?；;，,、：:·"'“”‘’（）()\[\]【】\|/\\-]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();                            // 外文源句大小写不敏感
/* 两个方向都查（v1.0.25）：
   ① 中 → 外：命中 items[].zh，返回 items[tgt]；
   ② 外 → 中：命中 items[src]（表里七种欧洲语都有现成定稿），返回 items.zh。
   表本身就是「同一句的等价写法」，所以反向直接复用，不必另写一套译文。 */
async function refLookup(text, srcKey, tgtKey) {
  if (!srcKey || !tgtKey || srcKey === tgtKey) return null;
  const j = await loadRefs();
  if (!j || !j.items) return null;
  const n = normSent(text);
  if (!n) return null;
  /* 先精确，再近似：语音识别会有同音错字（另计→令计），一字之差不能让整句掉进模型 */
  const cand = [];
  const rev = tgtKey === 'zh';
  for (const it of j.items) {
    if (rev) {
      const v = it[srcKey];
      if (!v || !it.zh) continue;
      const m = normSent(v);
      if (m === n) return { text: it.zh, cat: it.cat, id: it.id, rev: true, score: 1 };
      cand.push([it, m, it.zh]);
    } else {
      if (srcKey !== 'zh' || !it.zh) continue;
      const v = it[tgtKey];
      if (!v) continue;
      const m = normSent(it.zh);
      if (m === n) return { text: v, cat: it.cat, id: it.id, score: 1 };
      cand.push([it, m, v]);
    }
  }
  let best = null, bs = 0, second = 0;
  for (const [it, m, out] of cand) {
    const s = 1 - levDist(n, m) / Math.max(n.length, m.length, 1);
    if (s > bs) { second = bs; bs = s; best = { text: out, cat: it.cat, id: it.id, rev, score: s }; }
    else if (s > second) second = s;
  }
  /* 0.9 直接收；0.85–0.9 之间必须明显领先第二名，避免「发出/寄出」这种一句之差互相抢 */
  if (best && (bs >= 0.9 || (bs >= 0.85 && bs - second >= 0.1))) return best;
  return null;
}

/* v1.0.31：一句话别说成一大段。用户真会连说两三句（真机 17:18 就是三句），
   整段送进模型等于逼模型自己分段，定稿表也一条都命不中。改成先按句切、逐句走
   「定稿 → 云端服务 → 兜底」，再按目标语习惯用空格还是不加空格拼回去。 */
function splitSent(t) {
  const parts = String(t || '').match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [];
  return parts.map((s) => s.trim()).filter(Boolean);
}

/* ===== 本机记忆 · 回填（v1.0.41）=====
   离线优先之后，「回填」有了确定的落点：云端服务或补译产出的成品译文写回本机，
   下次同一句（同一方向）断网也能直接给同一份译文，不联网、不重跑模型。
   存 localStorage['zr_tm_v1']：{v:1, dir:{ "zh>ko": { "<哈希>": {t,e,at} } }}；
   上限 600 条，超了按时间淘汰最旧的。原文与译文都只在本机。 */
const TM_KEY = 'zr_tm_v1';
const TM_MAX = 600;
function tmHash(s) {
  const str = String(s || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
  return h.toString(36) + '_' + str.length;
}
function tmLoad() {
  try {
    const j = JSON.parse(localStorage.getItem(TM_KEY) || '{}');
    if (j && j.v === 1 && j.dir) return j;
  } catch (e) {}
  return { v: 1, dir: {} };
}
function tmGet(text) {
  const d = tmLoad().dir[String(curDir || '')];
  if (!d) return null;
  const r = d[tmHash(text)];
  return (r && r.t) ? r : null;
}
function tmPut(text, out, engine) {
  if (!text || !out) return;
  try {
    const all = tmLoad();
    const key = String(curDir || '');
    const d = all.dir[key] || (all.dir[key] = {});
    d[tmHash(text)] = { t: String(out), e: String(engine || ''), at: Date.now() };
    const ks = Object.keys(d);
    if (ks.length > TM_MAX) {
      ks.sort((a, b) => (d[a].at || 0) - (d[b].at || 0))
        .slice(0, ks.length - TM_MAX)
        .forEach((k) => { delete d[k]; });
    }
    localStorage.setItem(TM_KEY, JSON.stringify(all));
  } catch (e) { /* 存不下就只当本次有效，不打断翻译 */ }
}

async function translateMulti(segs) {
  busy = true; ui.go.disabled = true; ui.go.textContent = '翻译中…';
  stopSpeak();
  const t0 = performance.now();
  const [sp, tp] = String(curDir || '').split('>');
  const sk = shortLang(sp), tk = shortLang(tp);
  const joinSpace = !/^(zh|ja)$/.test(tk);
  const outs = [], engs = [];
  try {
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      setStatus(`逐句翻译 ${i + 1}/${segs.length}…`);
      const hit = await refLookup(seg, sk, tk);
      if (hit) {
        outs.push(hit.text);
        engs.push('定稿#' + hit.id + (hit.score < 1 ? '近似' + hit.score.toFixed(2) : ''));
        logStage(`第${i + 1}句命中定稿 #${hit.id}（相似度 ${hit.score.toFixed(2)}）→ ${hit.text}`);
        continue;
      }
      const memo = tmGet(seg);
      if (memo) {
        outs.push(memo.t);
        engs.push('本机记忆（回填）');
        logStage(`第${i + 1}句命中本机记忆（${memo.e || '回填'}）→ ${memo.t}`);
        continue;
      }
      let out = '', eng = '';
      try {
        if (MODE() === 'srv') {
          out = await apiTranslate(seg); eng = '云端服务推理'; srvMark(true);
          const r = await termRescue(seg, out, eng); out = r.text; eng = r.engine;
        } else {
          /* 离线优先：先本机（专用包 → 端侧 1.5B），本机不行才走云端服务 + 补译 */
          try {
            out = await deviceTranslate(seg); eng = DEV_ENGINE;
          } catch (e) {
            logStage(`第${i + 1}句本机离线失败，改云端服务: ` + String((e && e.message) || e).slice(0, 80));
            out = await apiTranslate(seg); eng = '云端服务推理（本机离线失败兜底）'; srvMark(true);
            const r = await termRescue(seg, out, eng); out = r.text; eng = r.engine;
          }
        }
      } catch (e) {
        out = seg; eng = '失败（保留原文）';
        logStage(`第${i + 1}句翻译失败: ` + String((e && e.message) || e).slice(0, 80));
      }
      window.__zrBF = null;
      out = await termBackfill(seg, out);
      if (eng.indexOf('失败') !== 0) tmPut(seg, out, eng);
      outs.push(out);
      engs.push(eng);
    }
    const text = outs.join(joinSpace ? ' ' : '');
    ui.out.textContent = text || '（无输出）';
    const ms = Math.round(performance.now() - t0);
    const uniq = [...new Set(engs)].join(' / ');
    setStatus(`完成 · 逐句 ${segs.length} 句 · ${(ms / 1000).toFixed(2)} s（${uniq}）`);
    ui.state.textContent = engs.some((e) => e.indexOf('云端服务推理') === 0) ? '云端服务就绪' : '本机就绪';
    ui.state.className = 'tag ok';
  } finally {
    busy = false; ui.go.textContent = '翻译'; ui.go.disabled = false;
  }
}

async function translate() {
  if (busy) return;
  const text = (ui.input.value || '').trim();
  if (!text) { setStatus('请先输入原文。'); ui.input.focus(); return; }
  const segs = splitSent(text);
  /* v1.0.32：纯数字/符号（「0.95」「1234-56」「+86」）没有可译内容，原样给出、不发云端服务。
     真机 17:30 就是这种输入白等 2.31 s。 */
  if (!/\p{L}/u.test(text)) {
    ui.out.textContent = text;
    setStatus('纯数字/符号，无需翻译，原样保留（未调用模型）');
    return;
  }
  if (segs.length > 1) { await translateMulti(segs); return; }

  busy = true; ui.go.disabled = true; ui.go.textContent = '翻译中…';
  stopSpeak();
  const t0 = performance.now();
  try {
    let out, engine;
    const dirParts = String(curDir || '').split('>');
    const refSk = shortLang(dirParts[0]), refTk = shortLang(dirParts[1]);
    const refHit = await refLookup(text, refSk, refTk);
    let memo = null;
    if (refHit) {
      out = refHit.text;
      engine = '整句参考译法';
      logStage('整句参考命中: ' + refHit.cat + ' #' + refHit.id + ' → ' + refTk +
        (refHit.rev ? '（外语→中反向）' : '') + '（未调用模型）');
      setStatus('命中行业整句参考译法，直接给出标准译文…');
    } else if ((memo = tmGet(text))) {
      out = memo.t;
      engine = '本机记忆（回填）';
      logStage('命中本机记忆（源：' + (memo.e || '回填') + '，无需联网）→ ' + memo.t);
      setStatus('同一句之前译过，直接用本机回填的译文…');
    } else if (MODE() === 'srv') {
      setStatus('云端服务推理中…（模型在云端服务上，手机端零负担）');
      out = await apiTranslate(text);
      engine = '云端服务推理';
      { const r = await termRescue(text, out, engine); out = r.text; engine = r.engine; }
    } else if (MODE() === 'device') {
      out = await deviceTranslate(text);
      engine = DEV_ENGINE;
    } else {
      /* 自动 = **离线优先（原文不出本机），云端服务 + 补译 + 回填 兜底**（2026-12-13 用户改档）：
         1) 先本机离线：有专用离线包用包（90 MB、秒级、术语准），没包用端侧 1.5B；
         2) 本机没有该方向能力（无包且无 WebGPU）或跑不动（包损坏/内存不足）才走云端服务 NLLB-200；
         3) 云端服务译文漏术语 → termRescue 用本机 1.5B 带硬约束**补译**；
         4) 统一出口 termBackfill 术语主语**回填**，成功译文再写回本机记忆（下次断网直接命中）。
         好处：常态不碰网络、不看云端服务脸色；云端服务只当兜底，关机也不影响常用语对。 */
      const canLocal = deviceModels().length > 0 || !!(CAPS && CAPS.webgpu);
      const doDevice = async () => { out = await deviceTranslate(text); engine = DEV_ENGINE; };
      const doSrv = async () => {
        setStatus('云端服务推理中…（本机没有可用离线能力，走云端服务 200 语种）');
        out = await apiTranslate(text);
        engine = '云端服务推理';
        srvMark(true);
        const r = await termRescue(text, out, engine); out = r.text; engine = r.engine;
      };
      let localErr = '';
      if (canLocal) {
        try {
          setStatus('本机离线翻译中…（原文不出本机）');
          await doDevice();
        } catch (e) {
          localErr = String((e && e.message) || e).slice(0, 100);
          logStage('本机离线失败，改云端服务兜底: ' + localErr);
        }
      }
      if (!out) {
        /* 云端服务只做兜底，而且要先确认它真的在线：离线版（probe.json offline=true 或隧道没开）
           直接给出人话提示，不让客户干等超时。 */
        let srvUp = false;
        try { srvUp = await motherAlive(1500); } catch (e) { srvUp = false; }
        if (!srvUp) {
          throw new Error('这个方向本机没有离线包（可离线互译的是中/英/法/德/西/俄/阿/越/意/荷/印尼/印地/日），云端服务在线增强当前未开通。请换成以上语种，或手机支持端侧大模型时点「下载本机模型」');
        }
        try {
          await doSrv();
        } catch (e) {
          srvMark(false);
          const why = String((e && e.message) || e).slice(0, 100);
          if (localErr) throw new Error('本机离线失败（' + localErr + '），云端服务也不可用（' + why + '）');
          throw e;
        }
        if (localErr) engine += '（本机离线失败兜底）';
      }
    }
    /* 术语主语回填统一在这里兜：不管走哪条路径、拿到什么译文，最后都过一遍。
       整句参考命中时跳过——定稿已经是对的，任何机械插入都会弄坏句子。 */
    if (!refHit) {
      window.__zrBF = null;
      out = await termBackfill(text, out);
      if (window.__zrBF) { engine += ' + 术语主语回填'; logStage('已回填: ' + window.__zrBF); }
    }
    /* 回填落盘：成品译文写回本机记忆，同一句下次断网直接命中（含云端服务兜底那一次） */
    if (!memo && out) tmPut(text, out, engine);
    ui.out.textContent = out || '（无输出）';
    const ms = Math.round(performance.now() - t0);
    setStatus(`完成 · ${text.length} 字 → ${out.length} 字符 · ${(ms / 1000).toFixed(2)} s（${engine}）`);
    ui.state.textContent = engine.indexOf('云端服务推理') === 0 ? '云端服务就绪' : '本机就绪';
    ui.state.className = 'tag ok';
  } catch (err) {
    console.error(err);
    setStatus('失败：' + (err && err.message ? err.message : String(err)) +
      '（离线版：翻译只在本机做；云端服务在线增强未开通）');
    ui.out.textContent = '—';
  } finally {
    busy = false; ui.go.textContent = '翻译'; ui.go.disabled = false;
  }
}

/* ---------------- 拍照/相册取词（本机 OCR，图片不出设备） ----------------
   引擎 tesseract.js（WASM），运行时与语言包走 npmmirror 国内 CDN，语言包进 IndexedDB 缓存，
   第二次起断网也能识别。中文用 best_int 小模型（约 1.7 MB，iPhone X 3 GB 内存更稳）。 */
const OCR_DIST = 'https://cdn.npmmirror.com/packages/tesseract.js/5.1.1/files/dist/';
const OCR_CORE = 'https://cdn.npmmirror.com/packages/tesseract.js-core/5.1.0/files';
const OCR_LANG = {
  chi_sim: 'https://cdn.npmmirror.com/packages/@tesseract.js-data/chi_sim/1.0.0/files/4.0.0_best_int',
  eng: 'https://cdn.npmmirror.com/packages/@tesseract.js-data/eng/1.0.0/files/4.0.0',
};
let ocrLoading = null, ocrWorker = null, ocrWorkerLang = '';
function loadScriptOnce(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => res();
    s.onerror = () => rej(new Error('识别组件加载失败：' + src));
    document.head.appendChild(s);
  });
}
async function ensureOcr(lang) {
  if (!window.Tesseract) {
    if (!ocrLoading) ocrLoading = loadScriptOnce(OCR_DIST + 'tesseract.min.js');
    await ocrLoading;
  }
  if (ocrWorker && ocrWorkerLang === lang) return ocrWorker;
  if (ocrWorker) { try { await ocrWorker.terminate(); } catch (e) {} ocrWorker = null; }
  setStatus('正在装载识别引擎（首次约 4 MB）…');
  ocrWorker = await window.Tesseract.createWorker(lang, 1, {
    workerPath: OCR_DIST + 'worker.min.js',
    corePath: OCR_CORE,
    langPath: OCR_LANG[lang],
    logger: (m) => {
      if (m.status === 'loading language traineddata' && m.progress) {
        setStatus(`识别模型下载 ${Math.round(m.progress * 100)}%…`);
      }
    },
  });
  ocrWorkerLang = lang;
  return ocrWorker;
}
function hasCJK(s) { return /[\u4e00-\u9fa5]/.test(s || ''); }
async function ocrFile(file) {
  if (!file) return;
  const bar = document.getElementById('ocrBar');
  bar.style.display = 'block';
  bar.querySelector('i').style.width = '12%';
  ui.go.disabled = true;
  try {
    const wantZh = curDir.split('>')[0] === 'zh';
    const primary = wantZh ? 'chi_sim' : 'eng';
    setStatus('识别中…（首次需下载识别模型）');
    let w = await ensureOcr(primary);
    bar.querySelector('i').style.width = '45%';
    let r = await w.recognize(file);
    let text = (r && r.data && r.data.text || '').trim();
    let conf = (r && r.data && r.data.confidence) || 0;
    // 中文引擎空手而归 / 置信度低 → 再用英文引擎兜一次
    if ((!text || conf < 45) && primary === 'chi_sim') {
      bar.querySelector('i').style.width = '65%';
      w = await ensureOcr('eng');
      const r2 = await w.recognize(file);
      const t2 = (r2 && r2.data && r2.data.text || '').trim();
      if (t2.length > text.length) { text = t2; conf = (r2.data && r2.data.confidence) || 0; }
    }
    bar.querySelector('i').style.width = '100%';
    if (!text) { setStatus('没识别到文字：靠近一点、光线均匀、正对拍摄再试。'); return; }
    const clean = text
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      // tesseract 中文会把字与字之间插空格，这里压掉（英文单词间的空格保留）
      .replace(/([\u4e00-\u9fa5])[ \t]+(?=[\u4e00-\u9fa5])/g, '$1')
      .replace(/([\u4e00-\u9fa5])[ \t]+(?=[，。、；：！？（）《》])/g, '$1')
      .trim();
    ui.input.value = clean;
    setStatus(`识别完成：${clean.length} 字（置信度 ${Math.round(conf)}%），已填入原文框，点「翻译」即可。`);
    ui.input.focus();
  } catch (e) {
    setStatus('识别失败：' + (e.message || e));
  } finally {
    setTimeout(() => { bar.style.display = 'none'; bar.querySelector('i').style.width = '0'; }, 800);
    ui.go.disabled = false;
    try { document.getElementById('ocrFile').value = ''; document.getElementById('ocrFileCam').value = ''; } catch (e) {}
  }
}

/* ---------------- 水印（与安卓"客户/单号"水印同口径） ---------------- */
function renderWatermark() {
  if (!ui.wm) return;
  if (!lic) { ui.wm.textContent = '试用版 · 未激活'; return; }
  const dev = String(lic.dev || '').replace(/-/g, '').slice(-4);
  const bits = ['中睿盛世'];
  if (lic.cus) bits.push(String(lic.cus));
  if (lic.no) bits.push('单号 ' + String(lic.no));
  if (dev) bits.push('设备 …' + dev);
  bits.push('到期 ' + (lic.exp || '—'));
  ui.wm.textContent = bits.join(' · ');
}

/* ---------------- 朗读（对齐安卓 TtsPlayer：播放 / 停止 / 重播） ---------------- */
let speaking = false;
function ttsLangFor(code) {
  return ({ zh: 'zh-CN', en: 'en-US' })[code] || code || 'zh-CN';
}
function stopSpeak() {
  try { speechSynthesis.cancel(); } catch (e) {}
  try { if (audioEl) { audioEl.pause(); audioEl.currentTime = 0; audioEl = null; } } catch (e) {}
  speaking = false;
  ui.tts.textContent = '朗读';
}
/* 朗读：优先云端服务 sherpa-onnx 语音包（与安卓同款音色），拿不到才退回系统语音。
   云端服务合成的是 wav，手机只负责播，不做任何模型加载。 */
let audioEl = null;
function playWavB64(b64) {
  try { if (audioEl) { audioEl.pause(); audioEl = null; } } catch (e) {}
  audioEl = new Audio('data:audio/wav;base64,' + b64);
  audioEl.onended = () => { stopSpeak(); };
  audioEl.onerror = () => { stopSpeak(); setStatus('播放失败：音频无法解码。'); };
  audioEl.play().catch((e) => { stopSpeak(); setStatus('播放失败：' + (e.message || e)); });
}

async function speak() {
  const text = (ui.out.textContent || '').trim();
  if (!text || text === '—') { setStatus('没有可朗读的译文。'); return; }
  if (speaking) { stopSpeak(); setStatus('已停止朗读。'); return; }
  const target = curDir.split('>')[1] || 'zh';
  if (MODE() === 'srv') {
    ui.tts.disabled = true;
    setStatus('云端服务合成语音中…');
    try {
      const r = await fetch(ZR_API + '/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text, lang: target }),
        cache: 'no-store',
      });
      const j = await r.json().catch(() => ({}));
      if (j.ok && j.wav) {
        speaking = true; ui.tts.textContent = '停止';
        playWavB64(j.wav);
        setStatus(`正在朗读（云端服务同款音色，合成 ${((j.ms || 0) / 1000).toFixed(1)} s）`);
        return;
      }
    } catch (e) {
      /* 云端服务没这个语种或网络断了，退回系统语音 */
    } finally {
      ui.tts.disabled = false;
    }
  }
  if (!('speechSynthesis' in window)) { setStatus('本机不支持朗读（系统语音不可用）。'); return; }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = ttsLangFor(target);
  u.rate = 1.0;
  u.onend = () => { stopSpeak(); };
  u.onerror = () => { stopSpeak(); setStatus('朗读失败：系统语音不可用。'); };
  try {
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
    speaking = true;
    ui.tts.textContent = '停止';
    setStatus('正在朗读译文…');
  } catch (e) {
    stopSpeak();
    setStatus('朗读失败：' + (e.message || e));
  }
}

/* ---------------- 急救指南（内容真源：安卓 EmergencyGuides.kt 抽取） ---------------- */
let guides = null;
async function loadGuides() {
  if (guides) return guides;
  const r = await fetch('./data/guides.json', { cache: 'force-cache' });
  if (!r.ok) throw new Error('指南数据缺失（HTTP ' + r.status + '）');
  guides = await r.json();
  const sel = ui.guideSel;
  guides.guides.forEach((g) => {
    const o = document.createElement('option');
    o.value = g.key;
    o.textContent = g.title;
    sel.appendChild(o);
  });
  return guides;
}
function guideFullText(g) {
  const out = [];
  out.push(g.title, '');
  out.push('【严重程度】' + (g.level || ''), '');
  out.push('【急救步骤】');
  (g.steps || []).forEach((s, i) => out.push((i + 1) + '. ' + s));
  if ((g.bans || []).length) { out.push('', '【禁止事项】'); g.bans.forEach((s) => out.push('· ' + s)); }
  if ((g.call120 || []).length) { out.push('', '【何时拨打120】'); g.call120.forEach((s) => out.push('· ' + s)); }
  if ((g.supplies || []).length) { out.push('', '【必备用品】'); g.supplies.forEach((s) => out.push('· ' + s)); }
  return out.join('\n');
}

/* 语音识别结果对齐整句库（v1.0.28）：Whisper-small 会把「另计」听成「令计」，一字之差就命中不了定稿表，
   客户看到的是「识别对了大半、翻译却整句跑偏」。做法：与 refs 的中文句做编辑距离比对，
   相似度 ≥0.86 就用定稿原句替换识别文本——只在本机内存里比对 31 条，几十毫秒。 */
function levDist(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
async function snapRef(text) {
  const j = await loadRefs();
  if (!j || !j.items) return { text };
  const n = normSent(text);
  if (!n) return { text };
  let best = null, bs = 0;
  for (const it of j.items) {
    const m = normSent(it.zh);
    const d = levDist(n, m);
    const s = 1 - d / Math.max(n.length, m.length);
    if (s > bs) { bs = s; best = it; }
  }
  if (best && bs >= 0.86) return { text: best.zh, id: best.id, score: bs };
  return { text };
}
/* 识别文本的标点/空格规整（云端服务新版已做一遍，这里兜旧云端服务与纯前端路径） */
/* v1.0.31：Whisper 在长音频/停顿处会复读同一句，相邻高相似句只留第一句 */
function levQuick(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}
function dedupeSent(t) {
  const parts = String(t || '').match(/[^。！？!?；;]+[。！？!?；;]?/g) || [];
  const out = [];
  const norm = (s) => s.replace(/[，。！？；：、,.!?;:\s"'“”‘’（）()《》·]/g, '').toLowerCase();
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) continue;
    const np = norm(p);
    if (out.length) {
      const nq = norm(out[out.length - 1]);
      const sim = 1 - levQuick(np, nq) / Math.max(np.length, nq.length, 1);
      if (np === nq) continue;  /* 只丢完全相同的复读句；近义句是用户真的说了三句，不能合并 */
    }
    out.push(p);
  }
  return out.join('');
}
function tidyVoice(raw) {
  let t = String(raw || '').trim();
  if (!/[\u3400-\u9fff]/.test(t)) return t.replace(/\s+/g, ' ');
  t = t.replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, '，')
    .replace(/\s*([?？])\s*/g, '？')
    .replace(/\s*([!！])\s*/g, '！')
    .replace(/\s*([;；])\s*/g, '；')
    .replace(/([\u3400-\u9fff，。？！；：、])\s+(?=[\u3400-\u9fff])/g, '$1')
    .trim();
  /* 不做任何去重：用户真的会连说两三句（17:18 真机就是三句），合并会丢内容 */
}

/* ---------------- 事件 ---------------- */
/* 语音互译（P1）：iOS Safari 录音只出 audio/mp4，手机端不做解码——整段音频直接发给云端服务，
   云端服务 ffmpeg 转 16 kHz + Whisper-small 识别，回文字填进原文框并立即翻译。识别与翻译都不在手机上。 */
let rec = null, recChunks = [], recStream = null, recT0 = 0, recTimer = null;

function blobToB64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).replace(/^data:[^,]*,/, ''));
    fr.onerror = rej;
    fr.readAsDataURL(blob);
  });
}

/* v1.0.29：iOS 上手指微动/页面回弹就会触发 pointerleave，以前挂在它上面收尾，
   结果一按就被判「说话时间太短」。改成只认真正的松手（document 级 pointerup/cancel）。 */
let recPressed = false;

async function micStart(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (rec || busy) return;
  recPressed = true;
  /* 2026-12-12（v1.0.28）：按住说话以前只在「云端服务」模式可用，自动模式（默认）直接点到死路。
     现在自动模式也放行——识别仍由云端服务 Whisper 做，只是不再卡模式开关。
     健康状态用同步缓存判断（不 await），避免异步请求打断 iOS 的 getUserMedia 用户手势。 */
  if (MODE() === 'device' || MOTHER_OFF || SRV_H.ok === false) { setStatus('语音识别需要云端服务在线：离线版不支持语音，请用键盘输入；需要语音识别请用安卓版（本机识别）。'); return; }
  if (!navigator.mediaDevices || !window.MediaRecorder) { setStatus('当前浏览器不支持录音，请用 Safari 打开 https 地址。'); return; }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    /* 等权限弹窗期间用户可能已经松手：这时直接放弃，别开始录 */
    if (!recPressed) { recStream.getTracks().forEach((t) => t.stop()); recStream = null; return; }
    /* iOS Safari 只稳定支持 audio/mp4；安卓/桌面 Chrome 常常只有 webm/opus。逐个试，别写死。 */
    const MIMES = ['audio/mp4', 'audio/mp4;codecs=mp4a.40.2', 'audio/aac',
      'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    const mime = MIMES.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || '';
    rec = new MediaRecorder(recStream, mime ? { mimeType: mime } : undefined);
    recChunks = []; recT0 = performance.now();
    rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) recChunks.push(ev.data); };
    /* 给 timeslice：Safari 在「很短就 stop」时可能一个 dataavailable 都不发，分段收更稳 */
    rec.start(250);
    ui.mic.style.background = '#c0392b';
    ui.mic.textContent = '松开发送 0.0s';
    setStatus('正在录音…松手即发送给云端服务识别（最长 60 秒）');
    /* 计时 + 上限：iOS 上按住不放很容易忘手，超 60 秒自动停 */
    clearInterval(recTimer);
    recTimer = setInterval(() => {
      const s = (performance.now() - recT0) / 1000;
      ui.mic.textContent = '松开发送 ' + s.toFixed(1) + 's';
      if (s >= 60) micStop();
    }, 200);
  } catch (err) {
    rec = null; clearInterval(recTimer); recTimer = null;
    ui.mic.textContent = '按住说';
    setStatus('无法打开麦克风：' + (err.message || err) + '（需在 https 页面并允许麦克风权限）');
  }
}

async function micStop() {
  recPressed = false;
  if (!rec) return;
  clearInterval(recTimer); recTimer = null;
  const r = rec, chunks = recChunks;
  rec = null; recChunks = [];
  const secs = (performance.now() - recT0) / 1000;
  ui.mic.textContent = '按住说';
  ui.mic.style.background = '';
  await new Promise((res) => { r.onstop = () => res(); try { r.stop(); } catch (e) { res(); } });
  if (recStream) { recStream.getTracks().forEach((t) => t.stop()); recStream = null; }
  const blob = new Blob(chunks, { type: r.mimeType || 'audio/mp4' });
  if (blob.size < 500 || secs < 0.5) { setStatus(`说话时间太短（只录到 ${secs.toFixed(1)} 秒），请按住多说一会儿。`); return; }
  busy = true; ui.go.disabled = true; ui.mic.disabled = true;
  setStatus('云端服务识别中…（音频与原文都只在云端服务上处理）');
  try {
    const b64 = await blobToB64(blob);
    const s = curDir.split('>')[0];
    const resp = await fetch(ZR_API + '/api/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: b64, mime: blob.type || 'audio/mp4', lang: s === 'auto' ? '' : s }),
      cache: 'no-store',
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || !j.ok) throw new Error(j.err || ('云端服务返回 HTTP ' + resp.status));
    let text = tidyVoice(String(j.text || '').trim());
    if (!text) { setStatus('没听清，请再说一次。'); return; }
    /* 多句（复读被去重后仍剩多句）：逐句对齐定稿库，再拼回中文定稿 */
    const segs = (text.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [text]).map((s) => s.trim()).filter(Boolean);
    if (segs.length > 1) {
      logStage('识别到 ' + segs.length + ' 句，逐句对齐整句库后合并');
      const fixed = [];
      for (const s of segs) { const sn = await snapRef(s); fixed.push(sn.id ? sn.text : s); }
      text = fixed.join('');
    }
    /* 识别串对齐定稿整句库：把「令计」这类同音错字直接修回「另计」，顺带保证后面能秒出定稿 */
    const snap = await snapRef(text);
    if (snap.id) {
      logStage('语音识别对齐整句库: ' + snap.id + '（相似度 ' + snap.score.toFixed(2) + '）→ ' + snap.text);
      text = snap.text;
    } else if (text !== String(j.text || '').trim()) {
      logStage('识别文本已规整标点');
    }
    ui.input.value = text;
    setStatus(`识别完成：${j.secs || secs.toFixed(1)} 秒音频 → ${text.length} 字（${((j.ms || 0) / 1000).toFixed(1)} s），开始翻译…`);
    busy = false; ui.go.disabled = false;
    await translate();
  } catch (err) {
    setStatus('识别失败：' + (err.message || err));
  } finally {
    busy = false; ui.go.disabled = false; ui.mic.disabled = false;
  }
}

ui.go.addEventListener('click', translate);
ui.mic.addEventListener('pointerdown', micStart);
/* 不在按钮上监听 pointerup/pointerleave：iOS 手指略滑出按钮、页面回弹都会让按钮收到
   pointerleave，录音被误判成「太短」。改在 document 上收松手，按在哪都算。 */
document.addEventListener('pointerup', () => { if (rec) micStop(); }, true);
document.addEventListener('pointercancel', () => { if (rec) micStop(); }, true);
ui.mic.addEventListener('contextmenu', (e) => e.preventDefault());
ui.mic.style.touchAction = 'none';
ui.mic.style.webkitUserSelect = 'none';
ui.mic.style.webkitTouchCallout = 'none';
ui.input.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') translate();
});
ui.swap.addEventListener('click', () => {
  const [s, t] = curDir.split('>');
  // 源是「自动识别」时没有具体码可对调，退到上次识别到的语种（没有就用中/英按目标推断）
  const realS = s === 'auto' ? (t === 'zho_Hans' ? 'eng_Latn' : 'zho_Hans') : s;
  switchDir(t + '>' + realS);
});
ui.src.addEventListener('change', () => switchDir(ui.src.value + '>' + ui.dst.value));
ui.dst.addEventListener('change', () => switchDir(ui.src.value + '>' + ui.dst.value));

ui.tts.addEventListener('click', speak);
/* 拍照 / 相册取词 */
(function () {
  const cam = document.getElementById('ocrCam');
  const pick = document.getElementById('ocrPick');
  const fCam = document.getElementById('ocrFileCam');
  const fBox = document.getElementById('ocrFile');
  if (!cam) return;
  cam.addEventListener('click', () => fCam.click());
  pick.addEventListener('click', () => fBox.click());
  fCam.addEventListener('change', () => ocrFile(fCam.files && fCam.files[0]));
  fBox.addEventListener('change', () => ocrFile(fBox.files && fBox.files[0]));
})();

ui.guideSel.addEventListener('change', async () => {
  const key = ui.guideSel.value;
  if (!key) return;
  try {
    const d = await loadGuides();
    const g = d.guides.find((x) => x.key === key);
    if (!g) return;
    ui.input.value = guideFullText(g);
    setStatus('已填入《' + g.title + '》，点「翻译」即可。');
    ui.input.focus();
  } catch (e) {
    setStatus('指南读取失败：' + (e.message || e));
  }
});

/* 指南下拉项在首屏后异步补齐，不阻塞翻译 */
setTimeout(() => { loadGuides().catch((e) => console.warn('指南未加载', e)); }, 1200);

ui.clear.addEventListener('click', () => {
  stopSpeak();
  ui.input.value = ''; ui.out.textContent = '—'; setStatus('已清空。'); ui.input.focus();
});

ui.copy.addEventListener('click', async () => {
  let t = ui.out.textContent || '';
  if (!t || t === '—') { setStatus('没有可复制的译文。'); return; }
  if (lic && (lic.cus || lic.no)) {
    const tag = ['—', '中睿盛世', lic.cus || '', lic.no ? '单号 ' + lic.no : ''].filter(Boolean).join(' ');
    t = t + '\n\n' + tag + ' · 本译文仅供该客户使用';
  }
  try {
    await navigator.clipboard.writeText(t);
    setStatus('译文已复制。');
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = t; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    setStatus('译文已复制。');
  }
});

ui.prewarm.addEventListener('click', async () => {
  if (busy) return;
  busy = true; ui.prewarm.disabled = true;
  const id = deviceModelId();
  try {
    if (id) {
      await ensurePipe();
      setStatus('当前方向离线包已缓存，断网可用。');
    } else {
      /* 当前方向（英→日/韩/泰/葡、以及未覆盖的语对）没有 90 MB 专用离线包，
         走 1.5B 端侧大模型；此前这个按钮只会去建不存在的离线包并报错。 */
      setStatus('当前方向没有离线包，改为预下载端侧大模型（约 1 GB，一次下好断网可复用）…');
      await ensureLLM();
      showBar(false);
      setStatus('端侧大模型已就绪：没离线包的方向现在也能离线翻。');
    }
  } catch (e) {
    showBar(false);
    setStatus('预下载失败：' + (e.message || e));
  } finally { busy = false; ui.prewarm.disabled = false; }
});

ui.check.addEventListener('click', async () => {
  if (busy) return;
  busy = true; ui.check.disabled = true;
  try { await selfCheck(); } catch (e) { setStatus('自检异常：' + (e.message || e)); }
  finally { busy = false; ui.check.disabled = false; }
});

/* 「清除本地缓存」只清模型与页面缓存，绝不碰授权与设备码——
   客户点一下就把授权清掉＝逼他重新申领，这是绝对不能发生的（2026-12-10 用户明确要求）。 */
const KEEP_KEYS = ['zr_lic_v1', 'zr_dev_v1', 'zr_dir_v1', 'zr_build_seen',
  'zr_api', 'zr_mode', 'zr_model_host', 'zr_model_host_ok', 'zr_pack_ok', 'zr_llm_host'];
function clearCachesKeepAuth() {
  const backup = {};
  KEEP_KEYS.forEach((k) => { try { backup[k] = localStorage.getItem(k); } catch (e) {} });
  try { localStorage.clear(); } catch (e) {}
  KEEP_KEYS.forEach((k) => {
    if (backup[k] != null) { try { localStorage.setItem(k, backup[k]); } catch (e) {} }
  });
  // 授权同时留一份在 Cookie 里（清 localStorage 也能救回来）
  try {
    if (backup['zr_lic_v1']) {
      document.cookie = 'zr_lic_bak=' + encodeURIComponent(backup['zr_lic_v1']) + ';path=/;max-age=315360000;SameSite=Lax;Secure';
    }
  } catch (e) {}
}

/* 缓存分两类（v1.0.39）：
   ① 页面壳：版本一换就该丢，丢了不心疼；
   ② 模型仓：一个包 90–113 MB、大模型 1 GB，客户流量和等待都在这上面，绝不能被「清缓存」连带清掉。 */
const MODEL_CACHE_PREFIX = ['transformers', 'zr-ort', 'zr-llm', 'zr-model', 'webllm'];
const isModelCache = (n) => MODEL_CACHE_PREFIX.some((k) => String(n).indexOf(k) === 0);
async function dropShellCaches() {
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => !isModelCache(n)).map((n) => caches.delete(n)));
  } catch (e) {}
}
async function dropAllCaches() {
  try {
    const names = await caches.keys();
    await Promise.all(names.map((n) => caches.delete(n)));
  } catch (e) {}
  try { localStorage.removeItem('zr_pack_ok'); } catch (e) {}
  vaultForget();
}

ui.reset.addEventListener('click', async () => {
  if (!confirm('只清页面缓存（升级/排版异常时用）。\n已下载的离线包与授权都保留，不需重新下载。继续？')) return;
  clearCachesKeepAuth();
  await dropShellCaches();
  location.replace(location.pathname);
});

/* 真正需要重下的场景才给这个入口，二次确认，避免误点 */
const resetPacks = $('resetPacks');
if (resetPacks) resetPacks.addEventListener('click', async () => {
  if (!confirm('将删除本机已下载的离线包（约 100 MB 起，大模型约 1 GB），需要重新下载。\n授权与设备码保留。确定继续？')) return;
  if (!confirm('再确认一次：删除后没有网络就用不了离线翻译，确定？')) return;
  await dropAllCaches();
  location.replace(location.pathname);
});

window.addEventListener('online', () => { ui.net.textContent = '在线'; ui.net.className = 'tag'; });
window.addEventListener('offline', () => { ui.net.textContent = '离线'; ui.net.className = 'tag ok'; });

/* iOS 添加到主屏幕提示 */
(function () {
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  if (isIOS && !standalone) setTimeout(() => { ui.a2hs.style.display = 'block'; }, 1800);
  ui.a2hsClose.addEventListener('click', () => { ui.a2hs.style.display = 'none'; });
})();

/* Service Worker 注册（离线壳） */
BOOT('D 事件已绑定');

/* 排障钩子：真机上可直接 window.__zr.api 看现役地址、window.__zr.tr('文本') 直调接口 */
window.__zr = {
  api: () => ZR_API,
  mode: () => MODE(),
  disc: discoverApi,
  tr: (t) => apiTranslate(t),
  srv: () => SRV_H,                      // 云端服务健康缓存快照 {ok, at}
  probe: () => srvHealthy(true),         // 强制重新探测一次
};

/* 云端服务推理模式：手机端不加载模型，先探活再标「云端服务在线」 */
if (MODE() === 'srv') {
  setTimeout(async () => {
    try {
      await discoverApi();
      let ok = false;
      try {
        const h = await fetch(ZR_API + '/health', { cache: 'no-store' });
        ok = h.ok;
      } catch (e) { ok = false; }
      ui.state.textContent = ok ? '云端服务在线' : '云端服务离线';
      ui.state.className = ok ? 'tag ok' : 'tag warn';
      setStatus(ok
        ? '云端服务在线 · 模型在云端服务上推理，手机端无需下载模型'
        : '云端服务在线增强未开通（离线版）；翻译仍在本机完成');
    } catch (e) {}
  }, 600);
}
if ('serviceWorker' in navigator && !location.search.includes('nosw')) {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW 注册失败', e));
}

/* v1.0.37 慢网自述：5 Mbps 移动网下客户最常问「是不是坏了」。
   这里只做提示，不改行为：在线翻译照走云端服务（不需要下运行时），离线包要等 Wi-Fi。 */
(function slowNetHint() {
  try {
    const c = navigator.connection || {};
    const et = c.effectiveType || '';
    const slow = c.saveData || /(^|-)2g$/.test(et) || et === '3g';
    if (!slow) return;
    const mbps = c.downlink ? ('约 ' + c.downlink + ' Mbps') : '偏慢';
    const net = document.getElementById('netTag');
    if (net) net.textContent = '慢网';
    setTimeout(function () {
      setStatus('当前网速' + mbps + '：文字翻译仍走云端服务（不下载运行时），可用；' +
        '离线包与端侧模型约 1 GB，请连 Wi-Fi 再点「下载离线包」。出问题点下方「一键诊断」→「导出日志」。');
    }, 2600);
  } catch (e) {}
})();

/* 初始方向：URL 参数 > 本地记忆 > 中→英；先把 200 语种表读进来再填下拉 */
/* iOS/Android 浏览器在存储吃紧或长期不用时会回收 CacheStorage —— 1 GB 的离线包
   一旦被回收，客户就要重下。这里在首启就把站点标成「持久存储」，并记录结果给界面读数。 */
async function ensurePersist() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return;
    let ok = await navigator.storage.persisted();
    if (!ok) ok = await navigator.storage.persist();
    try { localStorage.setItem('zr_persist', ok ? 'granted' : 'denied'); } catch (e) {}
    try { logStage('持久存储：' + (ok ? '已授权（离线包不会被系统回收）' : '未授权（空间紧张时可能被回收）')); } catch (e) {}
  } catch (e) {}
}
/* 本机存储实况（2026-12-12 用户问「能不能存到手机私有目录」时补的读数）：
   PWA 拿不到「文件 App 里可见的文件夹」，但有 Web 的私有存储 —— CacheStorage / OPFS，
   只有本页面这个 origin 能读写，其他 App、其他网页都看不到，也不上传。
   iOS 上真正决定「会不会被清」的不是目录位置，而是两条：
   ① 有没有「添加到主屏幕」——只有装了主屏，7 天不互动的自动清理才不适用；
   ② navigator.storage.persist() 是否授权——Safari 可能每次重开都要重新申请，所以每次启动都问一遍。 */
async function storageLine() {
  const out = [];
  try {
    out.push(localStorage.getItem('zr_persist') === 'granted' ? '长期保留：已授权' : '长期保留：未授权（系统空间紧张时可能被回收）');
  } catch (e) {}
  try {
    const est = await navigator.storage.estimate();
    if (est && est.quota) out.push('已用 ' + (est.usage / 1048576).toFixed(0) + ' / ' + (est.quota / 1048576).toFixed(0) + ' MB');
  } catch (e) {}
  out.push('私有存储：仅本页面可读写，其他 App 与网页看不到');
  try { if (navigator.storage && navigator.storage.getDirectory) out.push('私有文件系统 OPFS 可用'); } catch (e) {}
  try {
    const standalone = window.navigator.standalone === true ||
      window.matchMedia('(display-mode: standalone)').matches;
    out.push(standalone ? '已装到主屏：7 天不互动不清理' : '<b>尚未装到主屏：浏览器里 7 天不互动会被清理，请用「分享→添加到主屏幕」</b>');
  } catch (e) {}
  return out.filter(Boolean).join(' · ');
}

(async function init() {
  renderWatermark();
  ensurePersist();
  try {
    const r = await fetch('./data/langs.json', { cache: 'no-cache' });
    if (r.ok) {
      const a = await r.json();
      if (Array.isArray(a) && a.length >= 200) {
        LANGS = a;
        LNAME = new Map(a.map((x) => [x.code, x.name]));
      }
    }
  } catch (e) { logStage('langs.json 读取失败，用最小内置表：' + (e && e.message)); }
  buildLangSelects();
  const q = new URLSearchParams(location.search).get('d');
  let d = q;
  if (!d) { try { d = localStorage.getItem(DIR_KEY); } catch (e) {} }
  applyDir(d);
})();

/* ---------------- 离线包（端侧推理）开关：中英双向下机，断网可用 ---------------- */
(function offlinePackUI() {
  const btn = $('offBtn');
  const info = $('offInfo');
  if (!btn || !info) return;

  /* v1.0.39：不再靠「文件个数≥10」的粗判，改成逐文件点数、要求每个模型的文件都在、
     且每个缓存响应都有实体字节（0 字节＝上次下断了的残片，必须补）。
     全部齐了才写 zr_pack_ok，界面据此显示「已下载 · 长期保留」，之后启动不再重下。 */
  const PACK_FILES_PER_MODEL = 10;
  async function packState() {
    const chain = deviceModels();
    if (!chain.length) return { ok: false, txt: '当前语言对没有离线包', need: 0, hit: 0 };
    const keys = chain.map((id) => String(id).split('/')[1]).filter(Boolean);
    const need = chain.length * PACK_FILES_PER_MODEL;
    try {
      const names = await caches.keys();
      const entries = [];
      for (const n of names) {
        let c;
        try { c = await caches.open(n); } catch (e) { continue; }
        for (const req of await c.keys()) entries.push({ url: req.url, req, cache: c });
      }
      let hit = 0;
      const missing = [];
      for (const k of keys) {
        const mine = entries.filter((e) => e.url.indexOf(k) >= 0);
        let good = 0;
        for (const e of mine) {
          if (await cachedFileOk(e.cache, e.req)) { good++; hit++; }
        }
        if (good < PACK_FILES_PER_MODEL) missing.push(k + '(' + good + '/' + PACK_FILES_PER_MODEL + ')');
        else if (mine.length) hit += 0;
      }
      const ok = missing.length === 0;
      if (ok) {
        try {
          localStorage.setItem('zr_pack_ok', JSON.stringify({ dir: curDir, models: chain, at: Date.now() }));
        } catch (e) {}
      } else {
        try { localStorage.removeItem('zr_pack_ok'); } catch (e) {}
      }
      const mb = chain.length * 90;
      return {
        ok, need, hit, missing,
        txt: ok
          ? ('已下载 ' + chain.length + ' 个语言包 · 约 ' + mb + ' MB · <b>长期保留</b>（不会自动重下）')
          : ('未下载完整（' + chain.length + ' 个包 · 约 ' + mb + ' MB）' + (hit ? ' · 已有 ' + hit + '/' + need + ' 个文件' : '')),
      };
    } catch (e) { return { ok: false, txt: '缓存不可读', need: 0, hit: 0 }; }
  }

  async function refresh() {
    const st = await packState();
    const head = MODE() === 'device'
      ? '状态：<b>本机离线（强制）</b>'
      : '状态：<b>自动 · 离线优先</b>（先本机离线包/端侧模型；本机不行才走云端服务 200 语种 + 补译 + 回填）';
    let extra = '';
    try { const sl = await storageLine(); if (sl) extra = '<br>' + sl; } catch (e) {}
    info.innerHTML = head + ' · ' + st.txt + extra + '<br>' + tierText();
    btn.textContent = MODE() === 'device' ? '恢复自动（离线优先）' : (st.ok ? '强制本机离线' : '下载离线包');
  }

  btn.addEventListener('click', async () => {
    if (MODE() === 'device') {
      localStorage.setItem('zr_mode', 'auto');
      location.reload();
      return;
    }
    const chain = deviceModels();
    if (!chain.length) {
      setStatus('这个语言对没有离线包：可下机的是 中/英/法/德/西/俄/阿/越/意/荷/印尼/印地/日（日语、韩语、泰语可作原文，葡语暂无）。云端服务在线时不受影响。');
      return;
    }
    const st0 = await packState();
    if (st0.ok) {
      localStorage.setItem('zr_mode', 'device');
      location.reload();
      return;
    }
    btn.disabled = true;
    const mb = chain.length * 90;
    setStatus(`正在下载 ${chain.length} 个语言包（共约 ${mb} MB，请保持页面在前台、别切走）…`);
    try {
      for (let i = 0; i < chain.length; i++) {
        if (chain.length > 1) setStatus(`下载第 ${i + 1}/${chain.length} 个语言包（共约 ${mb} MB）…`);
        await ensurePipeFor(chain[i]);
      }
      try {
        localStorage.setItem('zr_pack_ok', JSON.stringify({ dir: curDir, models: chain, at: Date.now() }));
        localStorage.setItem('zr_pack_at', new Date().toISOString());
      } catch (e) {}
      setStatus('离线包已就绪并长期保留：云端服务不在线时自动用它兜底，也可以开飞行模式试。以后不会再重复下载。');
    } catch (e) {
      setStatus('离线包下载失败：' + (e && e.message ? e.message : e));
    }
    btn.disabled = false;
    refresh();
  });

  window.__zrOffRefresh = refresh;
  detectCaps().then(function (c) {
    CAPS = c;
    window.__zrCaps = c;
    try { logStage('本机档位 ' + c.tier + ' · WebGPU ' + (c.webgpu ? '有' : '无') + ' · 单块显存 ' + (c.maxBuffer ? Math.round(c.maxBuffer / 1048576) + 'MB' : '—') + ' · 配额 ' + (c.quota ? (c.quota / 1073741824).toFixed(1) + 'GB' : '—')); } catch (e) {}
    refresh();
  }).catch(function () { refresh(); });
  setTimeout(refresh, 1500);
  setInterval(refresh, 30000);
})();















/* ===================== 售后诊断：手机在外网（4G/5G）连云端服务时定位问题 =====================
   目的：客户说「连不上 / 翻不出来」时，一次诊断就分清是
   ① 手机自身没网 ② 外网通但云端服务/隧道不通 ③ 云端服务在但翻译接口异常 ④ 只是慢。
   结论、每一步的耗时与错误类型、屏上日志，一起导出成 txt 交给售后，不用来回问。 */
const ZRDIAG = (function () {
  var LAST = null;
  var nowMs = function () { return (window.performance && performance.now) ? performance.now() : Date.now(); };

  function cls(e) {
    var m = String((e && (e.message || e.name)) || e || '');
    var s = m.toLowerCase();
    if (s.indexOf('abort') >= 0 || s.indexOf('timeout') >= 0 || s.indexOf('超时') >= 0)
      return '超时无响应（丢包 / 隧道已断 / 弱网）';
    if (s.indexOf('cors') >= 0) return 'CORS 或代理拦截';
    if (s.indexOf('certificate') >= 0 || s.indexOf('tls') >= 0 || s.indexOf('ssl') >= 0) return 'TLS / 证书问题';
    if (s.indexOf('load failed') >= 0 || s.indexOf('failed to fetch') >= 0 || s.indexOf('network') >= 0)
      return '网络层失败（DNS 不解析 / 连接被拒 / 被运营商拦截）';
    return '未知错误：' + m.slice(0, 80);
  }

  async function step(url, init, timeoutMs) {
    var t0 = nowMs();
    var ctl = new AbortController();
    var to = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeoutMs || 8000);
    var out = { url: url, ms: 0, status: 0, ok: false, err: '', body: '' };
    try {
      var r = await fetch(url, Object.assign({ cache: 'no-store' }, init || {}, { signal: ctl.signal }));
      out.status = r.status;
      out.ok = !!r.ok;
      try { out.body = await r.text(); } catch (e) {}
    } catch (e) { out.err = cls(e); }
    clearTimeout(to);
    out.ms = Math.round(nowMs() - t0);
    return out;
  }

  function env() {
    var c = (navigator.connection || navigator.mozConnection || navigator.webkitConnection) || {};
    var e = {
      '时间': new Date().toString(),
      '在线标记 navigator.onLine': String(navigator.onLine),
      '网络类型 connection.type': c.type || '未知（iOS 不披露）',
      '有效带宽 effectiveType': c.effectiveType || '-',
      '下行估计 downlink': (c.downlink != null ? c.downlink + ' Mbps' : '-'),
      '往返估计 rtt': (c.rtt != null ? c.rtt + ' ms' : '-'),
      '省流量模式': c.saveData ? '开' : '关',
      '页面协议': location.protocol + '//' + location.host,
      '屏幕': (screen.width + 'x' + screen.height) + ' @' + (window.devicePixelRatio || 1) + 'x',
      '语言/时区': (navigator.language || '') + ' / ' + (Intl.DateTimeFormat().resolvedOptions().timeZone || ''),
      '模式 MODE': (typeof MODE === 'function' ? MODE() : '?'),
      '当前云端服务地址 ZR_API': (typeof ZR_API === 'string' ? ZR_API : '?'),
      '缓存地址 localStorage.zr_api': (function () { try { return localStorage.getItem('zr_api') || '-'; } catch (e) { return '-'; } })(),
      'UA': navigator.userAgent,
      /* 存储取证（售后判断「是不是被系统清了」的关键三行） */
      '主屏安装 standalone': (window.navigator.standalone === true ||
        (function () { try { return window.matchMedia('(display-mode: standalone)').matches; } catch (e) { return false; } })()) ? '是' : '否（7 天不互动会被清理）',
      '持久存储 zr_persist': (function () { try { return localStorage.getItem('zr_persist') || '-'; } catch (e) { return '-'; } })(),
      '离线包标记 zr_pack_ok': (function () { try { return localStorage.getItem('zr_pack_ok') || '-'; } catch (e) { return '-'; } })(),
      '离线包导入记录 zr_imp_v1': (function () { try { var m = JSON.parse(localStorage.getItem('zr_imp_v1') || 'null'); if (!m) return '-'; return (m.packs || []).map(function (p) { return p.dir + '(' + (p.files || []).length + '文件)'; }).join(' + ') + ' / ' + ((m.bytes || 0) / 1048576).toFixed(1) + ' MB / ' + new Date(m.at || 0).toLocaleString(); } catch (e) { return '解析失败'; } })(),
      '离线包缓存条目 zr-pack': (window.__zrPackEntries != null ? window.__zrPackEntries : '-'),
      '私有文件系统 OPFS': (navigator.storage && navigator.storage.getDirectory) ? '可用' : '不可用'
    };
    return e;
  }

  async function run() {
    var R = { at: new Date().toISOString(), env: env(), steps: [], verdict: '', level: 0, api: '', trMs: 0 };
    /* v1.0.50：把「离线包到底在不在」变成硬数字，别让售后靠猜 */
    try { var pk = await caches.open('zr-pack'); var pkn = (await pk.keys()).length; window.__zrPackEntries = pkn; R.env['离线包缓存条目 zr-pack'] = pkn + ' 条'; } catch (e) {}
    /* 1. 站点自身（用品入口）—— 判「手机到底有没有外网」 */
    var st = await step('./version.json?ts=' + Date.now(), null, 8000);
    var shell = '';
    try { shell = (JSON.parse(st.body) || {}).build || ''; } catch (e) {}
    R.steps.push({ n: '① 入口站点 version.json', url: st.url, ms: st.ms, status: st.status, ok: st.ok, err: st.err, note: '壳版本 ' + (shell || '?') });

    /* 2. 站点下发的云端服务地址 */
    var pr = await step('./probe.json?ts=' + Date.now(), null, 8000);
    var cands = [];
    var motherPaused = false;
    if (pr.ok) {
      try {
        var pj = JSON.parse(pr.body) || {};
        /* v1.0.50：probe.json 声明 offline=true（零收入期云端服务暂停）时，不再拿缓存里的旧域名硬探，
           否则每次都报「③ 云端服务连不上」，把真问题（离线包没装）盖住。 */
        motherPaused = pj.offline === true;
        if (pj.api) cands.push(String(pj.api));
        if (pj.api2) cands.push(String(pj.api2));
      } catch (e) {}
    }
    R.steps.push({ n: '② 地址下发 probe.json', url: pr.url, ms: pr.ms, status: pr.status, ok: pr.ok, err: pr.err, note: (pr.body || '').slice(0, 160) });
    if (!motherPaused) {
      try { var la = localStorage.getItem('zr_api'); if (la) cands.push(la); } catch (e) {}
      if (typeof ZR_API === 'string' && ZR_API) cands.push(ZR_API);
      cands = cands.filter(function (u, i, a) { return u && a.indexOf(u) === i; }).map(function (u) { return String(u).replace(/\/+$/, ''); });
      if (!cands.length) R.steps.push({ n: '② 地址下发 probe.json', url: '-', ms: 0, status: 0, ok: false, err: '', note: '没有任何可用云端服务地址' });
    } else {
      R.steps.push({ n: '③ 云端服务在线增强', url: '-', ms: 0, status: 0, ok: true, err: '', note: 'probe.json offline=true：云端服务在线增强按计划暂停（零收入期），不属于故障，翻译以本机离线包为准' });
    }

    /* 3. 逐个云端服务地址探健康——分清「DNS/连不上」与「连上了但服务不健康」 */
    var good = '', lastErr = '';
    for (var i = 0; i < cands.length; i++) {
      var h = await step(cands[i] + '/health', null, 6000);
      var hj = null;
      try { hj = JSON.parse(h.body); } catch (e) {}
      var healthy = !!h.ok && !!hj && hj.ok !== false;
      R.steps.push({
        n: '③ 云端服务健康 ' + cands[i].replace(/^https?:\/\//, ''), url: cands[i] + '/health',
        ms: h.ms, status: h.status, ok: healthy, err: h.err,
        note: hj ? ('nllb=' + hj.nllb + ' asr=' + hj.asr + ' langs=' + hj.langs) : (h.body || '').slice(0, 120)
      });
      if (h.err) lastErr = h.err;
      if (healthy && !good) { good = cands[i]; break; }
    }

    /* 4. 翻译冒烟：云端服务在，接口能不能真干活 */
    var trOk = false;
    if (good) {
      R.api = good;
      var tr = await step(good + '/api/translate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '测试', src: 'zh', tgt: 'en' })
      }, 30000);
      R.trMs = tr.ms;
      var tj = null;
      try { tj = JSON.parse(tr.body); } catch (e) {}
      trOk = !!tr.ok && !!tj && tj.ok !== false && !!(tj.text || tj.out);
      R.steps.push({
        n: '④ 云端服务翻译冒烟 测试→test', url: good + '/api/translate', ms: tr.ms, status: tr.status, ok: trOk, err: tr.err,
        note: tj ? ('返回 ' + JSON.stringify(tj).slice(0, 140)) : (tr.body || '').slice(0, 140)
      });
    }

    /* 5. 结论 */
    var healthErrs = R.steps.filter(function (s) { return s.n.indexOf('③') === 0; });
    var allTimeout = healthErrs.length && healthErrs.every(function (s) { return s.err && s.err.indexOf('超时') >= 0; });
    if (!navigator.onLine) {
      R.level = 1; R.verdict = '① 手机自身处于离线状态（系统报告无网络）。先关飞行模式/切数据、换个位置，再重开应用。';
    } else if (!st.ok) {
      R.level = 2; R.verdict = '② 连产品入口站点都不通：手机没有真正的外网（假 WiFi、流量限速、DNS 被劫持或公司网络拦截），不是云端服务的问题。';
    } else if (motherPaused) {
      var pk2 = Number(window.__zrPackEntries || 0);
      R.level = 0;
      R.verdict = '✅ 手机与入口站点都正常；云端服务在线增强按计划暂停（probe.json offline=true，零收入期），所以「云端服务连不上」不是故障。' +
        (pk2 > 0 ? '本机离线包在场（' + pk2 + ' 条），直接断网也能翻。' : '但本机离线包是空的（0 条），翻译必然失败——把离线包导入一次即可。');
    } else if (!good) {
      if (allTimeout) {
        R.level = 3; R.verdict = '③ 外网是通的，但云端服务/隧道无响应（云端服务掉线或隧道已断）。属服务侧，交给运维重启隧道；客户端此时会自动兜底离线包。';
      } else {
        R.level = 3; R.verdict = '③ 外网通，但云端服务地址连不上（隧道域名已轮换或 DNS 解析失败' + (lastErr ? '：' + lastErr : '') + '）。让客户重开一次应用，地址会自动跟随 probe.json。';
      }
    } else if (!trOk) {
      R.level = 4; R.verdict = '④ 云端服务在线，但翻译接口异常（模型未加载 / 接口报错 / 被 5xx）。看第④步的状态码与返回体。';
    } else if (R.trMs > 8000) {
      R.level = 5; R.verdict = '⑤ 全链路通，只是慢（冒烟往返 ' + R.trMs + ' ms）：多半是蜂窝上行弱或隧道抖动，可让客户换 4G/5G 或稍后重试。';
    } else {
      R.level = 0; R.verdict = '✅ 全链路正常：站点、云端服务、翻译都通（冒烟往返 ' + R.trMs + ' ms）。若客户仍报错，让他把现象与原文发来，对症看日志。';
    }
    try { localStorage.setItem('zr_diag_report', text(R)); } catch (e) {}
    return R;
  }

  function text(R) {
    R = R || {};
    var L = [];
    L.push('中睿盛世离线翻译 iOS 诊断报告');
    L.push('结论：' + (R.verdict || '（尚未诊断）'));
    L.push('生成时间：' + (R.at || new Date().toISOString()) + '　云端服务：' + (R.api || '未定位'));
    L.push('');
    L.push('【环境】');
    Object.keys(R.env || {}).forEach(function (k) { L.push('  ' + k + ': ' + R.env[k]); });
    L.push('');
    L.push('【探测步骤】');
    (R.steps || []).forEach(function (s) {
      L.push('  ' + s.n);
      L.push('    ' + s.url + '  → ' + (s.err ? '失败' : ('HTTP ' + s.status)) + ' / ' + s.ms + ' ms / ' + (s.ok ? 'OK' : 'FAIL') + (s.err ? ' / ' + s.err : ''));
      if (s.note) L.push('    说明: ' + String(s.note).replace(/\s+/g, ' ').slice(0, 240));
    });
    L.push('');
    L.push('【屏上运行日志（最近）】');
    try { L.push.apply(L, ZRLOG.all().slice(-200)); } catch (e) {}
    return L.join('\n');
  }

  function body() {
    var ta = document.getElementById('diagOut');
    return ta ? ta.value : '';
  }

  /* v1.0.48：没先诊断就点导出/复制/分享，一律用「屏上日志快照」立刻给出结果，
     绝不偷偷跑一遍 45 秒探测（客户会以为按钮失灵）。要完整结论请点「一键诊断」。 */
  function snapshot() {
    return text({ at: new Date().toISOString(),
      verdict: '（未诊断：本报告只含屏上日志，请先点「一键诊断」拿完整结论）',
      env: { 'UA': String(navigator.userAgent).slice(0, 140), '平台': String(navigator.platform || ''), '在线': navigator.onLine ? '是' : '否' },
      steps: [] });
  }
  function currentText() {
    var b = body();
    if (b) return b;
    return LAST ? text(LAST) : snapshot();
  }

  async function exportTxt() {
    var txt = currentText();
    var d = new Date();
    var name = 'zr-diag-' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') +
      '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + '.txt';
    /* v1.0.38：iOS PWA 里 share() 与 <a download> 都可能失败（尤其从主屏图标打开时），
       所以三条路依次试，最后一定把正文留在文本框里，保证「拿得到」而不是「点了没反应」。 */
    var ta = document.getElementById('diagOut');
    if (ta) { ta.value = txt; }
    var f = null;
    try { f = new File([txt], name, { type: 'text/plain' }); } catch (e) {}
    if (f && navigator.canShare && navigator.canShare({ files: [f] })) {
      try { await navigator.share({ files: [f], title: name }); return '已调起 iOS 分享（可存文件 / 发微信）'; } catch (e) {}
    }
    try {
      await navigator.clipboard.writeText(txt);
    } catch (e) {
      if (ta) { ta.focus(); ta.select(); try { document.execCommand('copy'); } catch (e2) {} }
    }
    try {
      var url = URL.createObjectURL(new Blob([txt], { type: 'text/plain;charset=utf-8' }));
      var a = document.createElement('a');
      a.href = url; a.download = name; a.rel = 'noopener';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.remove(); }, 5000);
    } catch (e) {}
    return '报告已填到下面文本框，并尝试复制到剪贴板：直接长按粘贴发给售后即可（文件名 ' + name + '）';
  }

  async function copy() {
    var txt = currentText();
    try { await navigator.clipboard.writeText(txt); return '已复制，可直接粘给售后'; } catch (e) {}
    var ta = document.getElementById('diagOut');
    if (ta) { ta.focus(); ta.select(); try { document.execCommand('copy'); return '已复制'; } catch (e2) {} }
    return '复制失败，请长按文本框全选复制';
  }

  /* v1.0.47：主推这条路 —— 直接弹 iOS 分享面板，微信就在里面，一步发出去（不用先存文件再回微信导入）。
     文件方式优先（txt 原样不丢格式），不支持的设备退成文本分享，再不行退剪贴板。 */
  async function shareWechat() {
    var txt = currentText();
    var ta = document.getElementById('diagOut');
    if (ta) ta.value = txt;
    var d = new Date();
    var name = 'zr-diag-' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') +
      '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + '.txt';
    var f = null;
    try { f = new File([txt], name, { type: 'text/plain' }); } catch (e) {}
    if (navigator.share) {
      try {
        if (f && (!navigator.canShare || navigator.canShare({ files: [f] }))) {
          await navigator.share({ files: [f], title: '中睿翻译诊断报告', text: '中睿盛世离线翻译 · 诊断报告' });
          return '已发出（选中微信的话对方就收到了）';
        }
        await navigator.share({ title: '中睿翻译诊断报告', text: txt.slice(0, 5000) });
        return '已用文本方式分享（面板里选微信）';
      } catch (e) {
        if (e && e.name === 'AbortError') return '已取消分享，报告仍在下面的文本框里';
        /* 其它失败继续走剪贴板 */
      }
    }
    try {
      await navigator.clipboard.writeText(txt);
      return '这台机器不支持分享面板，已复制全文：去微信聊天框「长按 → 粘贴」';
    } catch (e) {}
    if (ta) { ta.focus(); ta.select(); try { document.execCommand('copy'); return '已复制（长按文本框可再全选复制）'; } catch (e) {} }
    return '复制失败：长按下面文本框 → 全选 → 复制，再粘给售后';
  }

  /* v1.0.47：清空上一轮诊断结果与屏上日志，避免新故障混着老记录一起发出去 */
  function clearDiag() {
    LAST = null;
    var ta = document.getElementById('diagOut');
    if (ta) ta.value = '';
    try { localStorage.removeItem('zr_diag_report'); } catch (e) {}
    try { ZRLOG.clear(); } catch (e) {}
    try { logStage('日志已清空（' + new Date().toTimeString().slice(0, 8) + '）'); } catch (e) {}
    return '已清空：诊断结论、报告缓存、屏上日志都清空了；下一步复现问题再点「一键诊断」';
  }

  var lastAuto = 0;
  function maybeAuto(reason) {
    var now = Date.now();
    if (now - lastAuto < 60000) return;
    lastAuto = now;
    try { logStage('自动诊断触发：' + reason); } catch (e) {}
    run().then(function (R) {
      try { logStage('诊断结论：' + R.verdict.slice(0, 70)); } catch (e) {}
      var line = document.getElementById('diagLine');
      if (line) line.textContent = R.verdict;
      var ta = document.getElementById('diagOut');
      if (ta) ta.value = text(R);
    }).catch(function (e) { try { logStage('诊断失败：' + ((e && e.message) || e)); } catch (e2) {} });
  }

  function wire() {
    var b1 = document.getElementById('diagRun');
    var b2 = document.getElementById('diagExport');
    var b3 = document.getElementById('diagCopy');
    var b4 = document.getElementById('diagShare');
    var b5 = document.getElementById('diagClear');
    var hint = document.getElementById('diagLine');
    function say(m) { if (hint) hint.textContent = m; try { logStage(m); } catch (e) {} }
    if (b1) b1.addEventListener('click', async function () {
      b1.disabled = true; var old = b1.textContent; b1.textContent = '诊断中…';
      if (hint) hint.textContent = '正在逐项探测（最多约 45 秒）…';
      try { LAST = await run(); var ta = document.getElementById('diagOut'); if (ta) ta.value = text(LAST); if (hint) hint.textContent = LAST.verdict; say('诊断完成'); }
      catch (e) { say('诊断失败：' + ((e && e.message) || e)); }
      finally { b1.disabled = false; b1.textContent = old; }
    });
    if (b2) b2.addEventListener('click', async function () { say(await exportTxt()); });
    if (b3) b3.addEventListener('click', async function () { say(await copy()); });
    if (b4) b4.addEventListener('click', async function () {
      b4.disabled = true; var o4 = b4.textContent; b4.textContent = '准备中…';
      try { say(await shareWechat()); } catch (e) { say('分享失败：' + ((e && e.message) || e)); }
      finally { b4.disabled = false; b4.textContent = o4; }
    });
    if (b5) b5.addEventListener('click', function () {
      var had = (document.getElementById('diagOut') || {}).value || '';
      if (had && !confirm('清空上一轮诊断结果与屏上日志？\n（授权、离线包、设置都不动）继续？')) return;
      say(clearDiag());
    });
    /* 卡片上的版本标签跟 version.json 走，以后升版不用再改 HTML */
    try {
      fetch('./version.json?ts=' + Date.now(), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) { var t = document.getElementById('diagVer'); if (t && j && j.build) t.textContent = j.build; })
        .catch(function () {});
    } catch (e) {}
    /* 上次的报告先摆出来，售后远程指导时不用等他再点一次 */
    try {
      var old = localStorage.getItem('zr_diag_report');
      if (old) { var ta0 = document.getElementById('diagOut'); if (ta0 && !ta0.value) ta0.value = old; }
    } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else setTimeout(wire, 0);
  /* ?diag=1：打开即自动诊断（售后发这个链接给客户，省得电话里教他点哪个按钮） */
  if (/[?&]diag=1/.test(location.search)) {
    setTimeout(function () { var b = document.getElementById('diagRun'); if (b) b.click(); }, 1200);
  }

  window.__zrDiag = { run: run, text: function () { return text(LAST || {}); }, exportTxt: exportTxt, copy: copy, share: shareWechat, clear: clearDiag };
  return { run: run, auto: maybeAuto, exportTxt: exportTxt, copy: copy, wire: wire };
})();

/* ---------------- 离线包文件导入 UI（对外版无入口） ---------------- */
(function zrmImportUI() {
  const btn = document.getElementById('zrmBtn');
  const inp = document.getElementById('zrmFile');
  const tip = document.getElementById('zrmInfo');
  if (!btn || !inp) return;
  function say(s) {
    if (tip) tip.innerHTML = s;
    try { logStage('离线包导入 ' + String(s).replace(/<[^>]*>/g, '')); } catch (e) {}
  }
  btn.addEventListener('click', function () { try { inp.value = ''; } catch (e) {} inp.click(); });
  inp.addEventListener('change', async function () {
    const f = inp.files && inp.files[0];
    if (!f) return;
    const mb = (f.size / 1048576).toFixed(1);
    btn.disabled = true;
    say('正在导入 ' + f.name + '（' + mb + ' MB），请别切走页面…');
    try {
      const man = await zrImportPack(f, function (done, total, label) {
        const pct = total ? Math.round(done / total * 100) : 0;
        say('导入中 ' + pct + '% · ' + label);
      });
      const names = (man.packs || []).map(function (x) { return x.name; }).join('、');
      say('✅ 导入完成：' + (man.name || names) + (names && man.name ? '（' + names + '）' : '') + '，共 ' + mb + ' MB 已存本机，长期保留、断网可用');
      if (window.__zrOffRefresh) { try { await window.__zrOffRefresh(); } catch (e) {} }
    } catch (e) {
      say('❌ 导入失败：' + (e && e.message ? e.message : e));
    } finally { btn.disabled = false; }
  });
})();

/* ---------------- 语言「打字命中」（v1.0.51，2026-12-13 用户要求） ----------------
   200 个语种靠滚太费劲：输「日」「韩」「阿拉伯」「japanese」直接出候选，点一下就切。
   切换仍走原来的 change 事件，行为与滚动选择完全一致（端侧模式会按既有逻辑重载）。 */
(function langFinder() {
  const inp = document.getElementById('langFind');
  const hits = document.getElementById('langHits');
  const modeBtn = document.getElementById('langMode');
  if (!inp || !hits || !modeBtn) return;
  let mode = 'dst';                    // dst=设为译文，src=设为原文
  let best = [];

  const syncMode = () => {
    modeBtn.textContent = mode === 'dst' ? '→ 译文' : '→ 原文';
    modeBtn.style.borderColor = mode === 'dst' ? '#0d6b4f' : '#c8a24a';
    modeBtn.style.color = mode === 'dst' ? '#0d6b4f' : '#8a6a1f';
  };
  syncMode();
  modeBtn.addEventListener('click', () => { mode = mode === 'dst' ? 'src' : 'dst'; syncMode(); render(); inp.focus(); });

  function allOptions() {
    const d = document.getElementById('dst');
    const s = document.getElementById('src');
    const out = [];
    const seen = {};
    [d, s].forEach((sel) => {
      if (!sel) return;
      for (const o of sel.options) {
        if (!o.value || o.value === 'auto' || seen[o.value]) continue;
        seen[o.value] = 1;
        out.push({ v: o.value, t: o.textContent });
      }
    });
    return out;
  }

  function score(o, q) {
    const t = o.t.toLowerCase();
    const v = o.v.toLowerCase();
    if (t.indexOf(q) === 0 || v.indexOf(q) === 0) return 0;
    const i = t.indexOf(q);
    if (i >= 0) return i < 6 ? 1 : 2;
    if (v.indexOf(q) >= 0) return 3;
    return -1;
  }

  function render() {
    const q = inp.value.trim().toLowerCase();
    hits.innerHTML = '';
    if (!q) { hits.style.display = 'none'; best = []; return; }
    const scored = allOptions()
      .map((o) => ({ o: o, s: score(o, q) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => a.s - b.s);
    best = scored.map((x) => x.o).slice(0, 8);
    hits.style.display = 'block';
    if (!best.length) {
      hits.innerHTML = '<span style="color:#8a8a8a">没找到「' + inp.value.replace(/[<>&]/g, '') + '」，换个说法（如 日语 / 英语 / 泰语）</span>';
      return;
    }
    best.forEach((o, i) => {
      const b = document.createElement('button');
      b.className = 'btn ghost';
      b.style.cssText = 'display:block;width:100%;margin:6px 0;padding:10px;font-size:15px;text-align:left';
      b.textContent = (i === 0 ? '★ ' : '') + o.t;
      b.addEventListener('click', () => apply(o));
      hits.appendChild(b);
    });
    const tip = document.createElement('div');
    tip.className = 'hint';
    tip.style.marginTop = '4px';
    tip.textContent = '点一条即切换（当前设为' + (mode === 'dst' ? '译文' : '原文') + '）；左边小按钮可切「原文 / 译文」';
    hits.appendChild(tip);
  }

  function apply(o) {
    const sel = document.getElementById(mode === 'dst' ? 'dst' : 'src');
    if (!sel) return;
    let found = null;
    for (const x of sel.options) { if (x.value === o.v) { found = x; break; } }
    if (!found) { const op = document.createElement('option'); op.value = o.v; op.textContent = o.t; sel.appendChild(op); }
    sel.value = o.v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    try { logStage('语言打字命中：' + o.t + ' → ' + (mode === 'dst' ? '译文' : '原文')); } catch (e) {}
    hits.innerHTML = '';
    hits.style.display = 'none';
    inp.value = '';
    inp.blur();
  }

  inp.addEventListener('input', render);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (best[0]) apply(best[0]); }
    if (e.key === 'Escape') { inp.value = ''; render(); inp.blur(); }
  });
})();





