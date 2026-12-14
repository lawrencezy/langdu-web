/* 朗读 · 界面：把文本处理、播放引擎和页面上的按钮接起来 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const T = window.LangduText;
  const { Engine, Gateway, LocalTts, systemVoices } = window.Langdu;
  const VERSION = '0.3.0';
  const STANDALONE = !!window.LANGDU_STANDALONE;   // 单文件版：宿主不让连别的网址，只用设备自带的声音
  const PAGES = !!window.LANGDU_PAGES;             // GitHub Pages 那一版：带着离线声音，同一个网址上没有语音网关

  // ---------- 小工具 ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('langdu.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('langdu.' + k, JSON.stringify(v)); } catch (e) { /* 存不了就算了 */ } },
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let toastTimer = 0;
  function toast(msg, ms) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 3200);
  }
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function fmtLeft(sec) {
    if (!isFinite(sec) || sec <= 0) return '';
    if (sec < 60) return '剩余不到 1 分钟';
    const m = Math.round(sec / 60);
    return m < 90 ? `剩余约 ${m} 分钟` : `剩余约 ${Math.floor(m / 60)} 小时 ${m % 60} 分`;
  }
  function when(ts) {
    const d = new Date(ts), n = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return d.toDateString() === n.toDateString() ? '今天 ' + hm : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`;
  }

  const SAMPLE = [
    '## 听比看更省眼睛',
    '',
    '盯着屏幕读 AI 的长回复，很容易累。换成听，眼睛可以休息，手上还能做别的事。',
    '',
    '用这个朗读器，有几个顺手的地方：',
    '',
    '1. 点任意一句，就从那一句开始读；',
    '2. 拖动下面的速度条，**语速马上改变**，不用等；',
    '3. 读到一半换声音，会从当前这句用新声音接着读；',
    '4. 在线声音连不上时，自动换成电脑上的离线声音。',
    '',
    '```bash',
    '# 代码块默认跳过，不会把符号一个一个念出来',
    'pip install edge-tts',
    '```',
    '',
    '| 场景 | 建议倍速 |',
    '|---|---|',
    '| 第一次听 | 1.25 倍 |',
    '| 回头复习 | 2 倍 |',
    '',
    '> 在电脑上可以用空格键暂停，用左右方向键跳到上一句、下一句。',
  ].join('\n');

  // ---------- 状态 ----------
  const settings = Object.assign(
    { gwUrl: '', gwToken: '', skipCode: true, readLinks: false, follow: true, hq: true, all: false, fallback: '', prefetch: 2 },
    store.get('settings', {}),
  );
  let hist = store.get('history', []);   // [{id, title, text, pos, total, at}]
  let doc = null;                        // {id, text, prep, sample}
  let voices = [];
  let voice = null;
  let gw = null;
  let gwInfo = { ok: false, msg: '' };
  const engine = new Engine($('audio'));

  // ---------- 网页里的离线声音（有声音包时才有：GitHub Pages 上的那一版带着它） ----------
  const VOICE_DIR = 'voices/zhen/';
  const LOCAL_VOICE = {
    id: 'local:zhen', kind: 'gw', local: true, name: '离线女声（中英混读）', group: '离线声音（下载一次，以后不联网也能读）',
    online: false, featured: true, native_speed: true, speed_min: 0.5, speed_max: 2, chunk_chars: 120, first_chars: 0, lang: 'zh-CN', note: '',
  };
  let local = null;            // LocalTts
  let localSize = 0;           // 声音包多大（字节）
  // 引擎只认一个 speak：离线声音交给浏览器里的模型，别的交给语音网关
  engine.gw = {
    speak(req, signal) {
      if (String(req.voice).startsWith('local:')) return local ? local.speak(req, signal) : Promise.reject(new Error('这个网页没带离线声音'));
      return gw ? gw.speak(req, signal) : Promise.reject(new Error('没连上语音网关'));
    },
  };
  const mb = (n) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);

  async function probeLocal() {
    if (!PAGES || typeof Worker === 'undefined' || typeof WebAssembly !== 'object') return;
    let info = null;
    try {
      const r = await fetch(VOICE_DIR + 'voice.json', { cache: 'no-cache' });
      if (r.ok) info = await r.json();
    } catch (e) {   // 断网：以前下过就还能用
      try {
        const hit = window.caches && await caches.match(new URL(VOICE_DIR + 'voice.json', location.href).href);
        if (hit) info = await hit.json();
      } catch (e2) { /* 没有缓存 */ }
    }
    if (!info || !Array.isArray(info.files)) return;
    localSize = info.files.reduce((n, f) => n + (f.size || 0), 0);
    local = new LocalTts(VOICE_DIR, 'tts/worker.js');
    local.onchange = () => { badge(); localNote(); };
    const save = navigator.connection && navigator.connection.saveData;
    if (!save) startLocal(false);      // 一打开就在后台下载、载入，不用等点播放
  }

  // 等离线壳（sw.js）接管页面再开后台线程：这样声音程序（tts/）经过离线壳、存进缓存，断网刷新也能用
  function swControl(ms) {
    const sw = navigator.serviceWorker;
    if (!sw || sw.controller || !swRegistered) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      sw.addEventListener('controllerchange', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }

  function startLocal(say) {
    if (!local) return;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});   // 别让浏览器清掉
    swControl(5000).then(() => local.start())
      .then(() => { if (say) toast('离线声音好了'); })
      .catch((e) => toast('离线声音没准备好：' + e.message, 6000));
  }

  function localNote() {
    const n = $('localNote');
    if (!local) { n.hidden = true; return; }
    n.hidden = false;
    const st = local.state;
    n.textContent = st === 'ready'
      ? `离线声音已经存在这个浏览器里（${mb(localSize)} MB），断网也能读；文字只在这台设备上变成声音。`
      : st === 'failed' ? `离线声音没下载成功：${local.error}。点顶上的提示再试。`
        : `离线声音第一次要下载约 ${mb(localSize)} MB，存在这个浏览器里，以后不再下载。`;
  }
  engine.hq = settings.hq;
  engine.prefetch = +settings.prefetch || 2;
  const saveSettings = () => store.set('settings', settings);

  // ---------- 文章 ----------
  function titleOf(prep) {
    const first = prep.segs[0] ? prep.segs[0].text : '';
    return first.replace(/[。！？!?.]+$/, '').slice(0, 28) || '（无标题）';
  }

  function openDoc(text, o) {
    o = o || {};
    const prep = T.prepare(text, { skipCode: settings.skipCode, readLinks: settings.readLinks });
    doc = { id: o.id || newId(), text, prep, sample: !!o.sample };
    render(prep);
    engine.load(prep.segs, Math.min(o.pos || 0, Math.max(0, prep.segs.length - 1)));
    $('sampleNote').hidden = !doc.sample;
    if (!doc.sample) remember(o.pos || 0);
    mediaMeta();
    updateLeft();
  }

  function remember(pos) {
    const same = hist.findIndex((h) => h.id === doc.id || h.text === doc.text);
    const old = same >= 0 ? hist.splice(same, 1)[0] : null;
    if (old) doc.id = old.id;
    hist.unshift({ id: doc.id, title: titleOf(doc.prep), text: doc.text, pos: old && pos === 0 ? old.pos : pos, total: doc.prep.segs.length, at: Date.now() });
    hist = hist.slice(0, 12);
    store.set('history', hist);
  }

  let posTimer = 0;
  function savePos(i) {
    if (!doc || doc.sample) return;
    const h = hist.find((x) => x.id === doc.id);
    if (!h) return;
    h.pos = i; h.total = doc.prep.segs.length; h.at = Date.now();
    clearTimeout(posTimer);
    posTimer = setTimeout(() => store.set('history', hist), 1500);
  }

  function render(prep) {
    const d = $('doc');
    if (!prep.blocks.length) { d.innerHTML = '<p class="empty">没有可以读的文字。点“粘贴新内容”。</p>'; lit = null; return; }
    const span = (i) => `<span class="s" data-i="${i}">${esc(prep.segs[i].text)}</span>`;
    const spans = (ids) => ids.map((i, k) => {
      const prev = k ? prep.segs[ids[k - 1]].text : '';
      const gap = /[A-Za-z0-9.,!?;:)]$/.test(prev) && /^[A-Za-z0-9(]/.test(prep.segs[i].text) ? ' ' : '';
      return gap + span(i);
    }).join('');
    d.innerHTML = prep.blocks.map((b) => {
      if (b.kind === 'code' || b.kind === 'math') {
        const what = b.kind === 'code' ? `代码块${b.lang ? ' · ' + b.lang : ''} · ${b.lines} 行` : '公式';
        if (!b.segs.length) return `<details class="b code"><summary>${esc(what)}，已跳过（点开看）</summary><pre>${esc(b.text)}</pre></details>`;
        return `<p class="b code read">${spans(b.segs)}</p>`;
      }
      return `<p class="b ${b.kind}">${spans(b.segs)}</p>`;
    }).join('');
    lit = null;
  }

  function reprepare() {
    if (!doc) return;
    const ratio = doc.prep.segs.length ? engine.cur / doc.prep.segs.length : 0;
    const was = engine.state === 'playing' || engine.state === 'loading';
    const prep = T.prepare(doc.text, { skipCode: settings.skipCode, readLinks: settings.readLinks });
    openDoc(doc.text, { id: doc.id, sample: doc.sample, pos: Math.round(ratio * prep.segs.length) });
    if (was) engine.play();
  }

  // ---------- 高亮和跟随 ----------
  let lit = null;
  let userScroll = 0;
  ['wheel', 'touchmove'].forEach((t) => $('reader').addEventListener(t, () => { userScroll = Date.now(); }, { passive: true }));

  function follow() {
    if (!lit || !settings.follow || Date.now() - userScroll < 4000) return;
    const m = $('reader'), r = lit.getBoundingClientRect(), mr = m.getBoundingClientRect();
    if (r.top < mr.top + 30 || r.bottom > mr.bottom - 30) {
      m.scrollTo({ top: m.scrollTop + r.top - mr.top - mr.height * 0.3, behavior: 'smooth' });
    }
  }

  engine.on('seg', (i) => {
    if (lit) lit.classList.remove('on');
    lit = $('doc').querySelector(`.s[data-i="${i}"]`);
    if (lit) { lit.classList.add('on'); follow(); }
    savePos(i);
    updateLeft();
  });

  function updateLeft() {
    $('left').textContent = doc && doc.prep.segs.length ? fmtLeft(engine.remaining()) : '';
  }

  // ---------- 播放状态 ----------
  engine.on('state', (s) => {
    const b = $('btnPlay');
    b.classList.toggle('on', s === 'playing');
    b.classList.toggle('wait', s === 'loading');
    b.setAttribute('aria-label', s === 'playing' ? '暂停' : '播放');
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = s === 'playing' ? 'playing' : (s === 'paused' || s === 'loading' ? 'paused' : 'none'); } catch (e) { /* 老浏览器 */ }
    }
  });
  engine.on('need-tap', () => toast('点一下播放键开始'));
  engine.on('done', () => toast('读完了'));
  engine.on('slept', () => { $('sleep').value = '0'; toast('定时到了，已暂停'); });
  engine.on('error', (msg) => toast(msg, 4000));
  engine.on('net', (n) => {
    const v = voices.find((x) => x.id === n.voice);
    $('netInfo').textContent = `最近一次合成：${v ? v.name : n.voice}，${n.chars} 字 → ${n.duration.toFixed(1)} 秒语音，等了 ${(n.ms / 1000).toFixed(2)} 秒${n.cached ? '（缓存）' : ''}`;
  });
  engine.on('fail', (info) => {
    const fb = voices.find((v) => v.id === settings.fallback) || defaultFallback();
    if (info.voice && info.voice.online && fb && fb.id !== info.voice.id) {
      toast(`${info.voice.name} 暂时用不了（${info.error}），先换成离线的 ${fb.name} 接着读`, 6000);
      setVoice(fb, false);
      engine.play(info.at);
    } else {
      toast('读不出来：' + info.error, 6000);
    }
  });

  // ---------- 声音 ----------
  const voiceLabel = (v) => `${v.name}${v.gender ? ' · ' + v.gender : ''}${v.note ? ' · ' + v.note : ''}`;

  function defaultFallback() {
    return voices.find((v) => v.kind === 'gw' && !v.online && v.featured)
      || voices.find((v) => v.kind === 'sys' && v.featured && !v.online)
      || voices.find((v) => v.kind === 'sys' && v.featured) || null;
  }

  function pickDefault() {
    const saved = store.get('voice', '');
    return voices.find((v) => v.id === saved)
      || voices.find((v) => v.kind === 'gw' && v.featured && v.online)
      || voices.find((v) => v.kind === 'gw' && v.featured)
      || voices.find((v) => v.kind === 'sys' && v.featured)
      || voices[0] || null;
  }

  function renderVoices() {
    const shown = voices.filter((v) => settings.all || v.featured || (voice && v.id === voice.id));
    const groups = [];
    for (const v of shown) {
      let g = groups.find((x) => x.name === v.group);
      if (!g) groups.push(g = { name: v.group, items: [] });
      g.items.push(v);
    }
    $('voice').innerHTML = groups.length
      ? groups.map((g) => `<optgroup label="${esc(g.name)}">${g.items.map((v) => `<option value="${esc(v.id)}">${esc(voiceLabel(v))}</option>`).join('')}</optgroup>`).join('')
      : '<option value="">没有可用的声音</option>';
    if (voice) $('voice').value = voice.id;
    const off = voices.filter((v) => !v.online && (v.featured || settings.all || v.id === settings.fallback));
    $('fallback').innerHTML = '<option value="">不自动换</option>' + off.map((v) => `<option value="${esc(v.id)}">${esc(v.group + ' · ' + v.name)}</option>`).join('');
    const fb = settings.fallback || (defaultFallback() || {}).id || '';
    $('fallback').value = fb;
  }

  function setVoice(v, save) {
    if (!v) return;
    voice = v;
    engine.setVoice(v);
    if (save !== false) store.set('voice', v.id);
    if ($('voice').value !== v.id) $('voice').value = v.id;
    mediaMeta();
  }

  async function loadVoices() {
    const list = [];
    if (gw) {
      try {
        for (const v of await gw.voices()) list.push(Object.assign({ kind: 'gw' }, v));
      } catch (e) {
        gwInfo = { ok: false, msg: '列声音失败：' + e.message };
      }
    }
    if (local) list.push(Object.assign({}, LOCAL_VOICE));
    for (const v of await systemVoices(1500)) {
      list.push({
        id: 'sys:' + (v.voiceURI || v.name), kind: 'sys', sys: v, lang: v.lang,
        name: v.name.replace(/^(Microsoft|Google)\s+/, '').replace(/\s*\(.*\)$/, ''),
        group: '这台设备自带的声音', online: v.localService === false,
        note: v.localService === false ? '要联网' : '',
        featured: /^(zh|cmn|yue)/i.test(v.lang || ''),
      });
    }
    voices = list;
    const keep = voice && voices.find((v) => v.id === voice.id);
    if (!keep) setVoice(pickDefault(), false);
    else voice = keep;
    renderVoices();
    badge();
  }

  $('voice').addEventListener('change', (e) => {
    const v = voices.find((x) => x.id === e.target.value);
    if (!v) return;
    setVoice(v);
    toast(engine.state === 'playing' || engine.state === 'loading' ? `换成 ${v.name}，从这句接着读` : `换成 ${v.name}`);
  });

  // ---------- 语音网关 ----------
  function badge() {
    const b = $('gwBadge');
    b.classList.remove('ok', 'warn');
    if (STANDALONE) {
      b.textContent = '设备自带的声音';
    } else if (local && !gwInfo.ok) {
      const st = local.state;
      if (st === 'ready') { b.textContent = '离线声音已就绪'; b.classList.add('ok'); }
      else if (st === 'failed') { b.textContent = '离线声音下载失败，点这里重试'; b.classList.add('warn'); }
      else if (st === 'idle') b.textContent = `点这里下载离线声音（${mb(localSize)} MB）`;
      else if (local.total && local.got < local.total) b.textContent = `下载离线声音 ${mb(local.got)} / ${mb(local.total)} MB`;
      else b.textContent = '正在载入离线声音…';
    } else if (gwInfo.ok) {
      const n = voices.filter((v) => v.kind === 'gw').length;
      b.textContent = `${gwInfo.name || '网关'} · ${n} 个声音`;
      b.classList.add('ok');
    } else if (settings.gwUrl) {
      b.textContent = '网关连不上';
      b.classList.add('warn');
    } else {
      b.textContent = '只用设备自带的声音';
    }
    $('gwInfo').textContent = gwInfo.ok
      ? `已连上 ${gwInfo.name || ''}（网关 ${gwInfo.version || ''}）。${gwInfo.providers || ''}`
      : (settings.gwUrl ? `连不上：${gwInfo.msg || '没有回应'}` : '没填地址时，网页由网关打开就自动连上；单独打开的网页只能用设备自带的声音。');
  }

  async function connect() {
    if (STANDALONE) { gw = null; await loadVoices(); return; }
    const base = (settings.gwUrl || '').trim();
    if (PAGES && !base) { gw = null; gwInfo = { ok: false, msg: '' }; await loadVoices(); return; }   // 没填网关地址就不去找
    if (base && location.protocol === 'https:' && /^http:/i.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(base)) {
      gw = null;
      gwInfo = { ok: false, msg: 'https 网页不能连 http 地址：用网关自己的网址打开这个页面，或给网关配 https' };
      await loadVoices();
      return;
    }
    const g = new Gateway(base, settings.gwToken);
    try {
      const h = await g.health();
      if (!h || !h.ok) throw new Error('回应不对');
      gw = g;
      const names = Object.entries(h.providers || {}).filter(([, p]) => p.ok).map(([, p]) => p.label || '').filter(Boolean);
      gwInfo = { ok: true, name: h.name, version: h.version, providers: names.length ? '可用：' + names.join('、') + '。' : '' };
    } catch (e) {
      gw = null;
      gwInfo = { ok: false, msg: e.name === 'AbortError' ? '超时' : e.message };
    }
    await loadVoices();
  }

  // ---------- 按钮 ----------
  function ready() {
    if (!voice) { toast('没有可用的声音：连上语音网关，或换个浏览器'); return false; }
    if (!doc || !doc.prep.segs.length) { toast('先粘贴要读的文字'); return false; }
    return true;
  }

  $('btnPlay').addEventListener('click', () => { engine.unlock(); if (ready()) engine.toggle(); });
  $('btnPrev').addEventListener('click', () => { engine.unlock(); if (ready()) engine.prev(); });
  $('btnNext').addEventListener('click', () => { engine.unlock(); if (ready()) engine.next(); });

  $('doc').addEventListener('click', (e) => {
    const s = e.target.closest('.s');
    if (!s) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && String(sel).length > 0) return;      // 在选字，不是点句子
    engine.unlock();
    if (ready()) engine.jump(+s.dataset.i);
  });

  // 去朗读页：翻回正在读的那句，闪一下（不管刚才是不是自己划走的）
  $('btnGoto').addEventListener('click', () => {
    if (!lit) { toast('还没开始读'); return; }
    userScroll = 0;
    const m = $('reader'), r = lit.getBoundingClientRect(), mr = m.getBoundingClientRect();
    m.scrollTo({ top: m.scrollTop + r.top - mr.top - mr.height * 0.3, behavior: 'smooth' });
    lit.classList.remove('flash');
    void lit.offsetWidth;
    lit.classList.add('flash');
  });

  $('btnHere').addEventListener('click', () => {
    engine.unlock();
    if (!ready()) return;
    const mr = $('reader').getBoundingClientRect();
    for (const s of $('doc').querySelectorAll('.s')) {
      if (s.getBoundingClientRect().bottom > mr.top + 8) { userScroll = 0; engine.jump(+s.dataset.i); return; }
    }
  });

  // 粘贴：能直接读剪贴板就一步到位，读不了就打开输入框
  const canClip = !!(navigator.clipboard && navigator.clipboard.readText && window.isSecureContext);
  $('btnClip').hidden = !canClip;
  function showEditor(text) {
    $('editor').hidden = false;
    $('doc').hidden = true;
    $('sampleNote').hidden = true;
    $('input').value = text || '';
    $('input').focus();
  }
  function hideEditor() {
    $('editor').hidden = true;
    $('doc').hidden = false;
    $('sampleNote').hidden = !(doc && doc.sample);
  }
  function startText(text) {
    hideEditor();
    openDoc(text, {});
    $('reader').scrollTop = 0;
    if (voice) engine.play(0);
  }
  $('btnPaste').addEventListener('click', async () => {
    engine.unlock();
    if (canClip) {
      try {
        const t = await navigator.clipboard.readText();
        if (t && t.trim()) { startText(t); toast('已粘贴，开始读'); return; }
      } catch (e) { /* 没给权限：走输入框 */ }
    }
    showEditor('');
  });
  $('btnClip').addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) $('input').value = t; else toast('剪贴板是空的');
    } catch (e) { toast('读不了剪贴板：长按输入框，选“粘贴”'); $('input').focus(); }
  });
  $('btnClear').addEventListener('click', () => { $('input').value = ''; $('input').focus(); });
  $('btnCancel').addEventListener('click', hideEditor);
  $('btnGo').addEventListener('click', () => {
    engine.unlock();
    const t = $('input').value;
    if (!t.trim()) { toast('先粘贴文字'); return; }
    startText(t);
  });

  // ---------- 速度 ----------
  const CHIPS = [1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  $('chips').innerHTML = CHIPS.map((x) => `<button type="button" data-v="${x}">${Number.isInteger(x) ? x.toFixed(1) : String(x)}×</button>`).join('');
  function setSpeed(x) {
    x = Math.round(Math.min(3, Math.max(0.5, +x || 1)) * 100) / 100;
    engine.setSpeed(x);
    $('speed').value = x;
    $('speedOut').textContent = x.toFixed(2) + '×';
    for (const b of $('chips').children) b.classList.toggle('on', Math.abs(+b.dataset.v - x) < 0.001);
    store.set('speed', x);
    updateLeft();
  }
  $('speed').addEventListener('input', (e) => setSpeed(e.target.value));
  $('chips').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setSpeed(b.dataset.v); });

  $('sleep').addEventListener('change', (e) => {
    const m = +e.target.value;
    engine.stopAt = m ? Date.now() + m * 60000 : 0;
    toast(m ? `${m} 分钟后自动停` : '已取消定时');
  });

  // 电脑上的快捷键：空格 暂停/继续，← → 上一句/下一句，+ - 调速
  document.addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('textarea, input, select, dialog')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); engine.unlock(); if (ready()) engine.toggle(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); if (ready()) engine.next(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (ready()) engine.prev(); }
    else if (e.key === '+' || e.key === '=') setSpeed(engine.speed + 0.1);
    else if (e.key === '-' || e.key === '_') setSpeed(engine.speed - 0.1);
  });

  // ---------- 最近读过 ----------
  function renderHistory() {
    const ul = $('histList');
    if (!hist.length) { ul.innerHTML = '<li class="muted">还没有读过的内容。</li>'; return; }
    ul.innerHTML = hist.map((h, k) => {
      const pct = h.total ? Math.round((Math.min(h.pos + 1, h.total) / h.total) * 100) : 0;
      return `<li><button type="button" data-k="${k}"><b>${esc(h.title)}</b><span>${esc(when(h.at))} · 读到 ${pct}%</span></button></li>`;
    }).join('');
  }
  $('btnHistory').addEventListener('click', () => { renderHistory(); $('dlgHistory').showModal(); });
  $('histList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]');
    if (!b) return;
    const h = hist[+b.dataset.k];
    $('dlgHistory').close();
    hideEditor();
    openDoc(h.text, { id: h.id, pos: h.pos });
    setTimeout(follow, 50);
    toast('点播放从上次的地方接着读');
  });
  $('btnHistClear').addEventListener('click', () => { hist = []; store.set('history', hist); renderHistory(); });

  // ---------- 设置 ----------
  function openSettings() {
    $('gwUrl').value = settings.gwUrl;
    $('gwToken').value = settings.gwToken;
    $('optSkipCode').checked = settings.skipCode;
    $('optLinks').checked = settings.readLinks;
    $('optFollow').checked = settings.follow;
    $('optHq').checked = settings.hq;
    $('optAll').checked = settings.all;
    $('prefetch').value = String(settings.prefetch);
    $('gwBox').hidden = STANDALONE;
    $('standaloneNote').hidden = !STANDALONE;
    localNote();
    badge();
    $('dlgSettings').showModal();
  }
  $('btnSettings').addEventListener('click', openSettings);
  $('gwBadge').addEventListener('click', () => {
    if (local && !gwInfo.ok && (local.state === 'failed' || local.state === 'idle')) { startLocal(true); return; }
    openSettings();
  });
  $('btnConnect').addEventListener('click', async () => {
    settings.gwUrl = $('gwUrl').value.trim();
    settings.gwToken = $('gwToken').value;
    saveSettings();
    $('gwInfo').textContent = '正在连接…';
    await connect();
  });
  const bind = (id, key, after) => $(id).addEventListener('change', (e) => {
    settings[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    saveSettings();
    if (after) after();
  });
  bind('optSkipCode', 'skipCode', reprepare);
  bind('optLinks', 'readLinks', reprepare);
  bind('optFollow', 'follow');
  bind('optHq', 'hq', () => { engine.hq = settings.hq; });
  bind('optAll', 'all', renderVoices);
  bind('fallback', 'fallback');
  bind('prefetch', 'prefetch', () => { engine.prefetch = +settings.prefetch || 2; });
  $('ver').textContent = VERSION;

  // ---------- 锁屏和耳机按键 ----------
  function mediaMeta() {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: doc ? titleOf(doc.prep) : '朗读',
        artist: voice ? voice.name : '',
        album: '朗读',
      });
    } catch (e) { /* 不支持 */ }
  }
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const act = (name, fn) => { try { ms.setActionHandler(name, fn); } catch (e) { /* 不支持这个动作 */ } };
    act('play', () => engine.resume());
    act('pause', () => engine.pause());
    act('stop', () => engine.pause());
    act('previoustrack', () => engine.prev());
    act('nexttrack', () => engine.next());
    act('seekbackward', () => engine.prev());
    act('seekforward', () => engine.next());
  }

  // ---------- 启动 ----------
  setSpeed(store.get('speed', 1));
  const q = new URLSearchParams(location.search);
  const shared = [q.get('title'), q.get('text'), q.get('url')].filter(Boolean).join('\n');
  if (shared.trim()) {
    openDoc(shared, {});
    try { history.replaceState(null, '', location.pathname); } catch (e) { /* 改不了地址也没关系 */ }
    toast('收到分享的文字，点播放开始读', 5000);
  } else if (hist.length) {
    openDoc(hist[0].text, { id: hist[0].id, pos: hist[0].pos });
  } else {
    openDoc(SAMPLE, { sample: true });
  }
  let swRegistered = false;
  if (!STANDALONE && 'serviceWorker' in navigator && (location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) {
    swRegistered = true;
    navigator.serviceWorker.register('sw.js').catch(() => { swRegistered = false; /* 不能装离线壳也能用 */ });
  }
  probeLocal().catch((e) => console.warn(e)).finally(() => connect());
  window.langdu = { engine, get voices() { return voices; }, get doc() { return doc; }, get local() { return local; }, setSpeed, setVoice, connect };
})();
