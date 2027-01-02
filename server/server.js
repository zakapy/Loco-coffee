'use strict';
// Бэкенд бонусной системы: вход/регистрация по SMS-коду, QR-карта, начисление баристой.
// Запуск: node server/server.js  (Node >= 22.13, настройки — .env, см. .env.example)
require('./env');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const legal = require('./legal');
const sms = require('./smsaero');
const geo = require('./geo');
const greet = require('./greet');
const pay = require('./pay');
const { seedShop, PLACE_DEF, normPoints, ptGeo } = require('../js/seed');

const PORT = +process.env.PORT || 3000;
const envNum = (k, d) => { const v = process.env[k]; return v !== undefined && v !== '' && Number.isFinite(+v) ? +v : d; };   // 0 — тоже значение
const WELCOME_BONUS = envNum('WELCOME_BONUS', 100);
/* без своего секрета сервер не запускается: иначе QR-коды и сессии можно подделать. Запасной секрет — только для разработки (SMS_DRY_RUN=1) */
const SECRET = process.env.APP_SECRET || (process.env.SMS_DRY_RUN === '1' ? 'dev-secret-change-me' : '');
if (SECRET.length < 16 && !process.env.LOCO_BROWSER) {
  console.error('[config] APP_SECRET не задан или короче 16 символов. Впишите в .env длинную случайную строку, например: openssl rand -hex 32');
  process.exit(1);
}
const CODE_TTL = 5 * 60e3, RESEND_GAP = 150e3;    // повторная отправка кода не раньше чем через 2:30 (SMS идёт до ~1,5 мин); код живёт 5 минут; новый запрос не отменяет прежние коды
const PHONE_HOURLY = 5, PHONE_DAILY = 10;   // SMS на номер: 5 в час и 10 в сутки
const SMS_IP_HOURLY = envNum('SMS_IP_HOURLY', 30), SMS_TOTAL_DAILY = envNum('SMS_TOTAL_DAILY', 500);   // с одного адреса в час (с запасом: из одной сети Wi-Fi пользуются многие) и всего за сутки: защита баланса SMS
const PHONE_FAILS = 6;            // неверных кодов на номер за срок жизни кода
const DRY_RUN = process.env.SMS_DRY_RUN === '1'; // код возвращается в ответе, SMS не уходит (только разработка)
const MOBILE_ID = process.env.SMSAERO_MODE === 'mobile-id'; // код создаёт SMS Aero (метод mobile-id)
const CALLBACK_URL = process.env.SMSAERO_CALLBACK_URL || (process.env.PUBLIC_URL || 'http://localhost:' + PORT) + '/api/sms/callback';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
// бонусная программа (должна совпадать с настройками в приложении)
const LEVELS_DEF = { names: ['Зерно', 'Обжарка', 'Купаж', 'Резерв'], thresholds: [0, 5000, 12000, 25000], rates: [3, 5, 7, 9] };
const MAXPCT_DEF = 30;   // какую часть чека можно оплатить бонусами, %
/* условия бонусной программы задаёт владелец в админке (shop:bonus); если не заданы — значения по умолчанию */
const bonusCfg = () => { try { const r = db.prepare("SELECT v FROM settings WHERE k='shop:bonus'").get(); return r ? JSON.parse(r.v) : {}; } catch (e) { return {}; } };
const arr3 = (a, d) => Array.isArray(a) && a.length === 3 && a.every(x => Number.isFinite(+x)) ? a.map(Number) : d;
const arr4 = (a, d) => Array.isArray(a) && a.length === 4 && a.every(x => Number.isFinite(+x)) ? a.map(Number) : d;
const pctOk = x => Number.isInteger(x) && x >= 1 && x <= 100;
const LEVELS = {
  get names() { const a = bonusCfg().names; return Array.isArray(a) && a.length === 4 ? a.map(String) : LEVELS_DEF.names; },
  get thresholds() { return arr4(bonusCfg().thresholds, LEVELS_DEF.thresholds); },
  get rates() { return arr4(bonusCfg().rates, LEVELS_DEF.rates); },
};
const maxPct = () => { const v = bonusCfg().maxPct; return pctOk(v) ? v : MAXPCT_DEF; };
const bonusLimit = sum => Math.floor(sum * maxPct() / 100);   // округление вниз до рубля
const QR_TTL = 30 * 60e3, QR_RESERVE_TTL = 7 * 24 * 3600e3, QR_RESERVE_N = 10, TICKET_TTL = 5 * 60e3, STAFF_TTL = 30 * 24 * 3600e3;
const MAX_AMOUNT = +process.env.MAX_ACCRUAL_AMOUNT || 20000;     // жёсткий потолок суммы заказа
const BIG_AMOUNT = +process.env.BIG_ACCRUAL_AMOUNT || 3000;      // от этой суммы нужен повторный ввод
const ROOT = path.join(__dirname, '..');
const UPLOADS = path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, 'data', 'x')), 'uploads');

const now = () => Date.now();
const hmac = s => crypto.createHmac('sha256', SECRET).update(s).digest('hex');
const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
class HttpError extends Error { constructor(s, m, extra) { super(m); this.status = s; this.extra = extra; } }

function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return /^7\d{10}$/.test(d) ? d : null;
}
const validBirth = b => b === '' || /^\d{4}-\d{2}-\d{2}$/.test(b) && b >= '1920-01-01' && new Date(b) <= new Date() && !isNaN(new Date(b));
const levelOf = total => { let k = 0; LEVELS.thresholds.forEach((t, i) => { if (total >= t) k = i; }); return k; };
const validEmail = e => typeof e === 'string' && e.length <= 100 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const userDto = u => ({ id: u.id, phone: '+' + u.phone, name: u.name, birth: u.birth, bonus: u.bonus, total: u.total, since: u.created_at, level: levelOf(u.total), last: u.last_buy || u.created_at, gift: u.bd_gift > 0 && u.bd_exp > now() ? { amount: Math.min(u.bd_gift, u.bonus), exp: u.bd_exp } : null, gender: u.gender || '', greet: greetDto(u) });
const DECAY_MS = 30 * 864e5;
const getSetting = (k, d) => { const r = db.prepare('SELECT v FROM settings WHERE k=?').get(k); return r ? r.v : d; };
const numOr = (v, d) => Number.isFinite(+v) && v !== null && v !== '' && v !== undefined ? +v : d;
const birthdayBonus = () => Math.max(0, Math.round(numOr(bonusCfg().birthday, numOr(getSetting('birthday_bonus', null), envNum('BIRTHDAY_BONUS', 100)))));
const welcomeBonus = () => Math.max(0, Math.round(numOr(bonusCfg().welcome, WELCOME_BONUS)));
/* Правила по времени: 30 дней без покупок → уровень на первый (бонусы целы); в день рождения — подарок раз в год */
const BD_WIN = 3 * 864e5, MSK_OFF = 3 * 3600e3;
const fmtDay = t => { const x = new Date(t + MSK_OFF); return String(x.getUTCDate()).padStart(2, '0') + '.' + String(x.getUTCMonth() + 1).padStart(2, '0'); };
/* окно подарка: от 3 дней до дня рождения до 3 дней после него (включительно) */
function bdWindow(birth, t) {
  const [, m, d] = birth.split('-').map(Number), y0 = new Date(t + MSK_OFF).getUTCFullYear();
  for (const y of [y0 - 1, y0, y0 + 1]) {
    const bd = Date.UTC(y, m - 1, d) - MSK_OFF, start = bd - BD_WIN, end = bd + BD_WIN + 864e5 - 1;
    if (t >= start && t <= end) return { year: y, start, end };
  }
  return null;
}
/* Правила по времени: 30 дней без покупок → уровень на первый (бонусы целы); подарок ко дню рождения действует с -3 до +3 дней, потом сгорает; смена уровня → запись в истории */
function refresh(u) {
  if (!u) return u;
  const t = now(), hist = (delta, text) => db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(u.id, delta, text, t);
  const get = () => db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
  if (u.total > 0 && t - (u.last_buy || u.created_at) > DECAY_MS) {
    if (levelOf(u.total) > 0) hist(0, `Уровень сброшен до «${LEVELS.names[0]}»: 30 дней без заказов. Бонусы сохранены`);
    db.prepare('UPDATE users SET total=0, lvl=0 WHERE id=?').run(u.id);
  }
  let r = get();
  if (r.bd_gift > 0 && t > r.bd_exp) {   // срок подарка вышел: неистраченная часть сгорает
    const burn = Math.min(r.bd_gift, r.bonus);
    db.prepare('UPDATE users SET bonus=bonus-?, bd_gift=0 WHERE id=?').run(burn, u.id);
    if (burn > 0) hist(-burn, `Бонусы ко дню рождения сгорели: ${burn}. Их нужно было потратить до ${fmtDay(r.bd_exp)}`);
  }
  r = get();
  const w = bdWindow(r.birth, t), bb = birthdayBonus();
  if (w && !(r.bd_year >= w.year) && bb > 0) {
    db.prepare('UPDATE users SET bonus=bonus+?, bd_year=?, bd_gift=?, bd_exp=? WHERE id=?').run(bb, w.year, bb, w.end, u.id);
    hist(bb, `Подарок ко дню рождения: ${bb} бонусов. Потратьте до ${fmtDay(w.end)}, иначе они сгорят`);
  }
  r = get();
  const k = levelOf(r.total);
  if (r.lvl == null) db.prepare('UPDATE users SET lvl=? WHERE id=?').run(k, u.id);
  else if (r.lvl !== k) {
    hist(0, k < r.lvl ? `Уровень понижен до «${LEVELS.names[k]}»: изменились условия программы` : `Новый уровень: «${LEVELS.names[k]}»`);
    db.prepare('UPDATE users SET lvl=? WHERE id=?').run(k, u.id);
  }
  return get();
}
/* открытка с поздравлением: только в сам день рождения (по МСК) */
const firstName = n => { const w = String(n || '').trim().split(/\s+/)[0] || ''; return w ? w[0].toUpperCase() + w.slice(1) : ''; };
const mskYMD = t => { const x = new Date(t + MSK_OFF); return [x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate()]; };
const isBdToday = (birth, t) => { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(birth || ''); if (!m) return false; const [y, mo, d] = mskYMD(t), x = new Date(Date.UTC(y, m[1] - 1, +m[2])); return x.getUTCMonth() + 1 === mo && x.getUTCDate() === d; };   // 29 февраля в обычный год отмечается 1 марта, как и окно подарка
function greetDto(u) {
  const t = now(); if (!isBdToday(u.birth, t)) return null;
  const g = greet.greeting(u, mskYMD(t)[0]), left = u.bd_gift > 0 && u.bd_exp > t ? Math.min(u.bd_gift, u.bonus) : 0;
  return { dear: g.dear, name: firstName(u.name), text: g.text, left, exp: left ? u.bd_exp : 0 };
}
const maskPhone = p => `+7 (${p.slice(1, 4)}) ***-${p.slice(7, 9)}-${p.slice(9, 11)}`;

/* ---------- SMS-коды: регистрация и вход ---------- */
db.exec(`CREATE TABLE IF NOT EXISTS probes(id INTEGER PRIMARY KEY AUTOINCREMENT, ip TEXT, t INTEGER);
CREATE INDEX IF NOT EXISTS probes_ip ON probes(ip, t);
CREATE TABLE IF NOT EXISTS sms_fail(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, ip TEXT, t INTEGER);
CREATE INDEX IF NOT EXISTS sms_fail_phone ON sms_fail(phone, t); CREATE INDEX IF NOT EXISTS sms_fail_ip ON sms_fail(ip, t);
CREATE TABLE IF NOT EXISTS bonus_marks(ph TEXT PRIMARY KEY, bd_year INTEGER, t INTEGER NOT NULL);`);
/* bonus_marks: карта удалена, но бонусы по этому номеру уже выдавались. Хранится только HMAC номера (без имени, номера и связи с картой), срок — legal.RET.bonusMarkDays */
const markHash = p => hmac('bm:' + p);
/* ---------- согласия: тексты версий, журнал, отзыв ---------- */
const legalReqs = () => { try { return legal.clean(JSON.parse(getSetting('legal', '{}'))); } catch (e) { return legal.clean({}); } };
const bonusFacts = () => ({ names: LEVELS.names, thresholds: LEVELS.thresholds, rates: LEVELS.rates, maxPct: maxPct(), welcome: welcomeBonus(), birthday: birthdayBonus() });
function legalDocs() {   // актуальные тексты; каждую версию один раз сохраняем неизменяемо
  const r = legalReqs(), out = { consent: legal.render('consent', r), policy: legal.render('policy', r), terms: legal.render('terms', r, bonusFacts()), complete: legal.complete(r) };
  for (const d of [out.consent, out.policy, out.terms]) db.prepare('INSERT OR IGNORE INTO consent_texts(version,kind,body,created_at) VALUES(?,?,?,?)').run(d.version, d.kind, d.text, now());
  return out;
}
const phoneHash = p => hmac('ph:' + p);
async function sendCode(mode, body, ip, ua) {
  if (mode === 'login' && body.email) throw new HttpError(400, 'Вход по почте больше не поддерживается. Войдите по коду из SMS', { code: 'no_email' });   // старые версии приложения
  const phone = normPhone(body.phone);
  if (!phone) throw new HttpError(400, 'Введите номер полностью');
  const exists = !!db.prepare('SELECT 1 FROM users WHERE phone=?').get(phone);
  let payload = {};
  if (mode === 'register') {
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 30) throw new HttpError(400, 'Введите имя');
    const birth = String(body.birth || '').trim();   // дата рождения и пол необязательны
    if (birth && !validBirth(birth)) throw new HttpError(400, 'Проверьте дату рождения');
    if (body.agree !== true) throw new HttpError(400, 'Нужно согласие на обработку данных');
    if ('terms' in body && body.terms !== true) throw new HttpError(400, 'Нужно принять условия бонусной карты');   // старые версии приложения присылают одну отметку
    const docs = legalDocs();
    if (body.cv !== docs.consent.version || body.pv !== docs.policy.version || ('tv' in body && body.tv !== docs.terms.version)) throw new HttpError(409, 'Тексты согласия и политики обновились. Обновите страницу и поставьте отметку снова', { code: 'legal_changed' });
    if (exists) { throw new HttpError(409, 'Этот номер уже зарегистрирован. Войдите по коду из SMS', { code: 'exists' }); }
    const gender = body.gender === 'm' || body.gender === 'f' ? body.gender : '';   // старые версии приложения пол не присылают
    payload = { mode, name, birth, gender, ads: body.ads === true ? 1 : 0, consent: { cv: docs.consent.version, pv: docs.policy.version, tv: docs.terms.version, ua: String(ua || '').slice(0, 300), tz: String(body.tz || '').slice(0, 60), ip, at: now() } };
  } else {
    if (!exists) { throw new HttpError(404, 'Карта с этим номером не найдена. Создайте её', { code: 'not_found' }); }
    payload = { mode };
  }

  const t = now(), hour = t - 3600e3;
  const last = db.prepare('SELECT created_at FROM sms_codes WHERE phone=? ORDER BY id DESC LIMIT 1').get(phone);
  if (last && t - last.created_at < RESEND_GAP) {
    const wait = Math.ceil((RESEND_GAP - (t - last.created_at)) / 1000);
    throw new HttpError(429, `Повторная отправка через ${wait} с`, { retryAfter: wait });
  }
  if (db.prepare('SELECT COUNT(*) c FROM sms_codes WHERE phone=? AND created_at>?').get(phone, t - 86400e3).c >= PHONE_DAILY)
    throw new HttpError(429, 'Достигнут суточный лимит SMS на этот номер. Попробуйте завтра', { retryAfter: 3600 });
  if (db.prepare('SELECT COUNT(*) c FROM sms_codes WHERE phone=? AND created_at>?').get(phone, hour).c >= PHONE_HOURLY)
    throw new HttpError(429, 'Слишком много запросов, попробуйте позже');
  if (db.prepare('SELECT COUNT(*) c FROM probes WHERE ip=? AND t>?').get(ip, hour).c >= SMS_IP_HOURLY)
    throw new HttpError(429, 'Из вашей сети запрошено слишком много кодов. Попробуйте через час', { retryAfter: 3600 });
  if (db.prepare('SELECT COUNT(*) c FROM probes WHERE t>?').get(t - 86400e3).c >= SMS_TOTAL_DAILY) {
    console.error('[sms] достигнут общий суточный лимит SMS_TOTAL_DAILY=' + SMS_TOTAL_DAILY);
    throw new HttpError(429, 'Отправка SMS временно ограничена. Обратитесь к баристе', { retryAfter: 3600 });
  }
  const probe = db.prepare('INSERT INTO probes(ip,t) VALUES(?,?)').run(ip, t).lastInsertRowid;

  const code = MOBILE_ID ? '' : String(crypto.randomInt(0, 10000)).padStart(4, '0');
  const id = db.prepare('INSERT INTO sms_codes(phone,code_hash,payload,ip,created_at,expires_at) VALUES(?,?,?,?,?,?)')
    .run(phone, hmac(phone + ':' + code), JSON.stringify(payload), ip, t, t + CODE_TTL).lastInsertRowid;
  const ok = { ok: true, expiresIn: CODE_TTL / 1000, resendIn: RESEND_GAP / 1000, via: 'sms', to: maskPhone(phone) };

  if (DRY_RUN) return { ...ok, devCode: code };
  try {
    if (MOBILE_ID) {
      const d = await sms.mobileSend(phone, CALLBACK_URL);
      const pid = d && (d.id || d.requestId || d.request_id);
      if (!pid) throw new Error('нет id в ответе: ' + JSON.stringify(d));
      db.prepare('UPDATE sms_codes SET provider_id=? WHERE id=?').run(String(pid), id);
    } else {
      const sd = await sms.sendSms(phone, `Loco: Ваш код ${code}. Никому его не сообщайте.`);
      const sid = sd && (sd.id || (Array.isArray(sd) && sd[0] && sd[0].id));
      if (sid) db.prepare('UPDATE sms_codes SET sms_id=? WHERE id=?').run(String(sid), id);
    }
  } catch (e) {
    console.error('[sms]', e.message);
    db.prepare('DELETE FROM probes WHERE id=?').run(probe); db.prepare('DELETE FROM sms_codes WHERE id=?').run(id); // сбой провайдера не блокирует повторную попытку
    throw new HttpError(502, 'Не удалось отправить SMS, попробуйте позже');
  }
  return ok;
}

async function verifyCode(mode, body, ip) {
  if (mode === 'login' && body.email) throw new HttpError(400, 'Вход по почте больше не поддерживается. Войдите по коду из SMS', { code: 'no_email' });
  const phone = normPhone(body.phone), code = String(body.code || '').trim();
  if (!phone || !/^\d{4,8}$/.test(code)) throw new HttpError(400, 'Введите код из SMS');
  const t0 = now();
  const rows = db.prepare('SELECT * FROM sms_codes WHERE phone=? AND used=0 AND expires_at>? ORDER BY id DESC').all(phone, t0)
    .filter(r => { try { return JSON.parse(r.payload).mode === mode; } catch (e) { return false; } });
  if (!rows.length) throw new HttpError(400, 'Код истёк, запросите новый');
  const fp = db.prepare('SELECT COUNT(*) c, MIN(t) m FROM sms_fail WHERE phone=? AND t>?').get(phone, t0 - CODE_TTL);
  if (fp.c >= PHONE_FAILS) throw new HttpError(429, 'Слишком много неверных кодов. Попробуйте позже', { retryAfter: Math.ceil((fp.m + CODE_TTL - t0) / 1000) });
  let row = null;   // подходит любой из действующих кодов: и самый свежий, и прежние
  for (const r of rows) {
    if (r.provider_id) {
      try { await sms.mobileVerify(r.provider_id, code); row = r; break; }
      catch (e) { if (e.status >= 500 || !e.status) { console.error('[mobile-id verify]', e.message); throw new HttpError(502, 'Не удалось проверить код, попробуйте позже'); } }
    } else if (eq(r.code_hash, hmac(phone + ':' + code))) { row = r; break; }
  }
  if (!row) {
    db.prepare('INSERT INTO sms_fail(phone,ip,t) VALUES(?,?,?)').run(phone, ip, now());
    db.prepare('DELETE FROM sms_fail WHERE t<?').run(now() - 86400e3);
    throw new HttpError(400, 'Неверный код, попробуйте ещё раз');
  }
  const p = JSON.parse(row.payload);
  const t = now(), token = crypto.randomBytes(32).toString('hex');
  let user;
  db.exec('BEGIN');
  try {
    db.prepare("UPDATE sms_codes SET used=1, payload='{}' WHERE phone=?").run(phone);   // данные регистрации после использования кода не храним
    db.prepare('DELETE FROM sms_fail WHERE phone=?').run(phone);
    user = db.prepare('SELECT * FROM users WHERE phone=?').get(phone);
    if (mode === 'register') {
      if (user) throw new HttpError(409, 'Этот номер уже зарегистрирован', { code: 'exists' });
      const mark = db.prepare('SELECT bd_year FROM bonus_marks WHERE ph=?').get(markHash(phone)), wb = mark ? 0 : welcomeBonus();   // по этому номеру карта уже была: бонусы повторно не выдаём
      const uid = db.prepare('INSERT INTO users(phone,name,birth,bonus,total,consent_at,created_at,gender,bd_year) VALUES(?,?,?,?,0,?,?,?,?)')
        .run(phone, p.name, p.birth || '', wb, row.created_at, t, p.gender || '', mark ? mark.bd_year : null).lastInsertRowid;
      if (wb) db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(uid, wb, 'Приветственный бонус', t);
      const c = p.consent || {};
      db.prepare('INSERT INTO consents(phone,phone_hash,user_id,given_at,tz,consent_version,policy_version,ip,ua,code_sent_at,code_verified_at,sms_id,status,terms_version,sms_ads) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(phone, phoneHash(phone), uid, c.at || row.created_at, c.tz || '', c.cv || '', c.pv || '', c.ip || ip, c.ua || '', row.created_at, t, row.sms_id || '', 'given', c.tv || '', p.ads ? 1 : 0);
      user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
    } else if (!user) throw new HttpError(404, 'Карта не найдена', { code: 'not_found' });
    db.prepare('INSERT INTO sessions(token_hash,user_id,created_at) VALUES(?,?,?)').run(hmac(token), user.id, t);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  user = refresh(user);
  return { token, user: userDto(user), hist: histOf(user.id) };
}

/* отзыв согласия и удаление данных: всё о госте уничтожается сразу. В журнале согласий остаётся только факт (когда дано, когда отозвано,
   версии текстов), номер маскирован, IP и устройство стёрты, связь с номером разорвана (хэш номера заменяется случайным значением). */
function eraseUser(id, by) {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u || u.phone.startsWith('deleted-')) throw new HttpError(404, 'Карта не найдена');
  const t = now(), masked = maskPhone(u.phone), rnd = crypto.randomBytes(16).toString('hex');
  db.exec('BEGIN');
  try {
    const n = db.prepare("UPDATE consents SET status='revoked', revoked_at=?, revoked_by=?, phone=?, phone_hash=?, ip=NULL, ua=NULL WHERE user_id=? AND status='given'").run(t, by, masked, 'x:' + rnd, id).changes;
    if (!n) db.prepare("INSERT INTO consents(phone,phone_hash,user_id,given_at,tz,consent_version,policy_version,status,revoked_at,revoked_by) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(masked, 'x:' + rnd, id, u.consent_at || u.created_at, '', '(до ведения журнала)', '', 'revoked', t, by);
    db.prepare('INSERT INTO bonus_marks(ph,bd_year,t) VALUES(?,?,?) ON CONFLICT(ph) DO UPDATE SET bd_year=MAX(COALESCE(bd_year,0),COALESCE(excluded.bd_year,0)), t=excluded.t').run(markHash(u.phone), u.bd_year || null, t);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    db.prepare('DELETE FROM push_subs WHERE user_id=?').run(id);
    db.prepare('DELETE FROM phone_requests WHERE user_id=?').run(id);
    db.prepare('DELETE FROM bonus_history WHERE user_id=?').run(id);
    db.prepare('DELETE FROM sms_codes WHERE phone=?').run(u.phone);
    db.prepare('DELETE FROM sms_fail WHERE phone=?').run(u.phone);
    db.prepare('DELETE FROM actlog WHERE text LIKE ?').run('%' + u.phone + '%');   // в журнале действий остаются записи со старым номером (смена номера)
    db.prepare('DELETE FROM actlog WHERE text LIKE ?').run('%карта №' + id + ':%');
    db.prepare('UPDATE orders SET name=NULL, phone=NULL, email=NULL, note=NULL WHERE user_id=?').run(id);
    db.prepare("UPDATE users SET phone=?, name='Удалён', birth='', email=NULL, bonus=0, total=0, bd_gift=0, bd_exp=0, last_buy=NULL, lvl=NULL WHERE id=?").run('deleted-' + id, id);
    db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(t, by === 'owner' ? 'Владелец' : 'Гость', (by === 'owner' ? 'Данные клиента удалены по его заявлению' : 'Гость отозвал согласие, данные удалены') + ' (карта №' + id + ')');
    db.prepare('INSERT INTO destruction_acts(t,kind,subject,by_who,method,details) VALUES(?,?,?,?,?,?)').run(t, 'card', 'гость № ' + id, by === 'owner' ? 'владелец (по заявлению гостя)' : 'гость (отзыв согласия)', 'удаление из базы данных', 'удалены карта, сессии, push-подписки, история бонусов, коды подтверждения, имя, телефон и комментарии в заказах, записи журнала действий с номером; журнал согласий обезличен; сохранена отметка о выданных бонусах (HMAC номера) на ' + legal.RET.bonusMarkDays + ' дней; резервные копии хранятся не дольше ' + legal.RET.backupDays + ' дней');
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true };
}
/* автоматическое удаление просроченных записей; каждое удаление фиксируется в журнале уничтожения (без персональных данных) */
function actAuto(subject, n, method) {
  const t = now(), last = db.prepare("SELECT id, details FROM destruction_acts WHERE kind='auto' AND subject=? AND t>? ORDER BY id DESC LIMIT 1").get(subject, t - 864e5);
  if (last) db.prepare('UPDATE destruction_acts SET details=? WHERE id=?').run(String(+last.details + n), last.id);
  else db.prepare('INSERT INTO destruction_acts(t,kind,subject,by_who,method,details) VALUES(?,?,?,?,?,?)').run(t, 'auto', subject, 'сервер (автоматически)', method, String(n));
}
function retention() {
  const t = now(), R = legal.RET, del = (subject, why, sql, ...a) => { const n = db.prepare(sql).run(...a).changes; if (n) actAuto(subject, n, 'удаление из базы данных: ' + why + '; в поле «Сведения» — число удалённых записей'); };
  del('журнал кодов подтверждения', `старше ${R.codesDays} суток`, 'DELETE FROM sms_codes WHERE created_at<?', t - R.codesDays * 864e5);
  del('счётчики неверных кодов', `старше ${R.countersHours} часов`, 'DELETE FROM sms_fail WHERE t<?', t - R.countersHours * 3600e3);
  del('счётчики запросов с адреса', `старше ${R.countersHours} часов`, 'DELETE FROM probes WHERE t<?', t - R.countersHours * 3600e3);
  del('журнал действий', `старше ${R.logDays} дней`, 'DELETE FROM actlog WHERE t<?', t - R.logDays * 864e5);
  del('отметки о выданных бонусах', `старше ${R.bonusMarkDays} дней`, 'DELETE FROM bonus_marks WHERE t<?', t - R.bonusMarkDays * 864e5);
  db.prepare('DELETE FROM destruction_acts WHERE t<?').run(t - R.actsYears * 365 * 864e5);
}
setInterval(() => { try { retention(); } catch (e) { console.error('[retention]', e); } }, 3600e3).unref();
setTimeout(() => { try { retention(); } catch (e) { console.error('[retention]', e); } }, 15e3).unref();
/* владелец вручную снимает временные ограничения: по номеру телефона и/или IP-адресу */
function limitsReset(req, body) {
  const o = authOwner(req), phone = body.phone ? normPhone(body.phone) : null, ip = String(body.ip || '').trim().slice(0, 64);
  if (body.phone && !phone) throw new HttpError(400, 'Введите номер полностью');
  if (!phone && !ip) throw new HttpError(400, 'Укажите номер телефона или IP-адрес');
  let n = 0;
  if (phone) { n += db.prepare('DELETE FROM sms_codes WHERE phone=?').run(phone).changes + db.prepare('DELETE FROM sms_fail WHERE phone=?').run(phone).changes; }
  if (ip) { n += db.prepare('DELETE FROM probes WHERE ip=?').run(ip).changes + db.prepare('DELETE FROM sms_fail WHERE ip=?').run(ip).changes + db.prepare('DELETE FROM sms_codes WHERE ip=?').run(ip).changes; }
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), o.name, 'Сняты временные ограничения' + (phone ? ' для номера ' + maskPhone(phone) : '') + (ip ? ' для IP-адреса' : ''));
  return { ok: true, removed: n };
}
function destructionExport(req) {
  const o = authOwner(req), rows = db.prepare('SELECT * FROM destruction_acts ORDER BY id DESC').all();
  const head = ['№', 'Дата и время (Москва)', 'Что уничтожено', 'Кто', 'Способ', 'Сведения'];
  const csv = Buffer.from('\ufeff' + [head.map(csvCell).join(';')].concat(rows.map(r => [r.id, msk(r.t), r.subject, r.by_who, r.method, r.details].map(csvCell).join(';'))).join('\r\n') + '\r\n', 'utf8');
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), o.name, `Скачан журнал уничтожения (${rows.length} записей)`);
  return { name: `destruction-${new Date().toISOString().slice(0, 10)}.csv`, count: rows.length, b64: csv.toString('base64') };
}
/* владелец удаляет клиента по его заявлению: нужно вручную ввести «Удалить <имя>» */
function adminErase(req, body) {
  authOwner(req);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(+body.id);
  if (!u || u.phone.startsWith('deleted-')) throw new HttpError(404, 'Клиент не найден');
  const norm = x => String(x || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (norm(body.confirm) !== norm('Удалить ' + u.name)) throw new HttpError(400, 'Текст подтверждения не совпал. Введите точно: «Удалить ' + u.name + '»');
  return eraseUser(u.id, 'owner');
}

/* ---------- кабинет владельца: журнал согласий ---------- */
const zlib = require('node:zlib');
function consentQuery(body) {
  const q = String(body.q || '').replace(/\D/g, ''), pad = (d, end) => { const m = /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? Date.parse(d + (end ? 'T23:59:59.999' : 'T00:00:00')) : NaN; return Number.isFinite(m) ? m : (end ? 9e15 : 0); };
  const from = pad(body.from, false), to = pad(body.to, true);
  const rows = db.prepare('SELECT * FROM consents WHERE given_at>=? AND given_at<=? ORDER BY id DESC').all(from, to)
    .filter(r => !q || r.phone.replace(/\D/g, '').includes(q) || (q.length === 11 && r.phone_hash === phoneHash(q)));
  return rows;
}
function consentList(req, body) {
  authOwner(req);
  const rows = consentQuery(body);
  return { total: rows.length, rows: rows.slice(0, 300), docs: (({ consent, policy, terms, complete }) => ({ consent: consent.version, policy: policy.version, terms: terms.version, complete }))(legalDocs()) };
}
const iso = t => t ? new Date(t).toISOString() : '', msk = t => t ? new Date(t).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' (МСК)' : '';
const csvCell = v => { let x = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(x)) x = "'" + x; return '"' + x.replace(/"/g, '""') + '"'; };
function crc(b) { return zlib.crc32(b) >>> 0; }
function zipStore(files) {   // ZIP без сжатия: файлов мало, зависимости не нужны
  const parts = [], cen = []; let off = 0;
  for (const f of files) {
    const nm = Buffer.from(f.name, 'utf8'), c = crc(f.data), h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8); h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12);
    h.writeUInt32LE(c, 14); h.writeUInt32LE(f.data.length, 18); h.writeUInt32LE(f.data.length, 22); h.writeUInt16LE(nm.length, 26); h.writeUInt16LE(0, 28);
    parts.push(h, nm, f.data);
    const g = Buffer.alloc(46);
    g.writeUInt32LE(0x02014b50, 0); g.writeUInt16LE(20, 4); g.writeUInt16LE(20, 6); g.writeUInt16LE(0x0800, 8); g.writeUInt16LE(0, 10); g.writeUInt16LE(0, 12); g.writeUInt16LE(0x21, 14);
    g.writeUInt32LE(c, 16); g.writeUInt32LE(f.data.length, 20); g.writeUInt32LE(f.data.length, 24); g.writeUInt16LE(nm.length, 28); g.writeUInt32LE(off, 42);
    cen.push(g, nm); off += 30 + nm.length + f.data.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
function consentExport(req, body) {
  const st = authOwner(req), rows = consentQuery(body);
  const head = ['№', 'Телефон', 'Дата и время согласия (UTC)', 'Дата и время (Москва)', 'Часовой пояс устройства', 'Версия согласия', 'Версия политики', 'Версия условий карты', 'IP', 'Устройство', 'Код отправлен (UTC)', 'Код подтверждён (UTC)', 'ID SMS', 'Статус', 'Отозвано (UTC)', 'Кем отозвано', 'Согласие на рекламные SMS'];
  const lines = [head.map(csvCell).join(';')].concat(rows.map(r => [r.id, r.phone, iso(r.given_at), msk(r.given_at), r.tz, r.consent_version, r.policy_version, r.terms_version, r.ip, r.ua, iso(r.code_sent_at), iso(r.code_verified_at), r.sms_id, r.status === 'given' ? 'дано' : 'отозвано', iso(r.revoked_at), r.revoked_by === 'owner' ? 'владелец по заявлению' : r.revoked_by === 'guest' ? 'гость в приложении' : '', r.sms_ads ? 'да' : 'нет'].map(csvCell).join(';')));
  const csv = Buffer.from('\ufeff' + lines.join('\r\n') + '\r\n', 'utf8'), stamp = new Date().toISOString().slice(0, 10);
  let name, data;
  if (body.zip) {
    const vers = [...new Set(rows.flatMap(r => [r.consent_version, r.policy_version, r.terms_version]).filter(Boolean))];
    const files = [{ name: 'consents.csv', data: csv }];
    for (const v of vers) { const t = db.prepare('SELECT body FROM consent_texts WHERE version=?').get(v); if (t) files.push({ name: 'texts/' + v + '.txt', data: Buffer.from('\ufeff' + t.body, 'utf8') }); }
    data = zipStore(files); name = `consents-${stamp}.zip`;
  } else { data = csv; name = `consents-${stamp}.csv`; }
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), st.name, `Скачан журнал согласий (${rows.length} записей${body.zip ? ', ZIP с текстами' : ', CSV'})`);
  return { name, count: rows.length, b64: data.toString('base64') };
}
function legalGet(req) {
  authOwner(req);
  const d = legalDocs();
  return { fields: legal.FIELDS, reqs: legalReqs(), complete: d.complete, consent: d.consent.version, policy: d.policy.version, terms: d.terms.version };
}
function legalSet(req, body) {
  const st = authOwner(req), r = legal.clean(body.reqs || {});
  if (r.email && !validEmail(r.email)) throw new HttpError(400, 'Проверьте почту для запросов');
  putSetting('legal', JSON.stringify(r)); legalDocs();
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), st.name, 'Обновлены реквизиты оператора (создана новая версия политики и согласия)');
  return legalGet(req);
}

/* ---------- сессии гостя ---------- */
const bearer = req => (/^Bearer (\w{64})$/.exec(req.headers.authorization || '') || [])[1];
/* вход гостя запоминаем ещё и в cookie (HttpOnly, 400 дней): если iOS сотрёт память приложения (удалили закладку, переустановили), вход вернётся без SMS */
const guestCookie = req => (/(?:^|;\s*)lc_sid=(\w{64})(?:;|$)/.exec(req.headers.cookie || '') || [])[1];
const guestTok = req => bearer(req) || guestCookie(req);
function authUser(req) {
  const tk = guestTok(req);
  const u = tk && db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?').get(hmac(tk));
  if (!u) throw new HttpError(401, 'Требуется вход', { code: 'auth' });
  return refresh(u);
}
const histOf = uid => db.prepare('SELECT created_at t, text, delta d FROM bonus_history WHERE user_id=? ORDER BY id DESC LIMIT 50').all(uid);
function setEmail() { return { ok: true }; }   // почта больше не собирается; ответ оставлен для старых версий приложения
const me = req => { const u = authUser(req); return { user: userDto(u), hist: histOf(u.id) }; };
function logout(req) { const tk = guestTok(req); if (tk) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hmac(tk)); return { ok: true }; }

/* ---------- QR-карта: подписанный одноразовый токен (живой — 30 минут, резервные для офлайна — 7 дней) ---------- */
const qrSig = p => hmac('qr:' + p).slice(0, 24);
function issueQr(req) {
  const u = authUser(req), exp = now() + QR_TTL, nonce = crypto.randomBytes(6).toString('hex');
  const p = `${u.id}.${exp}.${nonce}`;
  return { qr: `LC1.${p}.${qrSig(p)}`, expiresIn: QR_TTL / 1000 };
}
function reserveQr(req) {   // пачка одноразовых кодов на случай, когда у гостя нет интернета
  const u = authUser(req), exp = now() + QR_RESERVE_TTL, codes = [];
  for (let i = 0; i < QR_RESERVE_N; i++) { const p = `${u.id}.${exp}.${crypto.randomBytes(6).toString('hex')}`; codes.push(`LC1.${p}.${qrSig(p)}`); }
  return { codes, exp };
}
function parseQr(qr) {
  const m = /^LC1\.(\d+)\.(\d+)\.([0-9a-f]{12})\.([0-9a-f]{24})$/.exec(String(qr || '').trim());
  if (!m || !eq(m[4], qrSig(`${m[1]}.${m[2]}.${m[3]}`))) throw new HttpError(400, 'Это не QR-код карты Loco');
  if (+m[2] < now()) throw new HttpError(410, 'QR-код устарел. Пусть гость обновит экран карты', { code: 'qr_expired' });
  return { uid: +m[1], nonce: m[3] };
}

/* ---------- сотрудники ---------- */
const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function setupStaff() {
  const pw = process.env.STAFF_PASSWORD, login = (process.env.STAFF_LOGIN || 'anya').toLowerCase();
  if (!pw) return console.warn('[staff] STAFF_PASSWORD не задан: начисление баристой отключено');
  const salt = crypto.randomBytes(16).toString('hex'), h = salt + ':' + scrypt(pw, salt);
  const cur = db.prepare('SELECT * FROM staff WHERE login=?').get(login);
  if (!cur) db.prepare('INSERT INTO staff(login,name,role,pass_hash) VALUES(?,?,?,?)').run(login, process.env.STAFF_NAME || 'Бариста', 'Бариста', h);
  // пароль существующего сотрудника не трогаем: им управляет владелец в админке
}
setupStaff();
db.prepare("UPDATE staff SET perms=? WHERE perms IS NULL AND role<>'Владелец'").run('{"price":true,"stop":true,"pause":true}');
(function setupOwner() { // владелец для серверной части админки: OWNER_LOGIN + OWNER_PASSWORD
  const pw = process.env.OWNER_PASSWORD, login = (process.env.OWNER_LOGIN || 'owner').toLowerCase();
  if (!pw || getSetting('owner:registered', '') === '1') return;   // после регистрации владельца через /admin/ пароль из .env больше не применяется
  const salt = crypto.randomBytes(16).toString('hex'), h = salt + ':' + scrypt(pw, salt), cur = db.prepare('SELECT * FROM staff WHERE login=?').get(login);
  const setFp = v => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run('owner:envfp', v);
  const fp = crypto.createHash('sha256').update('owner-env:' + pw).digest('hex').slice(0, 32), saved = getSetting('owner:envfp', '');
  if (!cur) { db.prepare('INSERT INTO staff(login,name,role,pass_hash) VALUES(?,?,?,?)').run(login, 'Владелец', 'Владелец', h); setFp(fp); return; }
  // пароль из .env применяется, только если он изменился в .env; пароль, сменённый владельцем в админке, при перезапуске не затирается
  if (saved !== fp) { const [s0, x] = cur.pass_hash.split(':'); if (!eq(x, scrypt(pw, s0))) db.prepare('UPDATE staff SET pass_hash=? WHERE id=?').run(h, cur.id); setFp(fp); }
})();
const permsOf = s => { let p = {}; try { p = JSON.parse(s.perms || '{}'); } catch (e) {} const o = s.role === 'Владелец'; return { price: o || !!p.price, stop: o || !!p.stop, pause: o || !!p.pause, bonus: o || p.bonus !== false }; };
const staffDto = s => ({ id: s.id, name: s.name, role: s.role, login: s.login, active: !!s.active, perms: permsOf(s) });
const fails = new Map(); // ip|login → {n, until}
function staffLogin(body, ip, req) {
  const login = String(body.login || '').trim().toLowerCase(), key = ip + '|' + login, f = fails.get(key) || { n: 0, until: 0 };
  if (f.until > now()) throw new HttpError(429, 'Слишком много попыток, подождите', { retryAfter: Math.ceil((f.until - now()) / 1000) });
  const s = db.prepare('SELECT * FROM staff WHERE login=? AND active=1').get(login);
  deviceGuard(req, s);   // сотрудники входят только с устройства, открывшего страницу по ссылке
  const [salt, hash] = (s ? s.pass_hash : 'x:' + '0'.repeat(64)).split(':');
  const good = eq(hash, scrypt(String(body.password || ''), salt)) && !!s;
  if (!good) { f.n++; if (f.n >= 5) f.until = now() + Math.min(900e3, 60e3 * 2 ** (f.n - 5)); fails.set(key, f); throw new HttpError(401, 'Неверный логин или пароль'); }
  fails.delete(key);
  if (s.role === 'Владелец' && setupOpen()) throw new HttpError(403, 'Идёт регистрация владельца. Обновите страницу', { code: 'setup' });
  const owner = s.role === 'Владелец', tf = tfGet(s.id), exp = now() + 5 * 60e3, ticket = `${s.id}.${exp}.${hmac('2fa:' + s.id + '.' + exp).slice(0, 32)}`;
  if (tf.enabled) return { ok: true, need2fa: true, owner, ticket };   // нужен ещё и код из приложения
  if (!owner && gateOn()) {   // сотрудник входит по ссылке: при первом входе подключает код из приложения
    tf.pending = b32e(crypto.randomBytes(20)); tfPut(s.id, tf);
    return { ok: true, need2faSetup: true, ticket, secret: tf.pending, login: s.login };
  }
  return newStaffSession(s);
}
function newStaffSession(s) {
  const token = crypto.randomBytes(32).toString('hex'), t = now();
  db.prepare('INSERT INTO staff_sessions(token_hash,staff_id,created_at,last_seen) VALUES(?,?,?,?)').run(hmac('s:' + token), s.id, t, t);
  return { token, staff: staffDto(s) };
}
/* ---------- двухфакторная защита владельца (TOTP, как в Google Authenticator) ---------- */
const B32A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32e = buf => { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32A[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; };
const b32d = str => { let bits = ''; for (const c of str.replace(/=+$/, '')) bits += B32A.indexOf(c).toString(2).padStart(5, '0'); const o = []; for (let i = 0; i + 8 <= bits.length; i += 8) o.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(o); };
const hotp = (secret, step) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(step)); const h = crypto.createHmac('sha1', b32d(secret)).update(b).digest(), o = h[19] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0'); };
const totpStep = (secret, code) => { const st = Math.floor(now() / 30000); for (const d of [0, -1, 1]) if (eq(hotp(secret, st + d), code)) return st + d; return 0; };
const tfGet = id => { try { return JSON.parse(getSetting('totp:' + id, '{}')); } catch (e) { return {}; } };
const tfPut = (id, v) => putSetting('totp:' + id, JSON.stringify(v));
const bkHash = c => hmac('bk:' + c);
/* проверка кода: 6 цифр из приложения (каждый код один раз) или резервный код из 8 цифр */
function tfVerify(id, raw) {
  const code = String(raw || '').replace(/\s|-/g, ''), tf = tfGet(id);
  if (/^\d{6}$/.test(code) && tf.secret) { const st = totpStep(tf.secret, code); if (st && st > (tf.last || 0)) { tf.last = st; tfPut(id, tf); return true; } return false; }
  if (/^\d{8}$/.test(code) && Array.isArray(tf.backup)) { const h = bkHash(code), i = tf.backup.indexOf(h); if (i >= 0) { tf.backup.splice(i, 1); tfPut(id, tf); return true; } }
  return false;
}
function staffLogin2fa(body, ip, req) {
  const m = /^(\d+)\.(\d+)\.([0-9a-f]{32})$/.exec(String(body.ticket || ''));
  if (!m || +m[2] < now() || !eq(m[3], hmac('2fa:' + m[1] + '.' + m[2]).slice(0, 32))) throw new HttpError(401, 'Время ожидания истекло, войдите заново', { code: 'ticket' });
  const key = ip + '|2fa|' + m[1], f = fails.get(key) || { n: 0, until: 0 };
  if (f.until > now()) throw new HttpError(429, 'Слишком много попыток, подождите', { retryAfter: Math.ceil((f.until - now()) / 1000) });
  const s = db.prepare('SELECT * FROM staff WHERE id=? AND active=1 AND deleted=0').get(+m[1]);
  deviceGuard(req, s);
  if (!s || !tfVerify(s.id, body.code)) { f.n++; if (f.n >= 5) f.until = now() + Math.min(900e3, 60e3 * 2 ** (f.n - 5)); fails.set(key, f); throw new HttpError(401, 'Неверный или уже использованный код'); }
  fails.delete(key);
  return newStaffSession(s);
}
function staffLogin2faSetup(body, ip) {
  const m = /^(\d+)\.(\d+)\.([0-9a-f]{32})$/.exec(String(body.ticket || ''));
  if (!m || +m[2] < now() || !eq(m[3], hmac('2fa:' + m[1] + '.' + m[2]).slice(0, 32))) throw new HttpError(401, 'Время ожидания истекло, войдите заново', { code: 'ticket' });
  const key = ip + '|2fas|' + m[1], f = fails.get(key) || { n: 0, until: 0 };
  if (f.until > now()) throw new HttpError(429, 'Слишком много попыток, подождите', { retryAfter: Math.ceil((f.until - now()) / 1000) });
  const s = db.prepare("SELECT * FROM staff WHERE id=? AND active=1 AND deleted=0 AND role<>'Владелец'").get(+m[1]), tf = s ? tfGet(s.id) : {};
  if (!s || tf.enabled || !tf.pending) throw new HttpError(401, 'Войдите заново', { code: 'ticket' });
  const code = String(body.code || '').replace(/\s/g, ''), st = /^\d{6}$/.test(code) ? totpStep(tf.pending, code) : 0;
  if (!st) { f.n++; if (f.n >= 5) f.until = now() + Math.min(900e3, 60e3 * 2 ** (f.n - 5)); fails.set(key, f); throw new HttpError(400, 'Неверный код. Проверьте время на телефоне и попробуйте ещё раз'); }
  fails.delete(key);
  const codes = Array.from({ length: 8 }, () => String(crypto.randomInt(0, 1e8)).padStart(8, '0'));
  tfPut(s.id, { secret: tf.pending, enabled: true, last: st, backup: codes.map(bkHash) });
  console.log('[2fa] включена для ' + s.login);
  return { ok: true, ...newStaffSession(s), codes };
}
function tfStatus(req) { const o = authOwner(req), tf = tfGet(o.id); return { ok: true, enabled: !!tf.enabled, backupLeft: tf.enabled ? (tf.backup || []).length : 0 }; }
function tfSetup(req) {
  const o = authOwner(req), tf = tfGet(o.id);
  if (tf.enabled) throw new HttpError(400, 'Двухфакторная защита уже включена');
  tf.pending = b32e(crypto.randomBytes(20)); tfPut(o.id, tf);
  return { ok: true, secret: tf.pending, login: o.login };
}
function tfEnable(req, body) {
  const o = authOwner(req), tf = tfGet(o.id), code = String(body.code || '').replace(/\s/g, '');
  if (!tf.pending) throw new HttpError(400, 'Начните настройку заново');
  const st = /^\d{6}$/.test(code) ? totpStep(tf.pending, code) : 0;
  if (!st) throw new HttpError(400, 'Неверный код. Проверьте время на телефоне и попробуйте ещё раз');
  const codes = Array.from({ length: 8 }, () => String(crypto.randomInt(0, 1e8)).padStart(8, '0'));
  tfPut(o.id, { secret: tf.pending, enabled: true, last: st, backup: codes.map(bkHash) });
  console.log(`[2fa] включена для ${o.login}`);
  return { ok: true, codes };
}
function tfDisable(req, body) {
  const o = authOwner(req);
  if (!tfGet(o.id).enabled) return { ok: true };
  if (!tfVerify(o.id, body.code)) throw new HttpError(400, 'Неверный код');
  tfPut(o.id, {});
  console.log(`[2fa] выключена для ${o.login}`);
  return { ok: true };
}
function ownerPassword(req, body, ip) {
  const o = authOwner(req);
  if (!tfGet(o.id).enabled) throw new HttpError(403, 'Сменить пароль можно только после включения двухфакторной защиты');
  const key = ip + '|pw|' + o.id, f = fails.get(key) || { n: 0, until: 0 };
  if (f.until > now()) throw new HttpError(429, 'Слишком много попыток, подождите', { retryAfter: Math.ceil((f.until - now()) / 1000) });
  const cur = String(body.current || ''), pw = String(body.password || '');
  const [salt, hash] = o.pass_hash.split(':');
  const bad = () => { f.n++; if (f.n >= 5) f.until = now() + Math.min(900e3, 60e3 * 2 ** (f.n - 5)); fails.set(key, f); };
  if (!eq(hash, scrypt(cur, salt))) { bad(); throw new HttpError(400, 'Текущий пароль неверный'); }
  if (pw.length < 10 || pw.length > 100 || !/[A-Za-zА-Яа-я]/.test(pw) || !/\d/.test(pw)) throw new HttpError(400, 'Новый пароль: от 10 символов, буквы и цифры');
  if (!tfVerify(o.id, body.code)) { bad(); throw new HttpError(400, 'Неверный код из приложения'); }
  fails.delete(key);
  db.prepare('UPDATE staff SET pass_hash=? WHERE id=?').run(hashPw(pw), o.id);
  db.prepare('DELETE FROM staff_sessions WHERE staff_id=? AND token_hash<>?').run(o.id, hmac('s:' + bearer(req)));   // с других устройств владелец выходит
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), o.name, 'Сменён пароль владельца (по коду 2FA)');
  console.log(`[owner] пароль изменён: ${o.login}`);
  return { ok: true };
}
/* ---------- регистрация владельца после сброса доступа: логин, пароль, 2FA и секретное слово ----------
   Сброс запускает на сервере server/tools/owner-reset.js: старые пароль, 2FA и сессии владельца перестают действовать,
   а /admin/ показывает регистрацию. Завершить её можно только с секретным словом из OWNER_SETUP_WORD (файл .env). */
const SETUP_K = 'owner:setup', SETUP_PEND = 'owner:setup:pend', SETUP_TTL = 30 * 60e3;
const setupOpen = () => getSetting(SETUP_K, '') === '1';
const setupWordOk = w => { const need = String(process.env.OWNER_SETUP_WORD || ''); return need.length > 0 && eq(hmac('sw:' + String(w || '')), hmac('sw:' + need)); };
const setupPend = () => { try { return JSON.parse(getSetting(SETUP_PEND, '[]')).filter(p => p.exp > now()); } catch (e) { return []; } };
const wordFails = { n: 0, until: 0 };
function setupGuard(ip, kind) {
  const key = ip + '|osetup|' + kind, f = fails.get(key) || { n: 0, until: 0 };
  if (f.until > now()) throw new HttpError(429, 'Слишком много попыток, подождите', { retryAfter: Math.ceil((f.until - now()) / 1000) });
  return { f, bad() { f.n++; if (f.n >= 5) f.until = now() + Math.min(900e3, 60e3 * 2 ** (f.n - 5)); fails.set(key, f); } };
}
function setupFind(body) {
  const list = setupPend(), th = hmac('su:' + String(body.ticket || '')), i = list.findIndex(p => eq(p.th, th));
  if (i < 0) throw new HttpError(401, 'Время ожидания истекло, начните регистрацию заново', { code: 'ticket' });
  return { list, i, p: list[i] };
}
const ownerSetupState = () => ({ ok: true, setup: setupOpen() });
function ownerSetupBegin(body, ip) {
  if (!setupOpen()) throw new HttpError(403, 'Регистрация владельца сейчас закрыта');
  const g = setupGuard(ip, 'begin'), login = String(body.login || '').trim().toLowerCase(), pw = String(body.password || '');
  g.bad();   // каждое начало регистрации — попытка: не больше нескольких за раз с одного адреса
  if (!/^[a-z0-9._-]{3,30}$/.test(login)) throw new HttpError(400, 'Логин: 3–30 символов, латинские буквы, цифры, точка, дефис или подчёркивание');
  if (pw.length < 10 || pw.length > 100 || !/[A-Za-zА-Яа-я]/.test(pw) || !/\d/.test(pw)) throw new HttpError(400, 'Пароль: от 10 символов, буквы и цифры');
  if (pw !== String(body.password2 || '')) throw new HttpError(400, 'Пароли не совпадают');
  const o = db.prepare("SELECT id FROM staff WHERE role='Владелец' ORDER BY id LIMIT 1").get();
  if (db.prepare('SELECT 1 FROM staff WHERE login=? AND id<>?').get(login, o ? o.id : 0)) throw new HttpError(400, 'Этот логин занят. Выберите другой');
  const ticket = crypto.randomBytes(24).toString('hex'), secret = b32e(crypto.randomBytes(20));
  const list = setupPend().slice(-4); list.push({ th: hmac('su:' + ticket), login, ph: hashPw(pw), secret, exp: now() + SETUP_TTL, ok: 0 });
  putSetting(SETUP_PEND, JSON.stringify(list));
  return { ok: true, ticket, secret, login };
}
function ownerSetupVerify(body, ip) {
  if (!setupOpen()) throw new HttpError(403, 'Регистрация владельца сейчас закрыта');
  const g = setupGuard(ip, 'verify'), { list, i, p } = setupFind(body), code = String(body.code || '').replace(/\s/g, '');
  const st = /^\d{6}$/.test(code) ? totpStep(p.secret, code) : 0;
  if (!st) { g.bad(); throw new HttpError(400, 'Неверный код. Проверьте время на телефоне и попробуйте ещё раз'); }
  list[i].ok = st; putSetting(SETUP_PEND, JSON.stringify(list));
  return { ok: true };
}
function ownerSetupFinish(body, ip) {
  if (!setupOpen()) throw new HttpError(403, 'Регистрация владельца сейчас закрыта');
  if (!String(process.env.OWNER_SETUP_WORD || '')) throw new HttpError(503, 'Секретное слово не задано на сервере. Добавьте OWNER_SETUP_WORD в файл .env и перезапустите сервер');
  if (wordFails.until > now()) throw new HttpError(429, 'Слишком много неверных слов, подождите', { retryAfter: Math.ceil((wordFails.until - now()) / 1000) });
  const g = setupGuard(ip, 'finish'), { list, i, p } = setupFind(body);
  if (!p.ok) throw new HttpError(400, 'Сначала подтвердите код из приложения', { code: 'nocode' });
  if (!setupWordOk(body.word)) {
    g.bad(); if (++wordFails.n >= 10) { wordFails.until = now() + 900e3; wordFails.n = 0; }
    console.warn('[owner-setup] неверное секретное слово, ip ' + ip);
    throw new HttpError(403, 'Неверное секретное слово');
  }
  wordFails.n = 0;
  const o = db.prepare("SELECT * FROM staff WHERE role='Владелец' ORDER BY id LIMIT 1").get();
  let id;
  if (o) { db.prepare('UPDATE staff SET login=?, pass_hash=?, active=1 WHERE id=?').run(p.login, p.ph, o.id); id = o.id; db.prepare('DELETE FROM staff_sessions WHERE staff_id=?').run(id); }
  else id = db.prepare('INSERT INTO staff(login,name,role,pass_hash) VALUES(?,?,?,?)').run(p.login, 'Владелец', 'Владелец', p.ph).lastInsertRowid;
  const codes = Array.from({ length: 8 }, () => String(crypto.randomInt(0, 1e8)).padStart(8, '0'));
  tfPut(id, { secret: p.secret, enabled: true, last: p.ok, backup: codes.map(bkHash) });
  putSetting('owner:registered', '1'); putSetting(SETUP_K, ''); putSetting(SETUP_PEND, '[]');
  const envPw = process.env.OWNER_PASSWORD;
  if (envPw) putSetting('owner:envfp', crypto.createHash('sha256').update('owner-env:' + envPw).digest('hex').slice(0, 32));
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), 'Владелец', 'Зарегистрирован владелец: новые логин, пароль и 2FA');
  console.log('[owner-setup] владелец зарегистрирован: ' + p.login);
  return { ok: true, ...newStaffSession(db.prepare('SELECT * FROM staff WHERE id=?').get(id)), codes };
}
/* ---------- ключ устройства: панель смены /staff/ открывается только по личной ссылке сотрудника ----------
   Включается один раз командой server/tools/staff-gate.js --yes. Дальше владелец выдаёт ссылки сотрудникам в админке.
   Ссылка вида /staff/?k=<номер>.<ключ>: сервер запоминает устройство в cookie, без ключа страница и вход сотрудников отвечают «не найдено».
   Админка /admin/ и вход владельца ссылкой не закрыты: их защищают логин, пароль и 2FA.
   Ссылка действует, пока сотрудника не удалили или не отключили и пока владелец не выдал новую (в базе хранится только хэш ключа). */
const gateOn = () => getSetting('gate:on', '') === '1';
const dkHash = k => crypto.createHash('sha256').update('dk:' + k).digest('hex');
function dkCheck(raw) {   // ключ любого активного сотрудника
  const m = /^(\d{1,9})\.([A-Za-z0-9_-]{16,64})$/.exec(String(raw || ''));
  if (!m) return false;
  const st = db.prepare('SELECT role, active, deleted FROM staff WHERE id=?').get(+m[1]);
  if (!st || !st.active || st.deleted) return false;
  const h = getSetting('dkey:' + m[1], '');
  return !!h && eq(h, dkHash(m[2]));
}
const cookieOf = (req, name) => { const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)').exec(req.headers.cookie || ''); try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; } };
const deviceOk = req => dkCheck(cookieOf(req, 'lc_dk_s'));
const GATED_API = new Set(['/api/staff/login/2fa-setup']);   // вход сотрудников (/api/staff/login, /login/2fa) проверяет устройство сам: владелец входит без ссылки
const deviceGuard = (req, s) => { if (gateOn() && !(s && s.role === 'Владелец') && !deviceOk(req)) throw new HttpError(404, 'Не найдено'); };
function staffLink(req, body) {
  authOwner(req);
  const s = db.prepare("SELECT * FROM staff WHERE id=? AND deleted=0 AND role<>'Владелец'").get(+body.id);
  if (!s) throw new HttpError(404, 'Сотрудник не найден');
  const key = crypto.randomBytes(18).toString('base64url');
  putSetting('dkey:' + s.id, dkHash(key));
  tfPut(s.id, {});   // новая ссылка — сотрудник заново подключает код из приложения при первом входе
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), 'Владелец', 'Выдана ссылка для входа: ' + s.name);
  console.log('[gate] выдана ссылка для входа: ' + s.login);
  return { ok: true, path: '/staff/?k=' + s.id + '.' + key };
}
function authStaff(req) {
  const tk = bearer(req);
  const s = tk && db.prepare('SELECT st.*, ss.last_seen, ss.created_at sc FROM staff_sessions ss JOIN staff st ON st.id=ss.staff_id WHERE ss.token_hash=? AND st.active=1').get(hmac('s:' + tk));
  if (!s || now() - s.sc > STAFF_TTL) throw new HttpError(401, 'Войдите заново', { code: 'auth' });
  return s;
}

/* ---------- начисление: поиск по QR → билет → подтверждение суммы ---------- */
const tkSig = p => hmac('tk:' + p).slice(0, 24);
function authBonus(req) { const st = authStaff(req); if (!permsOf(st).bonus) throw new HttpError(403, 'Начисление бонусов вам не доступно. Обратитесь к владельцу'); return st; }
function lookup(req, body) {
  const st = authBonus(req), { uid, nonce } = parseQr(body.qr);
  const u = refresh(db.prepare('SELECT * FROM users WHERE id=?').get(uid));
  if (!u || u.phone.startsWith('deleted-')) throw new HttpError(404, 'Карта не найдена');
  // QR одноразовый: после считывания повторно не сработает (скриншот бесполезен)
  if (db.prepare('INSERT OR IGNORE INTO qr_used(nonce,used_at) VALUES(?,?)').run(nonce, now()).changes === 0)
    throw new HttpError(409, 'Этот QR уже считан. Пусть гость обновит экран карты', { code: 'qr_used' });
  db.prepare('DELETE FROM qr_used WHERE used_at<?').run(now() - QR_RESERVE_TTL - 3600e3);   // помним дольше, чем живёт самый долгий (резервный) код
  return makeTicket(st, u);
}
/* Билет начисления (по QR или после поиска по 4 цифрам). Баристе не показываем ни баланс бонусов, ни сумму покупок: только имя, уровень и ставку. */
function makeTicket(st, u) {
  const k = levelOf(u.total), exp = now() + TICKET_TTL, tn = crypto.randomBytes(6).toString('hex');
  const p = `${st.id}.${u.id}.${exp}.${tn}`;
  const last = db.prepare('SELECT amount, earn, created_at t FROM accruals WHERE user_id=? ORDER BY id DESC LIMIT 1').get(u.id);
  const bd = isBdToday(u.birth, now());
  return {
    ticket: `${p}.${tkSig(p)}`, expiresIn: TICKET_TTL / 1000, bigAmount: BIG_AMOUNT, maxAmount: MAX_AMOUNT,
    user: { name: u.name, phone: '•••• ' + u.phone.slice(-4), level: LEVELS.names[k], rate: LEVELS.rates[k], since: u.created_at, birthdayToday: bd, last: last || null },
  };
}
/* поиск гостя по последним 4 цифрам телефона: показываем только имя и эти 4 цифры */
const findHits = new Map();
function findByLast4(req, body) {
  const st = authBonus(req), q = String(body.last4 || '').replace(/\D/g, '');
  if (q.length !== 4) throw new HttpError(400, 'Введите ровно 4 последние цифры номера');
  const t = now(), h = (findHits.get(st.id) || []).filter(x => x > t - 3600e3);
  if (h.length >= 40) throw new HttpError(429, 'Слишком много поисков. Попробуйте позже', { retryAfter: 600 });
  h.push(t); findHits.set(st.id, h);
  const rows = db.prepare("SELECT id, name, phone FROM users WHERE phone LIKE ? AND phone NOT LIKE 'deleted-%' ORDER BY name LIMIT 8").all('%' + q);
  const exp = t + 5 * 60e3;
  return { ok: true, found: rows.map(u => ({ name: u.name, last4: u.phone.slice(-4), ref: `${u.id}.${exp}.${tkSig(`ref:${st.id}.${u.id}.${exp}`)}` })) };
}
function pickClient(req, body) {
  const st = authBonus(req), m = /^(\d+)\.(\d+)\.([0-9a-f]{24})$/.exec(String(body.ref || ''));
  if (!m || !eq(m[3], tkSig(`ref:${st.id}.${m[1]}.${m[2]}`)) || +m[2] < now()) throw new HttpError(400, 'Поиск устарел, повторите его');
  const u = refresh(db.prepare('SELECT * FROM users WHERE id=?').get(+m[1]));
  if (!u || u.phone.startsWith('deleted-')) throw new HttpError(404, 'Карта не найдена');
  return makeTicket(st, u);
}
/* смена номера телефона: гость сам изменить номер не может. Бариста оформляет запрос (по билету карты гостя), владелец меняет номер в админке */
function phoneRequestCreate(req, body) {
  const st = authBonus(req), m = /^(\d+)\.(\d+)\.(\d+)\.([0-9a-f]{12})\.([0-9a-f]{24})$/.exec(String(body.ticket || ''));
  if (!m || !eq(m[5], tkSig(`${m[1]}.${m[2]}.${m[3]}.${m[4]}`)) || +m[1] !== st.id || +m[3] < now()) throw new HttpError(400, 'Время вышло, найдите гостя заново (QR или 4 цифры)', { code: 'ticket_expired' });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(+m[2]);
  if (!u || u.phone.startsWith('deleted-')) throw new HttpError(404, 'Карта не найдена');
  const np = normPhone(body.phone);
  if (!np) throw new HttpError(400, 'Введите новый номер полностью');
  if (np === u.phone) throw new HttpError(400, 'Это текущий номер гостя');
  if (db.prepare("SELECT id FROM users WHERE phone=? AND id<>?").get(np, u.id)) throw new HttpError(409, 'Этот номер уже занят другой картой');
  const t = now();
  if (db.prepare("SELECT COUNT(*) n FROM phone_requests WHERE staff_id=? AND created_at>?").get(st.id, t - 3600e3).n >= 20) throw new HttpError(429, 'Слишком много запросов. Попробуйте позже');
  if (db.prepare("SELECT id FROM phone_requests WHERE user_id=? AND status='new'").get(u.id)) throw new HttpError(409, 'Запрос по этому гостю уже передан владельцу и ждёт решения', { code: 'pending' });
  db.prepare('INSERT INTO phone_requests(user_id,old_phone,new_phone,staff_id,staff_name,created_at) VALUES(?,?,?,?,?,?)').run(u.id, u.phone, np, st.id, st.name, t);
  db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(t, st.name, `Запрос на смену номера, карта №${u.id}: •••• ${u.phone.slice(-4)} → •••• ${np.slice(-4)}`);
  return { ok: true };
}
const phoneReqDto = r => ({ id: r.id, name: r.name || '', oldPhone: '+' + r.old_phone, newPhone: '+' + r.new_phone, by: r.staff_name || '', t: r.created_at, status: r.status, resolvedBy: r.resolved_by || '', resolvedAt: r.resolved_at || null, note: r.note || '' });
function phoneReqList(req) {
  authOwner(req);
  const q = "SELECT r.*, u.name FROM phone_requests r LEFT JOIN users u ON u.id=r.user_id";
  return { ok: true, pending: db.prepare(q + " WHERE r.status='new' ORDER BY r.id").all().map(phoneReqDto), done: db.prepare(q + " WHERE r.status<>'new' ORDER BY r.id DESC LIMIT 10").all().map(phoneReqDto) };
}
function phoneReqResolve(req, body) {
  const o = authOwner(req), id = +body.id, apply = body.action === 'apply';
  if (!apply && body.action !== 'reject') throw new HttpError(400, 'Неизвестное действие');
  db.exec('BEGIN');
  try {
    const r = db.prepare('SELECT * FROM phone_requests WHERE id=?').get(id);
    if (!r) throw new HttpError(404, 'Запрос не найден');
    if (r.status !== 'new') { db.exec('COMMIT'); return { ok: true, same: true }; }
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(r.user_id), t = now();
    if (apply) {
      if (!u || u.phone.startsWith('deleted-')) throw new HttpError(409, 'Карта гостя уже удалена');
      if (db.prepare('SELECT id FROM users WHERE phone=? AND id<>?').get(r.new_phone, u.id)) throw new HttpError(409, 'Этот номер уже занят другой картой');
      db.prepare('UPDATE users SET phone=? WHERE id=?').run(r.new_phone, u.id);
      db.prepare("UPDATE phone_requests SET status='done', resolved_by=?, resolved_at=? WHERE id=?").run(o.name, t, id);
      db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(t, o.name, `Номер изменён, карта №${u.id}: •••• ${r.old_phone.slice(-4)} → •••• ${r.new_phone.slice(-4)}`);
    } else {
      db.prepare("UPDATE phone_requests SET status='rejected', resolved_by=?, resolved_at=?, note=? WHERE id=?").run(o.name, t, String(body.note || '').slice(0, 200), id);
      db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(t, o.name, `Запрос на смену номера отклонён, карта №${r.user_id}`);
    }
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function accrue(req, body) {
  const st = authBonus(req);
  const m = /^(\d+)\.(\d+)\.(\d+)\.([0-9a-f]{12})\.([0-9a-f]{24})$/.exec(String(body.ticket || ''));
  if (!m || !eq(m[5], tkSig(`${m[1]}.${m[2]}.${m[3]}.${m[4]}`)) || +m[1] !== st.id) throw new HttpError(400, 'Недействительный билет, отсканируйте QR заново');
  if (+m[3] < now()) throw new HttpError(410, 'Время подтверждения вышло, отсканируйте QR заново', { code: 'ticket_expired' });
  const amount = body.amount, confirm = body.confirmAmount;
  if (!Number.isInteger(amount) || amount < 1) throw new HttpError(400, 'Введите сумму целым числом рублей');
  if (amount > MAX_AMOUNT) throw new HttpError(400, `Сумма больше допустимой (${MAX_AMOUNT} ₽). Проверьте ввод`);
  // подтверждение суммы: клиент присылает сумму повторно, она должна совпасть; для крупных чеков — набрана заново
  if (confirm !== amount) throw new HttpError(400, 'Сумма подтверждения не совпала. Проверьте ввод');
  const uid = +m[2], t = now();
  db.exec('BEGIN');
  try {
    const u = refresh(db.prepare('SELECT * FROM users WHERE id=?').get(uid));
    if (!u) throw new HttpError(404, 'Карта не найдена');
    const k = levelOf(u.total), rate = LEVELS.rates[k], earn = Math.floor(amount * rate / 100);
    try { db.prepare('INSERT INTO accruals(ticket,user_id,staff_id,amount,earn,rate,created_at) VALUES(?,?,?,?,?,?,?)').run(m[0], uid, st.id, amount, earn, rate, t); }
    catch (e) { throw new HttpError(409, 'Это начисление уже выполнено', { code: 'done' }); }
    db.prepare('UPDATE users SET bonus=bonus+?, total=total+?, last_buy=? WHERE id=?').run(earn, amount, t, uid);
    db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(uid, earn, `Заказ на ${amount} ₽`, t);
    const nu = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
    db.exec('COMMIT');
    console.log(`[accrual] staff=${st.login} user=${uid} amount=${amount} earn=${earn}`);
    return { ok: true, earn, rate, amount, level: LEVELS.names[levelOf(nu.total)], name: nu.name };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/* ---------- владелец: клиенты и настройки ---------- */
function authOwner(req) { const s = authStaff(req); if (s.role !== 'Владелец') throw new HttpError(403, 'Только для владельца'); return s; }
function adminClients(req) {
  authOwner(req);
  const rows = db.prepare("SELECT * FROM users WHERE phone NOT LIKE 'deleted-%' ORDER BY created_at DESC").all(), t = now();
  const st = {};
  const add = (id, n, sm) => { const a = st[id] || (st[id] = { n: 0, s: 0 }); a.n += n; a.s += sm || 0; };
  for (const a of db.prepare("SELECT user_id, COUNT(*) n, SUM(amount) s FROM accruals WHERE ticket NOT LIKE 'order:%' GROUP BY user_id").all()) add(a.user_id, a.n, a.s);   // покупки по QR-карте на кассе
  for (const a of db.prepare("SELECT user_id, COUNT(*) n, SUM(paid) s FROM orders WHERE st<4 AND pay_state!='pending' AND user_id IS NOT NULL GROUP BY user_id").all()) add(a.user_id, a.n, a.s);   // заказы из приложения
  const clients = rows.map(u => { const last = u.last_buy || u.created_at, k = t - last > DECAY_MS ? 0 : levelOf(u.total), a = st[u.id] || {};
    return { id: u.id, name: u.name, phone: '+' + u.phone, bonus: u.bonus, level: LEVELS.names[k], since: u.created_at, last: u.last_buy || null, birth: u.birth, orders: a.n || 0, spent: a.s || 0 }; });
  return { clients, count: clients.length, totalBonus: clients.reduce((a, c) => a + c.bonus, 0), birthdayBonus: birthdayBonus() };
}
function adminBonus(req, body) {
  const owner = authOwner(req), id = +body.id;
  const reason = String(body.reason || '').trim().slice(0, 80);
  let delta = Math.round(+body.delta);
  db.exec('BEGIN');
  try {
    const u = Number.isInteger(id) && db.prepare('SELECT * FROM users WHERE id=?').get(id);
    if (!u) throw new HttpError(404, 'Клиент не найден');
    if (body.set !== undefined && body.set !== null && body.set !== '') {
      const v = Math.round(+body.set);
      if (!Number.isFinite(v) || v < 0 || v > 1e7) throw new HttpError(400, 'Укажите число от 0 до 10 000 000');
      delta = v - u.bonus;
    }
    if (!Number.isFinite(delta)) throw new HttpError(400, 'Укажите число бонусов');
    if (delta === 0) throw new HttpError(400, 'Баланс не изменится: укажите другое значение');
    if (Math.abs(delta) > 1e7) throw new HttpError(400, 'Слишком большое значение');
    if (u.bonus + delta < 0) throw new HttpError(400, `Нельзя списать больше, чем есть (${u.bonus})`);
    db.prepare('UPDATE users SET bonus=bonus+?, bd_gift=MIN(bd_gift, MAX(0, bonus+?)) WHERE id=?').run(delta, delta, id);
    db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(id, delta, 'Корректировка от владельца' + (reason ? ': ' + reason : ''), now());
    db.exec('COMMIT');
    console.log(`[bonus-adjust] owner=${owner.login} user=${id} delta=${delta} reason=${reason}`);
    return { ok: true, bonus: u.bonus + delta, delta };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function adminSettings(req, body) {
  authOwner(req);
  const put = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
  const out = { ok: true };
  if (body.birthdayBonus !== undefined) {
    const v = Math.round(+body.birthdayBonus);
    if (!Number.isFinite(v) || v < 0 || v > 100000) throw new HttpError(400, 'Укажите число от 0 до 100000');
    put('birthday_bonus', v); out.birthdayBonus = v;
  }
  return out;
}


/* ---------- заказы: гость → сервер → бариста ---------- */
const ordHits = new Map();
const MSK = 3 * 3600e3;
const shift = require('./shift').createShift(db, { now, getSetting });
const RestikFileError = require('./restik').FileError;
/* цены и наличие позиций сверяются с меню на сервере (если владелец уже сохранил меню): позиция найдена по названию, не в стопе, раздел включён, цена не ниже самого дешёвого варианта */
const KITCHEN_SEED_CATS = ['Завтраки', 'Паста'];
const mskHour = t => ((t + MSK) % 86400e3) / 3600e3;
function checkMenu(lines, shop) {
  let items, cats, mods, kit;
  try {
    items = JSON.parse(getSetting('shop:items', 'null')); cats = JSON.parse(getSetting('shop:cats', 'null'));
    mods = JSON.parse(getSetting('shop:mods', 'null')); kit = JSON.parse(getSetting('shop:kitchen', 'null'));
  } catch (e) { return; }
  const stale = () => new HttpError(409, 'Меню обновилось, обновите корзину', { code: 'menu' });
  kit = kit && typeof kit === 'object' ? kit : { limit: true, from: 9, to: 21 };
  const h = mskHour(now()), kOpen = !kit.limit || (h >= +kit.from && h < +kit.to);
  for (const l of lines) {
    const it = Array.isArray(items) ? items.find(i => i && i.n === l.n) : null;
    const cat = it && Array.isArray(cats) ? cats.find(c => c && c.n === it.c) : null;
    const isKitchen = cat ? !!cat.kitchen : (it ? KITCHEN_SEED_CATS.includes(it.c) : false);
    if (it && isKitchen && !kOpen) throw new HttpError(409, 'Кухня сейчас закрыта (время московское)', { code: 'kitchen' });
    if (!it) { if (Array.isArray(items) && items.length) throw stale(); continue; }
    if (!it.on || (Array.isArray(it.off) && it.off.includes(shop)) || (cat && cat.on === 0)) throw stale();
    /* цена считается заново так же, как в приложении (lineOpts в js/core.js); незнакомая или выключенная добавка — отказ */
    const vs = Array.isArray(it.vs) && it.vs.length ? it.vs : [{ p: 0 }], o = cat && Array.isArray(cat.o) ? cat.o : [], M = mods || {};
    const low = x => String(x).toLowerCase(), cut = x => String(x).slice(0, 60), left = l.opts.slice();
    let v = vs[0];
    if (vs.some(x => x.l)) {
      const i = left.findIndex(q => vs.some(x => x.l && cut(x.l) === q.t));
      if (i < 0) { if (vs[0].l) throw stale(); } else { v = vs.find(x => x.l && cut(x.l) === left[i].t); left[i].p = v.p - vs[0].p; left.splice(i, 1); }
    }
    if (!(+v.p > 0)) throw stale(); // цена не назначена: позиция видна в меню, но не продаётся
    const seen = new Set(); let exp = +v.p;
    for (const q of left) {
      if (seen.has(q.t)) throw stale(); seen.add(q.t);
      const once = k => { if (seen.has(k)) throw stale(); seen.add(k); };
      let p = null;
      if (o.includes('milk') && it.alt && (M.altMilks || []).some(m => cut('Молоко: ' + low(m)) === q.t)) { once('#milk'); p = v.alt != null ? v.alt - v.p : 0; }
      else if (o.includes('syrup') && (M.syrups || []).some(y => cut('Сироп: ' + low(y)) === q.t)) p = +M.syrupP || 0;
      else if (o.includes('sugar') && /^Сахар: \d{1,2} (ложка|ложки)$/.test(q.t)) { once('#sugar'); p = 0; }
      else if (o.includes('sugar') && q.t === 'Корица') p = 0;
      else {
        const g = (it.ch || []).find(c => (c.v || []).some(x => cut(c.t + ': ' + low(x)) === q.t));
        const e = !g && o.includes('extra') && (M.extras || []).find(x => !x.off && cut(x.n) === q.t && (x.only ? x.only.includes(it.id) : (x.cats || []).includes(it.c)));
        if (g) { once('#ch:' + g.k); p = 0; } else if (e) p = e.top ? 0 : +e.p || 0;
      }
      if (p === null) throw stale();
      q.p = p; exp += p;
    }
    if (l.unit !== exp) throw stale();
  }
}
/* часы приёма заказов (МСК) и проверка, что гость рядом с кофейней. Координаты гостя нигде не сохраняются.
   Вне радиуса заказ возможен только с оплатой «онлайн» (предзаказ). Пока онлайн-оплата демонстрационная. */
const REMOTE_ONLINE = true, GEO_MAX_ACC = 150;
const tablesN = v => Number.isInteger(+v) && +v >= 1 && +v <= 99 ? +v : PLACE_DEF.tables;
const okPoint = g => isObj(g) && typeof g.lat === 'number' && typeof g.lon === 'number' && Math.abs(g.lat) <= 90 && Math.abs(g.lon) <= 180 && !(g.lat === 0 && g.lon === 0);
function placeCfg() {
  let p = {}; try { p = JSON.parse(getSetting('shop:place', 'null')) || {}; } catch (e) { p = {}; }
  const n = (v, d, lo, hi) => Number.isFinite(+v) && v !== null && v !== '' ? Math.max(lo, Math.min(hi, +v)) : d;
  p = { ...PLACE_DEF, ...p };   // пока владелец не настроил: значения из js/seed.js, как и в приложении
  return { limit: p.limit !== false, from: n(p.from, PLACE_DEF.from, 0, 24), to: n(p.to, PLACE_DEF.to, 0, 24), geo: p.geo !== false, tables: tablesN(p.tables), points: normPoints(p.points).filter(g => g.addr), radius: n(p.radius, 150, 30, 5000) };
}
const distM = (a, b, c, d) => { const r = Math.PI / 180, x = (c - a) * r, y = (d - b) * r, q = Math.sin(x / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(y / 2) ** 2; return 12742e3 * Math.asin(Math.min(1, Math.sqrt(q))); };
/* кофейня, в которой готовят заказ: 0, если список пуст. Если открыто несколько, гость обязан выбрать */
function pickPoint(body, p) {
  const id = +body.shop || 0;
  if (!p.points.length) return null;
  const g = id ? p.points.find(x => x.id === id) : p.points.length === 1 ? p.points[0] : null;
  if (!g) throw new HttpError(400, id ? 'Эта кофейня сейчас не принимает заказы. Выберите другую' : 'Выберите кофейню', { code: 'shop' });
  return g;
}
const shopLabel = id => { const L = placeCfg().points, g = L.length > 1 && L.find(x => x.id === id); return g ? ' · ' + g.addr : ''; };
function checkPlace(body, p, point) {
  if (p.limit) {
    const h = mskHour(now());
    if (!(p.from <= p.to ? h >= p.from && h < p.to : h >= p.from || h < p.to)) throw new HttpError(409, `Заказы принимаются с ${p.from}:00 до ${p.to}:00 по Москве`, { code: 'closed' });
  }
  if (!p.geo || !okPoint(point) || (REMOTE_ONLINE && body.pay === 'online')) return;
  const g = body.geo && typeof body.geo === 'object' ? body.geo : {}, lat = +g.lat, lon = +g.lon, acc = +g.acc;
  if (![g.lat, g.lon, g.acc].every(v => typeof v === 'number' && Number.isFinite(v)) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || acc < 0)
    throw new HttpError(403, 'Не удалось определить, где вы. Включите геолокацию, чтобы заказать', { code: 'geo', reason: 'none' });
  if (acc > GEO_MAX_ACC) throw new HttpError(403, 'Геолокация определяется неточно. Выйдите ближе к окну или включите GPS и попробуйте снова', { code: 'geo', reason: 'acc' });
  const d = Math.round(distM(lat, lon, point.lat, point.lon));   // до выбранной кофейни
  if (d > p.radius) throw new HttpError(403, 'Вы далеко от выбранной кофейни. Заказать можно только в ней или рядом', { code: 'geo', reason: 'far', dist: d });
}
function shiftRun(fn) {
  try { return fn(); } catch (e) { if (e instanceof RestikFileError) throw new HttpError(400, e.message); if (e && e.constructor && e.constructor.name === 'ShiftError') throw new HttpError(e.status, e.message); throw e; }
}
/* новый заказ для сотрудников: вызывается сразу (на кассе) или после подтверждения оплаты (онлайн) */
function notifyNewOrder(id) {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id); if (!o) return;
  const lines = JSON.parse(o.lines), tbl = o.tbl;
  const what = lines.slice(0, 3).map(l => l.n + (l.qty > 1 ? ' ×' + l.qty : '')).join(', ') + (lines.length > 3 ? ' и ещё ' + (lines.length - 3) : '');
  Promise.resolve().then(() => pushStaff({ title: '🔔 Новый заказ №' + (o.num || id), body: `${what} · ${o.paid} ₽ · ${tbl === 'take' ? 'с собой' : tbl === 'hall' ? 'в заведении (предзаказ)' : 'стол ' + tbl}${shopLabel(o.shop)}`.slice(0, 160), url: '/staff/', tag: 'order-new-' + id, urgent: true, vibrate: [300, 120, 300, 120, 600] }, o.shop)).catch(e => console.error('[push] заказ', e));
}
/* возврат списанных бонусов (отмена заказа): подарочная часть возвращается подарочной, если срок подарка ещё не вышел */
function refundOrderBonuses(o, t, text) {
  if (!(o.user_id && o.spent && !o.refunded)) return;
  const u = db.prepare('SELECT bd_exp FROM users WHERE id=?').get(o.user_id);
  const g = o.spent_gift > 0 && u && u.bd_exp > t ? Math.min(o.spent_gift, o.spent) : 0;
  const back = o.spent - (o.spent_gift > 0 && !g ? Math.min(o.spent_gift, o.spent) : 0);   // подарочные бонусы, срок которых вышел, не возвращаются
  db.prepare('UPDATE users SET bonus=bonus+?, bd_gift=bd_gift+? WHERE id=?').run(back, g, o.user_id);
  db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(o.user_id, back, text, t);
  db.prepare('UPDATE orders SET refunded=1 WHERE id=?').run(o.id);
}
/* заказ с онлайн-оплатой не оплачен (не прошёл платёж или вышло время): отменяем и возвращаем бонусы */
function cancelUnpaid(id, reason) {
  const t = now();
  db.exec('BEGIN');
  try {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    if (o && o.st === 0 && o.pay_state === 'pending') {
      db.prepare("UPDATE orders SET st=4, pay_state='', cancel_reason=?, updated_at=? WHERE id=?").run(reason, t, id);
      refundOrderBonuses(o, t, `Возврат бонусов, заказ №${o.num || id} не оплачен`);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
const PAY_WAIT = 15 * 60e3;
/* подтверждение от платёжной системы. Тело и подпись (заголовок X-Signature) проверяются; приложению верить нельзя */
function payWebhook(req, body) {
  if (!pay.verify(req.rawBody || '', req.headers['x-signature'])) throw new HttpError(401, 'Неверная подпись');
  const ref = String(body.ref || ''), status = String(body.status || ''), o = ref ? db.prepare('SELECT * FROM orders WHERE pay_ref=?').get(ref) : null;
  if (!o) throw new HttpError(404, 'Платёж не найден');
  if (status === 'paid') {
    if (o.pay_state === 'pending') { db.prepare("UPDATE orders SET pay_state='paid', updated_at=? WHERE id=?").run(now(), o.id); notifyNewOrder(o.id); }
    else if (o.st === 4 && o.pay_state === '') { db.prepare("UPDATE orders SET pay_state='refund', updated_at=? WHERE id=?").run(now(), o.id); console.warn('[pay] оплата пришла после отмены заказа №' + o.id + ': нужен возврат'); }   // платёж пришёл уже после отмены: деньги нужно вернуть
  } else if (status === 'failed') cancelUnpaid(o.id, 'Оплата не прошла');
  return { ok: true };
}
/* ответ на заказ потерялся и гость нажал ещё раз: по тому же ключу возвращаем уже созданный заказ, а не делаем второй */
const orderSeen = new Map();
async function createOrder(req, body, ip) {
  const rid = typeof body.rid === 'string' && /^\w{8,40}$/.test(body.rid) ? body.rid : '';
  for (const [k, v] of orderSeen) if (now() - v.t > 15 * 60e3) orderSeen.delete(k);
  if (rid && orderSeen.has(rid)) return orderSeen.get(rid).out;
  const out = await newOrder(req, body, ip);
  if (rid) orderSeen.set(rid, { t: now(), out });
  return out;
}
async function newOrder(req, body, ip) {
  const online = body.pay === 'online';
  if (online && !pay.enabled()) throw new HttpError(409, 'Онлайн-оплата пока недоступна. Оплатите заказ на кассе в кофейне', { code: 'pay_off' });
  const place = placeCfg(), point = pickPoint(body, place);
  if (getPause()[point ? point.id : 0]) throw new HttpError(409, 'Приём заказов в этой кофейне временно приостановлен', { code: 'pause' });
  checkPlace(body, place, point);
  const t = now();
  let u = null;
  if (bearer(req)) u = authUser(req);
  else if (guestTok(req)) { try { u = authUser(req); } catch (e) {} }   // вход восстановлен из cookie
  /* гость с картой ограничен сам по себе; без карты — по адресу, с запасом: из одной сети Wi-Fi заказывают многие */
  const hk = u ? 'u' + u.id : 'ip' + ip, h = (ordHits.get(hk) || []).filter(x => t - x < 60e3);
  if (h.length >= (u ? 8 : 40)) throw new HttpError(429, 'Слишком много заказов подряд. Подождите минуту');
  h.push(t); ordHits.set(hk, h);
  if (ordHits.size > 5000) for (const [k, v] of ordHits) if (t - v[v.length - 1] > 60e3) ordHits.delete(k);
  const lines = Array.isArray(body.lines) ? body.lines.slice(0, 40).map(l => ({
    n: String(l.n || '').slice(0, 80), a: String(l.a || '').slice(0, 20), img: String(l.img || '').slice(0, 60), qty: Math.max(1, Math.min(99, Math.round(+l.qty) || 1)),
    unit: Math.max(0, Math.round(+l.unit) || 0), opts: Array.isArray(l.opts) ? l.opts.slice(0, 60).map(o => ({ t: String(o.t || '').slice(0, 60), p: Math.max(0, Math.min(9999, Math.round(+o.p) || 0)) })) : [], note: String(l.note || '').slice(0, 120) })) : [];
  if (!lines.length) throw new HttpError(400, 'Пустой заказ');
  const sum = Math.round(+body.sum), spent = Math.round(+body.spent) || 0, paid = Math.round(+body.paid);
  if (![sum, paid].every(Number.isFinite) || sum < 1 || paid < 0 || sum > 100000 || paid > 100000 || spent < 0) throw new HttpError(400, 'Некорректная сумма заказа');
  if (sum !== lines.reduce((x, l) => x + l.unit * l.qty, 0) || paid !== sum - spent) throw new HttpError(400, 'Сумма заказа не сходится, обновите корзину', { code: 'menu' });
  checkMenu(lines, point ? point.id : 0);
  const tbl = String(body.table || '');
  if (!/^(take|hall|[1-9]\d?)$/.test(tbl)) throw new HttpError(400, 'Выберите стол');
  if (+tbl > (point && point.tables ? tablesN(point.tables) : place.tables)) throw new HttpError(400, 'Такого стола нет. Выберите стол из списка');
  if (spent && !u) throw new HttpError(401, 'Для оплаты бонусами нужна карта', { code: 'auth' });
  if (spent > bonusLimit(sum)) throw new HttpError(400, `Бонусами можно оплатить не больше ${maxPct()}% заказа, обновите корзину`, { code: 'menu' });   // сколько списать, выбирает гость
  const okey = crypto.randomBytes(12).toString('hex');
  let giftUsed = 0;
  db.exec('BEGIN');
  try {
    if (u && spent) {
      const fresh = db.prepare('SELECT bonus, bd_gift, bd_exp FROM users WHERE id=?').get(u.id);
      if (spent > fresh.bonus) throw new HttpError(400, 'Недостаточно бонусов на карте');
      giftUsed = fresh.bd_exp > t ? Math.min(fresh.bd_gift, spent) : 0;
      db.prepare('UPDATE users SET bonus=bonus-?, bd_gift=MAX(0,bd_gift-?) WHERE id=?').run(spent, spent, u.id);
    }
    const day0 = Math.floor((t + MSK) / 86400e3) * 86400e3 - MSK, num = db.prepare('SELECT COALESCE(MAX(num),0)+1 n FROM orders WHERE created_at>=?').get(day0).n;   // номер заказа за сегодня (МСК)
    const r = db.prepare('INSERT INTO orders(okey,user_id,tbl,lines,sum,spent,paid,pay,st,note,name,phone,created_at,updated_at,pay_state,spent_gift,num,shop) VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?)')
      .run(okey, u ? u.id : null, tbl, JSON.stringify(lines), sum, spent, paid, online ? 'online' : 'cash', String(body.note || '').slice(0, 200), u ? u.name : '', u ? '+' + u.phone : '', t, t, online ? 'pending' : '', giftUsed, num, point ? point.id : 0);
    const id = Number(r.lastInsertRowid);
    if (u && spent) db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(u.id, -spent, `Списано бонусами, заказ №${num}`, t);
    db.exec('COMMIT');
    console.log(`[order] #${id} (№${num}) table=${tbl} paid=${paid} user=${u ? u.id : '-'}`);
    if (online) {   // баристе заказ покажется только после подтверждения оплаты
      try {
        const p = await pay.create({ id, paid, sum });
        db.prepare('UPDATE orders SET pay_ref=?, pay_url=? WHERE id=?').run(p.ref, p.url || '', id);
        return { ok: true, id, num, key: okey, pay: { state: 'pending', url: p.url || '' } };
      } catch (e) { console.error('[pay] не создан платёж', e.message); cancelUnpaid(id, 'Не удалось создать платёж'); throw new HttpError(502, 'Не удалось начать оплату. Попробуйте ещё раз или оплатите на кассе'); }
    }
    notifyNewOrder(id);
    return { ok: true, id, num, key: okey };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (x) {} throw e; }
}
function orderStatuses(body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [], out = [];
  for (const it of items) {
    const o = db.prepare('SELECT id, num, st, okey, pay_state, pay_url FROM orders WHERE id=?').get(+it.id);
    if (o && typeof it.key === 'string' && it.key === o.okey) out.push({ id: o.id, num: o.num || o.id, st: o.st, ps: o.pay_state, url: o.pay_state === 'pending' ? o.pay_url : '' });
  }
  return { ok: true, orders: out };
}
const orderDto = o => ({ id: o.id, num: o.num || o.id, shop: o.shop || 0, table: o.tbl, lines: JSON.parse(o.lines), sum: o.sum, spent: o.spent, disc: o.disc || 0, paid: o.paid, pay: o.pay, st: o.st, t: o.created_at, name: o.name || '', phone: o.phone || '', note: o.note || '', reason: o.cancel_reason || '', upd: o.updated_at, ps: o.pay_state || '' });
function staffOrders(req) {
  authStaff(req);
  const t = now();
  const rows = db.prepare("SELECT * FROM orders WHERE pay_state!='pending' AND (st<3 OR updated_at>?) ORDER BY (st<3) DESC, id DESC LIMIT 200").all(t - 24 * 3600e3);
  return { ok: true, orders: rows.map(orderDto) };
}
function staffOrderSet(req, body) {
  const st = authStaff(req), id = +body.id, to = +body.st, t = now();
  if (![1, 2, 3, 4].includes(to)) throw new HttpError(400, 'Неверный статус');
  const reason = String(body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (to === 4 && reason.length < 3) throw new HttpError(400, 'Укажите причину отмены');
  db.exec('BEGIN');
  try {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    if (!o) throw new HttpError(404, 'Заказ не найден');
    if (o.st >= 3 || (to !== 4 && to <= o.st)) { db.exec('COMMIT'); return { ok: true, st: o.st }; }  // уже закрыт или устаревший клик
    db.prepare('UPDATE orders SET st=?, updated_at=?, cancel_reason=? WHERE id=?').run(to, t, to === 4 ? reason : o.cancel_reason, id);
    if (to === 4) {
      refundOrderBonuses(o, t, `Возврат бонусов, заказ №${o.num || id} отменён`);
      if (o.pay_state === 'paid') db.prepare("UPDATE orders SET pay_state='refund' WHERE id=?").run(id);   // оплачено онлайн: деньги нужно вернуть гостю
    }
    if (to === 3 && o.user_id && !o.credited) {
      const u = refresh(db.prepare('SELECT * FROM users WHERE id=?').get(o.user_id));
      const rate = LEVELS.rates[levelOf(u.total)], earn = o.spent ? 0 : Math.floor(o.paid * rate / 100);   // за заказ со списанием бонусы не начисляются
      db.prepare('UPDATE users SET bonus=bonus+?, total=total+?, last_buy=? WHERE id=?').run(earn, o.paid, t, u.id);
      if (o.paid > 0) db.prepare('INSERT INTO accruals(ticket,user_id,staff_id,amount,earn,rate,created_at) VALUES(?,?,?,?,?,?,?)').run('order:' + id, u.id, st.id, o.paid, earn, rate, t);
      if (earn) db.prepare('INSERT INTO bonus_history(user_id,delta,text,created_at) VALUES(?,?,?,?)').run(u.id, earn, `Заказ №${o.num || id} на ${o.paid} ₽`, t);
      db.prepare('UPDATE orders SET credited=1, earn=? WHERE id=?').run(earn, id);
    }
    db.exec('COMMIT');
    if (to === 2 && o.user_id) pushUser(o.user_id, { title: 'Заказ №' + (o.num || id) + ' готов', body: 'Заберите ваш заказ, он ждёт вас', url: '/', tag: 'order-' + id });
    return { ok: true, st: to };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function adminStats(req) {
  authOwner(req);
  const t = now(), m = new Date(t + MSK), day0 = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate()) - MSK;
  const dow = (m.getUTCDay() + 6) % 7, week0 = day0 - dow * 864e5, month0 = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), 1) - MSK;
  const rows = db.prepare("SELECT lines, paid, created_at FROM orders WHERE st<4 AND pay_state!='pending'").all();
  const per = { day: day0, week: week0, month: month0, all: 0 }, res = { items: {}, revenue: {}, orders: {} }, week = [0, 0, 0, 0, 0, 0, 0];
  for (const k in per) { res.items[k] = {}; res.revenue[k] = 0; res.orders[k] = 0; }
  for (const o of rows) {
    const ls = JSON.parse(o.lines);
    for (const k in per) if (o.created_at >= per[k]) { res.revenue[k] += o.paid; res.orders[k]++; for (const l of ls) res.items[k][l.n] = (res.items[k][l.n] || 0) + l.qty; }
    if (o.created_at >= week0) week[Math.min(6, Math.floor((o.created_at - week0) / 864e5))] += o.paid;
  }
  // покупки на кассе: бариста ввёл сумму при начислении бонусов по QR-карте (состав чека неизвестен, учитываем выручку и число чеков)
  for (const a of db.prepare("SELECT amount, created_at FROM accruals WHERE ticket NOT LIKE 'order:%'").all()) {
    for (const k in per) if (a.created_at >= per[k]) { res.revenue[k] += a.amount; res.orders[k]++; }
    if (a.created_at >= week0) week[Math.min(6, Math.floor((a.created_at - week0) / 864e5))] += a.amount;
  }
  res.week = week; res.today = dow;
  res.live = db.prepare("SELECT COUNT(*) n FROM orders WHERE st<3 AND pay_state!='pending'").get().n;
  return { ok: true, ...res };
}


/* ---------- новости для гостей (раздел «Уведомления» в приложении; push-уведомлений нет) ---------- */
/* Текст хранится как есть: «{имя}» подставляет само приложение из карты гостя. */
const newsList = () => ({ ok: true, news: db.prepare('SELECT id, title, body, created_at t FROM news ORDER BY id DESC LIMIT 30').all() });
function newsAdd(req, body) {
  const o = authOwner(req), title = String(body.title || '').trim(), text = String(body.body || '').trim();
  if (title.length < 2 || title.length > 60) throw new HttpError(400, 'Заголовок: от 2 до 60 символов');
  if (text.length > 300) throw new HttpError(400, 'Текст не длиннее 300 символов');
  const r = db.prepare('INSERT INTO news(title,body,created_at) VALUES(?,?,?)').run(title, text, now());
  console.log(`[news] owner=${o.login} id=${r.lastInsertRowid}`);
  return { ok: true, id: Number(r.lastInsertRowid) };
}
function newsDel(req, body) { authOwner(req); db.prepare('DELETE FROM news WHERE id=?').run(+body.id); return { ok: true }; }

/* ---------- приём заказов: пауза своя у каждой кофейни ---------- */
const putSetting = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
const getPause = () => { try { return JSON.parse(getSetting('pause:shops', '{}')) || {}; } catch (e) { return {}; } };   // { id кофейни: остановка }
const getPauses = () => { try { return JSON.parse(getSetting('pauses', '[]')); } catch (e) { return []; } };
const fmtDurSrv = ms => { const m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? m + ' мин' : Math.floor(m / 60) + ' ч' + (m % 60 ? ' ' + m % 60 + ' мин' : ''); };
/* кофейня, к которой относится действие сотрудника: 0 — только пока ни у одной нет адреса */
function staffPoint(id) {
  const L = placeCfg().points; id = +id || 0;
  if (!L.length) return 0;
  const g = id ? L.find(x => x.id === id) : L.length === 1 ? L[0] : null;
  if (!g) throw new HttpError(400, 'Выберите кофейню', { code: 'shop' });
  return g.id;
}
function pauseSet(req, body) {
  const st = authStaff(req), t = now();
  if (!permsOf(st).pause) throw new HttpError(403, 'Остановка приёма заказов вам не доступна. Обратитесь к владельцу');
  const shop = staffPoint(body.shop), all = getPause(), cur = all[shop] || null, save = p => { if (p) all[shop] = p; else delete all[shop]; putSetting('pause:shops', JSON.stringify(all)); };
  if (body.on === true) {
    if (cur) return { ok: true, pauses: all };
    const reason = String(body.reason || '').trim().slice(0, 80) || 'Без указания причины', note = String(body.note || '').trim().slice(0, 200);
    const p = { id: t, t, by: st.name, reason, note, shop };
    save(p);
    putSetting('pauses', JSON.stringify([{ ...p, end: null, endBy: '' }, ...getPauses()].slice(0, 100)));
    console.log(`[pause] ON shop=${shop} by=${st.login} reason=${reason}`);
    if (st.role !== 'Владелец') Promise.resolve().then(() => pushOwner({ title: '⏸ Приём заказов остановлен', body: `${st.name}: ${reason}${note ? '. ' + note : ''}${shopLabel(shop)}`.slice(0, 160), url: '/admin/', tag: 'pause-' + t, urgent: true, vibrate: [400, 150, 400] })).catch(e => console.error('[push] пауза', e));
    return { ok: true, pauses: all };
  }
  if (!cur) return { ok: true, pauses: all };
  putSetting('pauses', JSON.stringify(getPauses().map(e => e.id === cur.id && (e.shop || 0) === shop ? { ...e, end: t, endBy: st.name } : e)));
  save(null);
  console.log(`[pause] OFF shop=${shop} by=${st.login}`);
  if (st.role !== 'Владелец') Promise.resolve().then(() => pushOwner({ title: '▶️ Приём заказов возобновлён', body: `${st.name} возобновил(а) приём заказов (был остановлен ${fmtDurSrv(t - cur.t)})${shopLabel(shop)}`, url: '/admin/', tag: 'pause-end-' + t, urgent: true, vibrate: [300, 120, 300] })).catch(e => console.error('[push] пауза', e));
  return { ok: true, pauses: all };
}


/* ---------- общие данные кофейни: меню, цены, бонусные условия, баннер ---------- */
/* стартовое меню и часы кладём в базу сразу: цены и состав заказа проверяются с первого дня, даже если владелец ещё ничего не сохранял */
(function seedMenu() {
  const d = seedShop(); let n = 0;
  for (const f of ['groups', 'cats', 'items', 'mods', 'banner', 'banners', 'kitchen', 'place']) if (getSetting('shop:' + f, null) === null) { putSetting('shop:' + f, JSON.stringify(d[f])); n++; }
  if (n) putSetting('shop_ver', String(+getSetting('shop_ver', '0') + 1));
})();
const SHOP_PUB = ['groups', 'cats', 'items', 'mods', 'bonus', 'banner', 'banners', 'kitchen', 'place'];
const shopVer = () => +getSetting('shop_ver', '0');
const isStaffReq = req => { try { authStaff(req); return true; } catch (e) { return false; } };
function shopGet(req) {
  const v = +new URL(req.url, 'http://x').searchParams.get('v'), ver = shopVer();
  if (v && v === ver) return { ok: true, same: true, ver, now: now() };
  const out = { ok: true, ver, empty: ver === 0, now: now() };
  for (const f of SHOP_PUB) { const raw = getSetting('shop:' + f, null); if (raw !== null) out[f] = JSON.parse(raw); }
  if (out.bonus) out.bonus = { ...out.bonus, maxPct: maxPct() };
  // дополнения и топпинги «на стопе» гостям (в том числе в старых версиях приложения) не отдаются; персонал видит всё
  if (out.mods && Array.isArray(out.mods.extras) && !isStaffReq(req)) out.mods = { ...out.mods, extras: out.mods.extras.filter(e => !(e && e.off)) };
  return out;
}
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const placeOk = v => isObj(v) && (v.points === undefined || (Array.isArray(v.points) && v.points.length <= 20 && new Set(normPoints(v.points).map(g => g.id)).size === v.points.length && v.points.every(g => isObj(g) && (g.tables === undefined || (Number.isInteger(g.tables) && g.tables >= 1 && g.tables <= 99)) && typeof g.addr === 'string' && g.addr.length <= 120 && (okPoint(g) || (g.lat === null && g.lon === null)))));
const SHOP_CHECK = {
  groups: v => Array.isArray(v) && v.length < 50, cats: v => Array.isArray(v) && v.length < 100, items: v => Array.isArray(v) && v.length < 1000,
  mods: isObj, banner: isObj, kitchen: isObj, place: placeOk, banners: v => Array.isArray(v) && v.length <= 20 && v.every(isObj),
  bonus: v => isObj(v) && arr4(v.rates, null) && v.rates.every(x => x >= 0 && x <= 100) && arr4(v.thresholds, null) && v.thresholds.every((x, i, a) => x >= 0 && (!i || x >= a[i - 1])) && Array.isArray(v.names) && v.names.length === 4 && v.names.every(n => typeof n === 'string' && n.trim() && n.length <= 20)
    && (v.maxPct === undefined || pctOk(v.maxPct)) && numOr(v.welcome, 0) >= 0 && numOr(v.welcome, 0) <= 100000 && numOr(v.birthday, 0) >= 0 && numOr(v.birthday, 0) <= 100000,
};
/* фото и номера позиций попадают в разметку у всех гостей: принимаем только безопасные значения */
const safeImg = v => v === undefined || v === null || (typeof v === 'string' && !/["'<>\\\s`]/.test(v) && !/^\s*javascript:/i.test(v));
const safeRec = x => isObj(x) && Number.isInteger(x.id) && safeImg(x.img) && safeImg(x.orig);
/* бариста присылает только свои правки ([{id, on, p: {номер варианта: цена}}]), они накладываются на текущее меню: устаревшая копия на планшете ничего не затирает */
function staffItems(patch, perms) {
  const base = JSON.parse(getSetting('shop:items', '[]')), by = new Map(patch.map(x => [x.id, x]));
  return base.map(it => {
    const n = by.get(it.id); if (!n) return it;
    const r = { ...it };
    if (n.on !== undefined) { if (!perms.stop) throw new HttpError(403, 'Стоп-лист вам не доступен'); throw new HttpError(400, 'Обновите страницу'); }
    if (n.stop !== undefined) {   // стоп-лист: { id кофейни: 1 — закончилось, 0 — снова есть }
      if (!perms.stop) throw new HttpError(403, 'Стоп-лист вам не доступен');
      const off = new Set(Array.isArray(it.off) ? it.off : []);
      for (const [id, v] of Object.entries(n.stop)) { const g = staffPoint(id); if (v) off.add(g); else off.delete(g); }
      r.off = [...off];
    }
    if (n.p !== undefined) {
      if (!perms.price) throw new HttpError(403, 'Изменение цен вам не доступно');
      r.vs = it.vs.map((v, i) => { if (n.p[i] === undefined) return v; const p = n.p[i]; if (!Number.isInteger(p) || p < 0 || p > 100000) throw new HttpError(400, 'Некорректная цена'); return { ...v, p }; });
    }
    return r;
  });
}
function shopSave(req, body) {
  const st = authStaff(req), owner = st.role === 'Владелец', perms = permsOf(st);
  if (!owner) {
    if (!Array.isArray(body.patch) || !body.patch.length || body.patch.length > 1000 || !body.patch.every(x => isObj(x) && Number.isInteger(x.id) && (x.p === undefined || isObj(x.p)) && (x.stop === undefined || isObj(x.stop)))) throw new HttpError(isObj(body.fields) ? 403 : 400, isObj(body.fields) ? 'Нет прав на изменение. Обновите страницу' : 'Некорректные данные');
    putSetting('shop:items', JSON.stringify(staffItems(body.patch, perms)));
    putSetting('shop_ver', String(shopVer() + 1));
    return { ok: true, ver: shopVer() };
  }
  const f = isObj(body.fields) ? body.fields : {}, put = [];
  if (body.base !== shopVer()) throw new HttpError(409, 'Данные изменились на другом устройстве', { code: 'ver' });   // приложение само объединит правки и повторит
  for (const k of Object.keys(f)) {
    if (!SHOP_PUB.includes(k)) throw new HttpError(400, 'Неизвестное поле: ' + k);
    if (!SHOP_CHECK[k](f[k])) throw new HttpError(400, 'Некорректные данные: ' + k);
    if ((k === 'items' || k === 'banners') && !f[k].every(safeRec)) throw new HttpError(400, 'Некорректные данные: ' + k);
    const raw = JSON.stringify(f[k]);
    if (raw.length > 900e3) throw new HttpError(413, 'Слишком большой объём: ' + k);
    put.push(['shop:' + k, raw]);
  }
  put.forEach(([k, raw]) => putSetting(k, raw));   // сохраняем, только когда проверены все поля
  if (f.place) {   // пауза удалённой кофейни не должна достаться новой
    const ids = new Set([0, ...normPoints(f.place.points).map(g => g.id)]), all = getPause();
    putSetting('pause:shops', JSON.stringify(Object.fromEntries(Object.entries(all).filter(([id]) => ids.has(+id)))));
  }
  if (put.length) putSetting('shop_ver', String(shopVer() + 1));
  return { ok: true, ver: shopVer() };
}
function logAdd(req, body) {
  const st = authStaff(req), text = String(body.text || '').trim().slice(0, 240);
  if (text) { db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(now(), st.name, text); db.prepare('DELETE FROM actlog WHERE id<(SELECT MAX(id)-1000 FROM actlog)').run(); }
  return { ok: true };
}
const logList = (req, body) => {
  authOwner(req); body = body || {};
  const per = Math.max(5, Math.min(50, Math.round(+body.per) || 20)), q = String(body.q || '').trim().slice(0, 60).toLowerCase();
  let rows = db.prepare('SELECT t, who, text FROM actlog ORDER BY id DESC').all();   // в журнале не больше ~1000 записей; регистр у кириллицы в SQLite не учитывается, поэтому ищем здесь
  if (q) rows = rows.filter(r => (r.who + ' ' + r.text).toLowerCase().includes(q));
  const total = rows.length, pages = Math.max(1, Math.ceil(total / per)), page = Math.max(1, Math.min(pages, Math.round(+body.page) || 1));
  return { ok: true, total, page, pages, per, log: rows.slice((page - 1) * per, page * per) };
};

/* ---------- сотрудники: ими управляет владелец ---------- */
const staffRows = () => db.prepare("SELECT * FROM staff WHERE deleted=0 AND role<>'Владелец' ORDER BY id").all().map(staffDto);
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + scrypt(pw, salt); };
const cleanPerms = p => ({ price: !!(p && p.price), stop: !!(p && p.stop), pause: !!(p && p.pause), bonus: !(p && p.bonus === false) });
function staffList(req) { authOwner(req); return { ok: true, staff: staffRows() }; }
function staffCreate(req, body) {
  authOwner(req);
  const name = String(body.name || '').trim(), login = String(body.login || '').trim().toLowerCase(), pw = String(body.password || ''), role = body.role === 'Администратор' ? 'Администратор' : 'Бариста';
  if (!name || name.length > 30) throw new HttpError(400, 'Введите имя');
  if (!/^[a-z0-9._-]{3,30}$/.test(login)) throw new HttpError(400, 'Логин: латиница и цифры, от 3 знаков');
  if (pw.length < 8) throw new HttpError(400, 'Пароль: не короче 8 символов');
  if (db.prepare('SELECT 1 FROM staff WHERE login=?').get(login)) throw new HttpError(409, 'Такой логин уже есть');
  db.prepare('INSERT INTO staff(login,name,role,pass_hash,perms) VALUES(?,?,?,?,?)').run(login, name, role, hashPw(pw), JSON.stringify(cleanPerms(body.perms || { stop: true })));
  return { ok: true, staff: staffRows() };
}
function staffUpdate(req, body) {
  authOwner(req);
  const s = db.prepare("SELECT * FROM staff WHERE id=? AND deleted=0 AND role<>'Владелец'").get(+body.id);
  if (!s) throw new HttpError(404, 'Сотрудник не найден');
  if (body.active !== undefined) db.prepare('UPDATE staff SET active=? WHERE id=?').run(body.active ? 1 : 0, s.id);
  if (body.perms) db.prepare('UPDATE staff SET perms=? WHERE id=?').run(JSON.stringify(cleanPerms(body.perms)), s.id);
  if (body.password !== undefined) {
    if (String(body.password).length < 8) throw new HttpError(400, 'Пароль: не короче 8 символов');
    db.prepare('UPDATE staff SET pass_hash=? WHERE id=?').run(hashPw(String(body.password)), s.id);
    db.prepare('DELETE FROM staff_sessions WHERE staff_id=?').run(s.id);   // новый пароль: старые входы закрываются
  }
  if (body.active === false || body.active === 0) db.prepare('DELETE FROM staff_sessions WHERE staff_id=?').run(s.id);
  return { ok: true, staff: staffRows() };
}
function staffDelete(req, body) {
  authOwner(req);
  const s = db.prepare("SELECT * FROM staff WHERE id=? AND deleted=0 AND role<>'Владелец'").get(+body.id);
  if (!s) throw new HttpError(404, 'Сотрудник не найден');
  db.prepare('DELETE FROM staff_sessions WHERE staff_id=?').run(s.id);
  db.prepare("UPDATE staff SET deleted=1, active=0, login=? WHERE id=?").run('~' + s.id + '~' + s.login, s.id);
  return { ok: true, staff: staffRows() };
}
function staffLogout(req) { const tk = bearer(req); if (tk) db.prepare('DELETE FROM staff_sessions WHERE token_hash=?').run(hmac('s:' + tk)); return { ok: true }; }
const staffMe = req => ({ ok: true, staff: staffDto(authStaff(req)) });
function photoSave(req, body) {
  authOwner(req);
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(body.dataUrl || ''));
  if (!m) throw new HttpError(400, 'Нужна картинка JPEG');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 100 || buf.length > 3e6) throw new HttpError(400, 'Картинка до 3 МБ');
  const name = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) + '.jpg';
  fs.mkdirSync(UPLOADS, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS, name), buf);
  return { ok: true, url: process.env.LOCO_BROWSER ? 'data:image/jpeg;base64,' + buf.toString('base64') : '/uploads/' + name };
}


/* ---------- push-уведомления (в т.ч. для приложения, добавленного на экран «Домой» на iPhone) ---------- */
const push = require('./push');
const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const vapidKeys = () => {
  let v; try { v = JSON.parse(getSetting('vapid', 'null')); } catch (e) {}
  if (!v) { v = push.makeVapid(); putSetting('vapid', JSON.stringify(v)); }
  return v;
};
const pushSubject = () => { try { return 'https://' + new URL(process.env.PUBLIC_URL || '').host; } catch (e) { return 'https://example.com'; } };
function pushKey() { return { ok: true, key: vapidKeys().pub }; }
function pushSubscribe(req, body, staffId) {
  const ep = String(body.endpoint || ''), k = body.keys || {};
  let u; try { u = new URL(ep); } catch (e) { throw new HttpError(400, 'Некорректная подписка'); }
  const local = process.env.PUSH_ALLOW_LOCAL === '1' && u.hostname === 'localhost';
  if (!local && !(u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname))) throw new HttpError(400, 'Неподдерживаемый сервис уведомлений');
  if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || ep.length > 600) throw new HttpError(400, 'Некорректная подписка');
  let uid = null; if (guestTok(req)) { try { uid = authUser(req).id; } catch (e) {} }
  db.prepare('INSERT INTO push_subs(endpoint,p256dh,auth,user_id,staff_id,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, user_id=COALESCE(excluded.user_id, push_subs.user_id), staff_id=COALESCE(excluded.staff_id, push_subs.staff_id)').run(ep, k.p256dh, k.auth, uid, staffId || null, now());
  return { ok: true };
}
const staffPushSub = (req, body) => { const st = authStaff(req); const r = pushSubscribe(req, body, st.id); db.prepare('UPDATE push_subs SET shop=? WHERE endpoint=?').run(Math.max(0, Math.round(+body.shop) || 0), String(body.endpoint)); return r; };
function staffPushOff(req, body) { authStaff(req); db.prepare('UPDATE push_subs SET staff_id=NULL WHERE endpoint=?').run(String(body.endpoint || '')); return { ok: true }; }
/* новый заказ: push всем устройствам сотрудников (кроме отключённых) */
async function pushStaff(payload, shop = 0) {   // устройство, закреплённое за одной кофейней, чужих заказов не получает
  const subs = db.prepare("SELECT p.* FROM push_subs p JOIN staff s ON s.id=p.staff_id WHERE s.active=1 AND s.deleted=0 AND s.role<>'Владелец' AND (?=0 OR p.shop=0 OR p.shop=?)").all(shop, shop);   // владельцу заказы не приходят
  return pushTo(subs, payload);
}
/* напоминание сотрудникам: заказ принят, но не взят в работу уже более 10 минут (один раз на заказ) */
const LATE_MIN = 10;
setInterval(() => {
  try {   // онлайн-заказы, которые не оплатили за 15 минут, отменяются, бонусы возвращаются
    for (const o of db.prepare("SELECT id FROM orders WHERE st=0 AND pay_state='pending' AND created_at<?").all(now() - PAY_WAIT)) cancelUnpaid(o.id, 'Оплата не поступила за 15 минут');
  } catch (e) { console.error('[pay-expire]', e); }
  try {
    const t = now(), rows = db.prepare("SELECT id, num, tbl, shop, created_at FROM orders WHERE st=0 AND pay_state!='pending' AND late_pushed=0 AND created_at<? AND created_at>?").all(t - LATE_MIN * 60e3, t - 6 * 3600e3);
    for (const o of rows) {
      db.prepare('UPDATE orders SET late_pushed=1 WHERE id=?').run(o.id);
      const min = Math.floor((t - o.created_at) / 60e3);
      pushStaff({ title: '⏰ Заказ №' + (o.num || o.id) + ' ждёт уже ' + min + ' мин', body: 'Он ещё не взят в работу. Откройте панель и возьмите заказ' + shopLabel(o.shop), url: '/staff/', tag: 'order-late-' + o.id, urgent: true, vibrate: [300, 120, 300, 120, 600] }, o.shop).catch(e => console.error('[push] напоминание', e));
    }
  } catch (e) { console.error('[late]', e); }
}, 30e3).unref();
/* владельцу: остановка приёма заказов */
async function pushOwner(payload) {
  const subs = db.prepare("SELECT p.* FROM push_subs p JOIN staff s ON s.id=p.staff_id WHERE s.active=1 AND s.deleted=0 AND s.role='Владелец'").all();
  return pushTo(subs, payload);
}
function pushUnlink(body) { db.prepare('UPDATE push_subs SET user_id=NULL WHERE endpoint=?').run(String(body.endpoint || '')); return { ok: true }; }
function pushUnsub(body) { db.prepare('DELETE FROM push_subs WHERE endpoint=?').run(String(body.endpoint || '')); return { ok: true }; }
/* push для приложения Android (RuStore Push): токен хранится в push_subs с адресом «rustore:<токен>», фильтры по гостям, барист и владельцу общие */
const RS_PROJECT = () => process.env.RUSTORE_PROJECT_ID || '', RS_TOKEN = () => process.env.RUSTORE_PUSH_TOKEN || '';
async function rustoreSend(sub, payload) {
  if (!RS_PROJECT() || !RS_TOKEN()) return 0;   // RuStore Push не подключён: устройство остаётся в базе, ничего не отправляем
  const data = {}; for (const [k, v] of Object.entries(payload || {})) if (v != null && typeof v !== 'object') data[k] = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
  if (data.url && data.url.startsWith('/')) data.url = (process.env.PUBLIC_URL || '').replace(/\/+$/, '') + data.url;
  const res = await fetch(`https://vkpns.rustore.ru/v1/projects/${encodeURIComponent(RS_PROJECT())}/messages:send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RS_TOKEN() },
    body: JSON.stringify({ message: { token: sub.endpoint.slice(8), data } }), signal: AbortSignal.timeout(10000),
  });
  return res.status;
}
const sendAny = (s, payload, v) => s.endpoint.startsWith('rustore:') ? rustoreSend(s, payload) : push.send(s, payload, v, pushSubject());
function pushNative(req, body, staffId) {
  const tk = String(body.token || '');
  if (body.provider !== 'rustore' || tk.length < 16 || tk.length > 4000 || /\s/.test(tk)) throw new HttpError(400, 'Некорректный токен устройства');
  let uid = null; if (!staffId && guestTok(req)) { try { uid = authUser(req).id; } catch (e) {} }
  db.prepare("INSERT INTO push_subs(endpoint,p256dh,auth,user_id,staff_id,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=COALESCE(excluded.user_id, push_subs.user_id), staff_id=COALESCE(excluded.staff_id, push_subs.staff_id)").run('rustore:' + tk, '-', '-', uid, staffId || null, now());
  return { ok: true, endpoint: 'rustore:' + tk };
}
async function pushTo(subs, payload) {
  if (process.env.LOCO_BROWSER) return 0;   // в демо push недоступен
  let sent = 0; const v = vapidKeys();
  await Promise.all(subs.map(async s => {
    try {
      const st = await sendAny(s, payload, v);
      if (st === 404 || st === 410) db.prepare('DELETE FROM push_subs WHERE id=?').run(s.id); else if (st >= 200 && st < 300) sent++;
      else console.warn('[push] ответ', st, s.endpoint.startsWith('rustore:') ? 'rustore' : new URL(s.endpoint).host);
    } catch (e) { console.warn('[push] ошибка', e.message); }
  }));
  return sent;
}
const pushUser = (uid, payload) => pushTo(db.prepare("SELECT p.* FROM push_subs p WHERE p.user_id=? AND (p.staff_id IS NULL OR p.staff_id NOT IN (SELECT id FROM staff WHERE role='Владелец'))").all(uid), payload);

/* версия сайта: по ней открытое приложение понимает, что вышло обновление, и перезагружается */
let verCache = { t: 0, v: '' };
function siteVersion() {
  if (Date.now() - verCache.t < 5000) return verCache.v;
  let m = 0;
  const walk = (d, deep) => { for (const n of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
    if (n.isDirectory()) { if (deep && /^(js|css|staff|admin)$/.test(n.name)) walk(path.join(d, n.name), false); }
    else if (/\.(html|js|css|json)$/.test(n.name)) m = Math.max(m, fs.statSync(path.join(ROOT, d, n.name)).mtimeMs); } };
  try { walk('.', true); } catch (e) {}
  verCache = { t: Date.now(), v: String(Math.round(m)) };
  return verCache.v;
}

/* ---------- HTTP ---------- */
const routes = {
  'POST /api/auth/send-code': (r, b, ip) => sendCode('register', b, ip, r.headers['user-agent']),
  'POST /api/auth/verify': (r, b, ip) => verifyCode('register', b, ip),
  'POST /api/auth/login/send-code': (r, b, ip) => sendCode('login', b, ip, r.headers['user-agent']),
  'POST /api/auth/login/verify': (r, b, ip) => verifyCode('login', b, ip),
  'POST /api/auth/logout': r => logout(r),
  'GET /api/ping': () => ({ ok: true, online: pay.enabled() }),
  'POST /api/pay/webhook': (r, b) => payWebhook(r, b),
  // признак VPN: страна из заголовка прокси (если есть), иначе по локальной таблице адресов (server/geo-ok.json), внешних запросов нет
  'GET /api/net': (r, b, ip) => { const h = r.headers, c = String(h['cf-ipcountry'] || h['x-country-code'] || h['x-geoip-country-code'] || '').toUpperCase(); const hdr = HOPS && /^[A-Z][A-Z0-9]$/.test(c) ? c : ''; return { vpn: hdr ? !['RU', 'UA'].includes(hdr) : geo.zone(clientIp(r)) === 'foreign' }; },
  'GET /api/me': r => me(r),
  'POST /api/me/erase': r => eraseUser(authUser(r).id, 'guest'),
  'GET /api/seller': () => ({ ok: true, text: legal.render('seller', legalReqs()).text }),
  'GET /api/legal': () => { const d = legalDocs(); return { consent: { version: d.consent.version }, policy: { version: d.policy.version }, terms: { version: d.terms.version }, email: legalReqs().email }; },
  'POST /api/admin/clients/erase': (r, b) => adminErase(r, b),
  'GET /api/news': () => newsList(),
  'POST /api/admin/news/add': (r, b) => newsAdd(r, b),
  'POST /api/admin/news/delete': (r, b) => newsDel(r, b),
  'POST /api/admin/limits/reset': (r, b) => limitsReset(r, b),
  'POST /api/admin/destruction/export': r => destructionExport(r),
  'POST /api/admin/consents': (r, b) => consentList(r, b),
  'POST /api/admin/consents/export': (r, b) => consentExport(r, b),
  'POST /api/admin/legal': r => legalGet(r),
  'POST /api/admin/legal/set': (r, b) => legalSet(r, b),
  'POST /api/me/email': (r, b) => setEmail(r, b),
  'GET /api/qr': r => issueQr(r),
  'GET /api/qr/reserve': r => reserveQr(r),
  'POST /api/staff/login': (r, b, ip) => staffLogin(b, ip, r),
  'POST /api/owner/setup/state': () => ownerSetupState(),
  'POST /api/owner/setup/begin': (r, b, ip) => ownerSetupBegin(b, ip),
  'POST /api/owner/setup/verify': (r, b, ip) => ownerSetupVerify(b, ip),
  'POST /api/owner/setup/finish': (r, b, ip) => ownerSetupFinish(b, ip),
  'POST /api/staff/lookup': (r, b) => lookup(r, b),
  'POST /api/staff/find': (r, b) => findByLast4(r, b),
  'POST /api/staff/pick': (r, b) => pickClient(r, b),
  'POST /api/staff/accrue': (r, b) => accrue(r, b),
  'POST /api/staff/phone-request': (r, b) => phoneRequestCreate(r, b),
  'POST /api/admin/phone-requests': r => phoneReqList(r),
  'POST /api/admin/phone-requests/resolve': (r, b) => phoneReqResolve(r, b),
  'POST /api/shift/get': (r, b) => { authOwner(r); return shiftRun(() => shift.day(String(b.date || shift.mskDate(now())))); },
  'POST /api/shift/upload': (r, b) => {
    const st = authOwner(r), data = String(b.data || '');
    if (!data || data.length > 28e6 || !/^[A-Za-z0-9+/=\s]+$/.test(data)) throw new HttpError(400, 'Не удалось открыть файл. Выгрузите его из Restik заново');
    return shiftRun(() => shift.upload({ name: String(b.name || '').slice(0, 200), buf: Buffer.from(data, 'base64'), kind: ['stock', 'recipe', 'prepack'].includes(b.kind) ? b.kind : '', dishName: String(b.dish || '').slice(0, 120), who: st.name }));
  },
  'POST /api/shift/map': (r, b) => { const st = authOwner(r); return shiftRun(() => shift.mapSet({ item: b.item, variant: b.variant, productId: b.product, mult: b.mult, all: !!b.all, who: st.name })); },
  'POST /api/shift/products': (r, b) => { authOwner(r); return shiftRun(() => shift.products(String(b.q || '').slice(0, 80))); },
  'POST /api/shift/confirm': (r, b) => { const st = authOwner(r); return shiftRun(() => shift.confirm(String(b.date || ''), st.name)); },
  'POST /api/shift/reopen': (r, b) => { const st = authOwner(r); return shiftRun(() => shift.reopen(String(b.date || ''), st.name)); },
  'POST /api/shift/csv': (r, b) => { authOwner(r); return shiftRun(() => ({ ok: true, csv: shift.csv(String(b.date || ''), !!b.supp) })); },
  'POST /api/orders/create': (r, b, ip) => createOrder(r, b, ip),
  'POST /api/orders/status': (r, b) => orderStatuses(b),
  'POST /api/staff/orders': r => staffOrders(r),
  'POST /api/staff/orders/set': (r, b) => staffOrderSet(r, b),
  'POST /api/admin/stats': r => adminStats(r),
  'GET /api/pause': () => ({ ok: true, pauses: getPause() }),
  'POST /api/staff/pause': (r, b) => pauseSet(r, b),
  'POST /api/admin/pauses': r => { authOwner(r); return { ok: true, pauses: getPauses() }; },
  'GET /api/shop': r => shopGet(r),
  'POST /api/shop/save': (r, b) => shopSave(r, b),
  'POST /api/log/add': (r, b) => logAdd(r, b),
  'POST /api/admin/log': (r, b) => logList(r, b),
  'POST /api/staff/login/2fa': (r, b, ip) => staffLogin2fa(b, ip, r),
  'POST /api/staff/login/2fa-setup': (r, b, ip) => staffLogin2faSetup(b, ip),
  'POST /api/admin/staff/link': (r, b) => staffLink(r, b),
  'POST /api/admin/password': (r, b, ip) => ownerPassword(r, b, ip),
  'POST /api/admin/2fa/status': r => tfStatus(r),
  'POST /api/admin/2fa/setup': r => tfSetup(r),
  'POST /api/admin/2fa/enable': (r, b) => tfEnable(r, b),
  'POST /api/admin/2fa/disable': (r, b) => tfDisable(r, b),
  'POST /api/staff/me': r => staffMe(r),
  'POST /api/staff/logout': r => staffLogout(r),
  'POST /api/admin/staff': r => staffList(r),
  'POST /api/admin/staff/create': (r, b) => staffCreate(r, b),
  'POST /api/admin/staff/update': (r, b) => staffUpdate(r, b),
  'POST /api/admin/staff/delete': (r, b) => staffDelete(r, b),
  'POST /api/admin/photo': (r, b) => photoSave(r, b),
  'GET /api/push/key': () => pushKey(),
  'POST /api/push/subscribe': (r, b) => pushSubscribe(r, b),
  'POST /api/push/native': (r, b) => pushNative(r, b),
  'POST /api/push/unsubscribe': (r, b) => pushUnsub(b),
  'POST /api/push/unlink': (r, b) => pushUnlink(b),
  'POST /api/staff/push/subscribe': (r, b) => staffPushSub(r, b),
  'POST /api/staff/push/unsubscribe': (r, b) => staffPushOff(r, b),
  'GET /api/version': () => ({ ok: true, v: siteVersion() }),
  'POST /api/admin/clients': r => adminClients(r),
  'POST /api/admin/bonus': (r, b) => adminBonus(r, b),
  'POST /api/admin/settings': (r, b) => adminSettings(r, b),
  'POST /api/sms/callback': (r, b) => { console.log('[sms callback]', JSON.stringify(b).slice(0, 300)); return { ok: true }; },
  'GET /api/sms/callback': r => { console.log('[sms callback]', String(r.url).slice(0, 300)); return { ok: true }; },
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.h264': 'application/octet-stream' };
function readBody(req, lim = 120e3) {
  return new Promise((res, rej) => {
    const parts = []; let n = 0;   // собираем байты и декодируем целиком: русская буква занимает 2 байта и может попасть на границу кусков
    req.on('data', c => { const b = Buffer.from(c); parts.push(b); n += b.length; if (n > lim) { rej(new HttpError(413, 'Слишком большой запрос')); req.destroy(); } });
    req.on('error', rej);
    req.on('end', () => {
      const s = req.rawBody = Buffer.concat(parts).toString('utf8'); let v;
      try { v = s ? JSON.parse(s) : {}; } catch (e) { return rej(new HttpError(400, 'Некорректный JSON')); }
      isObj(v) ? res(v) : rej(new HttpError(400, 'Некорректный запрос'));
    });
  });
}
function cors(req, res) {
  const o = req.headers.origin;
  if (o && (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(o))) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes('*') ? '*' : o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}
const json = (res, s, o, h) => { res.writeHead(s, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h }); res.end(JSON.stringify(o)); };

/* TRUST_PROXY — сколько своих прокси стоит перед сервером. Берём адрес, который дописал наш прокси (с конца списка): начало X-Forwarded-For присылает сам клиент, ему верить нельзя */
const HOPS = Math.max(0, Math.round(envNum('TRUST_PROXY', 0)));
const clientIp = req => { const l = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean); return (HOPS && l[Math.max(0, l.length - HOPS)]) || req.socket.remoteAddress || ''; };
const server = http.createServer((req, res) => handle(req, res).catch(e => {   // любая неожиданная ошибка: отвечаем, а не держим соединение
  const bad = e instanceof URIError || e.code === 'ERR_INVALID_URL';
  if (!bad) console.error(e);
  if (!res.headersSent) res.writeHead(bad ? 400 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(bad ? 'Некорректный адрес' : 'Ошибка сервера');
}));
async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), ip = clientIp(req);
  if (url.pathname.startsWith('/api/')) {
    cors(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const h = routes[req.method + ' ' + url.pathname];
    if (!h) return json(res, 404, { ok: false, error: 'Не найдено' });
    if (GATED_API.has(url.pathname) && gateOn() && !deviceOk(req)) return json(res, 404, { ok: false, error: 'Не найдено' });   // вход только с устройства, открывшего страницу по ссылке
    try {
      const body = req.method === 'POST' ? await readBody(req, url.pathname === '/api/admin/photo' ? 4.5e6 : url.pathname === '/api/shop/save' ? 4e6 : url.pathname === '/api/shift/upload' ? 28e6 : 120e3) : {};
      const out = await h(req, body, ip), hd = {};
      const secure = /^https/.test(process.env.PUBLIC_URL || '') || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      if (out && out.token && /^\/api\/auth\/(login\/)?verify$/.test(url.pathname)) hd['Set-Cookie'] = `lc_sid=${out.token}; Path=/; Max-Age=${400 * 86400}; HttpOnly; SameSite=Lax${secure}`;
      else if (url.pathname === '/api/auth/logout') hd['Set-Cookie'] = `lc_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
      else if (url.pathname === '/api/me' && out && out.user && !bearer(req) && guestCookie(req)) hd['X-Restored'] = '1';
      json(res, 200, out, hd);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      json(res, e.status || 500, { ok: false, error: e.status ? e.message : 'Ошибка сервера', ...(e.extra || {}) }, e.extra && e.extra.retryAfter ? { 'Retry-After': e.extra.retryAfter } : {});
    }
    return;
  }
  if (/^\/(privacy|consent|seller|terms)\/?$/.test(url.pathname)) {
    const d = legalDocs(), doc = url.pathname.startsWith('/privacy') ? d.policy : url.pathname.startsWith('/seller') ? legal.render('seller', legalReqs()) : url.pathname.startsWith('/terms') ? d.terms : d.consent;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(legal.page(doc));
  }
  if (url.pathname.startsWith('/uploads/')) {
    const n = path.basename(decodeURIComponent(url.pathname));
    return fs.readFile(path.join(UPLOADS, n), (err, data) => {
      if (err || !/^[0-9a-f]{24}\.jpg$/.test(n)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' }); res.end(data);
    });
  }
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[\/\\])+/, '');
  if (p.endsWith(path.sep)) p += 'index.html';
  const f = path.join(ROOT, p);
  let extra = {};
  const pg = /^\/(staff)\/(index\.html)?$/.exec(url.pathname);
  if (pg && gateOn()) {
    const cn = 'lc_dk_s', q = url.searchParams.get('k') || '', raw = q && dkCheck(q) ? q : dkCheck(cookieOf(req, cn)) ? cookieOf(req, cn) : '';
    if (!raw) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end('Not found'); }
    const secure = /^https/.test(process.env.PUBLIC_URL || '') || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    extra = { 'Set-Cookie': `${cn}=${encodeURIComponent(raw)}; Path=/; Max-Age=${3650 * 86400}; HttpOnly; SameSite=Lax${secure}` };
  }
  if (!f.startsWith(ROOT) || /(^|[\/\\])(server|deploy|docs|\.|node_modules)|\.md$/i.test(path.relative(ROOT, f))) { res.writeHead(404); return res.end(); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // на настоящем сервере база работает здесь, а не в браузере гостя
    if (url.pathname === '/js/config.js') data = Buffer.from(String(data).replace("LC_BACKEND = 'browser'", "LC_BACKEND = 'server'"));
    const ext = path.extname(f), tag = '"' + crypto.createHash('md5').update(data).digest('hex').slice(0, 16) + '"';
    // страницы, скрипты и стили всегда сверяются с сервером (быстро, по ETag), картинки и шрифты кешируются на неделю
    const cc = /\.(png|jpe?g|webp|mp4|woff2?|ttf|svg)$/.test(ext) ? 'public, max-age=604800' : 'no-cache';
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag, 'Cache-Control': cc, ...extra }); return res.end(); }
    const rg = ext === '.mp4' && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');   // iPhone просит видео кусками
    if (rg && (rg[1] || rg[2])) {
      const from = rg[1] ? +rg[1] : Math.max(0, data.length - +rg[2]), to = rg[1] && rg[2] ? Math.min(+rg[2], data.length - 1) : data.length - 1;
      if (from > to) { res.writeHead(416, { 'Content-Range': `bytes */${data.length}` }); return res.end(); }
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${from}-${to}/${data.length}`, 'Content-Length': to - from + 1, 'Cache-Control': cc, ...extra }); return res.end(data.subarray(from, to + 1));
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', ETag: tag, 'Cache-Control': cc, ...extra }); res.end(data);
  });
}

process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));
process.on('uncaughtException', e => console.error('[uncaughtException]', e));
/* разовый переход на 4 уровня и лимит списания: прежние названия, пороги и ставки владельца сохраняются, добавляется четвёртый уровень */
(function bonusSteps() {
  const c = bonusCfg();
  if (!Array.isArray(c.names) || c.names.length !== 3) return;
  const th = arr3(c.thresholds, [0, 3000, 8000]), rt = arr3(c.rates, [3, 5, 7]);
  const next = { names: [...c.names, 'Арабика'], thresholds: [...th, Math.max(25000, th[2] * 2)], rates: [...rt, Math.max(9, rt[2])], maxPct: MAXPCT_DEF, welcome: numOr(c.welcome, WELCOME_BONUS), birthday: numOr(c.birthday, 100) };
  putSetting('shop:bonus', JSON.stringify(next));
  putSetting('shop_ver', String(shopVer() + 1));
})();

if (require.main === module) {
  server.listen(PORT, () => console.log(`Loco: http://localhost:${PORT}  (SMS ${DRY_RUN ? 'DRY-RUN' : MOBILE_ID ? 'mobile-id' : 'live'})`));
}
module.exports = server;
