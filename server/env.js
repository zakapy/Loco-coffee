'use strict';
// Мини-загрузчик .env (корень проекта), уже заданные переменные окружения не перезаписываются.
const fs = require('node:fs'), path = require('node:path');
/* значение в кавычках берётся как есть; без кавычек всё после # — комментарий, в том числе когда само значение пустое */
const value = v => { const q = /^(["'])(.*?)\1\s*(#.*)?$/.exec(v); return q ? q[2] : v.replace(/(^|\s+)#.*$/, ''); };
try {
  for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = value(m[2]);
  }
} catch (e) {}
