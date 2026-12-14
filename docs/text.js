/* 朗读 · 文本处理
 * 把 AI 回复（多半是 Markdown）整理成“适合听”的段落和句子：
 *   - 去掉 #、**、`、表格竖线、列表符号、链接网址、表情符号这些读出来没意义的东西；
 *   - 代码块、公式块默认跳过（界面上留一行占位，点一下可以改成朗读）；
 *   - 按句号、问号、分号等切句，太短的并到下一句，太长的在逗号处再切开。
 * 浏览器里是 window.LangduText，Node 里 require() 得到同一个对象（测试用）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LangduText = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    skipCode: true,   // 代码块、公式块不读
    readLinks: false, // 网址读成“链接”（false）还是读出域名（true）
    maxLen: 90,       // 一句超过这么多字，在逗号处再切
    minLen: 4,        // 一句不到这么多字（不算标点，如“好的。”），并到下一句
  };

  const END = '。！？!?；;…';
  const CLOSE = '”’」』）)】]》"\'';
  const PAUSE_OK = END + '.，,、：:—）)」』”"\'》】';
  const ABBR = /(?:^|[\s(（])(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|prof|no|fig|approx|cf|inc|ltd|jr|sr|st|vol)\.$/i;

  // ---------- 行内：把 Markdown 记号去掉，留下要读的字 ----------
  function inline(s, o) {
    let t = s;
    t = t.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, '$1');               // 转义字符
    t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');                       // 图片 → 说明文字
    t = t.replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, '$1');         // [文字](网址) → 文字
    t = t.replace(/\[\^[^\]]*\]/g, '');                                   // 脚注 [^1]
    t = t.replace(/<(https?:\/\/[^>\s]+)>/g, '$1');                       // <网址>
    t = t.replace(/https?:\/\/[^\s<>()（）"'，。；]+/g, (u) => {
      if (!o.readLinks) return '链接';
      const m = u.match(/^https?:\/\/(?:www\.)?([^/:?#]+)/);
      return m ? m[1] : '链接';
    });
    t = t.replace(/`([^`]+)`/g, (m, code) => code.replace(/([A-Za-z0-9])_(?=[A-Za-z0-9])/g, '$1 ')); // 行内代码
    t = t.replace(/<br\s*\/?>/gi, '，').replace(/<\/?[A-Za-z][^>]*>/g, '');  // HTML 标签
    t = t.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    t = t.replace(/\*\*\*(.+?)\*\*\*/g, '$1').replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1');
    t = t.replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2');       // *斜体*
    t = t.replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?![\w])/g, '$1$2');         // _斜体_（不碰 snake_case）
    t = t.replace(/~~(.+?)~~/g, '$1');
    t = t.replace(/\$\$?([^$\n]+?)\$\$?/g, '$1');                          // 行内公式只去掉 $
    t = t.replace(/\s*(?:→|->|=>|⟶|⇒)\s*/g, ' 到 ');                      // 箭头
    t = t.replace(/\s*(?:←|<-|⟵|⇐)\s*/g, '，');
    t = t.replace(/(\d)\s*[~～]\s*(\d)/g, '$1到$2');                      // 3~5 → 3到5
    t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}]/gu, ''); // 表情
    t = t.replace(/\s+/g, ' ').trim();
    return t;
  }

  // 句末没有停顿记号的行（标题、列表项、表格行）补一个句号，读的时候才会停一下
  function close(t) {
    if (!t) return t;
    return PAUSE_OK.includes(t[t.length - 1]) ? t : t + '。';
  }

  // ---------- 分块：一行一块（AI 回复很少硬换行），代码块整块 ----------
  function toBlocks(src, o) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').replace(/ /g, ' ').split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const line = raw.trim();
      if (!line) continue;

      const fence = line.match(/^(```+|~~~+)\s*([\w+#.-]*)/);
      if (fence) {                                       // 代码块
        const mark = fence[1][0];
        const body = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith(mark.repeat(3)); i++) body.push(lines[i]);
        out.push({ kind: 'code', lang: fence[2] || '', text: body.join('\n'), lines: body.length });
        continue;
      }
      if (line.startsWith('$$')) {                       // 公式块
        const body = [line.replace(/^\$\$/, '')];
        if (!(line.length > 2 && line.endsWith('$$'))) {
          for (i++; i < lines.length && !lines[i].includes('$$'); i++) body.push(lines[i]);
          if (i < lines.length) body.push(lines[i].replace(/\$\$.*/, ''));
        }
        out.push({ kind: 'math', text: body.join('\n').replace(/\$\$/g, '').trim(), lines: body.length });
        continue;
      }
      if (/^([-*_])(\s*\1){2,}$/.test(line)) continue;   // 分隔线
      if (/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(line)) continue; // 表格的 |---|---|

      let m;
      if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*$/))) {
        out.push({ kind: 'h', level: m[1].length, text: close(inline(m[2], o)) });
        continue;
      }
      if (line.includes('|') && (line.startsWith('|') || (line.match(/\|/g) || []).length >= 2)) {
        const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => inline(c, o)).filter(Boolean);
        if (cells.length) out.push({ kind: 'tr', text: close(cells.join('，')) });
        continue;
      }
      let kind = 'p';
      let t = line;
      if ((m = t.match(/^>+\s?(.*)$/))) { kind = 'quote'; t = m[1]; }
      if ((m = t.match(/^(?:[-*+•·▪●◦○■□]|\[[ xX]\])\s+(.*)$/))) { kind = 'li'; t = m[1]; }
      else if ((m = t.match(/^(\d{1,3})[.)、]\s*(.+)$/)) && !/^\d/.test(m[2])) { kind = 'ol'; t = m[1] + '、' + m[2]; }
      else if ((m = t.match(/^([a-zA-Z])[.)]\s+(.+)$/))) { kind = 'li'; t = m[2]; }
      t = t.replace(/^\[[ xX]\]\s+/, '');               // 任务列表 [ ] [x]
      t = inline(t, o);
      if (!t) continue;
      out.push({ kind, text: kind === 'p' ? t : close(t) });
    }
    return out;
  }

  // ---------- 切句 ----------
  function sentences(text) {
    const out = [];
    let buf = '';
    const n = text.length;
    for (let i = 0; i < n; i++) {
      const ch = text[i];
      buf += ch;
      let cut = false;
      if ('。！？；…'.includes(ch)) cut = true;
      else if ('!?;'.includes(ch)) {
        const nx = text[i + 1];
        cut = nx === undefined || /[\s　-鿿＀-￯"'”’」』）)]/.test(nx);
      } else if (ch === '.') {
        const nx = text[i + 1];
        cut = (nx === undefined || /\s/.test(nx)) && !ABBR.test(buf) && !/(^|\s)[A-Z]\.$/.test(buf);
      }
      if (cut) {
        while (i + 1 < n && (END.includes(text[i + 1]) || CLOSE.includes(text[i + 1]))) buf += text[++i];
        out.push(buf.trim());
        buf = '';
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out.filter(Boolean);
  }

  const spoken = (s) => s.replace(/[\s\p{P}\p{S}]/gu, '').length; // 不算标点和空格的字数

  // 太长的句子在逗号、顿号、冒号处切开；实在没有标点就在空格处或硬切
  function splitLong(s, max) {
    if (s.length <= max) return [s];
    const out = [];
    let rest = s;
    while (rest.length > max) {
      const lo = Math.floor(max * 0.4);
      let cut = -1;
      for (let i = Math.min(rest.length - 2, max); i >= lo; i--) {
        if ('，,、：:—'.includes(rest[i])) { cut = i + 1; break; }
      }
      if (cut < 0) {
        for (let i = Math.min(rest.length - 2, Math.floor(max * 1.3)); i >= lo; i--) {
          if (rest[i] === ' ') { cut = i + 1; break; }
        }
      }
      if (cut < 0) cut = max;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out.filter(Boolean);
  }

  // 太短的句子（“好的。”“注意：”）并到下一句；段落最后一句太短就并到上一句
  function mergeShort(list, min) {
    const out = [];
    let carry = '';
    for (const s of list) {
      const cur = carry ? carry + s : s;
      if (spoken(cur) < min) { carry = cur; continue; }
      out.push(cur);
      carry = '';
    }
    if (carry) {
      if (out.length) out[out.length - 1] += carry;
      else out.push(carry);
    }
    return out;
  }

  /**
   * 整理一段文字。
   * 返回 { blocks: [{kind, text, segs: [句子编号...], lang, lines}], segs: [{text, block}] }
   * kind: h 标题 / p 段落 / li 列表 / ol 编号列表 / quote 引用 / tr 表格行 / code 代码块 / math 公式块
   */
  function prepare(src, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const blocks = toBlocks(src, o);
    const segs = [];
    blocks.forEach((b, bi) => {
      b.segs = [];
      let parts;
      if (b.kind === 'code' || b.kind === 'math') {
        if (o.skipCode) return;                                    // 不读：只留占位
        parts = b.text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => close(l));
        parts = mergeShort(parts, o.minLen);
      } else {
        parts = [];
        for (const s of mergeShort(sentences(b.text), o.minLen)) parts.push(...splitLong(s, o.maxLen));
      }
      for (const t of parts) {
        if (!spoken(t)) continue;
        b.segs.push(segs.length);
        segs.push({ text: t, block: bi });
      }
    });
    return { blocks, segs };
  }

  // 粗估一句话要读多久（秒），给预读和“还剩多久”用：中文约每秒 4.5 字，英文约每秒 14 个字母
  function estimate(text, speed) {
    const cjk = (text.match(/[㐀-鿿]/g) || []).length;
    const other = spoken(text) - cjk;
    return (cjk / 4.5 + other / 14 + 0.3) / (speed || 1);
  }

  // 给离线模型（Matcha 中英）前处理，和安卓版 Text.forLocalModel 一样：
  // 全大写的缩写拆成一个个字母（“AI”不在词典里会被跳过，“a i”就读得出来），其余英文词转小写（词典里是小写），
  // 去掉表情，@ 和 & 读成 at、and。
  function forLocalModel(s) {
    s = String(s || '').replace(/(^|[^A-Za-z])([A-Z]{2,6})s?(?![A-Za-z])/g, (m, pre, g) => pre + ' ' + g.toLowerCase().split('').join(' ') + ' ');
    s = s.replace(/[A-Za-z][A-Za-z']*/g, (w) => w.toLowerCase());
    try { s = s.replace(/\p{Extended_Pictographic}|\u200d|\ufe0f/gu, ''); } catch (e) { /* 很老的浏览器没有 \p{} */ }
    return s.replace(/@/g, ' at ').replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
  }

  return { prepare, sentences, splitLong, mergeShort, inline, toBlocks, estimate, forLocalModel, DEFAULTS };
});
