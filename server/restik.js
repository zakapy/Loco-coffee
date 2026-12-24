'use strict';
/* Разбор файлов Restik: остатки и состав блюда (xlsx и CSV) без внешних библиотек.
   Файл читается только как данные: формулы не вычисляются (берётся сохранённое значение), макросы не выполняются. */
const zlib = require('node:zlib');

class FileError extends Error { constructor(m) { super(m); this.fileError = true; } }

const MAX_ROWS = 50000;
const MAX_UNZIPPED = 120e6;
const BAD_FILE = 'Не удалось открыть файл. Выгрузите его из Restik заново';

/* ---------- настройка колонок (всё сопоставление по названиям — только здесь) ---------- */
const COLS = {
  stock: {
    name: ['позиция'], type: ['тип позиции'], unit: ['ед изм позиции'], qty: ['остаток'], qtyUnit: ['ед изм остатка'],
    category: ['категория'],
  },
  recipe: { name: ['название'], qty: ['количество'], unit: ['ед изм'] },
};
const REQUIRED = { stock: ['name', 'type', 'unit', 'qty', 'qtyUnit'], recipe: ['name', 'qty', 'unit'] };
const HUMAN = {
  stock: { name: 'Позиция', type: 'Тип позиции', unit: 'Ед. изм. позиции', qty: 'Остаток', qtyUnit: 'Ед. изм. остатка' },
  recipe: { name: 'Название', qty: 'Количество', unit: 'Ед. изм.' },
};
const TYPES = { 'блюдо': 'DISH', 'ингредиент': 'INGREDIENT', 'товар': 'SIMPLE', 'полуфабрикат': 'PREPACK' };

/* ---------- единицы: внутри граммы, миллилитры, штуки; кг и л — только перевод ---------- */
const UNITS = {
  'г': ['GRAM', 1], 'гр': ['GRAM', 1], 'грамм': ['GRAM', 1], 'граммы': ['GRAM', 1],
  'кг': ['GRAM', 1000], 'килограмм': ['GRAM', 1000],
  'мл': ['MILLILITER', 1], 'миллилитр': ['MILLILITER', 1],
  'л': ['MILLILITER', 1000], 'литр': ['MILLILITER', 1000], 'литры': ['MILLILITER', 1000],
  'шт': ['UNIT', 1], 'штука': ['UNIT', 1], 'штуки': ['UNIT', 1], 'порц': ['UNIT', 1], 'порция': ['UNIT', 1], 'уп': ['UNIT', 1], 'упаковка': ['UNIT', 1],
};
const unitOf = s => UNITS[String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е').replace(/[.\s]+/g, '')] || null;

const norm = s => String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е').replace(/[.\s ]+/g, ' ').trim();
const nameKey = s => String(s == null ? '' : s).replace(/[\s ]+/g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
const cleanName = s => String(s == null ? '' : s).replace(/[\s ]+/g, ' ').trim();

/* число из ячейки: «1 234,5», «-1859.83825», «1,234.5» */
function toNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v == null ? '' : v).replace(/[\s  ]/g, '');
  if (!s || !/^[+-]?[\d.,]+(e[+-]?\d+)?$/i.test(s) || !/\d/.test(s)) return null;
  const ex = s.match(/e[+-]?\d+$/i); if (ex) s = s.slice(0, ex.index);
  const c = s.lastIndexOf(','), d = s.lastIndexOf('.');
  if (c >= 0 && d >= 0) s = c > d ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (c >= 0) s = s.replace(',', '.');
  const n = Number(s + (ex ? ex[0] : ''));
  return Number.isFinite(n) ? n : null;
}

/* ---------- ZIP / XLSX ---------- */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new FileError(BAD_FILE);
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  let total = 0;
  for (let k = 0; k < n; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new FileError(BAD_FILE);
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    p += 46 + nl + el + cl;
    total += usize;
    if (total > MAX_UNZIPPED) throw new FileError(BAD_FILE);
    files.set(name, { method, csize, off });
  }
  return {
    has: name => files.has(name),
    names: () => [...files.keys()],
    read(name) {
      const f = files.get(name);
      if (!f) return null;
      if (f.off + 30 > buf.length || buf.readUInt32LE(f.off) !== 0x04034b50) throw new FileError(BAD_FILE);
      const start = f.off + 30 + buf.readUInt16LE(f.off + 26) + buf.readUInt16LE(f.off + 28);
      const raw = buf.subarray(start, start + f.csize);
      try {
        if (f.method === 0) return raw;
        if (f.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: MAX_UNZIPPED });
      } catch (e) { /* ниже */ }
      throw new FileError(BAD_FILE);
    },
  };
}

const ent = s => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  const l = e.toLowerCase();
  if (l === 'amp') return '&'; if (l === 'lt') return '<'; if (l === 'gt') return '>'; if (l === 'quot') return '"'; if (l === 'apos') return "'";
  const c = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
  try { return String.fromCodePoint(c); } catch (e2) { return ''; }
});
const textOf = xml => { let o = ''; for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t\s*\/>/g)) o += m[1] ? ent(m[1]) : ''; return o; };
const colIdx = ref => { let n = 0; for (const ch of ref.replace(/[^A-Za-z]/g, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

function readXlsx(buf) {
  const z = unzip(buf);
  if (z.has('xl/vbaProject.bin') || !z.has('xl/workbook.xml')) throw new FileError(BAD_FILE);
  const shared = [];
  const ss = z.read('xl/sharedStrings.xml');
  if (ss) for (const m of ss.toString('utf8').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si\s*\/>/g)) shared.push(m[1] ? textOf(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '')) : '');
  /* первый лист по порядку в книге */
  let path = 'xl/worksheets/sheet1.xml';
  try {
    const wb = z.read('xl/workbook.xml').toString('utf8'), rel = (z.read('xl/_rels/workbook.xml.rels') || Buffer.alloc(0)).toString('utf8');
    const sh = wb.match(/<sheet\b[^>]*>/);
    const rid = sh && (sh[0].match(/r:id="([^"]+)"/) || [])[1];
    if (rid) for (const m of rel.matchAll(/<Relationship\b[^>]*>/g)) {
      if ((m[0].match(/\bId="([^"]+)"/) || [])[1] === rid) { let t = (m[0].match(/Target="([^"]+)"/) || [])[1] || ''; t = t.replace(/^\/?(xl\/)?/, ''); path = 'xl/' + t; }
    }
  } catch (e) { /* лист по умолчанию */ }
  const sx = z.read(path) || z.read('xl/worksheets/sheet1.xml');
  if (!sx) throw new FileError(BAD_FILE);
  const xml = sx.toString('utf8'), rows = [];
  let seq = 0;
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rn = (rm[1].match(/\br="(\d+)"/) || [])[1];
    const ri = rn ? +rn - 1 : seq; seq = ri + 1;
    if (ri >= MAX_ROWS) throw new FileError('В файле больше ' + MAX_ROWS + ' строк. Выгрузите его по частям');
    const row = [];
    if (rm[2]) {
      let cs = 0;
      for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = (cm[1].match(/\br="([A-Za-z]+\d+)"/) || [])[1], ci = ref ? colIdx(ref) : cs; cs = ci + 1;
        const t = (cm[1].match(/\bt="([^"]+)"/) || [])[1], body = cm[2] || '';
        let val = '';
        if (t === 'inlineStr') val = textOf(body);
        else {
          const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          if (v !== undefined) {
            if (t === 's') val = shared[+v] != null ? shared[+v] : '';
            else if (t === 'str') val = ent(v);
            else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
            else if (t === 'e') val = '';
            else val = v;   // число остаётся строкой: разберём без потери точности
          }
        }
        if (ci < 200) row[ci] = val;
      }
    }
    rows[ri] = row;
  }
  return Array.from(rows, r => (r || []).map(x => x == null ? '' : x));
}

/* ---------- CSV ---------- */
function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { return new TextDecoder('windows-1251').decode(buf); }
}
function readCsv(buf) {
  const text = decodeText(buf);
  if (text.indexOf('\u0000') >= 0) throw new FileError(BAD_FILE);
  const head = text.split(/\r?\n/).slice(0, 10).join('\n');
  let delim = ';', best = -1;
  for (const d of [';', '\t', ',']) {
    const c = head.split(d).length - 1;
    if (c > best) { best = c; delim = d; }
  }
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; continue; }
    if (ch === '"' && cur === '') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = ''; rows.push(row); row = [];
      if (rows.length > MAX_ROWS) throw new FileError('В файле больше ' + MAX_ROWS + ' строк. Выгрузите его по частям');
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

/* открыть файл по содержимому, а не по расширению */
function readTable(buf, filename) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new FileError(BAD_FILE);
  const name = String(filename || '').toLowerCase();
  if (/\.(xlsm|xlsb|xls|xltm)$/.test(name)) throw new FileError('Файлы с макросами и старого формата не принимаются. Сохраните файл как .xlsx или .csv');
  const zip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (zip) return readXlsx(buf);
  if (/\.xlsx$/.test(name)) throw new FileError(BAD_FILE);                 // назвали xlsx, а внутри не Excel
  if (buf.length > 4 && buf.readUInt32BE(0) === 0xd0cf11e0) throw new FileError(BAD_FILE);   // старый .xls
  if (!/\.(csv|txt)$/.test(name)) throw new FileError('Принимаются только файлы .xlsx и .csv');
  return readCsv(buf);
}

/* ---------- поиск заголовков и типа файла ---------- */
function findHeader(rows, kind) {
  const need = REQUIRED[kind];
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const cells = (rows[i] || []).map(norm), map = {};
    for (const f of need) { const j = cells.findIndex(c => COLS[kind][f].includes(c)); if (j >= 0) map[f] = j; }
    if (need.every(f => f in map)) {
      for (const f of Object.keys(COLS[kind])) if (!(f in map)) { const j = cells.findIndex(c => COLS[kind][f].includes(c)); if (j >= 0) map[f] = j; }
      return { row: i, map };
    }
  }
  return null;
}
function missingCols(rows, kind) {
  let best = null;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const cells = (rows[i] || []).map(norm);
    const miss = REQUIRED[kind].filter(f => !cells.some(c => COLS[kind][f].includes(c)));
    if (!best || miss.length < best.length) best = miss;
  }
  return (best || REQUIRED[kind]).map(f => HUMAN[kind][f]);
}
const noCols = (rows, kind) => new FileError('Не найдены нужные колонки: ' + missingCols(rows, kind).join(', '));

/* ---------- остатки ---------- */
function parseStock(rows) {
  const h = findHeader(rows, 'stock');
  if (!h) throw noCols(rows, 'stock');
  const items = [], warnings = [], seen = new Map();
  let neg = 0, other = 0, dup = 0;
  for (let i = h.row + 1; i < rows.length; i++) {
    const r = rows[i] || [], line = i + 1;
    const name = cleanName(r[h.map.name]);
    if (!name) continue;
    const at = ` (строка ${line}, «${name}»)`;
    const u = unitOf(r[h.map.unit]), qu = unitOf(r[h.map.qtyUnit]);
    if (!u) throw new FileError('Неизвестная единица измерения позиции' + at);
    if (!qu) throw new FileError('Неизвестная единица измерения остатка' + at);
    if (u[0] !== qu[0]) throw new FileError('Единицы позиции и остатка несовместимы' + at);
    const n = toNum(r[h.map.qty]);
    if (n === null) throw new FileError('Остаток не число' + at);
    const t = norm(r[h.map.type]), type = TYPES[t] || (other++, 'OTHER');
    const item = { name, key: nameKey(name), type, unit: u[0], milli: Math.round(n * qu[1] * 1000), category: h.map.category != null ? cleanName(r[h.map.category]) : '' };
    if (seen.has(item.key)) { dup++; items[seen.get(item.key)] = item; } else { seen.set(item.key, items.length); items.push(item); }
    if (item.milli < 0) neg++;
  }
  if (!items.length) throw new FileError('В файле нет позиций');
  if (items.length === 100) warnings.push('Возможно, выгрузка неполная, проверьте количество позиций в Restik (в файле ровно 100 позиций)');
  if (neg) warnings.push('Отрицательных остатков: ' + neg);
  if (other) warnings.push('Позиций с незнакомым типом: ' + other);
  if (dup) warnings.push('Повторяющихся названий: ' + dup + ' (учтена последняя строка)');
  return { kind: 'stock', items, warnings, rows: items.length };
}

/* ---------- состав блюда ---------- */
function parseRecipe(rows) {
  const h = findHeader(rows, 'recipe');
  if (!h) throw noCols(rows, 'recipe');
  const lines = new Map();
  for (let i = h.row + 1; i < rows.length; i++) {
    const r = rows[i] || [], line = i + 1;
    const name = cleanName(r[h.map.name]);
    if (!name) continue;
    const at = ` (строка ${line}, «${name}»)`;
    const u = unitOf(r[h.map.unit]);
    if (!u) throw new FileError('Неизвестная единица измерения' + at);
    const n = toNum(r[h.map.qty]);
    if (n === null || n < 0) throw new FileError('Количество не число' + at);
    const key = nameKey(name), m = Math.round(n * u[1] * 1000);
    const cur = lines.get(key);
    if (cur) cur.milli += m; else lines.set(key, { name, key, unit: u[0], milli: m });
  }
  if (!lines.size) throw new FileError('В файле нет ингредиентов');
  return { kind: 'recipe', lines: [...lines.values()], warnings: [], rows: lines.size };
}

/* название блюда из имени файла после «restik-» */
function dishFromFilename(fn) {
  const base = String(fn || '').replace(/^.*[\\/]/, '').replace(/\.(xlsx|csv|txt)$/i, '');
  const m = base.match(/restik[-_ ]+(.+)$/i);
  return m ? cleanName(m[1]) : '';
}

/* авто-определение типа файла по заголовкам */
function parseAny(rows, kind) {
  if (kind === 'stock') return parseStock(rows);
  if (kind === 'recipe' || kind === 'prepack') return parseRecipe(rows);
  if (findHeader(rows, 'stock')) return parseStock(rows);
  if (findHeader(rows, 'recipe')) return parseRecipe(rows);
  throw noCols(rows, 'stock');
}

module.exports = { FileError, readTable, readXlsx, readCsv, parseStock, parseRecipe, parseAny, dishFromFilename, nameKey, cleanName, toNum, unitOf, BAD_FILE, MAX_ROWS };
