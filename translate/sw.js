/* 离线壳：缓存应用外壳与运行时；模型由 transformers.js 自己的 CacheStorage 管。
   2026-12-11 改：navigate 请求同时认 '/' 与 './index.html' 两个键。
   之前 SHELL 只预缓存 './index.html'，而真机打开的是 '/'，cache.match 键不相等 →
   一旦网络上拿不到就回落成 504 空白页，离线壳时好时坏就是这个原因。 */
const VERSION = 'zr-pwa-v1.0.52';
const LLM_CACHE = 'zr-llm-rt-v1';
const SHELL = [
  './',
  './index.html',
  './app.js',
  './llm.js',
  /* 2026-12-12（v1.0.23）：术语表从 de/ja 两张扩到全语种，且新增行业整句表 refs.json。
     这些必须进预缓存壳，否则「离线」只在有网第一次打开时才生效，断网即丢术语与整句库。 */
  './gloss/en.json',
  './gloss/de.json',
  './gloss/fr.json',
  './gloss/es.json',
  './gloss/ru.json',
  './gloss/ar.json',
  './gloss/vi.json',
  './gloss/it.json',
  './gloss/nl.json',
  './gloss/id.json',
  './gloss/hi.json',
  './gloss/ja.json',
  './gloss/ko.json',
  './gloss/zh.json',
  './refs.json',
  './lic.js',
  './gate.js',
  './manifest.webmanifest',
  './data/langs.json',
  './data/guides.json',
  './revoke.json',
  './revoke.sig',
  './packs/zh-en.json',
  './packs/zh-en.sig',
  './packs/en-zh.json',
  './packs/en-zh.sig',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null))))  // 单个文件缺失不拖垮整体安装
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      /* v1.0.39：模型相关缓存一律不动（transformers-cache 语言包、zr-ort-wasm 运行时、
         zr-llm-rt-v1 大模型组件）。以前只保 transformers-cache，每升一版就把 10 MB 的
         ORT wasm 和大模型组件删掉，客户被迫重下——这是「反复下载」的主要来源。 */
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && !/^(transformers|zr-ort|zr-llm|zr-model|webllm)/.test(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function timeout(ms) {
  return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
}

/* ============ 权重分片「断点续流」代理（2026-12-12） ============
   背景：iPhone 上从魔搭/HF 镜像拉 1 GB 权重时，Safari 的长连接常在中途 Load failed，
   WebLLM 内部一次 fetch 到底、失败就整片重来，于是反复卡在 60%~82%。
   做法：Service Worker 接管 params_shard_*.bin 的 GET，用 Range 从断点续流，
   把多次短连接拼成一条连续的 ReadableStream 交给 WebLLM —— 内存只留 1 个分块，
   网络抖动只重试丢的那一段，不再整片重下。服务端不支持 Range 时自动退回普通直传。 */
const SHARD_RE = /\/(params_shard_\d+\.bin|[^/]+\.(bin|onnx))(\?|$)/i;
const SHARD_HOSTS = /(^|\.)(modelscope\.cn|hf-mirror\.com|huggingface\.co)$/i;
const MAX_RETRY = 60;

function resumableShard(url, presetTotal) {
  let offset = 0;
  let total = presetTotal || 0;
  let tries = 0;
  let stopped = false;
  let ctl = null;

  const head = () => {
    const h = { 'Accept-Encoding': 'identity' };
    if (offset > 0) h.Range = 'bytes=' + offset + '-';
    return h;
  };

  const pump = async () => {
    while (!stopped) {
      try {
        const r = await fetch(url, { headers: head(), cache: 'no-store', redirect: 'follow' });
        if (r.status !== 206 && !r.ok) throw new Error('HTTP ' + r.status);
        if (r.status === 200 && offset > 0) {
          // 服务端不认 Range，只能从头发；已下部分作废（极少数情况）
          offset = 0;
        }
        if (!total) {
          const cr = r.headers.get('Content-Range');            // bytes a-b/TOTAL
          total = cr ? Number(cr.split('/')[1]) || 0
            : (r.status === 200 ? Number(r.headers.get('Content-Length')) || 0 : 0);
        }
        if (!r.body) throw new Error('no-body');
        const reader = r.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (stopped) { try { reader.cancel(); } catch (_) {} return; }
          if (done) break;
          offset += value.length;
          try { ctl.enqueue(value); } catch (_) { stopped = true; return; }
        }
        if (!total || offset >= total) { try { ctl.close(); } catch (_) {} return; }
        // 连接正常结束但没到 EOF → 当作断流，继续续
        tries++;
        if (tries > MAX_RETRY) { try { ctl.error(new Error('重试超限 @' + offset)); } catch (_) {} return; }
      } catch (err) {
        if (stopped) return;
        tries++;
        if (tries > MAX_RETRY) { try { ctl.error(err); } catch (_) {} return; }
        await new Promise((r) => setTimeout(r, Math.min(4000, 300 * tries)));
      }
    }
  };

  const stream = new ReadableStream({
    start(c) { ctl = c; pump(); },
    cancel() { stopped = true; },
  }, { highWaterMark: 1, size: () => 1 });

  const h = new Headers();
  h.set('Content-Type', 'application/octet-stream');
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Accept-Ranges', 'bytes');
  if (total) h.set('Content-Length', String(total));
  return new Response(stream, { status: 200, headers: h });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  /* 权重分片走断点续流（跨源，必须在「只接管本站」之前拦截） */
  if (SHARD_HOSTS.test(url.hostname) && SHARD_RE.test(url.pathname)) {
    e.respondWith((async () => {
      let total = 0;
      try {
        const probe = await fetch(req.url, { headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' }, cache: 'no-store' });
        total = Number((probe.headers.get('Content-Range') || '').split('/')[1]) ||
          Number(probe.headers.get('Content-Length')) || 0;
        try { probe.body && probe.body.cancel(); } catch (_) {}
      } catch (_) {}
      return resumableShard(req.url, total);
    })());
    return;
  }
  /* 端侧大模型运行时（jsdmirror）与 WebGPU 内核：跨源但带 CORS，缓存起来才能真离线 */
  if (url.hostname === 'cdn.jsdmirror.com' && (url.pathname.includes('@mlc-ai') || url.pathname.includes('binary-mlc-llm-libs'))) {
    e.respondWith((async () => {
      const cache = await caches.open(LLM_CACHE);
      const hit = await cache.match(req);
      const net = fetch(req).then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
      return hit || (await net) || new Response('', { status: 504 });
    })());
    return;
  }
  if (url.origin !== location.origin) return;   // 只接管本站

  // 模型不在这里缓存：transformers.js 自己用 CacheStorage('transformers-cache') 存一份
  if (url.pathname.includes('/models/')) return;

  // 实验/探测页不进缓存壳，避免 navigate 兜底把 index.html 顶回来
  if (url.pathname.endsWith('/s600.html') || url.pathname.endsWith('/gpu.html') ||
      url.pathname.endsWith('/wllm.html') || url.pathname.endsWith('/transformers.min.js') ||
      url.pathname.endsWith('/tz333.js')) return;

  // probe.json 是「现役云端服务地址」的开关，必须永远取网络，绝不缓存
  if (url.pathname.endsWith('/probe.json') || url.pathname.endsWith('version.json')) {
    e.respondWith(fetch(req, { cache: 'no-store' }).catch(() => new Response('null', { status: 504 })));
    return;
  }

  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
    let cached = await cache.match(req, { ignoreSearch: true });
    if (!cached && isNav) {
      cached = (await cache.match('./index.html', { ignoreSearch: true })) ||
               (await cache.match('./', { ignoreSearch: true }));
    }
    const net = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) {
      // 网络优先但要快：拿不到 3 秒内的新内容就用缓存，离线也能开
      try {
        const fresh = await Promise.race([net, timeout(3000)]);
        if (fresh && fresh.ok) return fresh;
        return cached;
      } catch (err) {
        return cached;
      }
    }
    return (await net) || new Response('离线且未缓存', { status: 504 });
  })());
});



























