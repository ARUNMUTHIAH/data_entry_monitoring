// Reports as files: Excel (.xlsx) and PDF. Both are made from report() in reports.js,
// so the file always shows exactly what the Reports page shows.
//   Excel: real numbers (hours as [h]:mm, money in ₹, % as percent), a total row, filters, and a "How to read" sheet
//   PDF:   A4 (landscape when the table is wide), the header repeated on every page, totals, notes and page numbers
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { report } from './reports.js';

const require = createRequire(import.meta.url);
const fontDir = path.join(path.dirname(require.resolve('@fontsource/noto-sans/package.json')), 'files');
const FONT = {
  regular: path.join(fontDir, 'noto-sans-latin-400-normal.woff'),
  bold: path.join(fontDir, 'noto-sans-latin-700-normal.woff'),
  rupee: path.join(fontDir, 'noto-sans-latin-ext-400-normal.woff'), // the basic latin set has no ₹ sign
  rupeeBold: path.join(fontDir, 'noto-sans-latin-ext-700-normal.woff'),
};

const fontkit = require('fontkit');
const RUPEE = {};
for (const [k, file] of [['regular', FONT.rupee], ['bold', FONT.rupeeBold]]) {
  const f = fontkit.openSync(file);
  const g = f.glyphForCodePoint(0x20B9);
  RUPEE[k] = { svg: g.path.toSVG(), advance: g.advanceWidth, upm: f.unitsPerEm, ascent: f.ascent };
}

const n = (v) => Number(v || 0);
const isNum = (c) => ['int', 'dec', 'hours', 'money', 'pct'].includes(c.type);
const empty = (v) => v === null || v === undefined || v === '';
export const fileName = (r, ext) => `${r.key}-report-${r.from}-to-${r.to}.${ext}`;
const TONE_FILL = { red: 'FFFDECEE', amber: 'FFFDF3DC', green: 'FFE6F4EC' };

/** The value shown on screen, as text (used by the PDF). */
export function shown(c, v) {
  if (empty(v)) return isNum(c) ? '—' : '';
  if (c.type === 'int') return Number(v).toLocaleString('en-IN');
  if (c.type === 'dec') return Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 });
  if (c.type === 'hours') { const m = Math.round(n(v) / 60); return m ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m` : '—'; }
  if (c.type === 'money') return `₹${Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (c.type === 'pct') return `${v}%`;
  return String(v);
}

/* ===================================================================== Excel */
export async function reportXlsx(kind, from, to, res) {
  const r = await report(kind, from, to);
  const buf = await xlsxBuffer(r);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName(r, 'xlsx')}"`);
  res.send(buf);
}

/** The Excel workbook of a report (from report()) as a Buffer. Also used for email attachments. */
export async function xlsxBuffer(r) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Data Entry Monitor';
  wb.created = new Date();
  const ws = wb.addWorksheet(r.title.slice(0, 31), { views: [{ state: 'frozen', ySplit: 4 }] });
  const cols = r.columns;

  ws.mergeCells(1, 1, 1, cols.length);
  ws.getCell(1, 1).value = r.title;
  ws.getCell(1, 1).font = { bold: true, size: 14 };
  ws.mergeCells(2, 1, 2, cols.length);
  ws.getCell(2, 1).value = `${r.project} · ${r.periodLabel} · made ${r.generated}`;
  ws.getCell(2, 1).font = { color: { argb: 'FF555555' } };
  ws.getRow(3).height = 6;

  const head = ws.getRow(4);
  cols.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.label;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2B2B2B' } };
    cell.alignment = { vertical: 'middle', horizontal: isNum(c) ? 'right' : 'left', wrapText: true };
  });
  head.height = 30;

  // Real values so Excel can add them up: hours as a duration, % as a fraction
  const value = (c, v) => {
    if (empty(v)) return null;
    if (c.type === 'hours') return n(v) / 86400;
    if (c.type === 'pct') return n(v) / 100;
    if (['int', 'dec', 'money'].includes(c.type)) return n(v);
    return String(v);
  };
  const FMT = { int: '#,##0', dec: '#,##0.0', hours: '[h]:mm', money: '"₹"#,##0.00', pct: '0.0%' };
  const style = (cell, c) => {
    if (FMT[c.type]) cell.numFmt = FMT[c.type];
    cell.alignment = { horizontal: isNum(c) ? 'right' : 'left', vertical: 'top' };
  };

  r.rows.forEach((row) => {
    const xr = ws.addRow(cols.map((c) => value(c, row[c.key])));
    cols.forEach((c, i) => style(xr.getCell(i + 1), c));
    if (row._tone && TONE_FILL[row._tone]) xr.eachCell({ includeEmpty: true }, (cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TONE_FILL[row._tone] } }; });
  });
  if (r.rows.length) {
    const tr = ws.addRow(cols.map((c) => value(c, r.total[c.key])));
    cols.forEach((c, i) => { const cell = tr.getCell(i + 1); style(cell, c); cell.font = { bold: true }; cell.border = { top: { style: 'thin' } }; });
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4 + r.rows.length, column: cols.length } };
  } else {
    ws.addRow(['Nothing in this period.']);
  }

  // Column widths from the longest text shown
  cols.forEach((c, i) => {
    const longest = Math.max(String(c.label).length * 0.9, ...r.rows.map((row) => shown(c, row[c.key]).length), shown(c, r.total[c.key]).length);
    ws.getColumn(i + 1).width = Math.min(45, Math.max(9, Math.ceil(longest) + 3));
  });

  const notes = wb.addWorksheet('How to read');
  notes.getColumn(1).width = 110;
  notes.addRow([r.title]).font = { bold: true, size: 13 };
  notes.addRow([r.question]);
  notes.addRow([]);
  for (const x of r.notes || []) notes.addRow([`• ${x}`]).alignment = { wrapText: true };

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ===================================================================== PDF */
export async function reportPdf(kind, from, to, res) {
  const r = await report(kind, from, to);
  const buf = await pdfBuffer(r);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName(r, 'pdf')}"`);
  res.send(buf);
}

/** The PDF of a report (from report()) as a Buffer. Also used for email attachments. */
export function pdfBuffer(r) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = drawPdf(r);
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

function drawPdf(r) {
  const cols = r.columns;
  const landscape = cols.length > 6;
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 36, bufferPages: true, info: { Title: `${r.title} · ${r.periodLabel}`, Author: r.project } });
  doc.registerFont('regular', FONT.regular);
  doc.registerFont('bold', FONT.bold);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const bottom = doc.page.height - doc.page.margins.bottom - 18;
  const width = right - left;
  const SIZE = cols.length > 8 ? 7.5 : 8.5;
  const PAD = 4;
  const ROW_H = SIZE + 9;

  // Column widths: text columns get more room, by the longest value
  const want = cols.map((c) => {
    const longest = Math.max(String(c.label).length, ...r.rows.map((row) => shown(c, row[c.key]).length), shown(c, r.total[c.key]).length);
    return Math.max(isNum(c) ? 7 : 10, Math.min(isNum(c) ? 14 : 34, longest));
  });
  const sum = want.reduce((a, b) => a + b, 0);
  const widths = want.map((w) => (w / sum) * width);

  // Text in runs: the ₹ sign is drawn as a shape, everything else as text
  const runs = (text, bold) => String(text).split(/(₹)/).filter(Boolean).map((t) => ({ t, rupee: t === '₹', font: bold ? 'bold' : 'regular' }));
  const rupeeW = (bold) => { const r = RUPEE[bold ? 'bold' : 'regular']; return (r.advance / r.upm) * SIZE; };
  const widthOf = (rs) => rs.reduce((a, x) => a + (x.rupee ? rupeeW(x.font === 'bold') : doc.font(x.font).fontSize(SIZE).widthOfString(x.t)), 0);
  function drawRupee(x, top, bold, color) {
    const r = RUPEE[bold ? 'bold' : 'regular'];
    const scale = SIZE / r.upm;
    const baseline = top + (r.ascent / r.upm) * SIZE;
    doc.save().translate(x, baseline).scale(scale, -scale).path(r.svg).fill(color).restore();
  }
  function cellText(text, x, y, w, align, bold, color = '#1b1b1b') {
    let rs = runs(text, bold);
    const room = w - PAD * 2;
    if (widthOf(rs) > room) { // shorten with …
      let s = String(text);
      while (s.length > 1 && widthOf(runs(`${s}…`, bold)) > room) s = s.slice(0, -1);
      rs = runs(`${s}…`, bold);
    }
    let cx = align === 'right' ? x + w - PAD - widthOf(rs) : x + PAD;
    doc.fillColor(color);
    const top = y + (ROW_H - SIZE) / 2 - 1;
    for (const run of rs) {
      if (run.rupee) { drawRupee(cx, top, run.font === 'bold', color); cx += rupeeW(run.font === 'bold'); continue; }
      doc.font(run.font).fontSize(SIZE).fillColor(color).text(run.t, cx, top, { lineBreak: false });
      cx += doc.widthOfString(run.t);
    }
  }

  function title() {
    doc.font('bold').fontSize(15).fillColor('#111').text(r.title, left, doc.page.margins.top, { width });
    doc.font('regular').fontSize(9.5).fillColor('#555').text(r.question, { width });
    doc.moveDown(0.2);
    doc.font('bold').fontSize(9.5).fillColor('#111').text(`${r.periodLabel}`, { continued: true }).font('regular').fillColor('#555').text(`   ·   ${r.project}   ·   made ${r.generated}`);
    doc.moveDown(0.6);
  }
  function header(y) {
    doc.rect(left, y, width, ROW_H + 2).fill('#2b2b2b');
    let x = left;
    cols.forEach((c, i) => { cellText(c.label, x, y + 1, widths[i], isNum(c) ? 'right' : 'left', true, '#ffffff'); x += widths[i]; });
    return y + ROW_H + 2;
  }

  title();
  let y = header(doc.y);
  const TONE = { red: '#fdecee', amber: '#fdf3dc', green: '#e6f4ec' };
  const line = (row, bold, fill) => {
    if (y + ROW_H > bottom) { doc.addPage(); y = header(doc.page.margins.top); }
    if (fill) doc.rect(left, y, width, ROW_H).fill(fill);
    let x = left;
    cols.forEach((c, i) => { cellText(shown(c, row[c.key]), x, y, widths[i], isNum(c) ? 'right' : 'left', bold || i === 0); x += widths[i]; });
    y += ROW_H;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.4).strokeColor('#e6e6e6').stroke();
  };
  if (!r.rows.length) {
    doc.font('regular').fontSize(10).fillColor('#555').text('Nothing in this period.', left, y + 8);
    y += 28;
  }
  r.rows.forEach((row, i) => line(row, false, TONE[row._tone] || (i % 2 ? '#fafafa' : null)));
  if (r.rows.length) {
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1).strokeColor('#222').stroke();
    line(r.total, true, '#f1f1f1');
  }

  // How to read
  if (r.notes?.length) {
    if (y + 40 > bottom) { doc.addPage(); y = doc.page.margins.top; }
    doc.font('bold').fontSize(9.5).fillColor('#111').text('How to read this', left, y + 14, { width });
    doc.font('regular').fontSize(8.5).fillColor('#444');
    for (const x of r.notes) doc.text(`•  ${x}`, { width, paragraphGap: 2 });
  }

  // Page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing in the bottom margin must not start a new page
    doc.font('regular').fontSize(7.5).fillColor('#888')
      .text(`${r.title} · ${r.periodLabel}    Page ${i + 1} of ${range.count}`, left, doc.page.height - keep + 6, { width, align: 'right', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
  return doc;
}
