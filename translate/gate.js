/* 准入：授权码（离线验签，绑定设备码 + 到期日）；未激活进入 3 天全功能试用，到期拦截激活。
   试用计时存本机本地，不联网；强度与现有离线授权同级，不防有意改本机时间。 */
(function () {
  var TRIAL_DAYS = 3;
  var TRIAL_KEY = 'zr_trial_start_v1';
  var gate = document.getElementById('gate');
  var err = document.getElementById('gateErr');
  var inpLic = document.getElementById('licInput');
  var btn = document.getElementById('gateGo');

  function open(payload) {
    gate.classList.add('hide');
    document.dispatchEvent(new CustomEvent('zr:unlocked', { detail: payload || null }));
  }

  /* 吊销清单（签名校验）：
     revoke.json + revoke.sig，验签通过才生效；命中本机设备码或单号即拦在门口。 */
  async function revokedHit(payload) {
    if (!payload || !window.ZRLic) return null;
    try {
      var rj = await fetch('./revoke.json', { cache: 'no-store' });
      var rs = await fetch('./revoke.sig', { cache: 'no-store' });
      if (!rj.ok || !rs.ok) return null;
      var bytes = new Uint8Array(await rj.arrayBuffer());
      var sig = (await rs.text()).trim();
      if (!sig || !(await window.ZRLic.verifyBytes(bytes, sig))) return null;
      var man = JSON.parse(new TextDecoder().decode(bytes));
      var me = window.ZRLic.norm(window.ZRLic.deviceCode());
      var list = man.entries || [];
      for (var i = 0; i < list.length; i++) {
        var e = list[i];
        if (e.dev && window.ZRLic.norm(e.dev) === me) return e;
        if (e.no && payload.no && String(e.no) === String(payload.no)) return e;
      }
      return null;
    } catch (e) { return null; }
  }

  function revokeText(hit) {
    return '本授权已被停用' + (hit.reason ? '（' + hit.reason + '）' : '') +
      (hit.at ? '，停用日期 ' + hit.at : '') + '，请联系销售重新申领。';
  }

  function showDev() {
    var el = document.getElementById('devCode');
    if (el && window.ZRLic) el.textContent = window.ZRLic.deviceCode();
  }
  showDev();

  var copyBtn = document.getElementById('devCopy');
  if (copyBtn) copyBtn.addEventListener('click', async function () {
    try { await navigator.clipboard.writeText(window.ZRLic.deviceCode()); copyBtn.textContent = '已复制'; }
    catch (e) { copyBtn.textContent = '请长按选择'; }
    setTimeout(function () { copyBtn.textContent = '复制'; }, 1500);
  });

  // 试用计时：首次启动写时间戳；daysLeft ≤ 0 表示已到期
  function trialInfo() {
    var now = Date.now();
    var start = 0;
    try { start = parseInt(localStorage.getItem(TRIAL_KEY) || '0', 10) || 0; } catch (e) {}
    if (!start) { try { localStorage.setItem(TRIAL_KEY, String(now)); start = now; } catch (e) {} }
    var daysLeft = Math.ceil((start + TRIAL_DAYS * 86400000 - now) / 86400000);
    return { start: start, daysLeft: daysLeft, active: daysLeft > 0 };
  }

  function showTrialBadge(daysLeft) {
    var h = document.querySelector('header .brand') || document.querySelector('header');
    if (!h) return;
    var old = document.getElementById('trialBadge');
    if (old) old.remove();
    var tag = document.createElement('span');
    tag.id = 'trialBadge';
    tag.className = 'tag warn';
    tag.style.cssText = 'margin-left:auto';
    tag.textContent = '试用剩余 ' + daysLeft + ' 天';
    h.appendChild(tag);
  }

  // 已存授权：先做本地验签（到期也能自动拦住）
  (async function boot() {
    if (window.ZRLic) {
      // 扫码/点链接直达：#lic=... 或 ?lic=...
      var fromUrl = '';
      try {
        var hp = new URLSearchParams((location.hash || '').replace(/^#/, ''));
        fromUrl = hp.get('lic') || '';
        if (!fromUrl) fromUrl = new URL(location.href).searchParams.get('lic') || '';
      } catch (e) {}
      if (fromUrl) {
        var ru = await window.ZRLic.verify(fromUrl);
        if (ru.ok) {
          var rh = await revokedHit(ru.payload);
          if (rh) { window.ZRLic.clear(); err.textContent = revokeText(rh); }
          else {
            window.ZRLic.save(fromUrl);
            try { history.replaceState(null, '', location.pathname); } catch (e) {}
            open(ru.payload);
            return;
          }
        } else { err.textContent = ru.reason; }
        inpLic.value = fromUrl;
      }

      var tok = window.ZRLic.saved();
      if (tok) {
        var r = await window.ZRLic.verify(tok);
        if (r.ok) {
          var h2 = await revokedHit(r.payload);
          if (h2) { window.ZRLic.clear(); err.textContent = revokeText(h2); }
          else { open(r.payload); return; }
        } else {
          /* 不清授权：换机/续期/签名偶发校验失败后同一串还能救回来，客户不必重新申领。
             失败原因一律上屏（以前只有「到期|不符」才显示，其它原因静默 → 客户只看到空门口）。 */
          err.textContent = r.reason + '（原授权已保留 · 令牌 ' + tok.length + ' 字符 · 结尾 …' + tok.slice(-6) + '）';
        }
      }
    }
    // 未激活：进入试用判定
    var t = trialInfo();
    if (t.active) {
      showTrialBadge(t.daysLeft);
      open(null);
    } else {
      err.textContent = '试用已到期，请输入授权码激活后继续使用。';
    }
  })();

  async function submit() {
    err.textContent = '';
    var tok = (inpLic.value || '').trim().replace(/\s+/g, '');
    if (!tok) { err.textContent = '请粘贴授权码'; return; }
    btn.disabled = true; btn.textContent = '校验中…';
    var r = await window.ZRLic.verify(tok);
    btn.disabled = false; btn.textContent = '进入';
    if (!r.ok) {
      err.textContent = r.reason + '（读到 ' + tok.length + ' 字符，结尾 …' + tok.slice(-6) + '）';
      return;
    }
    var hit = await revokedHit(r.payload);
    if (hit) { window.ZRLic.clear(); err.textContent = revokeText(hit); return; }
    window.ZRLic.save(tok);
    open(r.payload);
  }

  btn.addEventListener('click', submit);
  inpLic.addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(); });

  /* 扫二维码导入：拍照 / 相册选图 → 本地解码 → 自动填码并校验进门
     iOS 上不调用实时摄像头（Safari 里常黑屏且费电），走系统相机拍照 + 本地识别，成功率最高；
     用系统相机直接扫二维码也能进（授权码带 #lic= 时会自动填入）。 */
  (function () {
    var wrap = document.getElementById('scanWrap');
    if (!wrap) return;
    var openBtn = document.getElementById('scanOpen');
    var pane = document.getElementById('scanPane');
    var tip = document.getElementById('scanTip');
    var camBtn = document.getElementById('scanCam');
    var pickBtn = document.getElementById('scanPick');
    var fileCam = document.getElementById('scanFileCam');
    var fileBox = document.getElementById('scanFile');
    var busy = false, qrP = null;

    function loadQR() {
      if (qrP) return qrP;
      qrP = new Promise(function (res, rej) {
        var s = document.createElement('script');
        s.src = './vendor/jsqr.js';
        s.onload = function () { res(window.jsQR); };
        s.onerror = function () { qrP = null; rej(new Error('识别组件加载失败，请联网后重试')); };
        document.head.appendChild(s);
      });
      return qrP;
    }

    function loadImg(f) {
      return new Promise(function (res, rej) {
        var url = URL.createObjectURL(f);
        var img = new Image();
        img.onload = function () { res(img); };
        img.onerror = function () { rej(new Error('这张图读不出来，换一张')); };
        img.src = url;
      });
    }

    async function decode(f) {
      var jsQR = await loadQR();
      var img = await loadImg(f);
      var w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
      var scales = [1400, 1000, 700];
      for (var i = 0; i < scales.length; i++) {
        var k = Math.min(1, scales[i] / Math.max(w0, h0));
        var cw = Math.max(1, Math.round(w0 * k)), ch = Math.max(1, Math.round(h0 * k));
        var cv = document.createElement('canvas');
        cv.width = cw; cv.height = ch;
        var ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, cw, ch);
        var d = ctx.getImageData(0, 0, cw, ch);
        var r = jsQR(d.data, cw, ch, { inversionAttempts: 'attemptBoth' });
        if (r && r.data) return r.data;
      }
      return '';
    }

    function pickToken(text) {
      var m = String(text || '').match(/ZRL1\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/);
      return m ? m[0] : '';
    }

    async function handle(f) {
      if (!f || busy) return;
      busy = true;
      err.textContent = '';
      tip.textContent = '识别中…';
      try {
        var text = await decode(f);
        var tok = pickToken(text);
        if (!tok) {
          tip.textContent = '没识别到授权二维码：靠近一点、避开反光重拍；或换「从相册选图」用原图。';
          return;
        }
        inpLic.value = tok;
        tip.textContent = '已读到二维码，正在校验…';
        var r = await window.ZRLic.verify(tok);
        if (!r.ok) { err.textContent = r.reason; tip.textContent = '二维码读到了，但这枚授权对不上（见上方红字）。'; return; }
        var rh = await revokedHit(r.payload);
        if (rh) { window.ZRLic.clear(); err.textContent = revokeText(rh); tip.textContent = '这枚授权已被停用。'; return; }
        window.ZRLic.save(tok);
        tip.textContent = '授权有效，进入中…';
        open(r.payload);
      } catch (e) {
        tip.textContent = '识别失败：' + (e.message || e);
      } finally {
        busy = false;
        try { fileBox.value = ''; fileCam.value = ''; } catch (e) {}
      }
    }

    openBtn.addEventListener('click', function () {
      var show = pane.style.display === 'none';
      pane.style.display = show ? '' : 'none';
      if (show) { loadQR().catch(function () {}); }
    });
    camBtn.addEventListener('click', function () { fileCam.click(); });
    pickBtn.addEventListener('click', function () { fileBox.click(); });
    fileCam.addEventListener('change', function () { handle(this.files && this.files[0]); });
    fileBox.addEventListener('change', function () { handle(this.files && this.files[0]); });
  })();
})();
