// Собирает server/geo-ok.json из публичной таблицы выдачи адресов RIPE NCC (delegated-ripencc-extended-latest).
// Запуск: curl -o ripe.txt https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest && node server/tools/geo-build.js ripe.txt
// В файл попадают только адреса стран, из которых ждём гостей (RU, UA); остальные считаются «зарубежными» (VPN).
const fs = require('fs');
const OK = new Set(['RU', 'UA']);
const v4 = [], v6 = [];
for (const l of fs.readFileSync(process.argv[2], 'utf8').split('\n')) {
  const f = l.split('|');
  if (f.length < 7 || !OK.has(f[1]) || !['allocated', 'assigned'].includes(f[6])) continue;
  if (f[2] === 'ipv4') {
    const p = f[3].split('.').map(Number), s = ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3];
    v4.push([s, s + Number(f[4]) - 1]);
  } else if (f[2] === 'ipv6') {
    const s = toBig(f[3]), n = BigInt(f[4]); v6.push([s, s + (1n << (128n - n)) - 1n]);
  }
}
function toBig(a) {
  let [h, t] = a.split('::'); const hp = h ? h.split(':') : [], tp = t ? t.split(':') : [];
  const parts = [...hp, ...Array(8 - hp.length - tp.length).fill('0'), ...tp];
  return parts.reduce((x, p) => (x << 16n) + BigInt(parseInt(p || '0', 16)), 0n);
}
function merge(a, step) { a.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)); const o = []; for (const r of a) { const l = o[o.length - 1]; if (l && r[0] <= l[1] + step) { if (r[1] > l[1]) l[1] = r[1]; } else o.push([r[0], r[1]]); } return o; }
const m4 = merge(v4, 1), m6 = merge(v6, 1n);
fs.writeFileSync(__dirname + '/../geo-ok.json', JSON.stringify({ v4: m4.flat(), v6: m6.map(r => [r[0].toString(16), r[1].toString(16)]) }));
console.log('v4', m4.length, 'v6', m6.length);
