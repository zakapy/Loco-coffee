'use strict';
/* Раздел «Смена»: продажи за день из заказов приложения → список для Restik POS и расход продуктов по составам Restik.
   Все количества в базовых единицах (граммы, миллилитры, штуки) хранятся целыми тысячными, без float. */
const crypto = require('node:crypto');
const R = require('./restik');

const MSK = 3 * 3600e3, DAY = 86400e3;
const MAX_FILE = 20e6;
const THRESH_PCT = 0.05, THRESH_ABS = { GRAM: 50e3, MILLILITER: 50e3, UNIT: 1e3 };   // порог сверки: больше 5 % и больше 50 г/мл (1 шт)
const SEP = '\u0001';

class ShiftError extends Error { constructor(s, m, extra) { super(m); this.status = s; this.extra = extra; } }

const pad = n => String(n).padStart(2, '0');
const mskDate = t => { const d = new Date(t + MSK); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); };
function dayRange(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) throw new ShiftError(400, 'Некорректная дата');
  const a = Date.UTC(+m[1], +m[2] - 1, +m[3]) - MSK;
  if (mskDate(a) !== date) throw new ShiftError(400, 'Некорректная дата');
  return [a, a + DAY];
}
const num = milli => milli / 1000;

function createShift(db, { now = Date.now, getSetting }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS restik_products(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, product_type TEXT NOT NULL,
  unit TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', sells_by_ingredients INTEGER, placeholder INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS restik_recipes(
  product_id INTEGER NOT NULL REFERENCES restik_products(id), ingredient_id INTEGER NOT NULL REFERENCES restik_products(id),
  qty INTEGER NOT NULL, PRIMARY KEY(product_id, ingredient_id));
CREATE TABLE IF NOT EXISTS stock_snapshots(
  id INTEGER PRIMARY KEY AUTOINCREMENT, taken_at INTEGER NOT NULL, source_file TEXT, uploaded_by TEXT, file_sha256 TEXT NOT NULL, rows INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS stock_items(
  snapshot_id INTEGER NOT NULL REFERENCES stock_snapshots(id), product_id INTEGER NOT NULL REFERENCES restik_products(id),
  qty INTEGER NOT NULL, expected_qty INTEGER, PRIMARY KEY(snapshot_id, product_id));
CREATE TABLE IF NOT EXISTS menu_mapping(
  app_item TEXT NOT NULL, app_variant TEXT NOT NULL DEFAULT '', restik_product_id INTEGER NOT NULL REFERENCES restik_products(id),
  qty_multiplier REAL NOT NULL DEFAULT 1, PRIMARY KEY(app_item, app_variant));
CREATE TABLE IF NOT EXISTS shift_reports(
  report_date TEXT PRIMARY KEY, status TEXT NOT NULL, entered_in_pos_at INTEGER, entered_by TEXT, lines_json TEXT, src_json TEXT,
  snapshot_id INTEGER, supp_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS restik_uploads(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, name TEXT, kind TEXT, sha TEXT, rows INTEGER, dish TEXT, by TEXT, warnings TEXT);
CREATE TABLE IF NOT EXISTS shift_audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT, action TEXT NOT NULL, details TEXT);
CREATE INDEX IF NOT EXISTS stock_snap_at ON stock_snapshots(taken_at);`);

  const audit = (who, action, details) => db.prepare('INSERT INTO shift_audit(at,who,action,details) VALUES(?,?,?,?)').run(now(), who || '', action, details || '');
  const tx = fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* уже откатилось */ } throw e; } };

  /* ---------- заказы приложения → строки «позиция + вариант» ---------- */
  const menuItems = () => { try { const a = JSON.parse(getSetting('shop:items', 'null')); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
  function variantOf(items, line) {
    const it = items.find(i => i && i.n === line.n);
    const texts = (line.opts || []).map(o => (typeof o === 'string' ? o : o && o.t) || '');
    if (!it || !Array.isArray(it.vs)) return { variant: '', mods: texts };
    const v = it.vs.find(x => x && x.l && texts.includes(x.l)) || it.vs[0] || {};
    const variant = v.l || '';
    return { variant, mods: texts.filter(t => t && t !== variant) };
  }
  /* заказы в окне (from, to]: всё, кроме отменённых */
  function srcFor(from, to, incl = false) {
    const rows = db.prepare(`SELECT id, lines FROM orders WHERE st<>4 AND created_at ${incl ? '>=' : '>'} ? AND created_at < ?`).all(from, to);
    const items = menuItems(), src = new Map(), orderIds = new Set();
    for (const o of rows) {
      let ls; try { ls = JSON.parse(o.lines); } catch (e) { continue; }
      if (!Array.isArray(ls)) continue;
      for (const l of ls) {
        const qty = Math.round(+l.qty);
        if (!l || !l.n || !(qty > 0)) continue;
        const { variant, mods } = variantOf(items, l), key = l.n + SEP + variant;
        let r = src.get(key);
        if (!r) src.set(key, r = { item: l.n, variant, qty: 0, orders: new Set(), mods: new Map() });
        r.qty += qty; r.orders.add(o.id); orderIds.add(o.id);
        for (const m of mods) r.mods.set(m, (r.mods.get(m) || 0) + qty);
      }
    }
    return { src, orders: orderIds.size };
  }

  /* ---------- сопоставление, состав, расход ---------- */
  const loadMap = () => {
    const m = new Map();
    for (const r of db.prepare('SELECT m.app_item i, m.app_variant v, m.restik_product_id pid, m.qty_multiplier k, p.name, p.category cat FROM menu_mapping m JOIN restik_products p ON p.id=m.restik_product_id').all())
      m.set(r.i + SEP + r.v, { pid: r.pid, k: r.k, name: r.name, cat: r.cat });
    return m;
  };
  const mapped = (map, r) => map.get(r.item + SEP + r.variant) || map.get(r.item + SEP + '') || null;

  function loadProducts() {
    const P = new Map();
    for (const p of db.prepare('SELECT * FROM restik_products').all()) P.set(p.id, p);
    const rec = new Map();
    for (const r of db.prepare('SELECT product_id, ingredient_id, qty FROM restik_recipes').all()) { if (!rec.has(r.product_id)) rec.set(r.product_id, []); rec.get(r.product_id).push(r); }
    return { P, rec };
  }

  /* src (позиции приложения) → {pos: позиции для POS, unmapped, cons: расход (тысячные), warnings} */
  function calc(src, ctx = {}) {
    const map = ctx.map || loadMap(), { P, rec } = ctx.prod || loadProducts();
    const pos = new Map(), unmapped = [], cons = new Map(), warnings = new Set();
    for (const r of src.values()) {
      const m = mapped(map, r);
      if (!m) { unmapped.push(r); continue; }
      const q = r.qty * m.k;
      let o = pos.get(m.pid);
      if (!o) pos.set(m.pid, o = { id: m.pid, name: m.name, category: m.cat || '', qty: 0, mods: new Map() });
      o.qty += q;
      for (const [t, n] of r.mods) o.mods.set(t, (o.mods.get(t) || 0) + n);
      const p = P.get(m.pid), rs = rec.get(m.pid) || [], sbi = p ? p.sells_by_ingredients : null;
      if (p && sbi !== 0 && rs.length) for (const x of rs) cons.set(x.ingredient_id, (cons.get(x.ingredient_id) || 0) + Math.round(x.qty * q));
      else {
        if (p && !rs.length && (sbi === 1 || p.product_type === 'DISH')) warnings.add(`У блюда «${p.name}» нет состава: списана сама позиция. Загрузите состав блюда`);
        cons.set(m.pid, (cons.get(m.pid) || 0) + Math.round(q * 1000));
      }
    }
    return { pos, unmapped, cons, warnings: [...warnings] };
  }

  const latestSnap = () => db.prepare('SELECT * FROM stock_snapshots ORDER BY id DESC LIMIT 1').get() || null;

  /* ---------- загрузка файлов ---------- */
  function upsertProduct(name, type, unit, cat, ph) {
    const key = R.nameKey(name), cur = db.prepare('SELECT * FROM restik_products WHERE name_key=?').get(key);
    if (cur) return cur.id;
    return Number(db.prepare('INSERT INTO restik_products(name,name_key,product_type,unit,category,placeholder) VALUES(?,?,?,?,?,?)').run(R.cleanName(name), key, type, unit, cat || '', ph ? 1 : 0).lastInsertRowid);
  }

  function upload({ name, buf, kind, dishName, who }) {
    if (!Buffer.isBuffer(buf) || !buf.length) throw new R.FileError(R.BAD_FILE);
    if (buf.length > MAX_FILE) throw new R.FileError('Файл больше 20 МБ');
    const rows = R.readTable(buf, name), parsed = R.parseAny(rows, kind), sha = crypto.createHash('sha256').update(buf).digest('hex'), t = now();
    const fname = String(name || '').replace(/^.*[\\/]/, '').slice(0, 200);
    const warnings = parsed.warnings.slice();
    if (parsed.kind === 'stock') {
      const dup = db.prepare('SELECT id, taken_at FROM stock_snapshots WHERE file_sha256=?').get(sha);
      if (dup) return { ok: true, dup: true, kind: 'stock', rows: parsed.rows, warnings: [], message: 'Этот файл остатков уже загружен, повторно не добавлен' };
      return tx(() => {
        const prev = latestSnap(), ids = new Map();
        for (const it of parsed.items) {
          const cur = db.prepare('SELECT id FROM restik_products WHERE name_key=?').get(it.key);
          if (cur) { db.prepare('UPDATE restik_products SET product_type=?, unit=?, category=?, placeholder=0 WHERE id=?').run(it.type, it.unit, it.category, cur.id); ids.set(it.key, cur.id); }
          else ids.set(it.key, upsertProduct(it.name, it.type, it.unit, it.category, false));
        }
        const exp = prev ? consumeRange(prev.taken_at, t) : new Map(), prevQty = new Map();
        if (prev) for (const r of db.prepare('SELECT product_id, qty FROM stock_items WHERE snapshot_id=?').all(prev.id)) prevQty.set(r.product_id, r.qty);
        const sid = Number(db.prepare('INSERT INTO stock_snapshots(taken_at,source_file,uploaded_by,file_sha256,rows) VALUES(?,?,?,?,?)').run(t, fname, who || '', sha, parsed.rows).lastInsertRowid);
        const ins = db.prepare('INSERT INTO stock_items(snapshot_id,product_id,qty,expected_qty) VALUES(?,?,?,?)');
        for (const it of parsed.items) {
          const pid = ids.get(it.key);
          ins.run(sid, pid, it.milli, prevQty.has(pid) ? prevQty.get(pid) - (exp.get(pid) || 0) : null);
        }
        db.prepare('INSERT INTO restik_uploads(at,name,kind,sha,rows,dish,by,warnings) VALUES(?,?,?,?,?,?,?,?)').run(t, fname, 'stock', sha, parsed.rows, '', who || '', JSON.stringify(warnings));
        audit(who, 'Загрузка остатков', `${fname}: ${parsed.rows} позиций`);
        return { ok: true, kind: 'stock', rows: parsed.rows, warnings, message: `Остатки загружены: ${parsed.rows} позиций` };
      });
    }
    const dish = R.cleanName(dishName) || R.dishFromFilename(name);
    if (!dish) throw new R.FileError('Не удалось определить название блюда. Впишите его в поле «Название блюда»');
    const isPre = kind === 'prepack';
    return tx(() => {
      const pid = upsertProduct(dish, isPre ? 'PREPACK' : 'DISH', 'UNIT', '', true), self = db.prepare('SELECT * FROM restik_products WHERE id=?').get(pid);
      if (self.placeholder && isPre) db.prepare("UPDATE restik_products SET product_type='PREPACK' WHERE id=?").run(pid);
      db.prepare('DELETE FROM restik_recipes WHERE product_id=?').run(pid);
      const ins = db.prepare('INSERT INTO restik_recipes(product_id,ingredient_id,qty) VALUES(?,?,?)');
      for (const l of parsed.lines) {
        let ing = db.prepare('SELECT * FROM restik_products WHERE name_key=?').get(l.key);
        if (ing && ing.id === pid) throw new R.FileError(`Блюдо «${dish}» входит в собственный состав (ингредиент «${l.name}»)`);
        if (!ing) {
          const id = upsertProduct(l.name, 'INGREDIENT', l.unit, '', true);
          ing = { id };
          warnings.push(`Ингредиента «${l.name}» нет на складе: создана заглушка, загрузите свежий файл остатков`);
        } else if (ing.unit !== l.unit && ing.placeholder) db.prepare('UPDATE restik_products SET unit=? WHERE id=?').run(l.unit, ing.id);
        else if (ing.unit !== l.unit) throw new R.FileError(`Единица ингредиента «${l.name}» не совпадает со складской (масса, объём или штуки)`);
        ins.run(pid, ing.id, l.milli);
      }
      const t = now();
      db.prepare('INSERT INTO restik_uploads(at,name,kind,sha,rows,dish,by,warnings) VALUES(?,?,?,?,?,?,?,?)').run(t, fname, isPre ? 'prepack' : 'recipe', sha, parsed.rows, dish, who || '', JSON.stringify(warnings));
      audit(who, isPre ? 'Загрузка состава полуфабриката' : 'Загрузка состава блюда', `${dish}: ${parsed.rows} ингредиентов (${fname})`);
      return { ok: true, kind: isPre ? 'prepack' : 'recipe', dish, rows: parsed.rows, warnings, message: `Состав «${dish}» загружен: ${parsed.rows} ингредиентов` };
    });
  }

  /* расход по заказам в окне (from, to] с текущими соответствиями и составами */
  function consumeRange(from, to) {
    return calc(srcFor(from, to + 1).src).cons;
  }

  /* ---------- экран смены ---------- */
  const lineOut = o => ({ id: o.id, name: o.name, category: o.category || '', qty: Math.round(o.qty * 1000) / 1000, mods: [...(o.mods instanceof Map ? o.mods : new Map(o.mods || []))].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, n]) => ({ t, n })) });
  const sortPos = a => a.sort((x, y) => (x.category || '￿').localeCompare(y.category || '￿', 'ru') || x.name.localeCompare(y.name, 'ru'));
  const frozenSrc = j => { const m = new Map(); try { for (const r of JSON.parse(j || '[]')) m.set(r.item + SEP + r.variant, { item: r.item, variant: r.variant, qty: r.qty, orders: new Set(), mods: new Map() }); } catch (e) { /* пусто */ } return m; };

  function day(date) {
    const [a, b] = dayRange(date), today = mskDate(now());
    if (date > today) throw new ShiftError(400, 'Будущие даты недоступны');
    const { src, orders } = srcFor(a, b, true), prod = loadProducts(), map = loadMap(), ctx = { map, prod };
    const live = calc(src, ctx), rep = db.prepare('SELECT * FROM shift_reports WHERE report_date=?').get(date), entered = !!rep && rep.status === 'entered';
    /* продажи (блок B) */
    const sales = [...src.values()].map(r => {
      const m = mapped(map, r);
      return { item: r.item, variant: r.variant, qty: r.qty, orders: r.orders.size, product: m ? { id: m.pid, name: m.name, k: m.k } : null };
    }).sort((x, y) => y.qty - x.qty || x.item.localeCompare(y.item, 'ru'));
    const totalQty = sales.reduce((s, x) => s + x.qty, 0);
    /* список для POS (блок E) */
    let pos, supplement = null;
    if (entered) {
      let fl = []; try { fl = JSON.parse(rep.lines_json || '[]'); } catch (e) { /* пусто */ }
      pos = fl.map(o => ({ id: o.id, name: o.name, category: o.category || '', qty: o.qty, mods: o.mods || [] }));
      const old = frozenSrc(rep.src_json), diff = new Map();
      for (const [k, r] of src) { const d = r.qty - (old.has(k) ? old.get(k).qty : 0); if (d) diff.set(k, { item: r.item, variant: r.variant, qty: d, orders: new Set(), mods: new Map() }); }
      for (const [k, r] of old) if (!src.has(k) && r.qty) diff.set(k, { item: r.item, variant: r.variant, qty: -r.qty, orders: new Set(), mods: new Map() });
      const sp = calc(diff, ctx), sl = sortPos([...sp.pos.values()].filter(o => Math.abs(o.qty) > 1e-9).map(lineOut));
      if (sl.length || sp.unmapped.length) supplement = { status: 'Требует ввода', lines: sl, unmapped: sp.unmapped.map(r => ({ item: r.item, variant: r.variant, qty: r.qty })), total: sl.reduce((s, x) => s + x.qty, 0) };
    } else pos = [...live.pos.values()].map(lineOut);
    sortPos(pos);
    /* расход и остатки (блоки F, G) */
    const snap = latestSnap(), items = [], missing = [], sQty = new Map(), sExp = new Map();
    if (snap) for (const r of db.prepare('SELECT product_id, qty, expected_qty FROM stock_items WHERE snapshot_id=?').all(snap.id)) { sQty.set(r.product_id, r.qty); sExp.set(r.product_id, r.expected_qty); }
    const since = snap ? consumeRange(snap.taken_at, now()) : new Map();
    for (const [pid, used] of live.cons) {
      const p = prod.P.get(pid); if (!p) continue;
      const has = sQty.has(pid), fact = has ? sQty.get(pid) : null;
      items.push({ id: pid, name: p.name, unit: p.unit, used: num(used), stock: has ? num(fact) : null, expected: has ? num(fact - (since.get(pid) || 0)) : null, placeholder: !!p.placeholder });
      if (!has) missing.push(p.name);
    }
    items.sort((x, y) => x.name.localeCompare(y.name, 'ru'));
    const recon = [];
    if (snap) for (const [pid, exp] of sExp) {
      if (exp === null) continue;
      const p = prod.P.get(pid), fact = sQty.get(pid), diff = fact - exp;
      if (p && Math.abs(diff) > Math.max(THRESH_ABS[p.unit] || 50e3, Math.abs(exp) * THRESH_PCT)) recon.push({ name: p.name, unit: p.unit, expected: num(exp), fact: num(fact), diff: num(diff) });
    }
    recon.sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff));
    const uploads = db.prepare('SELECT id, at, name, kind, rows, dish, by, warnings FROM restik_uploads ORDER BY id DESC LIMIT 12').all().map(u => ({ ...u, warnings: JSON.parse(u.warnings || '[]') }));
    const warnings = [...live.warnings];
    for (const o of live.pos.values()) if (Math.abs(o.qty - Math.round(o.qty)) > 1e-9) { warnings.push(`Количество «${o.name}» дробное (${o.qty}): проверьте множитель в соответствии`); break; }
    if (!snap) warnings.push('Остатки Restik ещё не загружены: ожидаемые остатки не считаются');
    if (missing.length) warnings.push(`Нет на складе в последней загрузке: ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ' и ещё ' + (missing.length - 6) : ''}. Загрузите свежий файл остатков`);
    return {
      ok: true, date, today, status: entered ? 'entered' : 'draft', enteredAt: entered ? rep.entered_in_pos_at : null, enteredBy: entered ? rep.entered_by : null,
      snapshot: snap ? { id: snap.id, at: snap.taken_at, file: snap.source_file, rows: snap.rows } : null,
      orders, totalQty, sales, unmapped: live.unmapped.map(r => ({ item: r.item, variant: r.variant, qty: r.qty })),
      pos, posTotal: pos.reduce((s, x) => s + x.qty, 0), supplement, items, recon, uploads, warnings,
      canConfirm: !entered && sales.length > 0 && !live.unmapped.length,
    };
  }

  /* ---------- соответствия ---------- */
  function mapSet({ item, variant, productId, mult, all, who }) {
    item = String(item || '').slice(0, 200); variant = all ? '' : String(variant || '').slice(0, 200);
    if (!item) throw new ShiftError(400, 'Не указана позиция');
    if (productId === null || productId === undefined || productId === '') {
      const n = db.prepare('DELETE FROM menu_mapping WHERE app_item=? AND app_variant=?').run(item, variant).changes;
      if (n) audit(who, 'Соответствие удалено', `${item}${variant ? ' · ' + variant : ''}`);
      return { ok: true };
    }
    const p = db.prepare('SELECT id, name FROM restik_products WHERE id=?').get(+productId);
    if (!p) throw new ShiftError(404, 'Позиция Restik не найдена');
    const k = mult === undefined || mult === null || mult === '' ? 1 : +mult;
    if (!(k > 0 && k <= 1000)) throw new ShiftError(400, 'Множитель должен быть больше 0');
    db.prepare('INSERT INTO menu_mapping(app_item,app_variant,restik_product_id,qty_multiplier) VALUES(?,?,?,?) ON CONFLICT(app_item,app_variant) DO UPDATE SET restik_product_id=excluded.restik_product_id, qty_multiplier=excluded.qty_multiplier').run(item, variant, p.id, k);
    audit(who, 'Соответствие сохранено', `${item}${variant ? ' · ' + variant : ' (все размеры)'} → ${p.name}${k !== 1 ? ' × ' + k : ''}`);
    return { ok: true };
  }
  function products(q) {
    const s = R.nameKey(q || ''), order = { DISH: 0, SIMPLE: 1, PREPACK: 2, OTHER: 3, INGREDIENT: 4 };
    const out = db.prepare('SELECT id, name, name_key, product_type t, unit, category FROM restik_products').all().filter(p => !s || p.name_key.includes(s));
    out.sort((x, y) => (order[x.t] ?? 5) - (order[y.t] ?? 5) || x.name.localeCompare(y.name, 'ru'));
    return { ok: true, products: out.slice(0, 40).map(p => ({ id: p.id, name: p.name, type: p.t, category: p.category })), total: out.length };
  }

  /* ---------- фиксация дня ---------- */
  const srcJson = src => JSON.stringify([...src.values()].map(r => ({ item: r.item, variant: r.variant, qty: r.qty })));
  const linesJson = lines => JSON.stringify(lines.map(o => ({ id: o.id, name: o.name, category: o.category, qty: o.qty, mods: o.mods })));

  function confirm(date, who) {
    const d = day(date);
    if (!d.sales.length) throw new ShiftError(400, 'За этот день нет оплаченных заказов');
    return tx(() => {
      const rep = db.prepare('SELECT * FROM shift_reports WHERE report_date=?').get(date), t = now();
      if (!rep || rep.status !== 'entered') {
        if (d.unmapped.length) throw new ShiftError(409, 'Есть несопоставленные позиции: сопоставьте их с Restik перед фиксацией дня');
        const { src } = srcFor(...dayRange(date), true), snap = latestSnap();
        db.prepare('INSERT INTO shift_reports(report_date,status,entered_in_pos_at,entered_by,lines_json,src_json,snapshot_id,supp_count) VALUES(?,?,?,?,?,?,?,0) ON CONFLICT(report_date) DO UPDATE SET status=excluded.status, entered_in_pos_at=excluded.entered_in_pos_at, entered_by=excluded.entered_by, lines_json=excluded.lines_json, src_json=excluded.src_json, snapshot_id=excluded.snapshot_id, supp_count=0')
          .run(date, 'entered', t, who || '', linesJson(d.pos), srcJson(src), snap ? snap.id : null);
        audit(who, 'День внесён в POS', `${date}: ${d.pos.length} позиций, ${d.posTotal} шт`);
        return { ok: true };
      }
      const sp = d.supplement;
      if (!sp) return { ok: true, same: true };
      if (sp.unmapped.length) throw new ShiftError(409, 'В дополнении есть несопоставленные позиции: сопоставьте их с Restik');
      const { src } = srcFor(...dayRange(date), true), merged = new Map();
      for (const o of JSON.parse(rep.lines_json || '[]')) merged.set(o.id, o);
      for (const o of sp.lines) { const c = merged.get(o.id); if (c) c.qty += o.qty; else merged.set(o.id, { ...o }); }
      const lines = [...merged.values()].filter(o => Math.abs(o.qty) > 1e-9);
      db.prepare('UPDATE shift_reports SET lines_json=?, src_json=?, supp_count=supp_count+1 WHERE report_date=?').run(linesJson(lines), srcJson(src), date);
      audit(who, 'Дополнение внесено в POS', `${date}: ${sp.lines.length} позиций`);
      return { ok: true };
    });
  }
  function reopen(date, who) {
    dayRange(date);
    const n = db.prepare('DELETE FROM shift_reports WHERE report_date=?').run(date).changes;
    if (n) audit(who, 'День переоткрыт', date);
    return { ok: true, reopened: !!n };
  }

  /* ---------- CSV «Позиция;Количество» (utf-8 с BOM, формулы Excel экранируются) ---------- */
  const cell = s => { s = String(s); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  function csv(date, supp) {
    const d = day(date), lines = supp ? (d.supplement ? d.supplement.lines : []) : d.pos;
    return '﻿' + ['Позиция;Количество'].concat(lines.map(o => cell(o.name) + ';' + o.qty)).join('\r\n') + '\r\n';
  }

  return { upload, day, mapSet, products, confirm, reopen, csv, audit, consumeRange, mskDate, dayRange, ShiftError };
}

module.exports = { createShift, ShiftError, mskDate };
