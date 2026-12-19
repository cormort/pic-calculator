/* Word → 表格與文字；舊版 .doc 只取文字（見 docText）。docx 就是 zip + XML：用瀏覽器內建的 DecompressionStream 解壓，不需要函式庫。
 * 純函式模組（不碰 DOM），可供瀏覽器與 Node 單元測試共用。
 */
(function (root) {
  "use strict";

  // 從 zip 取出 word/document.xml（部分 Office 版本會命名成 document2.xml）
  async function docxXml(buffer) {
    const v = new DataView(buffer), bytes = new Uint8Array(buffer);
    let e = buffer.byteLength - 22;
    while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('檔案不是有效的 .docx（可能已損壞）');
    let p = v.getUint32(e + 16, true);
    for (let n = v.getUint16(e + 10, true); n > 0; n--) {
      const nameLen = v.getUint16(p + 28, true);
      const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
      if (/^word\/document\d*\.xml$/.test(name)) {
        const local = v.getUint32(p + 42, true);
        const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
        const data = bytes.subarray(start, start + v.getUint32(p + 20, true));
        if (v.getUint16(p + 10, true) === 0) return new TextDecoder().decode(data);
        if (typeof DecompressionStream === 'undefined') throw new Error('瀏覽器版本太舊，無法解開 .docx，請更新瀏覽器');
        return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
      }
      p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
    throw new Error('檔案裡找不到 Word 內文，可能不是 .docx');
  }

  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const unescapeXml = s => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (m, hex, dec, name) =>
    (hex || dec ? String.fromCodePoint(hex ? parseInt(hex, 16) : +dec) : ENT[name] ?? m));

  // 段落屬性（定位點也叫 w:tab）、移走的舊文字、文字方塊的相容性副本：整段略過
  const SKIP = new Set(['w:pPr', 'w:moveFrom', 'mc:Fallback']);

  /* 回傳 { tables: [二維陣列…], outside: 表格外的段落, text: 全文（表格列以 Tab 分隔）}
   * 合併格：內容留在左上格，其餘補空白，欄位才不會錯開。巢狀表格各自成為一張表。
   * 追蹤修訂以「全部接受」的結果為準（刪除的字存在 w:delText，本來就不會讀到）。
   * ponytail: 自動編號（「一、」「1.」）不是內文、不會出現；要的話得解析 numbering.xml */
  function parseDocxXml(xml) {
    const tables = [], outside = [], lines = [];
    const tbls = [], paras = [];      // 巢狀用的堆疊
    let skip = null, depth = 0, inText = false;
    const top = a => a[a.length - 1];
    const num = (attrs, d) => +((/\bw:val="(\d+)"/.exec(attrs) || [])[1] ?? d);
    const re = /<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>|([^<]+)/g;
    for (const [, close, tag, attrs, empty, chars] of xml.matchAll(re)) {
      if (skip) {
        if (tag === skip && !empty) depth += close ? -1 : 1;
        if (!depth) skip = null;
        continue;
      }
      if (chars !== undefined) {
        if (inText && paras.length) paras[paras.length - 1] += unescapeXml(chars);
        continue;
      }
      if (SKIP.has(tag)) { if (!close && !empty) { skip = tag; depth = 1; } continue; }
      const t = top(tbls);
      if (tag === 'w:t' || tag === 'm:t') inText = !close && !empty;
      else if (tag === 'w:p') {
        if (!close && !empty) paras.push('');
        else if (close) {
          const s = paras.pop().trim();
          if (!s) continue;
          if (t?.cell) t.cell.parts.push(s);
          else { outside.push(s); lines.push(s); }
        }
      } else if (close) {
        if (tag === 'w:tc' && t?.cell) {
          // 格內換行、多段落用空白隔開：直接相連會把兩個數字黏成一個
          t.row.push(t.cell.cont ? '' : t.cell.parts.join(' ').replace(/\s+/g, ' '), ...Array(t.cell.span - 1).fill(''));
          t.cell = null;
        } else if (tag === 'w:tr' && t?.row) {
          if (!t.deleted && t.row.some(Boolean)) t.grid.push(t.row);
          t.row = null;
        } else if (tag === 'w:tbl' && t) {
          tbls.pop();
          const cols = Math.max(0, ...t.grid.map(r => r.length));
          t.grid.forEach(r => { while (r.length < cols) r.push(''); });
          lines.push(...t.grid.map(r => r.join('\t')));
        }
      } else if (tag === 'w:tbl') {
        const grid = [];
        tables.push(grid);
        tbls.push({ grid, row: null, cell: null });
      } else if (tag === 'w:tr' && t) { t.row = []; t.deleted = false; }
      else if (tag === 'w:tc' && t?.row) t.cell = { parts: [], span: 1, cont: false };
      else if (tag === 'w:gridBefore' && t?.row) t.row.push(...Array(num(attrs, 0)).fill(''));
      else if (tag === 'w:del' && t?.row && !t.cell) t.deleted = true;
      else if (tag === 'w:gridSpan' && t?.cell) t.cell.span = Math.max(1, num(attrs, 1));
      else if (tag === 'w:vMerge' && t?.cell) t.cell.cont = !/"restart"/.test(attrs);
      else if (paras.length) {
        if (tag === 'w:tab') paras[paras.length - 1] += '\t';
        else if (tag === 'w:br' || tag === 'w:cr') paras[paras.length - 1] += '\n';
        else if (tag === 'w:noBreakHyphen') paras[paras.length - 1] += '-';
      }
    }
    // 只有一格的表格是拿來當文字框用的，不是資料表
    const isBox = g => g.length === 1 && g[0].length === 1;
    tables.filter(isBox).forEach(g => outside.push(g[0][0]));
    return { tables: tables.filter(g => g.length && !isBox(g)), outside, text: lines.join('\n') };
  }

  // 舊版 .doc 的外殼（OLE 複合檔）：一個小型檔案系統，依 FAT 鏈把指定的串流接起來
  function oleStreams(buffer) {
    const v = new DataView(buffer), bytes = new Uint8Array(buffer), END = 0xFFFFFFFA;
    const size = 1 << v.getUint16(30, true), miniSize = 1 << v.getUint16(32, true);
    const at = n => (n + 1) * size, per = size / 4;
    const fatSectors = [];
    for (let i = 0; i < 109; i++) fatSectors.push(v.getUint32(76 + i * 4, true));
    for (let d = v.getUint32(68, true), k = v.getUint32(72, true); k > 0 && d < END; k--) {
      for (let i = 0; i < per - 1; i++) fatSectors.push(v.getUint32(at(d) + i * 4, true));
      d = v.getUint32(at(d) + (per - 1) * 4, true);
    }
    const fat = [];
    for (const n of fatSectors) if (n < END) for (let i = 0; i < per; i++) fat.push(v.getUint32(at(n) + i * 4, true));
    const chain = (first, table, unit, src, offset) => {
      const parts = [];
      for (let n = first; n < END; n = table[n]) {
        if (parts.length > table.length) throw new Error('檔案已損壞');   // 鏈結繞圈
        parts.push(src.subarray(offset(n), offset(n) + unit));
      }
      const out = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
      parts.reduce((o, x) => { out.set(x, o); return o + x.length; }, 0);
      return out;
    };
    const big = first => chain(first, fat, size, bytes, at);
    const view = u8 => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const dir = big(v.getUint32(48, true)), dv = view(dir);
    const miniFatV = view(big(v.getUint32(60, true)));
    const miniFat = Array.from({ length: miniFatV.byteLength / 4 }, (_, i) => miniFatV.getUint32(i * 4, true));
    const mini = big(dv.getUint32(116, true));
    const streams = {};
    for (let o = 0; o + 128 <= dir.length; o += 128) {
      if (dir[o + 66] !== 2) continue;
      const name = new TextDecoder('utf-16le').decode(dir.subarray(o, o + dv.getUint16(o + 64, true) - 2));
      const first = dv.getUint32(o + 116, true), len = dv.getUint32(o + 120, true);
      streams[name] = () => view((len < v.getUint32(56, true)
        ? chain(first, miniFat, miniSize, mini, n => n * miniSize) : big(first)).subarray(0, len));
    }
    return streams;
  }

  /* 舊版 .doc 的內文：依 piece table 把各段文字接起來（Word 97 之後的格式）。
   * ponytail: 只取文字。表格欄界要解析段落屬性、合併格要解析 TAP，沒做就不猜欄位（hasTables 讓畫面提醒另存 .docx）；
   * 追蹤修訂中「已刪除但未接受」的字也在內文裡，分不出來 */
  function docText(buffer) {
    const s = oleStreams(buffer);
    if (!s.WordDocument) throw new Error('檔案有密碼保護或不是 Word 檔，請用 Word 另存成沒有密碼的 .docx');
    const w = s.WordDocument(), flags = w.getUint16(10, true);
    if (w.getUint16(2, true) < 193) throw new Error('這是 Word 95 以前的格式，請用 Word 另存成 .docx');
    if (flags & 0x100) throw new Error('檔案有密碼保護，請用 Word 另存成沒有密碼的 .docx');
    const t = s[flags & 0x200 ? '1Table' : '0Table']();
    let p = w.getUint32(0x1A2, true);
    while (t.getUint8(p) === 1) p += 3 + t.getUint16(p + 1, true);
    if (t.getUint8(p) !== 2) throw new Error('檔案已損壞');
    const n = (t.getUint32(p + 1, true) - 4) / 12, cps = p + 5, pcds = cps + (n + 1) * 4;
    const total = w.getUint32(0x4C, true);      // 只要本文，不含註腳、頁首頁尾
    let raw = '';
    for (let i = 0; i < n; i++) {
      const from = t.getUint32(cps + i * 4, true), to = Math.min(total, t.getUint32(cps + i * 4 + 4, true));
      if (to <= from) break;
      const fc = t.getUint32(pcds + i * 8 + 2, true), narrow = fc & 0x40000000;
      const start = narrow ? (fc & 0x3FFFFFFF) / 2 : fc;
      const len = (to - from) * (narrow ? 1 : 2);
      raw += new TextDecoder(narrow ? 'windows-1252' : 'utf-16le', { ignoreBOM: true })
        .decode(new Uint8Array(w.buffer, w.byteOffset + start, len));
    }
    const hasTables = raw.includes('\x07');
    let prev;                                    // 功能變數（頁碼、超連結…）只留結果、不要代碼；可能巢狀
    do { prev = raw; raw = raw.replace(/\x13[^\x13\x14\x15]*(?:\x14([^\x13\x15]*))?\x15/g, '$1'); } while (raw !== prev);
    const text = raw.replace(/\x07\x07/g, '\n').replace(/\x07/g, '\t').replace(/[\r\x0b\x0c]/g, '\n')
      .replace(/\x1e/g, '-').replace(/[\x00-\x08\x0e-\x1f]/g, '')
      .split('\n').map(l => l.trim()).filter(Boolean);
    return { tables: [], outside: text, text: text.join('\n'), hasTables };
  }

  const readDocx = async buffer => {
    const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
    if (head[0] !== 0xD0 || head[1] !== 0xCF) return parseDocxXml(await docxXml(buffer));
    try { return docText(buffer); }
    catch (err) { throw err instanceof RangeError || err instanceof TypeError ? new Error('檔案已損壞，或不是 Word 檔') : err; }
  };

  const api = { readDocx, parseDocxXml };
  Object.assign(root, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
