/* Word 匯入（docx_reader.js）單元測試。執行：node tests/test_docx.js */
const assert = require("assert");
const zlib = require("zlib");
const { readDocx, parseDocxXml } = require("../pic-calculator/static/docx_reader.js");

const p = s => `<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">${s}</w:t></w:r></w:p>`;
const tc = (s, pr = "") => `<w:tc><w:tcPr>${pr}</w:tcPr>${p(s)}</w:tc>`;
const tr = (...c) => `<w:tr>${c.join("")}</w:tr>`;
const tbl = (...r) => `<w:tbl>${r.join("")}</w:tbl>`;

// 合併格補空白、欄數補齊、XML 跳脫字元
let d = parseDocxXml(p("標題") + tbl(
  tr(tc("科目"), tc("金額", '<w:gridSpan w:val="2"/>')),
  tr(tc("A&amp;B", '<w:vMerge w:val="restart"/>'), tc("1,000"), tc("2")),
  tr(tc("", "<w:vMerge/>"), tc("3,000"))));
assert.deepStrictEqual(d.tables, [[["科目", "金額", ""], ["A&B", "1,000", "2"], ["", "3,000", ""]]]);
assert.deepStrictEqual(d.outside, ["標題"]);
assert.strictEqual(d.text, "標題\n科目\t金額\t\nA&B\t1,000\t2\n\t3,000\t");

// 同格多段落不能把兩個數字黏在一起；空段落 <w:p/> 不影響
d = parseDocxXml(tbl(tr(`<w:tc>${p("1,000")}<w:p/>${p("2,000")}</w:tc>`, tc("x"))));
assert.deepStrictEqual(d.tables, [[["1,000 2,000", "x"]]]);

// 巢狀表格各自成表，外層後續的格子不受影響
d = parseDocxXml(tbl(tr(`<w:tc>${p("外")}${tbl(tr(tc("內1"), tc("內2")))}${p("層")}</w:tc>`, tc("右"))));
assert.deepStrictEqual(d.tables, [[["外 層", "右"]], [["內1", "內2"]]]);

// 追蹤修訂：刪除的列、刪除的字、移走的字不算；插入的算
d = parseDocxXml(tbl(
  tr(tc("留"), `<w:tc><w:p><w:del><w:r><w:delText>舊</w:delText></w:r></w:del><w:moveFrom><w:r><w:t>移</w:t></w:r></w:moveFrom><w:ins><w:r><w:t>新</w:t></w:r></w:ins></w:p></w:tc>`),
  `<w:tr><w:trPr><w:del w:id="1"/></w:trPr>${tc("刪")}${tc("列")}</w:tr>`));
assert.deepStrictEqual(d.tables, [[["留", "新"]]]);

// 文字方塊只取一份；單格表格視為文字框；段落內 Tab／換行保留
d = parseDocxXml(`<w:p><mc:AlternateContent><mc:Choice>${p("框")}</mc:Choice><mc:Fallback>${p("框")}</mc:Fallback></mc:AlternateContent></w:p>`
  + tbl(tr(tc("說明"))) + `<w:p><w:r><w:t>租金</w:t><w:tab/><w:t>100</w:t><w:br/><w:t>水電</w:t></w:r></w:p>`);
assert.deepStrictEqual(d.tables, []);
assert.strictEqual(d.text, "框\n說明\n租金\t100\n水電");

// 解壓：組一個最小 zip（deflate 與未壓縮）
function zip(name, xml, method) {
  const n = Buffer.from(name), raw = Buffer.from(xml), data = method ? zlib.deflateRawSync(raw) : raw;
  const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50); l.writeUInt16LE(n.length, 26);
  const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(method, 10);
  c.writeUInt32LE(data.length, 20); c.writeUInt16LE(n.length, 28);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50); e.writeUInt16LE(1, 10);
  e.writeUInt32LE(30 + n.length + data.length, 16);
  return new Uint8Array(Buffer.concat([l, n, data, c, n, e])).buffer;
}
(async () => {
  const xml = tbl(tr(tc("租金"), tc("100")));
  for (const [name, m] of [["word/document.xml", 8], ["word/document2.xml", 0]]) {
    assert.deepStrictEqual((await readDocx(zip(name, xml, m))).tables, [[["租金", "100"]]]);
  }
  // 舊版 .doc（fixtures/opinion.doc 由 LibreOffice 產生的虛構內容）：只取文字
  const b = require("fs").readFileSync(require("path").join(__dirname, "fixtures/opinion.doc"));
  const old = await readDocx(new Uint8Array(b).buffer);
  assert.strictEqual(old.text, "一、歲入部分\n審核意見：營業收入較上年度增加5千萬元；其他收入1億2,345萬6千元。\n二、歲出部分\n人事費減列300萬元，業務費增列1,500元。");
  assert.strictEqual(old.hasTables, false);
  await assert.rejects(readDocx(new Uint8Array([0xD0, 0xCF, 0x11, 0xE0, ...Array(30).fill(0)]).buffer), /損壞/);
  await assert.rejects(readDocx(new ArrayBuffer(5)), /有效/);
  await assert.rejects(readDocx(zip("xl/workbook.xml", "", 0)), /找不到/);
  console.log("PASS  Word 匯入：合併格、巢狀表格、追蹤修訂、文字方塊、解壓與錯誤檔");
})().catch(err => { console.error(err); process.exit(1); });
