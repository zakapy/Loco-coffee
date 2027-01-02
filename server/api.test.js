'use strict';
/* Проверки по найденным багам (docs/bugs.md): настоящий сервер на временной базе, SMS не отправляются. */
const test = require('node:test'), assert = require('node:assert'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loco-test-'));
Object.assign(process.env, { DB_FILE: path.join(dir, 'loco.db'), SMS_DRY_RUN: '1', APP_SECRET: 'test-secret-0123456789', STAFF_LOGIN: 'anya', STAFF_PASSWORD: 'staff-test-1', OWNER_LOGIN: 'owner', OWNER_PASSWORD: 'owner-test-12', TRUST_PROXY: '1', SMS_TOTAL_DAILY: '45', SMS_IP_HOURLY: '30' });
const server = require('./server'), db = require('./db');
let base, owner, staff, nPhone = 0;
const call = async (p, body, { tk, ip = '10.0.0.1', raw } = {}) => {
  const r = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(tk ? { Authorization: 'Bearer ' + tk } : {}) }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, ...j };
};
const line = (n, unit, opts) => ({ n, qty: 1, unit, opts: opts.map(t => ({ t, p: 0 })) });
const order = (l, o = {}, c) => call('/api/orders/create', { lines: [l], sum: l.unit, spent: 0, paid: l.unit, table: '2', pay: 'cash', ...o }, c);
const place = async p => { const s = await call('/api/shop'); const r = await call('/api/shop/save', { base: s.ver, fields: { place: { ...s.place, ...p } } }, { tk: owner }); assert.equal(r.s, 200); };
async function register(phone, ip, birth = '') {
  const d = await call('/api/legal');
  const a = await call('/api/auth/send-code', { phone, name: 'Тест', birth, agree: true, terms: true, cv: d.consent.version, pv: d.policy.version, tv: d.terms.version }, { ip });
  assert.equal(a.s, 200, a.error); return call('/api/auth/verify', { phone, code: a.devCode }, { ip });
}
test.before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + server.address().port;
  owner = (await call('/api/staff/login', { login: 'owner', password: 'owner-test-12' })).token; staff = (await call('/api/staff/login', { login: 'anya', password: 'staff-test-1' })).token;
  assert.ok(owner && staff);
  const s = await call('/api/shop'); assert.deepEqual([s.place.from, s.place.to, s.place.limit, s.place.geo], [8, 19, true, true]);   // часы, которые назвал владелец
  await place({ limit: false });   // дальше тесты не зависят от времени суток
});
test.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });

test('BUG-002: комментарии .env не становятся паролями, без секрета сервер не стартует', () => {
  const src = fs.readFileSync(path.join(__dirname, 'env.js'), 'utf8'), env = {};
  vm.runInNewContext(src, { process: { env }, __dirname, require: m => m === 'node:fs' ? { readFileSync: () => fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8') + '\nQ="a # b"  # c\nW=x#y\n' } : require(m) });
  for (const k of ['APP_SECRET', 'STAFF_PASSWORD', 'OWNER_PASSWORD', 'OWNER_SETUP_WORD', 'SMSAERO_API_KEY']) assert.equal(env[k], '', k);
  assert.deepEqual([env.PORT, env.Q, env.W, env.SMSAERO_SIGN], ['3000', 'a # b', 'x#y', 'SMS Aero']);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'server.js')], { env: { PATH: process.env.PATH, APP_SECRET: '', SMS_DRY_RUN: '0', DB_FILE: path.join(dir, 'x.db'), PORT: '0' }, timeout: 8000, encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stderr, /APP_SECRET/);
});
test('BUG-003: русские буквы целы, когда запрос рвётся посреди буквы', async () => {
  const b = Buffer.from(JSON.stringify({ title: 'Капучино', body: 'ё'.repeat(50) })), port = server.address().port;
  await new Promise((ok, no) => { const c = net.connect(port, '127.0.0.1', async () => {
    c.setNoDelay(true); c.write(`POST /api/admin/news/add HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${owner}\r\nContent-Length: ${b.length}\r\n\r\n`);
    for (let i = 0; i < b.length; i += 13) { c.write(b.subarray(i, i + 13)); await new Promise(r => setTimeout(r, 4)); } }); c.on('data', () => {}); c.on('end', ok); c.on('error', no); });
  const n = (await call('/api/news')).news[0]; assert.equal(n.title, 'Капучино'); assert.equal(n.body, 'ё'.repeat(50));
  assert.equal((await call('/api/pay/webhook', 'null', { raw: true })).s, 400);
});
test('BUG-004: цена и состав проверяются с первого дня', async () => {
  assert.equal((await order(line('Капучино', 200, ['250 мл']))).s, 200);
  assert.equal((await order(line('Капучино', 1, ['250 мл']))).s, 409);
  assert.equal((await order(line('Вертолёт', 200, []))).s, 409);
  assert.equal((await order(line('Капучино', 200, ['350 мл']))).s, 409);
  assert.equal((await order(line('Капучино', 200, ['250 мл', 'Золотая крошка']))).s, 409);
  assert.equal((await order(line('Капучино', 430, ['350 мл', 'Молоко: кокосовое', 'Сироп: ваниль', 'Сахар: 2 ложки', 'Корица']))).s, 409);
  assert.equal((await order(line('Капучино', 380, ['350 мл', 'Молоко: кокосовое', 'Сироп: ваниль', 'Сахар: 2 ложки', 'Корица']))).s, 200);
  assert.equal((await order(line('Яблочный пунш', 0, []), { sum: 1, paid: 1 })).s, 400);
});
test('все продаваемые позиции стартового меню сервер принимает по цене приложения', async () => {
  const ctx = { window: {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, location: { protocol: 'file:', pathname: '/' }, document: {}, crypto, console };
  vm.createContext(ctx); vm.runInContext(['seed', 'core'].map(f => fs.readFileSync(path.join(__dirname, '..', 'js', f + '.js'), 'utf8')).join('\n') + `
    ;out=JSON.stringify((S=>S.items.flatMap(i=>i.vs.flatMap((v,vi)=>v.p>0?[0,1].map(full=>{const l=newLine(i);l.vi=vi;if(full){l.milk=1;l.syr=[0,3];l.sugar=1;l.cin=true;l.ex=extrasFor(S,i).map(e=>e.id)}return {n:i.n,qty:1,unit:unitPrice(S,l),opts:lineOpts(S,l)}}):[])))(seedShop()))`, ctx);
  const all = JSON.parse(ctx.out); assert.ok(all.length > 100);
  for (let i = 0; i < all.length; i += 30) { const lines = all.slice(i, i + 30), sum = lines.reduce((a, l) => a + l.unit, 0); const r = await call('/api/orders/create', { lines, sum, spent: 0, paid: sum, table: 'take', pay: 'cash' }, { ip: '10.0.7.1' }); assert.equal(r.s, 200, r.error); }
});
test('выключенную добавку сервер не принимает', async () => {
  const s = await call('/api/shop', undefined, { tk: owner }), mods = { ...s.mods, extras: s.mods.extras.map(e => e.id === 'ice' ? { ...e, off: 1 } : e) };
  assert.equal((await order(line('Капучино', 260, ['250 мл', 'Стакан со льдом']))).s, 200);
  assert.equal((await call('/api/shop/save', { base: s.ver, fields: { mods } }, { tk: owner })).s, 200);
  assert.equal((await order(line('Капучино', 260, ['250 мл', 'Стакан со льдом']))).s, 409);
});
test('BUG-006: удаление карты не даёт бонусы второй раз', async () => {
  const n = new Date(Date.now() + 3 * 3600e3), birth = `1990-${String(n.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(28, n.getUTCDate())).padStart(2, '0')}`, ip = '10.0.6.1', ph = '79005550001';
  const a = await register(ph, ip, birth); assert.equal(a.user.bonus, 200);
  assert.equal((await call('/api/me/erase', {}, { tk: a.token, ip })).s, 200);
  const b = await register(ph, ip, birth); assert.equal(b.user.bonus, 0); assert.equal(b.hist.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bonus_marks WHERE ph LIKE ?').get('%9005550001%').n, 0);   // самого номера в отметке нет
  assert.equal((await register('79005550002', ip, birth)).user.bonus, 200);
});
test('BUG-007: проверка места: выключатель, две кофейни, без координат никого не блокирует', async () => {
  const L = line('Капучино', 200, ['250 мл']), at = (lat, lon) => ({ geo: { lat, lon, acc: 20 } }), c = { ip: '10.0.8.1' };
  assert.equal((await order(L, {}, c)).s, 200);   // включена, но координаты ещё не заданы
  await place({ geo: true, points: [{ addr: 'А', lat: 10, lon: 20 }, { addr: 'Б', lat: 11, lon: 21 }, { id: 7, addr: '', lat: null, lon: null }] });
  assert.equal((await order(L, at(10, 20), c)).code, 'shop');   // открыто две: без выбора заказ не принимаем
  assert.equal((await order(L, { shop: 7, ...at(10, 20) }, c)).code, 'shop');   // ещё без адреса
  assert.equal((await order(L, { shop: 1, ...at(55.75, 37.62) }, c)).s, 403); assert.equal((await order(L, { shop: 1 }, c)).s, 403); assert.equal((await order(L, { shop: 2, ...at(10, 20) }, c)).s, 403);
  assert.equal((await order(L, { shop: 1, ...at(10.0003, 20) }, c)).s, 200); assert.equal((await order(L, { shop: 2, ...at(11, 21.0003) }, c)).s, 200);
  await place({ geo: false, points: [{ id: 1, addr: 'А', lat: null, lon: null }, { id: 2, addr: 'Б', lat: null, lon: null, tables: 3 }] });
  const o = await order(L, { shop: 2, table: '3' }, c); assert.equal(o.s, 200);
  assert.equal((await call('/api/staff/orders', {}, { tk: staff })).orders.find(x => x.id === o.id).shop, 2);   // бариста видит, чей это заказ
  assert.equal((await order(L, { shop: 2, table: '4' }, c)).s, 400); assert.equal((await order(L, { shop: 1, table: '4' }, c)).s, 200);   // столы у каждой свои
  await place({ points: [{ id: 1, addr: 'А', lat: null, lon: null }, { id: 2, addr: '', lat: null, lon: null }] });
  assert.equal((await order(L, {}, c)).s, 200); assert.equal((await order(L, { shop: 2 }, c)).code, 'shop');
  const s = await call('/api/shop'); assert.equal((await call('/api/shop/save', { base: s.ver, fields: { place: { points: [{ addr: 'x', lat: 500, lon: 1 }] } } }, { tk: owner })).s, 400);
});
test('часы приёма 8–19 по Москве', async () => {
  const h = Math.floor((Date.now() / 3600e3 + 3) % 24); await place({ limit: true, from: (h + 2) % 24, to: (h + 3) % 24 || 24 });
  assert.equal((await order(line('Капучино', 200, ['250 мл']))).code, 'closed'); await place({ limit: false, from: 8, to: 19 });
});
test('BUG-008: бариста не затирает цену владельца, правки владельца не теряются', async () => {
  let s = await call('/api/shop'); const id = s.items.find(i => i.n === 'Капучино').id, stale = s.ver, items = s.items.map(i => i.id === id ? { ...i, vs: i.vs.map((v, k) => k ? v : { ...v, p: 250 }) } : i);
  assert.equal((await call('/api/shop/save', { base: s.ver, fields: { items } }, { tk: owner })).s, 200);
  assert.equal((await call('/api/shop/save', { patch: [{ id, stop: { 1: 1 } }] }, { tk: staff })).s, 200);
  s = await call('/api/shop'); let it = s.items.find(i => i.id === id); assert.deepEqual([it.on, it.off, it.vs[0].p], [1, [1], 250]);
  assert.equal((await call('/api/shop/save', { base: stale, fields: { items } }, { tk: owner })).code, 'ver');
  assert.equal((await call('/api/shop/save', { fields: { items } }, { tk: staff })).s, 403);
  await call('/api/shop/save', { patch: [{ id, stop: { 1: 0 }, p: { 0: 200 } }] }, { tk: staff });
  s = await call('/api/shop'); it = s.items.find(i => i.id === id); assert.deepEqual(it.off, []);
});
test('BUG-009: пауза только с правом pause; без прав нет и цен', async () => {
  const id = db.prepare("SELECT id FROM staff WHERE login='anya'").get().id, item = (await call('/api/shop')).items[0].id;
  await call('/api/admin/staff/update', { id, perms: { stop: true } }, { tk: owner });
  assert.equal((await call('/api/staff/pause', { on: true, reason: 'x' }, { tk: staff })).s, 403);
  assert.equal((await call('/api/shop/save', { patch: [{ id: item, p: { 0: 1 } }] }, { tk: staff })).s, 403);
  await call('/api/admin/staff/update', { id, perms: { stop: true, pause: true } }, { tk: owner });
  assert.equal((await call('/api/staff/pause', { on: true, reason: 'x' }, { tk: staff })).s, 200); assert.equal((await call('/api/staff/pause', { on: false }, { tk: staff })).s, 200);
});
test('BUG-001 и BUG-010: панель принимает QR карты, резервный код срабатывает один раз', async () => {
  const u = await register('79005550003', '10.0.10.1'), codes = (await call('/api/qr/reserve', undefined, { tk: u.token })).codes;
  const re = /if\(\/(\^LC1[^/]*)\/\.test\(txt\)\)/.exec(fs.readFileSync(path.join(__dirname, '..', 'staff', 'index.html'), 'utf8')); assert.ok(re); assert.match(codes[0], new RegExp(re[1]));
  assert.equal((await call('/api/staff/lookup', { qr: codes[0] }, { tk: staff })).s, 200);
  db.prepare('UPDATE qr_used SET used_at=used_at-?').run(2 * 3600e3); await call('/api/staff/lookup', { qr: codes[1] }, { tk: staff });
  assert.equal((await call('/api/staff/lookup', { qr: codes[0] }, { tk: staff })).s, 409);
});
test('BUG-011: гости одного Wi-Fi не мешают друг другу', async () => {
  const L = line('Капучино', 200, ['250 мл']); for (let i = 0; i < 12; i++) assert.equal((await order(L, {}, { ip: '10.0.11.1' })).s, 200);
  const u = await register('79005550004', '10.0.11.1'), r = []; for (let i = 0; i < 9; i++) r.push((await order(L, {}, { tk: u.token, ip: '10.0.11.1' })).s);
  assert.deepEqual([r.filter(x => x === 200).length, r[8]], [8, 429]);
});
test('BUG-012: битые адреса получают ответ', async () => {
  for (const p of ['/%zz', '/uploads/%', '/docs/mockups/directions.html']) { const r = await fetch(base + p, { signal: AbortSignal.timeout(3000) }); assert.equal(r.status, p[1] === 'd' ? 404 : 400); }
  const raw = await new Promise((ok, no) => { const c = net.connect(server.address().port, '127.0.0.1', () => c.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); let s = ''; c.setTimeout(3000, () => no(new Error('нет ответа'))); c.on('data', d => { s += d; }); c.on('end', () => ok(s)); });
  assert.match(raw, /^HTTP\/1\.1 400/);
});
test('стоп-лист и пауза у каждой кофейни свои', async () => {
  const L = line('Капучино', 200, ['250 мл']), c = { ip: '10.0.13.1' }, was = (await call('/api/shop')).place.points, id = (await call('/api/shop')).items.find(i => i.n === 'Капучино').id;
  await place({ points: [{ id: 1, addr: 'А', lat: null, lon: null }, { id: 2, addr: 'Б', lat: null, lon: null }] });
  const save = stop => call('/api/shop/save', { patch: [{ id, stop }] }, { tk: staff });
  assert.equal((await save({ 2: 1 })).s, 200);
  assert.equal((await order(L, { shop: 2 }, c)).code, 'menu'); assert.equal((await order(L, { shop: 1 }, c)).s, 200);
  assert.equal((await save({ 9: 1 })).s, 400);   // такой кофейни нет
  await save({ 2: 0 }); assert.equal((await order(L, { shop: 2 }, c)).s, 200);
  const pz = (on, shop) => call('/api/staff/pause', { on, shop, reason: 'x' }, { tk: staff });
  assert.equal((await pz(true)).code, 'shop');   // открыто две: нужно указать, какую остановить
  assert.equal((await pz(true, 1)).s, 200); assert.deepEqual(Object.keys((await call('/api/pause')).pauses), ['1']);
  assert.equal((await order(L, { shop: 1 }, c)).code, 'pause'); assert.equal((await order(L, { shop: 2 }, c)).s, 200);
  await pz(true, 2); await pz(false, 1); assert.deepEqual(Object.keys((await call('/api/pause')).pauses), ['2']);
  await place({ points: [{ id: 1, addr: 'А', lat: null, lon: null }] }); assert.deepEqual((await call('/api/pause')).pauses, {});   // кофейню удалили: её пауза не остаётся
  await place({ points: was });
});
test('BUG-016: несуществующий стол', async () => { const L = line('Капучино', 200, ['250 мл']); assert.equal((await order(L, { table: '7' })).s, 400); await place({ tables: 8 }); assert.equal((await order(L, { table: '7' })).s, 200); });
test('X-Forwarded-For от клиента не обходит блокировку входа', async () => {
  let r; for (let i = 0; i < 6; i++) r = await call('/api/staff/login', { login: 'owner', password: 'x' }, { ip: `1.2.3.${i}, 10.9.9.9` }); assert.equal(r.s, 429);
});
test('заказ проходит до выдачи и приносит бонусы', async () => {
  const u = await register('79005550005', '10.0.12.1'), o = await order(line('Капучино', 200, ['250 мл']), {}, { tk: u.token, ip: '10.0.12.1' });
  for (const st of [1, 2, 3]) assert.equal((await call('/api/staff/orders/set', { id: o.id, st }, { tk: staff })).st, st);
  assert.equal((await call('/api/me', undefined, { tk: u.token })).user.bonus, 106);
});
test('BUG-005: лимит SMS по адресу и общий за сутки', async () => {
  const d = await call('/api/legal'), send = ip => call('/api/auth/send-code', { phone: '7901' + String(1e6 + ++nPhone).padStart(7, '0'), name: 'Тест', agree: true, cv: d.consent.version, pv: d.policy.version }, { ip });
  let ok = 0; for (let i = 0; i < 40; i++) if ((await send('10.0.5.1')).s === 200) ok++; assert.equal(ok, 30);
  ok = 0; for (let i = 0; i < 40; i++) if ((await send('10.0.5.' + (10 + i))).s === 200) ok++; assert.equal(db.prepare('SELECT COUNT(*) n FROM probes').get().n, 45); assert.ok(ok < 15);
});
test('слияние правок владельца с чужими', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), ctx = {}; vm.createContext(ctx);
  vm.runInContext(src.slice(src.indexOf('function itemsPatch'), src.indexOf('const shSnap=')) + ';g=JSON.stringify([merge3([{id:1,on:1,p:5},{id:2,on:1}],[{id:1,on:1,p:9},{id:3}],[{id:1,on:0,p:5},{id:2,on:1},{id:4}]),itemsPatch([{id:1,on:1,vs:[{p:5}]}],[{id:1,on:1,off:[2],vs:[{p:6}]}])])', ctx);
  assert.deepEqual(JSON.parse(ctx.g), [[{ id: 1, on: 0, p: 9 }, { id: 3 }, { id: 4 }], [{ id: 1, stop: { 2: 1 }, p: { 0: 6 } }]]);
});
