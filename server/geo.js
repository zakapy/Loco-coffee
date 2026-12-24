'use strict';
// Определение «зарубежного» адреса (признак VPN) по локальной таблице server/geo-ok.json, внешних запросов нет.
const fs = require('fs'), path = require('path');
let T = null;
function load() {
  if (T) return T;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'geo-ok.json'), 'utf8'));
    T = { v4: j.v4, v6: j.v6.map(r => [BigInt('0x' + r[0]), BigInt('0x' + r[1])]) };
  } catch (e) { T = { v4: [], v6: [] }; }
  return T;
}
function parse(ip) {
  ip = String(ip || '').trim().replace(/^::ffff:/i, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) { const p = ip.split('.').map(Number); if (p.some(n => n > 255)) return null; return { v: 4, n: ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3] }; }
  if (/^[0-9a-f:]+$/i.test(ip) && ip.includes(':') && (ip.match(/::/g) || []).length <= 1) {
    const [h, t] = ip.split('::'), hp = h ? h.split(':') : [], tp = t ? t.split(':') : [];
    if (hp.length + tp.length > 8) return null;
    const parts = [...hp, ...Array(8 - hp.length - tp.length).fill('0'), ...tp];
    return { v: 6, n: parts.reduce((x, p) => (x << 16n) + BigInt(parseInt(p || '0', 16) || 0), 0n) };
  }
  return null;
}
function isLocal(a) {
  if (a.v === 4) { const o1 = Math.floor(a.n / 16777216), o2 = Math.floor(a.n / 65536) % 256; return o1 === 10 || o1 === 127 || o1 === 0 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 169 && o2 === 254) || (o1 === 100 && o2 >= 64 && o2 <= 127); }
  return a.n === 1n || (a.n >> 121n) === 0x7en || (a.n >> 120n) === 0xfdn || (a.n >> 120n) === 0xfcn;
}
function inRanges(arr, n, flat) {
  let lo = 0, hi = (flat ? arr.length / 2 : arr.length) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, s = flat ? arr[mid * 2] : arr[mid][0], e = flat ? arr[mid * 2 + 1] : arr[mid][1];
    if (n < s) hi = mid - 1; else if (n > e) lo = mid + 1; else return true;
  }
  return false;
}
/** 'ok' — адрес из ожидаемых стран, 'foreign' — зарубежный (вероятно VPN), '' — не определить (локальный адрес, нет таблицы) */
function zone(ip) {
  const a = parse(ip), t = load();
  if (!a || isLocal(a) || !t.v4.length) return '';
  return inRanges(a.v === 4 ? t.v4 : t.v6, a.n, a.v === 4) ? 'ok' : 'foreign';
}
module.exports = { zone };
