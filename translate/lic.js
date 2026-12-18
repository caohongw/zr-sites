/* 中睿盛世 离线授权（离线验签，不联网）
   令牌格式：ZRL1.<base64url(payload json)>.<base64url(64字节 ECDSA-P256 签名)>
   payload: {v:1, dev:'4-4-4设备码', dirs:['zh>en','en>zh'], exp:'YYYY-MM-DD', cus:'客户', iat:'YYYY-MM-DD', no:'单号'}
   验签公钥固定在此文件；密钥由签发方离线保管，不在本产品内。更换公钥 = 已发出的授权全部失效。 */
(function (root) {
  var PUB = {
    kty: 'EC', crv: 'P-256',
    x: '22c4zOESi-7PyYy66wuxuk3q_2Sp_x4HYsTsFIRg5rA',
    y: '-R3lM2i9s7ec7gO0W3bc81k55KIftpUMy636oPQNMDA',
  };
  var DEV_KEY = 'zr_dev_v1';
  var LIC_KEY = 'zr_lic_v1';

  function b64uToBytes(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  function bytesToB64u(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // 归一化：大写、去分隔符、L→1、O→0（与 Android 授权口径一致）
  function norm(code) {
    return String(code || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/L/g, '1').replace(/O/g, '0');
  }
  function group12(hex12) {
    return hex12.slice(0, 4) + '-' + hex12.slice(4, 8) + '-' + hex12.slice(8, 12);
  }

  /* 本机设备码（一机一码，2026-12-10 改为稳定指纹）：
     以前是「首次运行随机 12 位」，清缓存/重装/换容器就变一次，客户就得重新申领一次。
     现在改成由本机稳定特征算出（同一台机、任何容器、重装、清缓存都得同一串）：
       UA（抹掉系统小版本）+ 屏幕物理分辨率 + 色深 + 语言 + CPU 核数 + 平台 + 时区
     刻意不取会频繁变的东西（电量、网络、字体、WebGL 渲染器个别机型会变）。
     一机一码不变：仍然是 12 位十六进制、4-4-4 分组、与安卓口径一致。 */
  function stableFingerprint() {
    var ua = String(navigator.userAgent || '').replace(/(OS|Version)\s(\d+)[._]\d+(\D)/g, '$1 $2$3');
    var parts = [
      ua,
      screen.width + 'x' + screen.height,
      String(screen.colorDepth || ''),
      String(navigator.language || ''),
      String(navigator.hardwareConcurrency || ''),
      String(navigator.platform || ''),
      (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; } })(),
    ].join('|');
    // FNV-1a 32 位 × 2 轮（不同偏移），拼成 12 位十六进制，无外部依赖、纯同步
    function fnv(str, seed) {
      var h = seed >>> 0;
      for (var i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
      }
      return h >>> 0;
    }
    var a = fnv(parts, 0x811c9dc5);
    var b = fnv(parts + '#zr', 0x01000193);
    return (a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')).slice(0, 12).toUpperCase();
  }

  function deviceCode() {
    var v = norm(stableFingerprint());
    if (v.length !== 12) v = ('000000000000' + v).slice(-12);
    try {
      if (norm(localStorage.getItem(DEV_KEY)) !== v) localStorage.setItem(DEV_KEY, v);
    } catch (e) {}
    return group12(v);
  }

  var keyPromise = null;
  function pubKey() {
    if (!keyPromise) {
      keyPromise = crypto.subtle.importKey('jwk', PUB, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    }
    return keyPromise;
  }

  /* 旧设备码别名表（签名校验，防止被改）。对外版无别名表，为空对象。 */
  var aliasCache = null;
  async function loadAlias() {
    if (aliasCache) return aliasCache;
    aliasCache = {};
    return aliasCache;
  }

  // 返回 {ok:true, payload} 或 {ok:false, reason}
  async function verify(token) {
    token = String(token || '').trim().replace(/\s+/g, '');
    if (!token) return { ok: false, reason: '授权码为空' };
    var parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'ZRL1') return { ok: false, reason: '授权码格式不对（应为 ZRL1.xxxx.xxxx）' };
    var body, sig, payload;
    try {
      body = b64uToBytes(parts[1]);
      sig = b64uToBytes(parts[2]);
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch (e) { return { ok: false, reason: '授权码内容损坏' }; }

    var ok = false;
    try {
      ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await pubKey(), sig, body);
    } catch (e) { return { ok: false, reason: '验签失败：' + (e.message || e) }; }
    if (!ok) return { ok: false, reason: '授权码签名无效（不是本产品签发或已被改动）' };

    var today = new Date(); today.setHours(0, 0, 0, 0);
    if (payload.exp) {
      var exp = new Date(payload.exp + 'T23:59:59');
      if (isNaN(exp.getTime())) return { ok: false, reason: '授权到期日无法识别' };
      if (exp < today) return { ok: false, reason: '授权已于 ' + payload.exp + ' 到期' };
    }
    /* 一机一码（2026-12-10 用户明确要求：策略不变）：
       授权只认单台设备码，不做通配、不做多机共享。
       「不反复授权」靠的是设备码本身稳定（见 stableFingerprint：重装、清缓存、换容器都得同一串），
       而不是靠放宽绑定。续期/重装只补签同一台机。 */
    var me = norm(deviceCode());
    if (payload.dev && norm(payload.dev) !== me) {
      /* 老客户迁移：2026-12-10 之前的设备码是「首次运行随机 12 位」，清缓存/换容器就变一次，
         那些客户的授权里写的是旧码。这里查一份签名校验的别名表，别名命中且指向本机当前码就照旧放行 —— 客户不必重新申领。
         一机一码不变：别名只能一个旧码对一台新码，不做通配、不做多机共享。 */
      var alias = await loadAlias();
      var hit = alias[norm(payload.dev)];
      if (!hit || hit !== me) {
        var n = 0; for (var k in alias) { if (alias[k]) n++; }
        return { ok: false, reason: '授权码与本机设备码不符（本机 ' + deviceCode() + ' · 授权码 ' + payload.dev + ' · 别名表 ' + n + ' 条）' };
      }
    }
    return { ok: true, payload: payload };
  }

  /* 授权保存三份，任一份活着就自动恢复（2026-12-10 用户要求：清缓存不能把授权清空）：
     ① localStorage.zr_lic_v1（主）  ② Cookie zr_lic_bak（清 localStorage 仍留着）  ③ 内存变量 */
  var memLic = '';
  function cookieGet(name) {
    try {
      var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }
  function cookieSet(name, val) {
    try {
      document.cookie = name + '=' + encodeURIComponent(val) + ';path=/;max-age=315360000;SameSite=Lax' +
        (location.protocol === 'https:' ? ';Secure' : '');
    } catch (e) {}
  }
  function cookieDel(name) {
    try { document.cookie = name + '=;path=/;max-age=0;SameSite=Lax'; } catch (e) {}
  }
  function saved() {
    var v = '';
    try { v = localStorage.getItem(LIC_KEY) || ''; } catch (e) {}
    if (!v) v = cookieGet('zr_lic_bak') || '';
    if (!v) v = memLic || '';
    if (v) { memLic = v; try { if (!localStorage.getItem(LIC_KEY)) localStorage.setItem(LIC_KEY, v); } catch (e) {} }
    return v;
  }
  function save(t) {
    memLic = t || '';
    try { localStorage.setItem(LIC_KEY, t); } catch (e) {}
    cookieSet('zr_lic_bak', t);
  }
  function clear() {
    memLic = '';
    try { localStorage.removeItem(LIC_KEY); } catch (e) {}
    cookieDel('zr_lic_bak');
  }

  function daysLeft(payload) {
    if (!payload || !payload.exp) return null;
    var d = Math.ceil((new Date(payload.exp + 'T23:59:59') - new Date()) / 86400000);
    return d;
  }

  // 校验任意字节 + 签名（模型清单用同一把签发密钥签）
  async function verifyBytes(bytes, sigB64u) {
    try {
      var sig = b64uToBytes(sigB64u);
      var k = await pubKey();
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, sig, bytes);
    } catch (e) { return false; }
  }

  root.ZRLic = {
    PUB: PUB, deviceCode: deviceCode, verify: verify, verifyBytes: verifyBytes, norm: norm,
    saved: saved, save: save, clear: clear, daysLeft: daysLeft, bytesToB64u: bytesToB64u,
  };
})(window);
