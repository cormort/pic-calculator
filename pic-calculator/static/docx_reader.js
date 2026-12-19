/* Word（.docx）→ 表格與文字。docx 就是 zip + XML：用瀏覽器內建的 DecompressionStream 解壓，不需要函式庫。
 * 純函式模組（不碰 DOM），可供瀏覽器與 Node 單元測試共用。
 */
(function (root) {
  "use strict";

  // 從 zip 取出 word/document.xml（部分 Office 版本會命名成 document2.xml）
  async function docxXml(buffer) {
    const v = new DataView(buffer), bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xD0 && bytes[1] === 0xCF) throw new Error('這是舊版 .doc 或有密碼保護的檔案，請用 Word 另存成沒有密碼的 .docx');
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

  const readDocx = async buffer => parseDocxXml(await docxXml(buffer));

  const api = { readDocx, parseDocxXml };
  Object.assign(root, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
