#!/usr/bin/env node
'use strict';
/* Включение защиты панели смены «ключ устройства»: /staff/ и вход сотрудников открываются только по личной ссылке с ключом.
   Запуск (Node ≥ 22):  node server/tools/staff-gate.js [--db путь] [--yes] [--off]
   Без --yes ничего не меняет. С --yes защита включается (с --off — выключается).
   Ссылки сотрудникам владелец выдаёт в админке: «Сотрудники» → сотрудник → «Выдать ссылку».
   Админка /admin/ и вход владельца этой защитой не закрываются (их защищают логин, пароль и 2FA).
   ВАЖНО: после включения сотрудники без ссылки не смогут открыть /staff/ — выдайте им ссылки. Перезапуск сервера не нужен. */
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path'), fs = require('node:fs');
const args = process.argv.slice(2), has = f => args.includes(f), val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const file = val('--db') || process.env.DB_FILE || path.join(__dirname, '..', 'data', 'loco.db');
if (!fs.existsSync(file)) { console.error('База не найдена: ' + file); process.exit(1); }
const db = new DatabaseSync(file);
const on = db.prepare("SELECT v FROM settings WHERE k='gate:on'").get();
const staff = db.prepare("SELECT COUNT(*) c FROM staff WHERE deleted=0 AND active=1 AND role<>'Владелец'").get().c;
console.log('База: ' + file + (has('--yes') ? '' : '   (пробный запуск: ничего не меняется)'));
console.log('Защита «ключ устройства»: ' + (on && on.v === '1' ? 'включена' : 'выключена') + '; активных сотрудников: ' + staff);
if (!has('--yes')) { console.log('\nЧтобы включить: добавьте --yes (выключить: --yes --off)'); process.exit(0); }
const v = has('--off') ? '' : '1';
db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run('gate:on', v);
db.prepare('INSERT INTO actlog(t,who,text) VALUES(?,?,?)').run(Date.now(), 'Сервер', v ? 'Включена защита «ключ устройства» для панели смены' : 'Выключена защита «ключ устройства»');
console.log(v ? 'Защита включена. Выдайте сотрудникам ссылки в админке: «Сотрудники» → «Выдать ссылку».' : 'Защита выключена.');
