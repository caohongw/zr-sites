/* 中睿盛世 iOS PWA · S 档端侧大模型翻译（WebLLM / MLC）
   ------------------------------------------------------------------
   定档实测证据（iPhone 16 = iPhone18,7 / iOS 26.5 / Safari 26.5 / WebGPU `apple`）：
     Qwen2.5-1.5B q4f16（权重 ~1.0 GB）：加载 6.1 s（缓存）/ 38.3 s（首装），每句 1.8–3.2 s  ✅ 定档
     Qwen3-1.7B  q4f16（权重 924 MB）：能加载完，首次生成即被 iOS 回收（日志停在「开始生成 第1/3句」）❌
     Qwen2.5-3B  q4f16（权重 1.37 GB）：权重加载到 82%（1.367 GB）被回收                      ❌
   结论：约 1 GB 权重是本代 iPhone 单标签页的可用上限；工作点固定为
     context_window_size 1024 / prefill_chunk_size 256 / max_batch_size 1 / max_tokens 120。
   质量补丁：语对示例句（few-shot）+ 术语表命中注入 + 造词/语法后处理（gloss/<tgt>.json）。
   禁运：1.7B 及以上不要再加档，白耗用户 1 GB 流量后必崩。
   ------------------------------------------------------------------ */
(function () {
  const RT = 'https://cdn.jsdmirror.com/npm/@mlc-ai/web-llm@0.2.89/+esm';
  const MS = 'https://www.modelscope.cn/models/mlc-ai/';
  const LIB = 'https://cdn.jsdmirror.com/gh/mlc-ai/binary-mlc-llm-libs@main/web-llm-models/v0_2_87/base/';
  const MODEL = {
    key: 'zr-m15',
    repo: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
    lib: 'Qwen2-1.5B-Instruct-q4f16_1_cs1k-webgpu.wasm',
    vram: 1900,
  };

  /* 页面传进来的是短码（zh/en/ja/ko…），这里要和 NLLB 码互认。
     2026-12-12 查出的真 bug：NAME 与 EX 都按 NLLB 码建表，但 o.src 是短码，
     于是语言名退化成 "zh"、few-shot 示例**一条都没命中**（德语/日语示例句其实从未生效）。 */
  const ALIAS = {
    zh: 'zho_Hans', 'zh-cn': 'zho_Hans', 'zh_CN': 'zho_Hans', 'zh-Hans': 'zho_Hans',
    'zh-tw': 'zho_Hant', 'zh_TW': 'zho_Hant', yue: 'yue_Hant', en: 'eng_Latn', ja: 'jpn_Jpan',
    ko: 'kor_Hang', fr: 'fra_Latn', de: 'deu_Latn', es: 'spa_Latn', ru: 'rus_Cyrl',
    ar: 'arb_Arab', vi: 'vie_Latn', it: 'ita_Latn', nl: 'nld_Latn', id: 'ind_Latn',
    hi: 'hin_Deva', pt: 'por_Latn', th: 'tha_Thai', tr: 'tur_Latn', pl: 'pol_Latn',
    uk: 'ukr_Cyrl', fa: 'fas_Arab', he: 'heb_Hebr', el: 'ell_Grek', sv: 'swe_Latn',
    cs: 'ces_Latn', ro: 'ron_Latn', hu: 'hun_Latn', bn: 'ben_Beng', ta: 'tam_Laml',
    ur: 'urd_Arab', fil: 'fil_Latn', ms: 'msa_Latn',
  };
  const nllbOf = (c) => ALIAS[c] || ALIAS[String(c).toLowerCase()] || c || '';
  /* 短码（用于 gloss/<key>.json 取名）*/
  const shortOf = (c) => {
    const k = String(c || '');
    if (ALIAS[k] || ALIAS[k.toLowerCase()]) return k.toLowerCase().slice(0, 2);
    const m = Object.keys(ALIAS).find((a) => ALIAS[a] === k);
    if (m) return m.slice(0, 2);
    if (k === 'zho_Hant') return 'zh';
    return k.slice(0, 2);
  };

  /* NLLB 码 → 提示词里用的语言名 */
  const NAME = {
    zho_Hans: 'Chinese', yue_Hant: 'Cantonese', eng_Latn: 'English', jpn_Jpan: 'Japanese',
    kor_Hang: 'Korean', fra_Latn: 'French', deu_Latn: 'German', spa_Latn: 'Spanish',
    rus_Cyrl: 'Russian', arb_Arab: 'Arabic', vie_Latn: 'Vietnamese', ita_Latn: 'Italian',
    nld_Latn: 'Dutch', ind_Latn: 'Indonesian', hin_Deva: 'Hindi', por_Latn: 'Portuguese',
    tha_Thai: 'Thai', tur_Latn: 'Turkish', pol_Latn: 'Polish', ukr_Cyrl: 'Ukrainian',
    fas_Arab: 'Persian', heb_Hebr: 'Hebrew', ell_Grek: 'Greek', swe_Latn: 'Swedish',
    ces_Latn: 'Czech', ron_Latn: 'Romanian', hun_Latn: 'Hungarian', ben_Beng: 'Bengali',
    tam_Taml: 'Tamil', urd_Arab: 'Urdu', fil_Latn: 'Filipino', msa_Latn: 'Malay',
    zho_Hant: 'Chinese (Traditional)',
  };

  /* 语对示例句：小模型靠示例学“怎么说”，比纯规则有效得多（实测德语药店句由错变对） */
  const EX = {
    'zho_Hans>eng_Latn': ['这个包裹明天上午十点送到前台。', 'This parcel will be delivered to the front desk at 10 a.m. tomorrow.'],
    'zho_Hans>deu_Latn': ['最近的银行几点开门？', 'Wann öffnet die nächste Bank?'],
    'eng_Latn>deu_Latn': ['The supplier will confirm the delivery date by Friday, otherwise we will cancel the order.', 'Der Lieferant bestätigt den Liefertermin bis Freitag, andernfalls stornieren wir die Bestellung.'],
    'eng_Latn>zho_Hans': ['The parcel will arrive at the front desk tomorrow morning.', '包裹明天上午会送到前台。'],
    'zho_Hans>fra_Latn': ['最近的银行几点开门？', 'À quelle heure ouvre la banque la plus proche ?'],
    'zho_Hans>spa_Latn': ['最近的银行几点开门？', '¿A qué hora abre el banco más cercano?'],
    'zho_Hans>rus_Cyrl': ['最近的银行几点开门？', 'Во сколько открывается ближайший банк?'],
    /* 2026-12-12：中→日/韩 补示例，且示例句里特意带「发票」这个术语，让模型学会照抄术语词 */
    'zho_Hans>jpn_Jpan': ['发票必须在月底前提交。', '請求書は月末までに提出しなければなりません。'],
    'zho_Hans>kor_Hang': ['发票必须在月底前提交。', '인보이스는 월말까지 제출해야 합니다.'],
    /* 2026-12-12（v1.0.22）：12 语种术语表补齐后，示例句也补齐到全部目标语，
       统一用带术语「发票」的同一句，作用是教模型「术语照抄、不要意译成同义词」。 */
    'zho_Hans>deu_Latn': ['发票必须在月底前提交。', 'Die Rechnung muss bis Ende des Monats eingereicht werden.'],
    'zho_Hans>fra_Latn': ['发票必须在月底前提交。', 'La facture doit être soumise avant la fin du mois.'],
    'zho_Hans>spa_Latn': ['发票必须在月底前提交。', 'La factura debe presentarse antes de fin de mes.'],
    'zho_Hans>rus_Cyrl': ['发票必须在月底前提交。', 'Счёт-фактуру необходимо подать до конца месяца.'],
    'zho_Hans>arb_Arab': ['发票必须在月底前提交。', 'يجب تقديم الفاتورة قبل نهاية الشهر.'],
    'zho_Hans>vie_Latn': ['发票必须在月底前提交。', 'Hóa đơn phải được nộp trước cuối tháng.'],
    'zho_Hans>ita_Latn': ['发票必须在月底前提交。', 'La fattura deve essere presentata entro la fine del mese.'],
    'zho_Hans>nld_Latn': ['发票必须在月底前提交。', 'De factuur moet vóór het einde van de maand worden ingediend.'],
    'zho_Hans>ind_Latn': ['发票必须在月底前提交。', 'Faktur harus diserahkan sebelum akhir bulan.'],
    'zho_Hans>hin_Deva': ['发票必须在月底前提交。', 'चालान महीने के अंत से पहले जमा करना होगा।'],
  };

  let engineP = null;
  let GL = {};              // 术语表缓存（按目标语言）
  const glP = {};

  function supported() {
    if (!navigator.gpu) return false;
    return true;   // WebGPU 有就可能跑；真正不看 f16 是因为 f16 缺失时本机是安卓/桌面，另有路径
  }

  /* 2026-12-12（v1.0.22）：术语串比对统一走这里。
     ① ASCII 目标语（en/de/fr…）用「非字母数字边界 + 忽略大小写」，否则 "Invoice" 会被判成漏词；
     ② 非 ASCII（中日韩、阿拉伯、天城文、西里尔）用 indexOf —— JS 的 \b 只认 ASCII，加边界等于永不命中。 */
  const asciiOnly = (s) => /^[\x20-\x7E]+$/.test(String(s || ''));
  function hasTerm(hay, needle) {
    if (!hay || !needle) return false;
    const n = String(needle);
    if (!asciiOnly(n)) return String(hay).indexOf(n) >= 0;
    const body = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^A-Za-z0-9])' + body + '([^A-Za-z0-9]|$)', 'i').test(String(hay));
  }

  async function gloss(tgt) {
    const k = shortOf(tgt);
    if (GL[k] !== undefined) return GL[k];
    if (glP[k]) return glP[k];
    glP[k] = fetch('gloss/' + k + '.json', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (GL[k] = j))
      .catch(() => (GL[k] = null));
    return glP[k];
  }

  function pickGloss(g, srcKey, txt) {
    if (!g || !g.terms) return [];
    const hits = [];
    for (const t of g.terms) {
      const v = t[srcKey];
      if (!v) continue;
      if (hasTerm(txt, v)) hits.push(t);
    }
    return hits;
  }

  /* 术语落实检查：命中术语的目标语译文是否真的出现在结果里。
     含 alt 变体（同一术语在目标语有多种通用写法时，任一种出现即算落实，避免无意义重译）。 */
  function missTerms(hits, tgtKey, outText) {
    const okOne = (h) => {
      const cands = [h[tgtKey]].concat(h[tgtKey + 'Alt'] || []).filter(Boolean);
      return cands.some((v) => hasTerm(outText, v));
    };
    if (!outText) return (hits || []).slice();
    return (hits || []).filter((h) => !okOne(h));
  }

  function applyPostfix(g, t) {
    if (!g || !g.postfix) return { text: t, fixed: 0 };
    let out = t, n = 0;
    for (const p of g.postfix) {
      /* 2026-12-12：原来一律加 \b，但 JS 的 \b 只认 ASCII 单词字符，
         日语/韩语词（請求書書、四半期期）永远匹配不上，等于整张 postfix 表是死代码。
         规则改为：含非 ASCII（CJK/假名/谚文）就不加边界，纯 ASCII 才加。 */
      const asciiOnly = /^[\x20-\x7E]+$/.test(p.bad);
      const body = p.bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(asciiOnly ? '\\b' + body + '\\b' : body, 'g');
      if (re.test(out)) { out = out.replace(re, p.good); n++; }
    }
    return { text: out, fixed: n };
  }

  function chunks(text, max) {
    const s = String(text).trim();
    if (s.length <= max) return [s];
    const out = [], parts = s.split(/\n+/);
    let buf = '';
    const pushC = (x) => { if (x.trim()) out.push(x.trim()); };
    for (const p of parts) {
      if ((buf + '\n' + p).length <= max) { buf = buf ? buf + '\n' + p : p; continue; }
      pushC(buf); buf = '';
      if (p.length <= max) { buf = p; continue; }
      // 超长单行按句号切
      const sents = p.split(/(?<=[。！？!?.;；])/);
      let cur = '';
      for (const sen of sents) {
        if ((cur + sen).length > max && cur) { pushC(cur); cur = ''; }
        cur += sen;
        while (cur.length > max) { pushC(cur.slice(0, max)); cur = cur.slice(max); }
      }
      pushC(cur);
    }
    pushC(buf);
    return out.length ? out : [s];
  }

  async function engine(onStatus) {
    if (engineP) return engineP;
    engineP = (async () => {
      let webllm;
      try {
        webllm = await import(RT);          // iOS 上走 SW 缓存偶发 module 失败，带时间戳重取一次
      } catch (e1) {
        window.__zrLLMImportErr = String((e1 && e1.message) || e1);
        webllm = await import(RT + '?r=' + Date.now());
      }
      const appConfig = (host) => ({
        model_list: [{
          model: host.b + MODEL.repo + host.r,
          model_id: MODEL.key,
          model_lib: LIB + MODEL.lib,
          vram_required_MB: MODEL.vram,
          low_resource_required: true,
          overrides: { context_window_size: 1024, prefill_chunk_size: 256, max_batch_size: 1 },
        }],
      });
      const mk = (host) => webllm.CreateMLCEngine(MODEL.key, {
        appConfig: appConfig(host),
        initProgressCallback: (p) => {
          if (!p || !p.text) return;
          const t = String(p.text)
            .replace(/^Loading model from cache\[\d+\/\d+\]:\s*/, '取权重 ')
            .replace(/^Fetching param cache\[\d+\/\d+\]:\s*/, '下权重 ');
          /* 2026-12-12：把数值进度也抛出去，页面才能画进度条。
             缓存命中时是「取权重」（读盘 30–40 s），首装是「下权重」（拉 1 GB），两者文案要能一眼分清。 */
          const pct = Math.max(0, Math.min(100, Math.round((Number(p.progress) || 0) * 100)));
          window.__zrLLMProgress = t.slice(0, 120);
          window.__zrLLMPct = pct;
          window.__zrLLMPhase = /^下权重/.test(t) ? 'download' : (/^取权重/.test(t) ? 'cache' : 'init');
          onStatus && onStatus(t.slice(0, 110), pct);
        },
      });
      /* 首装要拉 ~1.0 GB，移动网络/Safari 长连接经常在中途 Load failed；
         已下分片由 MLC 的 CacheStorage 保留，重建引擎即续传，所以这里自动重试 3 次。
         前两次走魔搭（国内最快），第 3 次换 HF 镜像（hf-mirror.com），避开单源抖动。 */
      const HOSTS = [];
      const M = window.__zrMirror || {};
      if (M.useCn && M.cn) HOSTS.push({ n: '国内镜像', b: M.cn.replace(/\/+$/, '') + '/mlc/mlc-ai/', r: '/resolve/master/' });
      HOSTS.push({ n: '魔搭', b: 'https://www.modelscope.cn/models/mlc-ai/', r: '/resolve/master/' });
      HOSTS.push({ n: '魔搭', b: 'https://www.modelscope.cn/models/mlc-ai/', r: '/resolve/master/' });
      HOSTS.push({ n: 'HF镜像', b: 'https://hf-mirror.com/mlc-ai/', r: '/resolve/main/' });
      let lastErr = null;
      for (let attempt = 1; attempt <= HOSTS.length; attempt++) {
        const host = HOSTS[attempt - 1];
        try {
          if (attempt > 1) onStatus('下载中断，从' + host.n + '续传第 ' + attempt + ' 次（已下分片保留）…');
          else onStatus('准备端侧大模型运行时（' + host.n + '）…');
          return await mk(host);
        } catch (e) {
          lastErr = e;
          const msg = String((e && e.message) || e);
          window.__zrLLMLastErr = msg;
          window.__zrLLMFailAt = window.__zrLLMProgress || '(还没拿到分片进度)';
          if (!/load failed|network|fetch|timeout|abort|connection/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 1200 * attempt));
        }
      }
      throw new Error(String((lastErr && lastErr.message) || lastErr) + ' · 最后进度：' + (window.__zrLLMFailAt || '-'));
    })();
    try { return await engineP; } catch (e) { engineP = null; throw e; }
  }

  /* 主入口：translate(text, {src, tgt, onStatus}) → {text, engine, ms, words} */
  async function translate(text, opt) {
    const o = opt || {};
    const onStatus = o.onStatus || function () {};
    if (!supported()) throw new Error('本机没有 WebGPU，不能跑端侧大模型');
    const srcFull = nllbOf(o.src), tgtFull = nllbOf(o.tgt);
    const srcN = NAME[srcFull] || srcFull || o.src;
    const tgtN = NAME[tgtFull] || tgtFull || o.tgt;
    const srcKey = shortOf(o.src);
    const tgtKey = shortOf(o.tgt);
    const g = await gloss(tgtKey);
    const eng = await engine(onStatus);
    const blocks = chunks(text, 300);
    const outs = [];
    window.__zrLLMMissed = null;   // 每句重算，避免诊断里看到上一句的旧漏词
    const t0 = performance.now();
    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      if (blocks.length > 1) onStatus('大模型分段翻译 ' + (i + 1) + '/' + blocks.length + '…');
      else onStatus('大模型离线翻译中…');
      const hits = pickGloss(g, srcKey, blk);
      /* 诊断出口：真机上直接截图日志就能看出「术语表有没有取到、命中几条、few-shot 有没有用上」 */
      window.__zrLLMDiag = {
        dir: srcKey + '>' + tgtKey, name: srcN + '>' + tgtN,
        glossTerms: g && g.terms ? g.terms.length : 0,
        hits: hits.map((h) => h[srcKey] + '=' + h[tgtKey]),
        fewshot: !!(EX[srcFull + '>' + tgtFull] || EX[o.src + '>' + o.tgt]),
        check: 'term-boundary/v1.0.22',
        missed: window.__zrLLMMissed || [],
      };
      const sysBase = 'You are a professional translator for business, travel and daily life. Translate the user\'s text from ' + srcN + ' to ' + tgtN + '.\n' +
        'Rules:\n1) Output ONLY the translation, no explanation, no quotes, no prefix.\n' +
        '2) Keep proper nouns in their standard local form (place names like 汉口 → Hankou, 武汉 → Wuhan).\n' +
        '3) Translate meaning precisely; do not add or drop information (e.g. "几点关门" must include closing time).\n' +
        '4) Use natural, idiomatic target language; use common everyday words, avoid invented compound words.';
      const termRule = (hs, hard) => hs.length
        ? '\n5) Terminology (must use exactly): ' + hs.map((h) => {
            const alts = (h[tgtKey + 'Alt'] || []).filter(Boolean);
            return h[srcKey] + ' = ' + h[tgtKey] + (alts.length ? ' (also acceptable: ' + alts.join(' / ') + ')' : '');
          }).join('; ') +
          (hard ? '\n6) The previous attempt omitted the terms above. Every one of them must appear in the output exactly as written.' : '')
        : '';
      const build = (hs, hard) => {
        const msgs = [{ role: 'system', content: sysBase + termRule(hs, hard) }];
        const ex = EX[srcFull + '>' + tgtFull] || EX[o.src + '>' + o.tgt];
        if (ex) msgs.push({ role: 'user', content: ex[0] }, { role: 'assistant', content: ex[1] });
        msgs.push({ role: 'user', content: blk });
        return msgs;
      };
      const call = async (msgs) => {
        try {
          return await eng.chat.completions.create({ messages: msgs, temperature: 0, max_tokens: 220, stream: false });
        } catch (e) {
          engineP = null;   // 会话态异常时重建一次引擎（iOS 回收后偶发）
          throw e;
        }
      };
      let r = await call(build(hits, false));
      let raw = ((r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '').trim();
      let fixed = applyPostfix(g, raw);
      /* 2026-12-12：术语“必须出现”此前只写在提示里，1.5B 会当建议忽略（实测中→日漏掉「請求書」）。
         加一道确定性检查：命中术语的译文串不在结果里，就带着硬约束重译一次；两次都缺则记进 missed，供页面显示。 */
      let miss = missTerms(hits, tgtKey, fixed.text);
      if (miss.length) {
        onStatus('术语没落实，重译一次…');
        const r2 = await call(build(miss, true));
        const raw2 = ((r2.choices && r2.choices[0] && r2.choices[0].message && r2.choices[0].message.content) || '').trim();
        const f2 = applyPostfix(g, raw2);
        if (f2.text) { raw = raw2; fixed = f2; }
        miss = missTerms(hits, tgtKey, fixed.text);
        if (miss.length) window.__zrLLMMissed = miss.map((h) => h[srcKey] + '=' + h[tgtKey]);
      }
      outs.push(fixed.text);
    }
    return { text: outs.join('\n\n'), engine: '端侧大模型（1.5B 离线）', ms: Math.round(performance.now() - t0), scale: blocks.length };
  }

  /* 主动预热：只建引擎、不翻译。供页面「预下载端侧大模型」按钮和自动预热用，
     免得用户为了下载 1 GB 必须先随便敲一句再点翻译。 */
  async function warmup(onStatus) {
    await engine(onStatus);
    return true;
  }

  window.ZRLLM = { supported, translate, warmup, MODEL, _chunks: chunks, _pick: pickGloss };
})();


