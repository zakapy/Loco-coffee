#!/usr/bin/env node
/* Лист QR-наклеек для столов 1–6 (A4, 6 наклеек по 100×90 мм).
   Запуск: node server/tools/qr-tables.js [адрес сайта] [выходной файл]
   По умолчанию: https://loco-coffee.ru → print/qr-tables.html */
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const qrcode = require(path.join(ROOT, 'lib', 'qrcode.js'));
const base = (process.argv[2] || 'https://loco-coffee.ru').replace(/\/+$/, '');
const out = process.argv[3] || path.join(ROOT, 'print', 'qr-tables.html');
const logo = 'data:image/png;base64,' + fs.readFileSync(path.join(ROOT, 'img', 'logo-h.png')).toString('base64');

function svg(url) {
  const q = qrcode(0, 'Q'); q.addData(url); q.make();
  const n = q.getModuleCount(), m = 2;   // поля в 2 модуля (чуть больше обязательных 1 при печати на светлом фоне)
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 2 * m} ${n + 2 * m}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#3b141d"/></svg>`;
}
const cell = (url, t, n, h, nCls) => `
<div class="s"><img class="lg" src="${logo}" alt="">
<div class="qr">${svg(url)}</div>
<div class="t">${t}</div><div class="n ${nCls || ''}">${n}</div>
<div class="h">${h}</div></div>`;
const list = [1, 2, 3, 4, 5, 6].map(n => cell(base + '/?table=' + n, 'СТОЛ', n, 'Наведите камеру телефона,<br>чтобы заказать'));
const cells = list.join('');
const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>QR для столов</title>
<style>
@font-face{font-family:Nunito;src:url(../fonts/Nunito-cyrillic.woff2) format('woff2');font-weight:200 1000;unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
@font-face{font-family:Nunito;src:url(../fonts/Nunito-latin.woff2) format('woff2');font-weight:200 1000;unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@page{size:A4;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Nunito,sans-serif;color:#3b141d;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sheet{width:210mm;height:297mm;padding:13.5mm 5mm;display:grid;grid-template-columns:100mm 100mm;grid-template-rows:repeat(3,90mm);gap:0;justify-content:center;align-content:center}
.s{width:100mm;height:90mm;border:.25mm dashed #b9a99c;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:4mm 3mm;background:#f4e8da;text-align:center}
.lg{height:8mm;margin-bottom:2mm}
.qr{width:44mm;height:44mm;border-radius:3mm;overflow:hidden;background:#fff}.qr svg{width:100%;height:100%;display:block}
.t{font-weight:700;font-size:4.2mm;letter-spacing:.35em;margin:2mm 0 -1mm .35em}
.n{font-weight:800;font-size:13mm;line-height:1}
.n.w{font-size:8mm;line-height:1.1;margin-top:1mm}
.h{font-weight:600;font-size:3.2mm;line-height:1.25;margin-top:1.2mm}
@media screen{body{background:#ddd}.sheet{margin:10px auto;background:#fff}}
</style><body><div class="sheet">${cells}</div></body></html>`;
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
/* отдельные наклейки 100×90 мм: stol-1.html … stol-6.html */
list.forEach((c, i) => {
  const one = html.replace('size:A4', 'size:100mm 90mm').replace(/<div class="sheet">[\s\S]*<\/div><\/body>/, '<div class="one">' + c + '</div></body>')
    .replace('@media screen', '.one{width:100mm;height:90mm}.s{border:0}\n@media screen');
  fs.writeFileSync(path.join(path.dirname(out), 'stol-' + (i + 1) + '.html'), one);
});
const inst = cell(base + '/', '&nbsp;', 'ПРИЛОЖЕНИЕ', 'Наведите камеру телефона,<br>чтобы открыть и установить', 'w');
const instHtml = html.replace('size:A4', 'size:100mm 90mm').replace(/<div class="sheet">[\s\S]*<\/div><\/body>/, '<div class="one">' + inst + '</div></body>')
  .replace('@media screen', '.one{width:100mm;height:90mm}.s{border:0}\n@media screen');
fs.writeFileSync(path.join(path.dirname(out), 'ustanovka.html'), instHtml);
console.log('Готово: ' + out);
