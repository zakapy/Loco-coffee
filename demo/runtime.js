/* Демо-режим Loco: настоящий код сервера (server/*.js) выполняется прямо в браузере, база SQLite (sql.js) лежит в IndexedDB.
   Так демо работает на статичном хостинге (GitHub Pages), а гость, бариста и владелец видят общие данные на одном устройстве.
   На настоящем сервере этот файл ничего не делает (window.LC_BACKEND !== 'browser'). */
(function () {
  'use strict';
  if (window.LC_BACKEND !== 'browser' || window.LC_API) return;

  const BASE = new URL('..', document.currentScript.src).href;     // корень сайта, в том числе /Loco-coffee/
  const BASE_PATH = new URL(BASE).pathname;
  const IDB_NAME = 'loco-demo:' + BASE_PATH;
  /* учётные записи только для демо: на настоящем сервере пароли задаются в .env */
  /* Версия стартового меню (js/core.js): увеличивайте, когда оно меняется. */
  const MENU_REV = '4';
  /* У приложения есть своя копия меню в памяти телефона, и она тоже перекрывает стартовое: убираем из неё только меню и баннеры. */
  try {
    if (localStorage.getItem('lc_demo_menu_rev') !== MENU_REV) {
      const shop = JSON.parse(localStorage.getItem('loco_shop_v5') || 'null');
      if (shop) { ['groups', 'cats', 'items', 'mods', 'banner', 'banners'].forEach(f => delete shop[f]); localStorage.setItem('loco_shop_v5', JSON.stringify(shop)); }
      localStorage.removeItem('lc_shop_snap3'); localStorage.removeItem('lc_shop_ver3');
      localStorage.setItem('lc_demo_menu_rev', MENU_REV);
    }
  } catch (e) {}
  const DEMO = { owner: ['owner', 'loco-owner'], barista: ['barista', 'loco-barista'] };

  /* ---------- хэши (сервер вызывает их синхронно, поэтому WebCrypto не подходит) ---------- */
  const enc = new TextEncoder(), dec = new TextDecoder();
  const K256 = [];
  (function () { for (let n = 2; K256.length < 64; n++) { let p = true; for (let d = 2; d * d <= n; d++) if (n % d === 0) { p = false; break; } if (p) K256.push((Math.cbrt(n) % 1 * 4294967296) >>> 0); } })();
  const pad = m => { const len = ((m.length + 9 + 63) >> 6) << 6, b = new Uint8Array(len); b.set(m); b[m.length] = 0x80; const dv = new DataView(b.buffer); dv.setUint32(len - 8, Math.floor(m.length / 0x20000000)); dv.setUint32(len - 4, (m.length << 3) >>> 0); return dv; };
  const words = h => { const o = new Uint8Array(h.length * 4), dv = new DataView(o.buffer); h.forEach((v, i) => dv.setUint32(i * 4, v >>> 0)); return o; };
  function sha256(m) {
    const dv = pad(m), H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19], w = new Int32Array(64);
    const rot = (x, n) => (x >>> n) | (x << (32 - n));
    for (let o = 0; o < dv.byteLength; o += 64) {
      for (let i = 0; i < 64; i++) w[i] = i < 16 ? dv.getInt32(o + i * 4) : (w[i - 16] + (rot(w[i - 15], 7) ^ rot(w[i - 15], 18) ^ (w[i - 15] >>> 3)) + w[i - 7] + (rot(w[i - 2], 17) ^ rot(w[i - 2], 19) ^ (w[i - 2] >>> 10))) | 0;
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0, t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
    }
    return words(H);
  }
  function sha1(m) {
    const dv = pad(m), H = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0], w = new Int32Array(80);
    const rol = (x, n) => (x << n) | (x >>> (32 - n));
    for (let o = 0; o < dv.byteLength; o += 64) {
      for (let i = 0; i < 80; i++) w[i] = i < 16 ? dv.getInt32(o + i * 4) : rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let [a, b, c, d, e] = H;
      for (let i = 0; i < 80; i++) {
        const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
        const t = (rol(a, 5) + f + e + [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6][(i / 20) | 0] + w[i]) | 0;
        e = d; d = c; c = rol(b, 30); b = a; a = t;
      }
      [a, b, c, d, e].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
    }
    return words(H);
  }
  const HASH = { sha256, sha1 };

  /* ---------- Buffer: только то, что нужно серверу ---------- */
  const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '')), c => c.charCodeAt(0));
  class Buf extends Uint8Array {
    static from(x, e) {
      if (typeof x !== 'string') return new Buf(Uint8Array.from(x instanceof ArrayBuffer ? new Uint8Array(x) : x).buffer);
      const u = e === 'hex' ? Uint8Array.from(x.match(/../g) || [], h => parseInt(h, 16)) : e === 'base64' || e === 'base64url' ? unb64(x) : enc.encode(x);
      return new Buf(u.buffer);
    }
    static alloc(n) { return new Buf(n); }
    static concat(list) { const out = new Buf(list.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; }
    static isBuffer(x) { return x instanceof Buf; }
    slice(a, b) { return this.subarray(a, b); }
    toString(e, start, end) {
      const u = start === undefined ? this : this.subarray(start, end);
      if (e === 'hex') return Array.from(u, v => v.toString(16).padStart(2, '0')).join('');
      if (e === 'base64') return b64(u);
      if (e === 'base64url') return b64(u).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return dec.decode(u);
    }
    get dv() { return new DataView(this.buffer, this.byteOffset, this.byteLength); }
    readUInt16LE(o) { return this.dv.getUint16(o, true); }
    readUInt32LE(o) { return this.dv.getUint32(o, true); }
    readUInt32BE(o) { return this.dv.getUint32(o); }
    writeUInt16LE(v, o) { this.dv.setUint16(o, v, true); }
    writeUInt32LE(v, o) { this.dv.setUint32(o, v >>> 0, true); }
    writeUInt32BE(v, o) { this.dv.setUint32(o || 0, v >>> 0); }
  }
  const bytes = x => typeof x === 'string' ? Buf.from(x) : Buf.from(x);

  function hmac(alg, key, msg) {
    const H = HASH[alg]; let k = bytes(key); if (k.length > 64) k = Buf.from(H(k));
    const ik = new Uint8Array(64).fill(0x36), ok = new Uint8Array(64).fill(0x5c);
    k.forEach((v, i) => { ik[i] ^= v; ok[i] ^= v; });
    return H(Buf.concat([ok, H(Buf.concat([ik, msg]))]));
  }
  function scryptSync(password, salt, len) {
    const N = 16384, r = 8, P = bytes(password);
    const pbkdf2 = (s, n) => { const out = new Uint8Array(n); for (let i = 1, o = 0; o < n; i++, o += 32) out.set(hmac('sha256', P, Buf.concat([s, Uint8Array.of(0, 0, i >> 8, i & 255)])).subarray(0, Math.min(32, n - o)), o); return out; };
    const B = pbkdf2(bytes(salt), 128 * r), X = new Int32Array(32 * r), dv = new DataView(B.buffer), V = new Int32Array(32 * r * N), T = new Int32Array(32 * r), x = new Int32Array(16);
    for (let i = 0; i < X.length; i++) X[i] = dv.getInt32(i * 4, true);
    const R = (a, n) => (a << n) | (a >>> (32 - n));
    const Q = [[4, 0, 12, 8], [9, 5, 1, 13], [14, 10, 6, 2], [3, 15, 11, 7], [1, 0, 3, 2], [6, 5, 4, 7], [11, 10, 9, 8], [12, 15, 14, 13]];
    function blockMix() {
      const last = X.slice((2 * r - 1) * 16);
      for (let i = 0; i < 2 * r; i++) {
        for (let j = 0; j < 16; j++) last[j] ^= X[i * 16 + j];
        x.set(last);
        for (let n = 0; n < 4; n++) for (const [a, b, c, d] of Q) { x[a] ^= R(x[b] + x[c] | 0, 7); x[d] ^= R(x[a] + x[b] | 0, 9); x[c] ^= R(x[d] + x[a] | 0, 13); x[b] ^= R(x[c] + x[d] | 0, 18); }
        for (let j = 0; j < 16; j++) last[j] = last[j] + x[j] | 0;
        T.set(last, ((i >> 1) + (i & 1) * r) * 16);
      }
      X.set(T);
    }
    for (let i = 0; i < N; i++) { V.set(X, i * 32 * r); blockMix(); }
    for (let i = 0; i < N; i++) { const j = X[(2 * r - 1) * 16] & (N - 1); for (let k = 0; k < 32 * r; k++) X[k] ^= V[j * 32 * r + k]; blockMix(); }
    for (let i = 0; i < X.length; i++) dv.setInt32(i * 4, X[i], true);
    return Buf.from(pbkdf2(B, len));
  }
  const randomBytes = n => { const b = new Buf(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536)); return b; };
  const unsupported = () => { throw new Error('Недоступно в демо-версии'); };
  const cryptoShim = {
    randomBytes, scryptSync,
    randomInt: (a, b) => { const min = b === undefined ? 0 : a, max = b === undefined ? a : b; return min + crypto.getRandomValues(new Uint32Array(1))[0] % (max - min); },
    timingSafeEqual: (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; },
    createHash: alg => { const parts = []; return { update(x) { parts.push(bytes(x)); return this; }, digest(e) { const out = Buf.from(HASH[alg](Buf.concat(parts))); return e ? out.toString(e) : out; } }; },
    createHmac: (alg, key) => { const parts = []; return { update(x) { parts.push(bytes(x)); return this; }, digest(e) { const out = Buf.from(hmac(alg, key, Buf.concat(parts))); return e ? out.toString(e) : out; } }; },
    generateKeyPairSync: unsupported, createPrivateKey: unsupported, sign: unsupported, createECDH: unsupported, hkdfSync: unsupported, createCipheriv: unsupported, createDecipheriv: unsupported,
  };

  /* ---------- zlib: crc32 (архив журнала согласий) и распаковка deflate (файлы .xlsx в отчётах смены) ---------- */
  const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = b => { let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function inflateRawSync(src, opt) {
    const max = (opt && opt.maxOutputLength) || 1 << 26, out = []; let p = 0, bit = 0, val = 0;
    const need = n => { while (bit < n) { if (p >= src.length) throw new Error('обрезанный архив'); val |= src[p++] << bit; bit += 8; } };
    const take = n => { need(n); const v = val & ((1 << n) - 1); val >>>= n; bit -= n; return v; };
    const tree = lens => { const count = new Array(16).fill(0), next = [], map = new Map(); lens.forEach(l => count[l]++); count[0] = 0; for (let i = 1, c = 0; i < 16; i++) next[i] = c = (c + count[i - 1]) << 1; lens.forEach((l, s) => { if (l) map.set((1 << l) | next[l]++, s); }); return map; };
    const sym = t => { let c = 1; while (c < 65536) { c = (c << 1) | take(1); const s = t.get(c); if (s !== undefined) return s; } throw new Error('повреждённый архив'); };
    const LB = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258], LX = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DB = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577], DX = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    let fin = 0;
    while (!fin) {
      fin = take(1); const type = take(2);
      if (type === 0) { val = 0; bit = 0; const n = src[p] | (src[p + 1] << 8); p += 4; for (let i = 0; i < n; i++) out.push(src[p++]); }
      else {
        let lt, dt;
        if (type === 1) { lt = tree(Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)); dt = tree(new Array(30).fill(5)); }
        else {
          const nl = take(5) + 257, nd = take(5) + 1, nc = take(4) + 4, cl = new Array(19).fill(0);
          [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15].slice(0, nc).forEach(i => { cl[i] = take(3); });
          const ct = tree(cl), lens = [];
          while (lens.length < nl + nd) { const s = sym(ct); if (s < 16) lens.push(s); else { const rep = s === 16 ? take(2) + 3 : s === 17 ? take(3) + 3 : take(7) + 11, v = s === 16 ? lens[lens.length - 1] : 0; for (let i = 0; i < rep; i++) lens.push(v); } }
          lt = tree(lens.slice(0, nl)); dt = tree(lens.slice(nl));
        }
        for (let s; (s = sym(lt)) !== 256;) {
          if (s < 256) out.push(s);
          else { const len = LB[s - 257] + take(LX[s - 257]), d = sym(dt), dist = DB[d] + take(DX[d]); for (let i = 0; i < len; i++) out.push(out[out.length - dist]); }
          if (out.length > max) throw new Error('слишком большой архив');
        }
      }
    }
    return Buf.from(out);
  }

  /* ---------- база: интерфейс node:sqlite поверх sql.js ---------- */
  let SQL = null, sdb = null;
  const openDb = data => { if (sdb) sdb.close(); sdb = new SQL.Database(data || undefined); sdb.run('PRAGMA foreign_keys=ON'); };
  const bind = a => a.map(v => v === undefined ? null : typeof v === 'bigint' ? Number(v) : typeof v === 'boolean' ? +v : v);
  const scalar = q => sdb.exec(q)[0].values[0][0];
  function query(sql, args, one) {
    const st = sdb.prepare(sql), rows = [];
    try { st.bind(bind(args)); while (st.step()) { rows.push(st.getAsObject()); if (one) break; } } finally { st.free(); }
    return rows;
  }
  class DatabaseSync {
    exec(sql) { sdb.exec(sql); }
    prepare(sql) {
      return {
        get: (...a) => query(sql, a, true)[0],
        all: (...a) => query(sql, a),
        run: (...a) => { query(sql, a); return { changes: sdb.getRowsModified(), lastInsertRowid: scalar('SELECT last_insert_rowid()') }; },
      };
    }
  }

  /* ---------- IndexedDB ---------- */
  let idbP = null;
  const idb = () => idbP || (idbP = new Promise((ok, no) => { const q = indexedDB.open(IDB_NAME, 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => { const d = q.result;
    d.onversionchange = () => { d.close(); location.reload(); };   // демо сбросили в другой вкладке: закрываем базу и начинаем заново
    ok(d); }; q.onerror = () => no(q.error); }));
  const idbGet = async k => { const d = await idb(); return new Promise((ok, no) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); }); };
  const idbPut = async obj => { const d = await idb(); return new Promise((ok, no) => { const t = d.transaction('kv', 'readwrite'); for (const k in obj) t.objectStore('kv').put(obj[k], k); t.oncomplete = ok; t.onerror = () => no(t.error); }); };

  /* несколько открытых вкладок (гость, бариста, владелец) работают с базой строго по очереди */
  let chain = Promise.resolve();
  const locked = fn => {
    if (navigator.locks) return navigator.locks.request(IDB_NAME, fn);
    const r = chain.then(fn); chain = r.catch(() => {}); return r;
  };

  /* ---------- загрузка модулей сервера ---------- */
  let handler = null, loadedVer = -1;
  async function loadServer(saved) {
    const names = ['env', 'db', 'legal', 'secret', 'smsaero', 'geo', 'greet', 'pay', 'push', 'restik', 'shift', 'server'];
    const [src, wasm] = await Promise.all([
      Promise.all(names.map(n => realFetch(BASE + 'server/' + n + '.js?v=10').then(r => { if (!r.ok) throw new Error('нет файла server/' + n + '.js'); return r.text(); }))),
      realFetch(BASE + 'vendor/sql-wasm.wasm').then(r => r.arrayBuffer()),
      new Promise((ok, no) => { const s = document.createElement('script'); s.src = BASE + 'vendor/sql-wasm.js'; s.onload = ok; s.onerror = no; document.head.appendChild(s); }),
    ]);
    SQL = await window.initSqlJs({ wasmBinary: wasm });
    openDb(saved);
    const process = {
      env: { LOCO_BROWSER: '1', SMS_DRY_RUN: '1', APP_SECRET: 'loco-demo-only', DB_FILE: '/demo/loco.db', OWNER_LOGIN: DEMO.owner[0], OWNER_PASSWORD: DEMO.owner[1], STAFF_LOGIN: DEMO.barista[0], STAFF_PASSWORD: DEMO.barista[1] },
      on() {},
    };
    const nofile = () => { throw Object.assign(new Error('нет файла'), { code: 'ENOENT' }); };
    const path = {
      sep: '/', join: (...a) => a.join('/').replace(/\/+/g, '/').replace(/\/[^/]+\/\.\./g, ''), dirname: p => p.replace(/\/[^/]*$/, '') || '/', basename: p => p.split('/').pop(),
      extname: p => (/\.[^./]*$/.exec(p) || [''])[0], normalize: p => p, relative: (a, b) => b.slice(a.length + 1),
    };
    const builtin = {
      'node:http': { createServer: h => { handler = h; return { listen() {} }; } },
      'node:crypto': cryptoShim, 'node:sqlite': { DatabaseSync },
      'node:fs': { readFileSync: nofile, readdirSync: nofile, statSync: nofile, readFile: (f, cb) => cb(new Error('нет файла')), writeFileSync() {}, mkdirSync() {}, copyFileSync() {} },
      'node:path': path, 'node:zlib': { crc32, inflateRawSync },
    };
    builtin.crypto = cryptoShim; builtin.fs = builtin['node:fs']; builtin.path = path;
    const cache = {}, main = {};
    const load = id => {
      if (builtin[id]) return builtin[id];
      const n = id.replace('./', '');
      if (cache[n]) return cache[n].exports;
      const module = cache[n] = n === 'server' ? main : {}; module.exports = {};
      const i = names.indexOf(n);
      if (i < 0) throw new Error('нет модуля ' + id);
      /* фоновые таймеры сервера (напоминания, очистка) в демо не нужны: они работали бы с базой вне очереди */
      const timer = () => ({ unref() {} });
      new Function('require', 'module', 'exports', '__dirname', '__filename', 'process', 'Buffer', 'setInterval', 'setTimeout', src[i] + '\n//# sourceURL=' + BASE + 'server/' + n + '.js')
        .call(module.exports, load, module, module.exports, '/demo/server', '/demo/server/' + n + '.js', process, Buf, timer, timer);
      return module.exports;
    };
    load.main = main;
    load('./server');
  }

  /* Демо-база хранит меню, сохранённое из кабинета владельца, и оно перекрывает стартовое из js/core.js.
     Когда стартовое меню меняется, увеличьте MENU_REV: сохранённое меню сбросится, карты гостей и заказы останутся. */
  function freshMenu() {
    if (query("SELECT v FROM settings WHERE k='demo:menu_rev'", [], true)[0]?.v === MENU_REV) return;
    sdb.run("DELETE FROM settings WHERE k IN ('shop:groups','shop:cats','shop:items','shop:mods','shop:banner','shop:banners')");
    sdb.run("UPDATE settings SET v=CAST(v AS INTEGER)+1 WHERE k='shop_ver'");
    query("INSERT INTO settings(k,v) VALUES('demo:menu_rev',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [MENU_REV]);
  }

  let ready = null;
  /* Запуск демо-сервера на секунду-другую (на телефоне и дольше) занимает главный поток: касания не обрабатываются.
     Поэтому ждём, пока заставка уйдёт с экрана, а не пока доиграет анимация: иначе «Смахните вверх» не слушается пальца,
     и меню открывается само по таймеру. */
  const afterSplash = () => new Promise(ok => {
    const t0 = Date.now();
    (function wait() {
      const e = document.getElementById('spl');
      if (!e && document.readyState === 'loading') return setTimeout(wait, 30);   // разметка заставки ещё не прочитана
      if (!e || e.dataset.go || Date.now() - t0 > 20000) return setTimeout(ok, e ? 500 : 0);   // 500 мс: даём заставке уехать
      setTimeout(wait, 50);
    })();
  });
  /* первый запуск: модули сервера создают таблицы и демо-сотрудников, всё под общей блокировкой */
  const start = () => locked(async () => {
    const saved = await idbGet('db');
    loadedVer = (await idbGet('ver')) || 0;
    await loadServer(saved);
    freshMenu();
    await save();
  });
  /* один запрос к серверу: взять свежую базу, выполнить, сохранить изменения */
  async function run(method, url, headers, body) {
    if (!ready) ready = afterSplash().then(start).catch(e => { ready = null; throw e; });
    await ready;
    return locked(async () => {
      const ver = (await idbGet('ver')) || 0;
      if (ver !== loadedVer) { openDb(await idbGet('db')); loadedVer = ver; }
      const before = scalar('SELECT total_changes()');
      const out = await dispatch(method, url, headers, body);
      if (scalar('SELECT total_changes()') !== before) await save();
      return out;
    });
  }
  async function save() {
    const data = sdb.export();                       // export() переоткрывает базу: настройку ключей включаем снова
    sdb.run('PRAGMA foreign_keys=ON');
    loadedVer++; await idbPut({ db: data, ver: loadedVer });
  }

  function dispatch(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      const ev = {};
      const req = { method, url, headers, socket: { remoteAddress: '127.0.0.1' }, on(n, f) { ev[n] = f; return this; }, destroy() {} };
      const hd = {};
      const res = { status: 200, setHeader(k, v) { hd[k] = v; }, writeHead(s, h) { this.status = s; Object.assign(hd, h || {}); }, end(data) { resolve({ status: this.status, headers: hd, body: data === undefined ? '' : data }); } };
      Promise.resolve(handler(req, res)).catch(reject);
      if (ev.data && body) ev.data(body);
      if (ev.end) ev.end();
    });
  }

  /* ---------- перехват запросов страниц к /api/ ---------- */
  const realFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    const i = url.pathname.indexOf('/api/');
    if (url.origin !== location.origin || i < 0) return realFetch(input, init);
    const path = url.pathname.slice(i) + url.search, method = ((init && init.method) || 'GET').toUpperCase();
    if (path.startsWith('/api/push/') || path.startsWith('/api/staff/push/'))
      return new Response(JSON.stringify({ ok: false, error: 'В демо-версии push-уведомления недоступны' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    const headers = {};
    new Headers((init && init.headers) || {}).forEach((v, k) => { headers[k] = v; });
    const out = await run(method, path, headers, init && init.body);
    const hd = {}; for (const k in out.headers) if (k.toLowerCase() !== 'set-cookie') hd[k] = String(out.headers[k]);
    return new Response(out.body, { status: out.status, headers: hd });
  };

  async function reset() {
    try { const d = await idb(); d.close(); } catch (e) {}
    await new Promise(ok => { const q = indexedDB.deleteDatabase(IDB_NAME); q.onsuccess = q.onerror = ok; });
    for (const store of [localStorage, sessionStorage]) Object.keys(store).filter(k => /^(loco_|lc_)/.test(k)).forEach(k => store.removeItem(k));
    location.href = BASE;
  }

  window.LocoDemo = { page: async path => (await run('GET', path, {}, '')).body, reset, accounts: DEMO, base: BASE };

  /* ---------- ярлычок «демо»: переход между тремя приложениями и пароли ---------- */
  addEventListener('DOMContentLoaded', () => {
    if (window.parent !== window || document.documentElement.hasAttribute('data-doc')) return;   // не в предпросмотре и не на страницах документов
    if (location.pathname === BASE_PATH || location.pathname === BASE_PATH + 'index.html') return;   // в гостевом приложении ярлычка нет, только у баристы и владельца
    const box = document.createElement('div');
    box.id = 'lc-demo';
    box.innerHTML = '<button type="button" class="t" aria-expanded="false">демо</button><div class="p" hidden><b>Демо-версия Loco</b>' +
      '<a href="' + BASE + '">Гостю</a><a href="' + BASE + 'staff/">Баристе</a><a href="' + BASE + 'admin/">Владельцу</a>' +
      '<p>Бариста: <code>' + DEMO.barista[0] + '</code> / <code>' + DEMO.barista[1] + '</code><br>Владелец: <code>' + DEMO.owner[0] + '</code> / <code>' + DEMO.owner[1] + '</code></p>' +
      '<p>SMS не отправляются: код показывается на экране. Данные хранятся только в этом браузере.</p><button type="button" class="r">Сбросить демо</button></div>';
    document.body.appendChild(box);
    const p = box.querySelector('.p'), t = box.querySelector('.t');
    t.onclick = () => { p.hidden = !p.hidden; t.setAttribute('aria-expanded', String(!p.hidden)); };
    box.querySelector('.r').onclick = () => { if (confirm('Удалить все демо-данные на этом устройстве?')) reset(); };
    addEventListener('pointerdown', e => { if (!box.contains(e.target)) { p.hidden = true; t.setAttribute('aria-expanded', 'false'); } });
  });
})();
