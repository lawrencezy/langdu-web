/* 朗读 · 播放引擎
 *
 * 三条路：
 *   1. 网关声音（Edge 在线、本机离线模型、显卡服务器……）：向语音网关要一段段音频，
 *      用一个 <audio> 播放。每段音频带着“每句从第几秒开始”（marks），所以能逐句高亮、点哪句跳哪句。
 *   2. 网页里的离线声音（LocalTts）：sherpa-onnx 的 WebAssembly 版在后台线程里合成，和网关声音走同一条路
 *      （同样一段段的音频、同样的 marks），只是不经过网络。第一次用时下载声音文件，之后断网也能用。
 *   3. 系统声音（手机/电脑自带的语音引擎）：浏览器 speechSynthesis 一句一句读。
 *
 * 起点那种体验靠这几件事：
 *   - 变速立刻生效：音频用 playbackRate 变速（保持音调），不等重新合成；
 *     速度停下来 1.2 秒后，后面的段落按新速度重新合成（音质更自然），正在读的这段不打断。
 *   - 换声音立刻生效：丢掉缓冲，从当前这句用新声音重新读。第一段只要一句，出声快。
 *   - 预读：边读边把后面一两段准备好；在线声音失败时通知界面切到离线声音接着读。
 */
(function (root) {
  'use strict';

  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const now = () => (root.performance ? performance.now() : Date.now());
  const abortError = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e; };

  function setPitch(a) {
    try { a.preservesPitch = true; a.mozPreservesPitch = true; a.webkitPreservesPitch = true; } catch (e) { /* 老浏览器 */ }
  }

  // 一小段静音 wav，第一次点击时播一下，解锁 iOS 等浏览器的自动播放限制
  function silentUrl() {
    const n = 800, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  function b64bytes(s) {
    const bin = atob(s), a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }

  async function errorText(r) {
    try { const j = await r.json(); return j.error || ('HTTP ' + r.status); } catch (e) { return 'HTTP ' + r.status; }
  }

  // ---------------- 语音网关的客户端 ----------------
  class Gateway {
    constructor(base, token) {
      this.base = String(base || '').replace(/\/+$/, '');
      this.token = token || '';
    }
    headers(json) {
      const h = {};
      if (json) h['Content-Type'] = 'application/json';
      if (this.token) h['X-Langdu-Token'] = this.token;
      return h;
    }
    async get(path, ms) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), ms || 6000);
      try {
        const r = await fetch(this.base + path, { headers: this.headers(false), signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error(await errorText(r));
        return await r.json();
      } finally { clearTimeout(t); }
    }
    health() { return this.get('/api/health', 4000); }
    async voices() { return (await this.get('/api/voices', 25000)).voices || []; }
    // 合成一段：texts 是连续的几句，返回音频的 blob 地址和每句的起始秒数
    async speak(req, signal) {
      const t0 = now();
      const r = await fetch(this.base + '/api/speak', {
        method: 'POST', headers: this.headers(true), body: JSON.stringify(req), signal,
      });
      if (!r.ok) throw new Error(await errorText(r));
      const j = await r.json();
      const url = URL.createObjectURL(new Blob([b64bytes(j.audio)], { type: j.mime || 'audio/mpeg' }));
      return { url, marks: j.marks || [0], duration: j.duration || 0, native: j.speed || req.speed || 1, ms: now() - t0, cached: !!j.cached };
    }
  }

  // ---------------- 网页里的离线声音 ----------------
  // 16 位单声道 WAV
  function wavBlob(parts, n, rate) {
    const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    let o = 44;
    for (const p of parts) {
      for (let i = 0; i < p.length; i++, o += 2) v.setInt16(o, Math.max(-1, Math.min(1, p[i])) * 32767, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  // 去掉一句前后的静音，留一点点；和安卓版 LocalVoice.toPcm 一样
  function trim(s, rate) {
    let a = 0, b = s.length - 1;
    while (a < s.length && Math.abs(s[a]) < 0.01) a++;
    while (b > a && Math.abs(s[b]) < 0.01) b--;
    return s.subarray(Math.max(0, a - Math.round(rate * 0.03)), Math.min(s.length, b + 1 + Math.round(rate * 0.06)));
  }

  // 用法和 Gateway 一样（speak 返回一段音频和每句的起始秒数）。声音在 tts/worker.js 里合成：
  // 一次只交给它一句，挑最急的（离正在读的地方最近的）先做，被丢掉的段不再做。
  class LocalTts {
    constructor(voiceUrl, workerUrl) {
      this.voiceUrl = voiceUrl;            // 声音包目录，里面有 voice.json
      this.workerUrl = workerUrl;
      this.state = 'idle';                 // idle | loading | ready | failed
      this.got = 0; this.total = 0; this.error = ''; this.loadMs = 0;
      this.rate = 16000;
      this.queue = []; this.busy = null; this.seq = 0;
      this.onchange = null;
      this.prep = (t) => (root.LangduText ? root.LangduText.forLocalModel(t) : t);
    }
    _changed() { if (this.onchange) { try { this.onchange(this); } catch (e) { console.error(e); } } }

    // 开始下载、载入（可以重复调用）；好了才 resolve
    start() {
      if (this.ready) return this.ready;
      this.state = 'loading'; this.error = ''; this._changed();
      this.ready = new Promise((resolve, reject) => {
        let w;
        try { w = new Worker(this.workerUrl); } catch (e) { return reject(e); }
        this.worker = w;
        const fail = (msg) => {
          this.state = 'failed'; this.error = msg; this.ready = null;
          try { w.terminate(); } catch (e) { /* 已经没了 */ }
          for (const q of this.queue) q.reject(new Error(msg));
          if (this.busy) this.busy.reject(new Error(msg));
          this.queue = []; this.busy = null;
          this._changed();
          reject(new Error(msg));
        };
        w.onmessage = (e) => {
          const m = e.data || {};
          if (m.type === 'progress') { this.got = m.got; this.total = m.total; this.phase = m.phase || ''; this._changed(); }
          else if (m.type === 'ready') { this.state = 'ready'; this.rate = m.sampleRate; this.loadMs = m.loadMs || 0; this._changed(); resolve(this); this._next(); }
          else if (m.type === 'audio' && this.busy && this.busy.id === m.id) { const b = this.busy; this.busy = null; b.resolve(m); this._next(); }
          else if (m.type === 'error' && m.id && this.busy && this.busy.id === m.id) { const b = this.busy; this.busy = null; b.reject(new Error(m.message)); this._next(); }
          else if (m.type === 'error' && !m.id) fail(m.message || '离线声音载入失败');
        };
        w.onerror = (e) => { e.preventDefault && e.preventDefault(); fail('离线声音载入失败：' + (e.message || '后台线程出错')); };
        w.postMessage({ type: 'init', voice: new URL(this.voiceUrl, root.location.href).href });   // 后台线程里相对地址是按 tts/ 算的
      });
      this.ready.catch(() => {});
      return this.ready;
    }

    _next() {
      if (this.busy || this.state !== 'ready') return;
      this.queue = this.queue.filter((q) => !(q.signal && q.signal.aborted && (q.reject(abortError()), true)));
      if (!this.queue.length) return;
      this.queue.sort((a, b) => a.prio - b.prio || a.id - b.id);
      const q = this.busy = this.queue.shift();
      this.worker.postMessage({ type: 'gen', id: q.id, text: q.text, speed: q.speed });
    }

    _gen(text, speed, prio, signal) {
      return new Promise((resolve, reject) => {
        this.queue.push({ id: ++this.seq, text, speed, prio, signal, resolve, reject });
        this._next();
      });
    }

    async speak(req, signal) {
      const t0 = now();
      await this.start();
      const parts = [], marks = [];
      let n = 0, synth = 0;
      for (let i = 0; i < req.texts.length; i++) {
        if (signal && signal.aborted) throw abortError();
        marks.push(n / this.rate);
        const text = this.prep(req.texts[i]);
        let pcm = new Float32Array(0);
        if (/[A-Za-z0-9\u3400-\u9fff]/.test(text)) {
          const r = await this._gen(text, req.speed || 1, (req.from || 0) + i, signal);
          synth += r.ms || 0;
          pcm = trim(r.samples, this.rate);
        }
        parts.push(pcm, new Float32Array(Math.round(this.rate * 0.18)));
        n += pcm.length + Math.round(this.rate * 0.18);
      }
      if (signal && signal.aborted) throw abortError();
      const url = URL.createObjectURL(wavBlob(parts, n, this.rate));
      return { url, marks, duration: n / this.rate, native: req.speed || 1, ms: now() - t0, synth, cached: false };
    }
  }

  // ---------------- 播放引擎 ----------------
  class Engine {
    constructor(audio) {
      this.audio = audio || new Audio();
      this.audio.preload = 'auto';
      setPitch(this.audio);
      this.segs = [];
      this.voice = null;     // {id, kind:'gw'|'sys', name, online, native_speed, speed_min, speed_max, chunk_chars, sys, lang}
      this.gw = null;
      this.speed = 1;
      this.hq = true;        // 高倍速优化
      this.prefetch = 2;     // 正在读的这段之后，再准备几段
      this.cur = 0;
      this.state = 'idle';   // idle | loading | playing | paused | ended
      this.want = 'pause';   // 用户想要的：play / pause
      this.gen = 0;          // 每次重新开始 +1，旧的异步结果一律作废
      this.clips = [];       // 已请求的音频段，按顺序首尾相接
      this.clip = null;      // 正在播的那段
      this.native = 1;       // 新请求用的合成语速
      this.stopAt = 0;       // 定时关闭（时间戳）
      this.ev = {};
      const a = this.audio;
      a.addEventListener('ended', () => this._ended());
      a.addEventListener('error', () => this._mediaError());
      a.addEventListener('pause', () => { if (!a.ended && this.state === 'playing' && this.clip && a.src === this.clip.url && !this._ownPause) { this.want = 'pause'; this._set('paused'); } });
      a.addEventListener('play', () => { if (this.clip && a.src === this.clip.url && this.state === 'paused') { this.want = 'play'; this._set('playing'); } });
      this._timer = setInterval(() => this._tick(), 120);
    }

    on(name, fn) { this.ev[name] = fn; return this; }
    emit(name, ...args) { const f = this.ev[name]; if (f) { try { f(...args); } catch (e) { console.error(e); } } }
    _set(s) { if (this.state !== s) { this.state = s; this.emit('state', s); } }
    get isSys() { return !!(this.voice && this.voice.kind === 'sys'); }

    // 第一次点按时调用（在点击处理函数里同步执行），解锁自动播放
    unlock() {
      if (this._unlocked) return;
      this._unlocked = true;
      const a = this.audio;
      if (!a.src) { this._ownPause = true; a.src = silentUrl(); a.play().catch(() => {}); }
      try {
        if (root.speechSynthesis && /iP(hone|ad|od)/.test(navigator.userAgent)) {
          const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u);
        }
      } catch (e) { /* 没有系统语音 */ }
    }

    // 换一篇文字（at：从第几句开始）
    load(segs, at) {
      this.stop();
      this.segs = segs || [];
      this.cur = clamp(at || 0, 0, Math.max(0, this.segs.length - 1));
      this.emit('seg', this.cur);
    }

    stop() {
      ++this.gen;
      this.want = 'pause';
      this._sysCancel();
      this._dropAll();
      this._ownPause = true;
      this.audio.pause();
      this._set('idle');
    }

    // 从第 from 句开始读（不给就从当前这句）
    play(from) {
      if (!this.segs.length || !this.voice) return;
      const at = clamp(from == null ? this.cur : from, 0, this.segs.length - 1);
      this.want = 'play';
      if (this.isSys) this._sysStart(at, 0);
      else this._start(at);
    }

    pause() {
      this.want = 'pause';
      if (this.isSys) {
        ++this.gen; this._sysCancel();
        this._sysResumeChar = this._sysChar || 0;
        this._set('paused');
        return;
      }
      this._ownPause = true;
      this.audio.pause();
      if (this.state === 'playing' || this.state === 'loading') this._set('paused');
    }

    resume() {
      if (!this.segs.length || !this.voice) return;
      if (this.state === 'ended') return this.play(0);
      this.want = 'play';
      if (this.isSys) return this._sysStart(this.cur, this.state === 'paused' ? (this._sysResumeChar || 0) : 0);
      const c = this.clip, a = this.audio;
      if (c && c.state === 'ready' && a.src === c.url) {
        this._rate();
        this._ownPause = false;
        a.play().then(() => { if (this.clip === c) this._set('playing'); }).catch((e) => this._playRefused(e, c));
      } else if (c && c.state === 'loading') {
        this._set('loading');
      } else {
        this._start(this.cur);
      }
    }

    toggle() { (this.state === 'playing' || this.state === 'loading') ? this.pause() : this.resume(); }

    // 点哪句读哪句
    jump(k) {
      if (!this.segs.length || !this.voice) return;
      k = clamp(k, 0, this.segs.length - 1);
      this.want = 'play';
      if (this.isSys) return this._sysStart(k, 0);
      const c = this.clips.find((x) => x.from <= k && k <= x.to && x.state === 'ready');
      if (!c) return this._start(k);
      for (const x of this.clips.slice()) if (x.to < c.from) this._release(x);
      if (this.clip === c) {
        try { this.audio.currentTime = c.marks[k - c.from] || 0; } catch (e) { /* 还没载入 */ }
        this.cur = k; this.emit('seg', k);
        if (this.audio.paused) this.resume();
        return;
      }
      this.clip = null;
      this._playAt(this.gen, k);
    }
    next() { this.jump(this.cur + 1); }
    prev() { this.jump(this.cur - 1); }

    // 变速：立刻生效
    setSpeed(x) {
      this.speed = clamp(+x || 1, 0.5, 3);
      if (this.isSys) return this._sysRestart();
      this._rate();
      clearTimeout(this._settleTimer);
      this._settleTimer = setTimeout(() => this._settle(), 1200);
    }

    // 换声音：正在读就从当前这句用新声音重读；没在读就等下次开始
    setVoice(v) {
      const playing = this.want === 'play' && (this.state === 'playing' || this.state === 'loading');
      const wasSys = this.isSys;
      ++this.gen;
      if (wasSys) this._sysCancel();
      this._dropAll();
      this._ownPause = true;
      this.audio.pause();
      this.voice = v;
      this.native = this._nativeFor(this.speed);
      if (playing) this.play(this.cur);
      else if (this.state !== 'idle' && this.state !== 'ended') this._set('paused');
    }

    // 剩下还要读多久（秒），粗估
    remaining() {
      const est = root.LangduText ? root.LangduText.estimate : (t) => t.length / 4.5;
      let s = 0;
      for (let i = this.cur; i < this.segs.length; i++) s += est(this.segs[i].text, 1);
      return s / this.speed;
    }

    // ---------- 网关声音 ----------
    _nativeFor(speed) {
      const v = this.voice;
      if (!v || v.kind !== 'gw' || !v.native_speed || !this.hq) return 1;
      return Math.round(clamp(speed, v.speed_min || 0.5, v.speed_max || 2) * 20) / 20;
    }

    _plan(from, first) {
      const max = (this.voice && this.voice.chunk_chars) || 240;
      let to = from, len = this.segs[from].text.length;
      if (first) {                       // 第一段只要一句（两句都很短就两句），尽快出声；浏览器里的离线声音只要一句
        const lim = this.voice && this.voice.first_chars != null ? this.voice.first_chars : 36;
        while (to + 1 < this.segs.length && len + this.segs[to + 1].text.length <= lim) { to++; len += this.segs[to].text.length; }
        return to;
      }
      while (to + 1 < this.segs.length && to - from < 7 && len + this.segs[to + 1].text.length <= max) { to++; len += this.segs[to].text.length; }
      return to;
    }

    _start(from) {
      const g = ++this.gen;
      this._sysCancel();
      this._dropAll();
      this._ownPause = true;
      this.audio.pause();
      this.cur = from; this.emit('seg', from);
      this.native = this._nativeFor(this.speed);
      this._set('loading');
      this._fill(g);
      this._playAt(g, from);
    }

    // 保证“当前这段 + 后面 prefetch 段”都已经在请求或已经到手；同时最多 2 个请求。
    // 只数还挂在列表里的请求：换声音、跳句时丢掉的请求立刻不算数，不用等它们真正结束。
    _fill(g) {
      if (g !== this.gen || !this.voice || this.isSys || !this.gw) return;
      const base = this.clip ? this.clip.from : this.cur;
      let ahead = this.clips.filter((c) => c.from > base).length;
      let loading = this.clips.filter((c) => c.state === 'loading').length;
      let next = this.clips.length ? this.clips[this.clips.length - 1].to + 1 : this.cur;
      while (next < this.segs.length && loading < 2) {
        const first = this.clips.length === 0;      // 第一段就是当前这句所在的段，不算“预读”
        if (!first && ahead >= this.prefetch) break;
        const to = this._plan(next, first);
        this._request(g, next, to);
        loading++;
        if (!first) ahead++;
        next = to + 1;
      }
    }

    _request(g, from, to) {
      const clip = { from, to, native: this.native, ctl: new AbortController(), state: 'loading', url: null, marks: null, duration: 0 };
      clip.ready = this._fetch(g, clip);
      clip.ready.catch(() => {});
      this.clips.push(clip);
      return clip;
    }

    async _fetch(g, clip) {
      const texts = this.segs.slice(clip.from, clip.to + 1).map((s) => s.text);
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            const r = await this.gw.speak({ voice: this.voice.id, speed: clip.native, texts, from: clip.from }, clip.ctl.signal);
            if (g !== this.gen || clip.state === 'dropped') { URL.revokeObjectURL(r.url); throw abortError(); }
            Object.assign(clip, r, { state: 'ready' });
            this.emit('net', { ms: r.ms, cached: r.cached, chars: texts.join('').length, duration: r.duration, voice: this.voice.id });
            return clip;
          } catch (e) {
            if (e.name === 'AbortError' || g !== this.gen || attempt >= 1) throw e;
            await sleep(700);
          }
        }
      } catch (e) {
        if (clip.state !== 'dropped') clip.state = 'failed';
        clip.err = e;
        throw e;
      } finally {
        if (g === this.gen) this._fill(g);
      }
    }

    async _playAt(g, seg) {
      const c = this.clips.find((x) => x.from <= seg && seg <= x.to);
      if (!c) return this._start(seg);
      this.clip = c;
      this.cur = seg; this.emit('seg', seg);
      if (c.state !== 'ready') {
        this._set('loading');
        try { await c.ready; } catch (e) {
          if (g !== this.gen || e.name === 'AbortError') return;
          return this._failed(e, c);
        }
        if (g !== this.gen || this.clip !== c) return;
      }
      const a = this.audio;
      const t = c.marks[seg - c.from] || 0;
      if (a.src !== c.url) { this._ownPause = true; a.src = c.url; }
      try { a.currentTime = t; } catch (e) { /* 等元数据 */ }
      if (t > 0 && a.readyState < 1) a.addEventListener('loadedmetadata', () => { try { a.currentTime = t; } catch (e) { /* 忽略 */ } }, { once: true });
      this._rate();
      this._fill(g);
      if (this.want !== 'play') { this._set('paused'); return; }
      try {
        this._ownPause = false;
        await a.play();
      } catch (e) {
        if (g !== this.gen) return;
        if (e.name === 'AbortError') return;
        return this._playRefused(e, c);
      }
      if (g === this.gen && this.clip === c) this._set('playing');
    }

    _playRefused(e, c) {
      if (e && e.name === 'NotAllowedError') { this.want = 'pause'; this._set('paused'); this.emit('need-tap'); return; }
      if (e && e.name === 'AbortError') return;
      this._failed(e, c);
    }

    _ended() {
      const c = this.clip, a = this.audio;
      if (!c || a.src !== c.url) return;            // 解锁用的静音片段
      const next = c.to + 1;
      const g = this.gen;
      this._release(c);
      this.clip = null;
      if (next >= this.segs.length) { this.cur = this.segs.length - 1; this.want = 'pause'; this._set('ended'); this.emit('done'); return; }
      if (this.stopAt && Date.now() >= this.stopAt) { this.cur = next; this.emit('seg', next); this._sleep(); return; }
      this._playAt(g, next);
    }

    _mediaError() {
      const c = this.clip, a = this.audio;
      if (!c || a.src !== c.url || c.state !== 'ready') return;
      this._failed(new Error('这段音频放不出来'), c);
    }

    _failed(e, c) {
      this.want = 'pause';
      this._set('paused');
      this.emit('fail', { voice: this.voice, error: (e && e.message) || String(e), at: c ? Math.max(this.cur, c.from) : this.cur });
    }

    _rate() {
      const a = this.audio, c = this.clip;
      const r = clamp(this.speed / ((c && c.native) || 1), 0.25, 4);
      setPitch(a);
      a.defaultPlaybackRate = r;
      a.playbackRate = r;
    }

    // 速度停下来以后：后面还没开始播的段落，和新速度差得多的，按新速度重新合成
    _settle() {
      const want = this._nativeFor(this.speed);
      if (Math.abs(want - this.native) < 0.01) return;
      this.native = want;
      if (this.isSys || !this.voice) return;
      const base = this.clip ? this.clip.from : -1;
      const later = this.clips.filter((c) => c.from > base);
      const first = later.find((c) => Math.abs(Math.log(c.native / want)) > Math.log(1.15));
      if (!first) return;
      for (const c of later) if (c.from >= first.from) this._release(c);
      this._fill(this.gen);
    }

    _release(c) {
      if (c.state === 'loading') { c.state = 'dropped'; try { c.ctl.abort(); } catch (e) { /* 已结束 */ } }
      else c.state = 'dropped';
      if (c.url && this.audio.src !== c.url) URL.revokeObjectURL(c.url);
      else if (c.url) { const u = c.url; setTimeout(() => URL.revokeObjectURL(u), 30000); }
      const i = this.clips.indexOf(c);
      if (i >= 0) this.clips.splice(i, 1);
      if (this.clip === c) this.clip = null;
    }

    _dropAll() {
      for (const c of this.clips.slice()) this._release(c);
      this.clips = [];
      this.clip = null;
    }

    _tick() {
      if (this.stopAt && Date.now() >= this.stopAt && (this.state === 'playing' || this.state === 'loading')) return this._sleep();
      const c = this.clip;
      if (this.isSys || !c || !c.marks || this.state !== 'playing') return;
      const t = this.audio.currentTime + 0.05;
      let k = c.from;
      for (let i = 1; i < c.marks.length; i++) { if (c.marks[i] <= t) k = c.from + i; else break; }
      if (k !== this.cur) { this.cur = k; this.emit('seg', k); }
    }

    _sleep() {
      this.stopAt = 0;
      this.pause();
      this.emit('slept');
    }

    // ---------- 系统声音 ----------
    _sysCancel() {
      clearInterval(this._watch);
      try { if (root.speechSynthesis) speechSynthesis.cancel(); } catch (e) { /* 没有 */ }
    }

    _sysStart(from, char) {
      const g = ++this.gen;
      this._dropAll();
      this._ownPause = true;
      this.audio.pause();
      if (!root.speechSynthesis) { this._failed(new Error('这个浏览器没有系统语音'), null); return; }
      this._sysCancel();
      this.cur = from; this.emit('seg', from);
      this._set('loading');
      setTimeout(() => this._sysSpeak(g, from, char || 0), 80);   // cancel 之后马上 speak 有时会被吞掉
    }

    _sysRestart() {
      if (!(this.state === 'playing' || this.state === 'loading') || this.want !== 'play') return;
      const char = this._sysChar || 0;
      this._sysStart(this.cur, char);
    }

    _sysSpeak(g, i, char) {
      if (g !== this.gen) return;
      if (i >= this.segs.length) { this.want = 'pause'; this._set('ended'); this.emit('done'); return; }
      if (this.stopAt && Date.now() >= this.stopAt) { this.cur = i; this._sleep(); return; }
      const seg = this.segs[i];
      const text = seg.text.slice(char);
      if (!text.trim()) return this._sysSpeak(g, i + 1, 0);
      const v = this.voice;
      const u = new SpeechSynthesisUtterance(text);
      if (v.sys) u.voice = v.sys;
      u.lang = (v.sys && v.sys.lang) || v.lang || 'zh-CN';
      u.rate = clamp(this.speed, 0.5, 3);
      this._sysChar = char;
      let done = false;
      const finish = () => {
        if (done || g !== this.gen) return;
        done = true;
        clearInterval(this._watch);
        this.cur = i + 1 < this.segs.length ? i + 1 : i;
        if (i + 1 < this.segs.length) this.emit('seg', i + 1);
        this._sysSpeak(g, i + 1, 0);
      };
      u.onstart = () => { if (g === this.gen) this._set('playing'); };
      u.onboundary = (e) => { if (g === this.gen && typeof e.charIndex === 'number') this._sysChar = char + e.charIndex; };
      u.onend = finish;
      u.onerror = (e) => {
        if (g !== this.gen || done) return;
        if (e.error === 'interrupted' || e.error === 'canceled') return;
        this.emit('error', '系统语音出错：' + (e.error || '未知'));
        finish();
      };
      this._utt = u;                  // 留住引用，防止被回收后不回调
      this.cur = i; this.emit('seg', i);
      speechSynthesis.speak(u);
      // 看门狗：有的引擎读完不回 onend
      const started = Date.now();
      clearInterval(this._watch);
      this._watch = setInterval(() => {
        if (g !== this.gen) return clearInterval(this._watch);
        if (Date.now() - started > 1500 && !speechSynthesis.speaking && !speechSynthesis.pending) finish();
      }, 1000);
    }
  }

  // 列出系统声音（有的浏览器要等 voiceschanged 才有）
  function systemVoices(timeout) {
    return new Promise((resolve) => {
      if (!root.speechSynthesis) return resolve([]);
      let list = speechSynthesis.getVoices();
      if (list.length) return resolve(list);
      const t = setTimeout(() => resolve(speechSynthesis.getVoices()), timeout || 1500);
      speechSynthesis.addEventListener('voiceschanged', () => { clearTimeout(t); resolve(speechSynthesis.getVoices()); }, { once: true });
    });
  }

  root.Langdu = Object.assign(root.Langdu || {}, { Engine, Gateway, LocalTts, systemVoices, setPitch, wavBlob });
})(typeof self !== 'undefined' ? self : this);
