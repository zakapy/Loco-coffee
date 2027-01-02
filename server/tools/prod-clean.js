#!/usr/bin/env node
'use strict';
/* Очистка тестовых журналов перед боевым запуском.
   Запуск (Node ≥ 22):  node server/tools/prod-clean.js [--db путь] [--yes] [--users] [--news] [--start N]
   Без --yes ничего не меняет: только показывает, сколько записей будет удалено.
   Перед удалением делает копию базы рядом с ней (loco-до-очистки-<дата>.db).

   Очищается: журнал действий, заказы (нумерация начнётся заново; --start N — с номера N+1), начисления по QR,
   использованные QR, SMS-коды, счётчики защиты, запросы смены номера, отчёты и журнал раздела «Смена».
   Всегда сохраняется: журнал согласий и тексты версий, меню и цены, настройки владельца, сотрудники, паузы,
   справочники Restik (составы, соответствия).
   --users  дополнительно удаляет тестовые карты гостей (их бонусы, историю, сессии, подписки push). Журнал согласий не трогается.
   --news   дополнительно удаляет новости. */
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path'), fs = require('node:fs');
const args = process.argv.slice(2), has = f => args.includes(f), val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const file = val('--db') || process.env.DB_FILE || path.join(__dirname, '..', 'data', 'loco.db');
if (!fs.existsSync(file)) { console.error('База не найдена: ' + file); process.exit(1); }
const yes = has('--yes'), start = Math.max(0, Math.floor(+val('--start') || 0));
const db = new DatabaseSync(file);
const exists = t => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const count = t => exists(t) ? db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c : null;

const plan = [
  ['actlog', 'журнал действий'], ['orders', 'заказы'], ['accruals', 'начисления по QR'], ['qr_used', 'использованные QR'],
  ['sms_codes', 'SMS-коды'], ['sms_fail', 'сбои SMS'], ['probes', 'счётчики защиты'], ['phone_requests', 'запросы смены номера'],
  ['shift_reports', 'отчёты смены'], ['shift_audit', 'журнал «Смены»'], ['restik_uploads', 'журнал загрузок Restik'],
  ['stock_items', 'позиции остатков'], ['stock_snapshots', 'снимки остатков'],
];
if (has('--news')) plan.push(['news', 'новости']);
if (has('--users')) plan.push(['bonus_history', 'история бонусов'], ['sessions', 'сессии гостей'], ['users', 'карты гостей'], ['bonus_marks', 'отметки о выданных бонусах']);

console.log('База: ' + file + (yes ? '' : '   (пробный запуск: ничего не меняется)'));
for (const [t, n] of plan) { const c = count(t); console.log('  ' + n.padEnd(28) + (c === null ? '— таблицы нет' : c)); }
console.log('  журнал согласий (не трогается)    ' + count('consents'));
if (!yes) { console.log('\nЧтобы выполнить: добавьте --yes'); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const bak = path.join(path.dirname(file), 'loco-до-очистки-' + stamp + '.db');
db.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
console.log('\nКопия сохранена: ' + bak);

db.exec('BEGIN');
try {
  for (const [t] of plan) if (exists(t)) db.exec(`DELETE FROM ${t}`);
  if (has('--users')) {
    db.exec('DELETE FROM push_subs WHERE user_id IS NOT NULL');
    db.exec("DELETE FROM sqlite_sequence WHERE name='users'");
  }
  const seq = db.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get();
  if (seq) {
    for (const t of ['orders', 'actlog', 'accruals', 'bonus_history', 'phone_requests', 'sms_codes', 'probes', 'sms_fail', 'restik_uploads', 'shift_audit', 'stock_snapshots'])
      db.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(t);
    if (start) db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('orders',?)").run(start);
  }
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); console.error('Ошибка, ничего не изменено: ' + e.message); process.exit(1); }
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
console.log('Готово. Перезапустите сервер: systemctl restart loco');
if (has('--users')) console.log('Тестовые карты гостей удалены. Журнал согласий сохранён.');
