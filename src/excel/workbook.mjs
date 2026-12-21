import { crc32 } from '../../excel-import.js';
const encoder = new TextEncoder();
const xml = (s) =>
  String(s)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;');
const doc = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
// Stored ZIP entries, with fixed ASCII paths controlled by this writer.
function zip(files) {
  const data = [],
    directory = [];
  let size = 0,
    central = 0;
  function header(...values) {
    const a = new Uint8Array(values.reduce((n, x) => n + (Array.isArray(x) ? 4 : 2), 0)),
      v = new DataView(a.buffer);
    let i = 0;
    for (const x of values) {
      if (Array.isArray(x)) {
        v.setUint32(i, x[0], true);
        i += 4;
      } else {
        v.setUint16(i, x, true);
        i += 2;
      }
    }
    return a;
  }
  for (const [path, content] of Object.entries(files)) {
    const name = encoder.encode(path),
      bytes = encoder.encode(content);
    const common = [
      20,
      0,
      0,
      0,
      33,
      [crc32(bytes)],
      [bytes.length],
      [bytes.length],
      name.length,
      0,
    ];
    const local = header([0x04034b50], ...common),
      entry = header([0x02014b50], 20, ...common, 0, 0, 0, [0], [size]);
    data.push(local, name, bytes);
    directory.push(entry, name);
    size += local.length + name.length + bytes.length;
    central += entry.length + name.length;
    if (size > 64000000) throw Error('Сократите период выгрузки');
  }
  const count = directory.length / 2;
  return new Blob(
    [...data, ...directory, header([0x06054b50], 0, 0, count, count, [central], [size], 0)],
    { type: mime + 'sheet' },
  );
}
function cell(v, ref) {
  if (v == null) return '';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw Error('Проверьте число');
    return '<c r="' + ref + '" s="1"><v>' + v + '</v></c>';
  }
  if (typeof v !== 'string' || v.length > 32767) throw Error('Проверьте текст записи');
  // Inline strings cannot become formula nodes even for leading =, +, - or @.
  return (
    '<c r="' +
    ref +
    '" t="inlineStr"><is><t xml:space="preserve">' +
    xml(v.replace(/_x[\da-f]{4}_/gi, (x) => '_x005F_' + x.slice(1))) +
    '</t></is></c>'
  );
}
function rels(entries) {
  return (
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    entries
      .map(
        ([kind, path], i) =>
          '<Relationship Id="r' + i + '" Type="' + doc + '/' + kind + '" Target="' + path + '"/>',
      )
      .join('') +
    '</Relationships>'
  );
}
export function workbook(sheets) {
  const files = {},
    links = [],
    names = [],
    types = [];
  function part(path, type, body) {
    files['xl/' + path] = body;
    types.push('<Override PartName="/xl/' + path + '" ContentType="' + mime + type + '+xml"/>');
  }
  Object.entries(sheets).forEach(([name, rows], i) => {
    const path = 'worksheets/sheet' + (i + 1) + '.xml';
    names.push(
      '<sheet name="' +
        xml(name).replaceAll('"', '&quot;') +
        '" sheetId="' +
        (i + 1) +
        '" r:id="r' +
        i +
        '"/>',
    );
    links.push(['worksheet', path]);
    part(
      path,
      'worksheet',
      '<worksheet xmlns="' +
        main +
        '"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="16" width="24" customWidth="1"/></cols><sheetData>' +
        rows
          .map(
            (row, j) =>
              '<row r="' +
              (j + 1) +
              '">' +
              row.map((v, k) => cell(v, String.fromCharCode(65 + k) + (j + 1))).join('') +
              '</row>',
          )
          .join('') +
        '</sheetData></worksheet>',
    );
  });
  links.push(['styles', 'styles.xml']);
  part(
    'styles.xml',
    'styles',
    '<styleSheet xmlns="' +
      main +
      '"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf xfId="0" numFmtId="0"/><xf xfId="0" numFmtId="4" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
  );
  part(
    'workbook.xml',
    'sheet.main',
    '<workbook xmlns="' +
      main +
      '" xmlns:r="' +
      doc +
      '"><sheets>' +
      names.join('') +
      '</sheets></workbook>',
  );
  files['_rels/.rels'] = rels([['officeDocument', 'xl/workbook.xml']]);
  files['xl/_rels/workbook.xml.rels'] = rels(links);
  files['[Content_Types].xml'] =
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    types.join('') +
    '</Types>';
  return zip(files);
}
