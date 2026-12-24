#!/usr/bin/env node
'use strict';
/* Сброс доступа владельца: после него /admin/ предлагает зарегистрироваться заново
   (логин, пароль, повтор пароля, подключение 2FA и секретное слово из OWNER_SETUP_WORD в .env).
   Запуск (Node ≥ 22):  node server/tools/owner-reset.js [--db путь] [--yes]
   Без --yes ничего не меняет. Перед сбросом делает копию базы рядом с ней.
   Что происходит: старые пароль и 2FA владельца перестают действовать, все его сессии закрываются, открывается регистрация.
   Меню, настройки, гости, заказы и согласия не затрагиваются. Перезапуск сервера не нужен. */
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path'), fs = require('node:fs');
const args = process.argv.slice(2), has = f => args.includes(f), val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const file = val('--db') || process.env.DB_FILE || path.join(__dirname, '..', 'data', 'loco.db');
if (!fs.existsSync(file)) { console.error('База не найдена: ' + file); process.exit(1); }
const db = new DatabaseSync(file);
const owners = db.prepare("SELECT id, login FROM staff WHERE role='Владелец'").all();
console.log('База: ' + file + (has('--yes') ? '' : '   (пробный запуск: ничего не меняется)'));
console.log('Владелец сейчас: ' + (owners.length ? owners.map(o => o.login).join(', ') : 'не создан'));
if (!has('--yes')) { console.log('\nЧтобы выполнить: добавьте --yes'); process.exit(0); }
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const bak = path.join(path.dirname(file), 'loco-до-сброса-владельца-' + stamp + '.db');
db.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
db.exec('BEGIN');
const put = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
for (const o of owners) {
  db.prepare('DELETE FROM staff_sessions WHERE staff_id=?').run(o.id);
  db.prepare('DELETE FROM settings WHERE k=?').run('totp:' + o.id);
}
put('owner:setup', '1'); put('owner:setup:pend', '[]');
db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(Date.now(), 'Сервер', 'Сброс доступа владельца: открыта регистрация заново');
db.exec('COMMIT');
console.log('Копия базы: ' + bak);
console.log('Готово. Откройте /admin/ — там будет регистрация владельца. Секретное слово берётся из OWNER_SETUP_WORD в .env.');
console.log('Напоминание: в .env на сервере должна быть строка OWNER_SETUP_WORD=… (и сервер перезапущен после её добавления), иначе регистрацию не завершить.');
