'use strict';
/* Приёмка раздела «Смена»: node --test server/shift.test.js
   Файлы Restik собираются на лету (синтетические, но с числами из ТЗ). */
process.env.DB_FILE = ':memory:';
const test = require('node:test'), assert = require('node:assert/strict');
const db = require('./db'), R = require('./restik'), { createShift } = require('./shift');

const { xlsx } = require('./shift.fixtures');
const H = ['Позиция', 'Тип позиции', 'Ед. изм. позиции', 'Остаток', 'Ед. изм. остатка', 'Категория'];
/* остатки: ровно 100 позиций, 52 отрицательных, как в ТЗ */
function stockRows(extra = []) {
  const rows = [['Остатки на складе'], H];
  rows.push(['Капуста', 'Ингредиент', 'г', -1859.83825, 'кг', 'Овощи'], ['Кофе в зёрнах (гр.)', 'Товар', 'г', 1281.288, 'кг', 'Кофе'], ['Рис (гарнир)', 'Блюдо', 'шт', 1297, 'шт', 'Гарниры']);
  rows.push(['Сыр Чеддер', 'Ингредиент', 'г', 5000, 'г', 'Сыры'], ['Чизкейк ', 'Товар', 'шт', 10, 'шт', 'Десерты'], ['Чизбургер', 'Блюдо', 'шт', 0, 'шт', 'Бургеры'], ['Латте', 'Блюдо', 'шт', 0, 'шт', 'Кофе'], ['Эспрессо', 'Блюдо', 'шт', 0, 'шт', 'Кофе']);
  let n = rows.length - 2, neg = 1;   // уже есть одно отрицательное (Капуста)
  for (let i = 0; n < 100; i++, n++) { const isNeg = neg < 52; if (isNeg) neg++; rows.push(['Позиция ' + i, 'Ингредиент', 'г', isNeg ? -(i + 1) : i + 1, 'г', 'Прочее']); }
  return rows.concat(extra);
}
const recipeRows = [['Название', 'Количество', 'Ед. изм.'], ['Сыр Чеддер', 30, 'г'], ['Булочка для бургера', 2, 'шт'], ['Соус для бургера', 75, 'мл'], ['Огурцы маринованные', 25, 'г'], ['Котлета на бургер', 100, 'г'], ['Лук репчатый', 20, 'г'], ['Листья салата', 20, 'г'], ['Помидоры', 30, 'г']];

let T = 1_700_000_000_000;   // управляемые часы
const settings = new Map();
const S = createShift(db, { now: () => T, getSetting: (k, d) => settings.has(k) ? settings.get(k) : d });
let oid = 0;
const order = (lines, t, st = 0) => db.prepare('INSERT INTO orders(okey,user_id,tbl,lines,sum,spent,paid,pay,st,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?,?,?)').run('k' + (++oid), null, '1', JSON.stringify(lines), 100, 100, 'cash', st, t, t);
const L = (n, qty, opts = []) => ({ n, a: '', img: '', qty, unit: 100, opts: opts.map(t => ({ t })), note: '' });
const mskDay = t => S.mskDate(t);
const up = (name, rows, kind, dish) => S.upload({ name, buf: Buffer.isBuffer(rows) ? rows : xlsx(rows), kind, dishName: dish, who: 'Тест' });
const prodId = name => db.prepare('SELECT id FROM restik_products WHERE name_key=?').get(R.nameKey(name)).id;
const snapQty = name => db.prepare('SELECT qty FROM stock_items WHERE snapshot_id=(SELECT MAX(id) FROM stock_snapshots) AND product_id=?').get(prodId(name)).qty;

test('1-2: остатки — 100 позиций, предупреждения, единицы', () => {
  const r = up('остатки-restik-08.12.2026.xlsx', stockRows());
  assert.equal(r.rows, 100);
  assert.ok(r.warnings.some(w => w.includes('ровно 100 позиций')));
  assert.ok(r.warnings.includes('Отрицательных остатков: 52'));
  assert.equal(snapQty('Капуста'), -1859838250);
  assert.equal(snapQty('Кофе в зёрнах (гр.)'), 1281288000);
  assert.equal(snapQty('Рис (гарнир)'), 1297000);
});
test('9: тот же файл остатков не создаёт второй снимок', () => {
  const r = up('остатки-restik-08.12.2026.xlsx', stockRows());
  assert.equal(r.dup, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_snapshots').get().n, 1);
});
test('3: состав чизбургера — имя из файла, 8 ингредиентов, заглушка', () => {
  const r = up('состав-блюда-restik-Чизбургер.xlsx', recipeRows);
  assert.equal(r.dish, 'Чизбургер'); assert.equal(r.rows, 8);
  assert.ok(r.warnings.some(w => w.includes('Котлета на бургер') && w.includes('заглушка')));
  assert.equal(db.prepare('SELECT placeholder FROM restik_products WHERE id=?').get(prodId('Котлета на бургер')).placeholder, 1);
});
test('13: сломанные файлы', () => {
  const before = db.prepare('SELECT COUNT(*) n FROM restik_products').get().n;
  assert.throws(() => S.upload({ name: 'a.xlsx', buf: Buffer.from('просто текст') }), /Не удалось открыть файл/);
  assert.throws(() => up('состав.xlsx', recipeRows, 'stock'), /Не найдены нужные колонки/);
  assert.throws(() => up('x.xlsm', stockRows()), /макрос/);
  assert.throws(() => up('o.xlsx', [H, ['Мука', 'Товар', 'г', 'много', 'г', '']]), /строка 2, «Мука»/);
  assert.throws(() => up('o.xlsx', [H, ['Молоко', 'Товар', 'л', 5, 'г', '']]), /несовместимы/);
  assert.throws(() => up('o.xlsx', [H, ['Молоко', 'Товар', 'пачка', 5, 'шт', '']]), /Неизвестная единица/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM restik_products').get().n, before);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_snapshots').get().n, 1);
});

/* сопоставления позиций приложения */
const map = (item, variant, name, mult) => S.mapSet({ item, variant, productId: prodId(name), mult, who: 'Тест' });
test('4-8: заказы, расход, сводка POS, несопоставленное', () => {
  T += 3600e3;   // после загрузки остатков
  const d0 = mskDay(T);
  settings.set('shop:items', JSON.stringify([{ n: 'Латте', vs: [{ l: 'S', p: 200 }, { l: 'M', p: 250 }] }, { n: 'Эспрессо', vs: [{ p: 100 }] }]));
  order([L('Чизбургер', 3)], T); order([L('Чизкейк', 2)], T);
  order([L('Латте', 2, ['M'])], T); order([L('Латте', 3, ['M', 'Молоко: овсяное']), L('Эспрессо', 1)], T);
  order([L('Фирменный бургер', 1)], T);
  order([L('Латте', 9, ['M'])], T, 4);   // отменён — не считается
  let d = S.day(d0);
  assert.equal(d.unmapped.length, 5, 'пока ничего не сопоставлено');
  map('Чизбургер', '', 'Чизбургер'); map('Чизкейк', '', 'Чизкейк'); map('Латте', 'M', 'Латте'); map('Эспрессо', '', 'Эспрессо');
  d = S.day(d0);
  assert.deepEqual(d.unmapped.map(x => x.item), ['Фирменный бургер']);
  assert.ok(!d.pos.some(p => p.name.includes('Фирмен')));
  const byName = Object.fromEntries(d.pos.map(p => [p.name, p.qty]));
  assert.equal(byName['Латте'], 5); assert.equal(byName['Эспрессо'], 1);
  assert.equal(S.csv(d0).split('\r\n').slice(0, 1)[0], '﻿Позиция;Количество');
  assert.ok(S.csv(d0).includes('Латте;5\r\n') && S.csv(d0).includes('Эспрессо;1\r\n'));
  const used = Object.fromEntries(d.items.map(i => [i.name, i.used]));
  assert.deepEqual([used['Сыр Чеддер'], used['Булочка для бургера'], used['Соус для бургера'], used['Огурцы маринованные'], used['Котлета на бургер'], used['Лук репчатый'], used['Листья салата'], used['Помидоры']], [90, 6, 225, 75, 300, 60, 60, 90]);
  assert.equal(used['Чизбургер'], undefined, 'сам чизбургер не списывается');
  assert.equal(used['Чизкейк'], 2, 'товар без состава списывается сам');
  const cheddar = d.items.find(i => i.name === 'Сыр Чеддер');
  assert.equal(cheddar.stock, 5000); assert.equal(cheddar.expected, 5000 - 90);
  /* сопоставление Фирменного бургера пересчитывает день */
  S.mapSet({ item: 'Фирменный бургер', variant: '', productId: prodId('Чизбургер'), mult: 1, who: 'Тест' });
  d = S.day(d0);
  assert.equal(d.unmapped.length, 0); assert.equal(d.pos.find(p => p.name === 'Чизбургер').qty, 4);
  assert.equal(d.items.find(i => i.name === 'Сыр Чеддер').expected, 5000 - 120);
});
test('11: фиксация дня и «Дополнение»', () => {
  const d0 = mskDay(T);
  assert.throws(() => S.confirm(mskDay(T - 5 * 86400e3)), /нет оплаченных/);
  S.confirm(d0); S.confirm(d0);
  let d = S.day(d0); assert.equal(d.status, 'entered'); assert.equal(d.supplement, null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM shift_audit WHERE action=?').get('День внесён в POS').n, 1, 'повторное «Внесено» ничего не меняет');
  const frozen = JSON.stringify(d.pos);
  order([L('Латте', 1, ['M'])], T);
  d = S.day(d0);
  assert.equal(JSON.stringify(d.pos), frozen, 'замороженная сводка не меняется');
  assert.deepEqual(d.supplement.lines.map(l => [l.name, l.qty]), [['Латте', 1]]);
  S.mapSet({ item: 'Латте', variant: 'M', productId: prodId('Эспрессо'), mult: 1, who: 'Тест' });   // смена соответствия не трогает снимок
  assert.equal(JSON.stringify(S.day(d0).pos), frozen);
  S.mapSet({ item: 'Латте', variant: 'M', productId: prodId('Латте'), mult: 1, who: 'Тест' });
  S.confirm(d0); d = S.day(d0);
  assert.equal(d.supplement, null); assert.equal(d.pos.find(p => p.name === 'Латте').qty, 6);
  order([L('Латте', 1, ['M'])], T, 4);   // отмена после фиксации не меняет ничего, пока заказ не был учтён
  assert.equal(S.day(d0).supplement, null);
  S.reopen(d0, 'Тест'); assert.equal(S.day(d0).status, 'draft');
});
test('10: заказ до новой загрузки не уменьшает ожидаемый остаток; сверка', () => {
  const before = S.day(mskDay(T)).items.find(i => i.name === 'Сыр Чеддер').expected;
  T += 3600e3;
  const rows = stockRows(); rows[2] = ['Капуста', 'Ингредиент', 'г', -1859.83825, 'кг', 'Овощи'];
  rows.find(r => r[0] === 'Сыр Чеддер')[3] = 4000;   // фактически меньше ожидаемого
  const r = up('остатки-restik-09.12.2026.xlsx', rows);
  assert.equal(r.dup, undefined);
  const d = S.day(mskDay(T - 3600e3));
  const row = d.recon.find(x => x.name === 'Сыр Чеддер');
  assert.ok(row, 'расхождение показано');
  assert.equal(row.fact, 4000); assert.equal(row.expected, before);
  order([L('Латте', 1, ['M'])], T - 1800e3);   // до загрузки следующего снимка не учитывается в ожидании после него
  const latte = S.day(mskDay(T)).items.find(i => i.name === 'Латте');
  assert.ok(latte.used > 0 && latte.expected === latte.stock, 'заказ до снимка не уменьшает ожидаемый остаток после него');
});
test('12: часовой пояс (23:50 МСК = 20:50 UTC)', () => {
  const t1 = Date.UTC(2026, 11, 7, 20, 50), t2 = Date.UTC(2026, 11, 7, 21, 10);
  assert.equal(mskDay(t1), '2026-12-07'); assert.equal(mskDay(t2), '2026-12-08');
  const [a, b] = S.dayRange('2026-12-07'); assert.ok(t1 >= a && t1 < b && t2 >= b);
  assert.throws(() => S.day('2999-01-01'), /Будущие/); assert.throws(() => S.day('2026-13-40'), /дата/);
});
test('14: CSV — cp1251 с ;, запятыми и utf-8 с запятыми', () => {
  const xl = R.parseStock(xlsx([H, ['Капуста', 'Ингредиент', 'г', -1859.83825, 'кг', 'Овощи'], ['Сыр', 'Товар', 'шт', 1297, 'шт', '']]) && R.readTable(xlsx([H, ['Капуста', 'Ингредиент', 'г', -1859.83825, 'кг', 'Овощи'], ['Сыр', 'Товар', 'шт', 1297, 'шт', '']]), 'a.xlsx'));
  const txt = ['Позиция;Тип позиции;Ед. изм. позиции;Остаток;Ед. изм. остатка;Категория', 'Капуста;Ингредиент;г;-1859,83825;кг;Овощи', 'Сыр;Товар;шт;"1 297";шт;'].join('\r\n');
  const win = Buffer.from(txt.split('').map(c => { const code = c.charCodeAt(0); return code < 128 ? code : code === 0x401 ? 0xa8 : code === 0x451 ? 0xb8 : code - 0x410 + 0xc0; }));
  const a = R.parseStock(R.readTable(win, 'o.csv'));
  assert.deepEqual(a.items.map(i => [i.name, i.milli, i.unit]), xl.items.map(i => [i.name, i.milli, i.unit]));
  const txt2 = txt.replace(/;/g, ',').replace('-1859,83825', '"-1859,83825"').replace('"1 297"', '"1 297"');
  const b = R.parseStock(R.readTable(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(txt2)]), 'o.csv'));
  assert.deepEqual(b.items.map(i => [i.name, i.milli]), xl.items.map(i => [i.name, i.milli]));
});
