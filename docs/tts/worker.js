/* 朗读 · 网页里的离线声音（后台线程）
 *
 * sherpa-onnx 的 WebAssembly 版（和安卓 App 同一个版本、同一个声音：Matcha 中英混读 + vocos），在这个线程里合成，页面不卡。
 * 第一次用时下载声音文件（约 55 MB），存进浏览器的缓存（Cache Storage）；以后先用缓存，断网也能读。
 * 每个文件对大小和 sha256，坏了、下了一半的都重下。
 *
 * 和页面的约定：
 *   页面 → {type:'init', voice:<声音包目录的网址>}          这里 → {type:'progress', got, total, phase} … {type:'ready', sampleRate, loadMs}
 *   页面 → {type:'gen', id, text, speed}                    这里 → {type:'audio', id, samples(Float32Array), sampleRate, ms}
 *   出错 → {type:'error', id?, message}（没有 id 的是载入失败）
 * 同目录要有 sherpa-onnx-wasm-main-tts.js/.wasm/.data 和 sherpa-onnx-tts.js（scripts/build_pages.py 放进来）。
 */
'use strict';

const CACHE = 'langdu-voice-v1';
let tts = null;
let wasmReady;
const wasm = new Promise((resolve) => { wasmReady = resolve; });

self.Module = {
  locateFile: (path, dir) => dir + path,
  onRuntimeInitialized: () => wasmReady(),
  print: () => {},
  printErr: (t) => { if (/error|fail|cannot|invalid/i.test(t)) console.warn('[sherpa-onnx]', t); },
};
importScripts('sherpa-onnx-wasm-main-tts.js', 'sherpa-onnx-tts.js');

const post = (m, transfer) => self.postMessage(m, transfer || []);

async function sha256(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function openCache() {
  try { return self.caches ? await caches.open(CACHE) : null; } catch (e) { return null; }   // 隐身模式等：不能存就每次下
}

// voice.json：先上网取（声音更新了能知道），取不到用缓存里的
async function voiceInfo(base, cache) {
  const url = new URL('voice.json', base).href;
  try {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    if (cache) await cache.put(url, new Response(text, { headers: { 'Content-Type': 'application/json' } }));
    return JSON.parse(text);
  } catch (e) {
    const hit = cache && await cache.match(url);
    if (hit) return JSON.parse(await hit.text());
    throw new Error('拿不到声音的说明（voice.json）：' + e.message);
  }
}

async function download(url, size, step) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  if (!r.body || !r.body.getReader) {
    const b = new Uint8Array(await r.arrayBuffer());
    step(b.length);
    return b;
  }
  const reader = r.body.getReader();
  let out = new Uint8Array(size || 1 << 20), n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > out.length) {       // 比说好的大（或者不知道多大）：放大
      const bigger = new Uint8Array(Math.max(out.length * 2, n + value.length));
      bigger.set(out.subarray(0, n));
      out = bigger;
    }
    out.set(value, n);
    n += value.length;
    step(value.length);
  }
  return n === out.length ? out : out.slice(0, n);
}

// 一个声音文件：缓存里有、而且对得上就用缓存；不然下载（最多试 3 次）再存起来
async function file(base, f, cache, step) {
  const url = new URL(f.name, base).href;
  const hit = cache && await cache.match(url);
  if (hit) {
    const b = new Uint8Array(await hit.arrayBuffer());
    if (b.length === f.size && (!f.sha256 || await sha256(b) === f.sha256)) { step(b.length, true); return b; }
    await cache.delete(url);
  }
  for (let attempt = 1; ; attempt++) {
    let got = 0;
    try {
      const b = await download(url, f.size, (n) => { got += n; step(n); });
      if (f.size && b.length !== f.size) throw new Error(`${f.name} 只下到 ${b.length} / ${f.size} 字节`);
      if (f.sha256 && await sha256(b) !== f.sha256) throw new Error(`${f.name} 校验不对`);
      if (cache) { try { await cache.put(url, new Response(b, { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (e) { /* 存不下（空间不够）：这次照样能用 */ } }
      return b;
    } catch (e) {
      step(-got);
      if (attempt >= 3) throw new Error(`下载 ${f.name} 失败：${e.message}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function init(base) {
  const cache = await openCache();
  const info = await voiceInfo(base, cache);
  const files = info.files || [];
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  let got = 0, last = 0, fromCache = 0;
  const step = (n, cached) => {
    got += n;
    if (cached) fromCache += n;
    const t = Date.now();
    if (t - last > 150 || got >= total) { last = t; post({ type: 'progress', got, total, phase: fromCache >= total ? 'cache' : 'download' }); }
  };
  const bufs = await Promise.all(files.map((f) => file(base, f, cache, step)));
  post({ type: 'progress', got: total, total, phase: 'load' });
  await wasm;
  const t0 = performance.now();
  const FS = self.Module.FS;
  const dir = '/voice';
  try { FS.mkdirTree(dir); } catch (e) { /* 已经有了 */ }
  files.forEach((f, i) => FS.writeFile(`${dir}/${f.name}`, bufs[i]));
  bufs.length = 0;
  const p = (name) => (name ? `${dir}/${name}` : '');
  tts = createOfflineTts(self.Module, {
    offlineTtsModelConfig: {
      offlineTtsMatchaModelConfig: {
        acousticModel: p(info.acoustic), vocoder: p(info.vocoder), lexicon: p(info.lexicon), tokens: p(info.tokens),
        dataDir: '', noiseScale: 1.0, lengthScale: 1.0,      // 和安卓版（Java 接口的默认）一样
      },
      numThreads: 1, debug: 0, provider: 'cpu',
    },
    ruleFsts: (info.fsts || []).map(p).join(','),
    ruleFars: '',
    maxNumSentences: 1,
    silenceScale: 0.2,
  });
  for (const f of files) { try { FS.unlink(`${dir}/${f.name}`); } catch (e) { /* 模型已经载进内存，文件可以不要了 */ } }
  post({ type: 'ready', sampleRate: tts.sampleRate, loadMs: Math.round(performance.now() - t0), label: info.label || '' });
}

self.onmessage = async (e) => {
  const m = e.data || {};
  if (m.type === 'init') {
    try {
      await init(new URL(m.voice, self.location.href).href);
    } catch (err) {
      post({ type: 'error', message: String((err && err.message) || err) });
    }
  } else if (m.type === 'gen') {
    if (!tts) { post({ type: 'error', id: m.id, message: '离线声音还没准备好' }); return; }
    try {
      const t0 = performance.now();
      const a = tts.generate({ text: m.text, sid: 0, speed: m.speed || 1 });
      const samples = a.samples instanceof Float32Array ? a.samples : Float32Array.from(a.samples);
      post({ type: 'audio', id: m.id, samples, sampleRate: a.sampleRate || tts.sampleRate, ms: Math.round(performance.now() - t0) }, [samples.buffer]);
    } catch (err) {
      post({ type: 'error', id: m.id, message: '合成失败：' + String((err && err.message) || err) });
    }
  }
};
