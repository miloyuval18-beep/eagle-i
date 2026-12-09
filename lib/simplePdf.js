// A small PDF writer for forms Eagle I fills in (change orders): text, headings, ruled lines,
// two-column rows and signature lines, on US Letter pages, in the PDF base fonts (no files needed).
// Not a general layout engine: what it draws is plain and printable.
const W = 612, H = 792, M = 54;

// WinAnsi only: curly quotes, dashes and the like become their plain forms.
function plain(s) {
  return String(s == null ? '' : s)
    .replace(/[‘’‛]/g, "'").replace(/[“”‟]/g, '"').replace(/[–—−]/g, '-').replace(/…/g, '...')
    .replace(/[   ]/g, ' ').replace(/[•·]/g, '-').replace(/✓/g, 'x')
    .replace(/[^\x20-\x7E -ÿ\n]/g, '');
}
const escPdf = (s) => plain(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
// Rough widths (Helvetica averages); wrapping errs on the safe side.
const width = (s, size, bold) => plain(s).split('').reduce((n, c) => n + (c === ' ' ? 0.28 : /[il.,:;'|!]/.test(c) ? 0.25 : /[mwMW@]/.test(c) ? 0.85 : /[A-Z0-9$#%&]/.test(c) ? 0.66 : 0.53), 0) * size * (bold ? 1.06 : 1);
function wrap(text, size, max, bold) {
  const out = [];
  for (const para of plain(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + word : word;
      if (width(t, size, bold) <= max || !line) line = t; else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out;
}

// blocks: { t: 'title'|'h'|'p'|'small'|'kv'|'rule'|'gap'|'sign', ... }
function build(blocks, { footer = '' } = {}) {
  const pages = [];
  let ops = [], y = H - M;
  const newPage = () => { if (ops.length) pages.push(ops); ops = []; y = H - M; };
  const need = (h) => { if (y - h < M - 4) newPage(); };
  const text = (x, yy, s, size, font = 'F1', rgb = null) => ops.push(`BT ${rgb ? rgb + ' rg ' : '0.08 0.1 0.13 rg '}/${font} ${size} Tf ${x.toFixed(1)} ${yy.toFixed(1)} Td (${escPdf(s)}) Tj ET`);
  const line = (x1, y1, x2, y2, rgb = '0.75 0.6 0.3', w = 0.8) => ops.push(`${rgb} RG ${w} w ${x1} ${y1.toFixed(1)} m ${x2} ${y2.toFixed(1)} l S`);
  for (const b of blocks) {
    if (b.t === 'title') { need(40); text(M, y - 24, b.text, 24, 'F3'); y -= 32; if (b.sub) { text(M, y - 12, b.sub, 10.5, 'F1', '0.35 0.38 0.42'); y -= 18; } line(M, y - 4, W - M, y - 4, '0.72 0.55 0.24', 1.6); y -= 16; }
    else if (b.t === 'h') { need(30); y -= 5; text(M, y - 11, String(b.text).toUpperCase(), 10, 'F2', '0.6 0.45 0.18'); y -= 18; }
    else if (b.t === 'p' || b.t === 'small') {
      const size = b.t === 'p' ? 11 : 9;
      for (const l of wrap(b.text, size, W - 2 * M - (b.indent || 0), b.bold)) { need(size + 4); text(M + (b.indent || 0), y - size, l, size, b.bold ? 'F2' : 'F1', b.t === 'small' ? '0.35 0.38 0.42' : null); y -= size + 4; }
      y -= 3;
    } else if (b.t === 'kv') {
      // label on the left, value right-aligned (money rows) or after the label
      const size = 11;
      const lines = wrap(b.label, size, W - 2 * M - 110, b.bold);
      need(lines.length * (size + 3) + 4);
      lines.forEach((l, i) => text(M, y - size - i * (size + 3), l, size, b.bold ? 'F2' : 'F1'));
      const v = plain(b.value);
      text(W - M - width(v, size, b.bold), y - size, v, size, b.bold ? 'F2' : 'F1');
      y -= lines.length * (size + 3) + 2;
      if (b.ruled) { line(M, y, W - M, y, '0.85 0.85 0.85', 0.5); y -= 3; }
    } else if (b.t === 'rule') { need(10); line(M, y - 4, W - M, y - 4); y -= 10; }
    else if (b.t === 'gap') { y -= b.h || 10; }
    else if (b.t === 'sign') {
      // signature boxes side by side: [{ label, name, date, signed }]
      need(78);
      const n = b.boxes.length, gap = 24, bw = (W - 2 * M - gap * (n - 1)) / n;
      b.boxes.forEach((s, i) => {
        const x = M + i * (bw + gap);
        if (s.signed) text(x, y - 34, s.signed, 15, 'F4', '0.1 0.18 0.4');
        line(x, y - 40, x + bw, y - 40, '0.2 0.2 0.2', 0.7);
        text(x, y - 52, s.label, 9, 'F2', '0.35 0.38 0.42');
        if (s.name) text(x, y - 64, s.name, 9.5, 'F1');
        text(x, y - 76, `Date: ${s.date || '_______________'}`, 9.5, 'F1');
      });
      y -= 88;
    }
  }
  newPage();
  // Page numbers and the footer.
  pages.forEach((p, i) => {
    const f = `${footer ? footer + '   ' : ''}Page ${i + 1} of ${pages.length}`;
    p.push(`BT 0.45 0.45 0.45 rg /F1 8 Tf ${M} ${M - 22} Td (${escPdf(f)}) Tj ET`);
  });
  // Objects: catalog, pages, fonts, then each page and its content stream.
  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  const catalog = add(null), pagesId = add(null);
  const fonts = ['Helvetica', 'Helvetica-Bold', 'Times-Bold', 'Times-Italic'].map(f => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
  const kids = [];
  for (const p of pages) {
    const body = p.join('\n');
    const content = add(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R /F3 ${fonts[2]} 0 R /F4 ${fonts[3]} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

module.exports = { build, wrap, plain };
