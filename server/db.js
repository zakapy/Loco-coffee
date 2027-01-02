'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const file = process.env.DB_FILE || path.join(__dirname, 'data', 'loco.db');
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,          -- 79001234567
  name TEXT NOT NULL,
  birth TEXT NOT NULL,                 -- YYYY-MM-DD
  bonus INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  consent_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sms_codes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  payload TEXT NOT NULL,               -- данные регистрации (name,birth), JSON
  attempts INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sms_codes_phone ON sms_codes(phone, created_at);
CREATE INDEX IF NOT EXISTS sms_codes_ip ON sms_codes(ip, created_at);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bonus_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL
);`);
try { db.exec('ALTER TABLE sms_codes ADD COLUMN provider_id TEXT'); } catch (e) {} // id запроса mobile-id
try { db.exec('ALTER TABLE users ADD COLUMN last_buy INTEGER'); } catch (e) {} // последняя покупка (для сброса уровня)
try { db.exec('ALTER TABLE users ADD COLUMN bd_year INTEGER'); } catch (e) {}  // год последнего подарка на день рождения
try { db.exec('ALTER TABLE users ADD COLUMN email TEXT'); } catch (e) {}   // почта для электронных чеков
db.exec('CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL)');
/* почта гостей больше не собирается: ранее сохранённые адреса стираются */
try { db.exec('UPDATE users SET email=NULL WHERE email IS NOT NULL'); db.exec('UPDATE orders SET email=NULL WHERE email IS NOT NULL'); } catch (e) {}
module.exports = db;
db.exec(`
CREATE TABLE IF NOT EXISTS staff(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  login TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'Бариста',
  pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS staff_sessions(
  token_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS qr_used(nonce TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accruals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket TEXT NOT NULL UNIQUE,         -- одноразовый билет: повторное начисление невозможно
  user_id INTEGER NOT NULL REFERENCES users(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  amount INTEGER NOT NULL, earn INTEGER NOT NULL, rate INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS accruals_user ON accruals(user_id, created_at);`);
db.exec(`
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  okey TEXT NOT NULL,                  -- секрет заказа: по нему гость (в т.ч. без карты) узнаёт статус
  user_id INTEGER REFERENCES users(id),
  tbl TEXT NOT NULL, lines TEXT NOT NULL,
  sum INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL, earn INTEGER NOT NULL DEFAULT 0,
  pay TEXT, st INTEGER NOT NULL DEFAULT 0, note TEXT, email TEXT, name TEXT, phone TEXT,
  refunded INTEGER NOT NULL DEFAULT 0, credited INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_st ON orders(st, created_at);
CREATE TABLE IF NOT EXISTS phone_requests(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, old_phone TEXT NOT NULL, new_phone TEXT NOT NULL,
  staff_id INTEGER, staff_name TEXT, created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new', resolved_by TEXT, resolved_at INTEGER, note TEXT);
CREATE INDEX IF NOT EXISTS phone_requests_st ON phone_requests(status, created_at);`);
try { db.exec('ALTER TABLE staff ADD COLUMN perms TEXT'); } catch (e) {}                 // права сотрудника: {price,stop,pause}
try { db.exec('ALTER TABLE staff ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
db.exec(`
CREATE TABLE IF NOT EXISTS actlog(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL
);`);
try { db.exec('ALTER TABLE users ADD COLUMN bd_gift INTEGER NOT NULL DEFAULT 0'); } catch (e) {}   // неистраченный подарок ко дню рождения
try { db.exec('ALTER TABLE users ADD COLUMN bd_exp INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
try { db.exec("ALTER TABLE orders ADD COLUMN pay_state TEXT NOT NULL DEFAULT ''"); } catch (e) {}   // для онлайн-оплаты: pending (ждёт оплаты) / paid / refund (деньги нужно вернуть)
try { db.exec("ALTER TABLE orders ADD COLUMN pay_ref TEXT NOT NULL DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE orders ADD COLUMN pay_url TEXT NOT NULL DEFAULT ''"); } catch (e) {}
try { db.exec('ALTER TABLE orders ADD COLUMN spent_gift INTEGER NOT NULL DEFAULT 0'); } catch (e) {}   // сколько из списанных бонусов было подарочными
try { db.exec("ALTER TABLE users ADD COLUMN gender TEXT NOT NULL DEFAULT ''"); } catch (e) {}      // m / f / пусто (у старых карт)
try { db.exec('ALTER TABLE users ADD COLUMN lvl INTEGER'); } catch (e) {}                          // последний известный уровень (для уведомлений об изменении)
db.exec(`
CREATE TABLE IF NOT EXISTS push_subs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  user_id INTEGER, created_at INTEGER NOT NULL
);`);
try { db.exec('ALTER TABLE orders ADD COLUMN disc INTEGER NOT NULL DEFAULT 0'); } catch (e) {}   // скидка за бонусы, % от чека
try { db.exec('ALTER TABLE orders ADD COLUMN num INTEGER'); } catch (e) {}   // номер заказа в течение дня (по МСК): его называет гость, сверяет бариста; id остаётся уникальным
db.exec('UPDATE orders SET num=(SELECT COUNT(*) FROM orders o2 WHERE o2.id<=orders.id AND (o2.created_at+10800000)/86400000=(orders.created_at+10800000)/86400000) WHERE num IS NULL');
try { db.exec('ALTER TABLE orders ADD COLUMN cancel_reason TEXT'); } catch (e) {}   // причина отмены, которую указал сотрудник
try { db.exec('ALTER TABLE orders ADD COLUMN late_pushed INTEGER NOT NULL DEFAULT 0'); } catch (e) {}   // напоминание «заказ не взят в работу» уже отправлено
try { db.exec('ALTER TABLE orders ADD COLUMN shop INTEGER NOT NULL DEFAULT 0'); } catch (e) {}   // id кофейни из настройки place.points, 0 — не указана
try { db.exec('ALTER TABLE push_subs ADD COLUMN shop INTEGER NOT NULL DEFAULT 0'); } catch (e) {}   // кофейня устройства сотрудника, 0 — все
try { db.exec('ALTER TABLE push_subs ADD COLUMN staff_id INTEGER'); } catch (e) {} // устройство сотрудника: push о новых заказах

/* журнал согласий: записи не удаляются, тексты версий неизменяемы */
try { db.exec('ALTER TABLE sms_codes ADD COLUMN sms_id TEXT'); } catch (e) {}   // id SMS у провайдера
db.exec(`
CREATE TABLE IF NOT EXISTS consent_texts(version TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS consents(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL, phone_hash TEXT NOT NULL, user_id INTEGER,
  given_at INTEGER NOT NULL, tz TEXT,
  consent_version TEXT NOT NULL, policy_version TEXT NOT NULL,
  ip TEXT, ua TEXT,
  code_sent_at INTEGER, code_verified_at INTEGER, sms_id TEXT,
  status TEXT NOT NULL DEFAULT 'given', revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS consents_phone ON consents(phone_hash);
CREATE TABLE IF NOT EXISTS reg_block(phone_hash TEXT PRIMARY KEY, until INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS consents_nodel BEFORE DELETE ON consents BEGIN SELECT RAISE(ABORT,'журнал согласий нельзя удалять'); END;
CREATE TRIGGER IF NOT EXISTS consents_noedit BEFORE UPDATE ON consents
  WHEN NEW.given_at IS NOT OLD.given_at OR NEW.consent_version IS NOT OLD.consent_version OR NEW.policy_version IS NOT OLD.policy_version
    OR NEW.code_sent_at IS NOT OLD.code_sent_at OR NEW.code_verified_at IS NOT OLD.code_verified_at OR NEW.sms_id IS NOT OLD.sms_id OR NEW.phone_hash IS NOT OLD.phone_hash
  BEGIN SELECT RAISE(ABORT,'запись журнала согласий неизменяема'); END;
CREATE TRIGGER IF NOT EXISTS ctexts_nodel BEFORE DELETE ON consent_texts BEGIN SELECT RAISE(ABORT,'тексты версий нельзя удалять'); END;
CREATE TRIGGER IF NOT EXISTS ctexts_noedit BEFORE UPDATE ON consent_texts BEGIN SELECT RAISE(ABORT,'тексты версий неизменяемы'); END;
`);

/* отзыв согласия: фиксируем только факт; блокировки повторной регистрации нет (данные уничтожены полностью) */
try { db.exec('ALTER TABLE consents ADD COLUMN revoked_by TEXT'); } catch (e) {}
db.exec('DELETE FROM reg_block');
db.exec('DROP TRIGGER IF EXISTS consents_noedit');
db.exec(`CREATE TRIGGER consents_noedit BEFORE UPDATE ON consents
  WHEN NEW.given_at IS NOT OLD.given_at OR NEW.consent_version IS NOT OLD.consent_version OR NEW.policy_version IS NOT OLD.policy_version
    OR NEW.code_sent_at IS NOT OLD.code_sent_at OR NEW.code_verified_at IS NOT OLD.code_verified_at OR NEW.sms_id IS NOT OLD.sms_id
    OR (NEW.phone_hash IS NOT OLD.phone_hash AND NOT (OLD.status='given' AND NEW.status='revoked'))
  BEGIN SELECT RAISE(ABORT,'запись журнала согласий неизменяема'); END;`);

/* Удаление данных о новостях и рекламных уведомлениях (по решению владельца). Перед удалением — копия файла базы. */
{
  const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  const drops = [['users', 'news_ok'], ['users', 'news_at'], ['users', 'bd_push'], ['push_subs', 'news']].filter(([t, c]) => cols(t).includes(c));
  if (drops.length) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fs.copyFileSync(file, file + '.before-news-drop'); } catch (e) { console.error('[db] копия перед очисткой не создана', e.message); }
    for (const [t, c] of drops) db.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
  }
}

try { db.exec("ALTER TABLE consents ADD COLUMN terms_version TEXT NOT NULL DEFAULT ''"); } catch (e) {}   // версия условий бонусной карты, принятых второй отметкой
// отдельное необязательное согласие на рекламные SMS; записанное значение не меняется
try { db.exec('ALTER TABLE consents ADD COLUMN sms_ads INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
db.exec(`CREATE TRIGGER IF NOT EXISTS consents_noads BEFORE UPDATE OF sms_ads ON consents BEGIN SELECT RAISE(ABORT,'запись журнала согласий неизменяема'); END;`);
db.exec(`CREATE TABLE IF NOT EXISTS news(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
);`);   // новости в приложении (без push)
db.exec(`CREATE TABLE IF NOT EXISTS destruction_acts(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, by_who TEXT NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL DEFAULT '');`);   // акты уничтожения ПДн (без самих данных)
