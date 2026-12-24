'use strict';
/* Web Push без зависимостей: шифрование RFC 8291 (aes128gcm) и подпись VAPID RFC 8292 (ES256). */
const crypto = require('node:crypto');
const b64u = b => Buffer.from(b).toString('base64url');

function makeVapid() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pj = publicKey.export({ format: 'jwk' });
  return { priv: privateKey.export({ format: 'jwk' }), pub: b64u(Buffer.concat([Buffer.from([4]), Buffer.from(pj.x, 'base64url'), Buffer.from(pj.y, 'base64url')])) };
}
function vapidJwt(v, audience, subject) {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), c = b64u(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + c), { key: crypto.createPrivateKey({ key: v.priv, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
  return h + '.' + c + '.' + b64u(sig);
}
function encrypt(sub, payload) {
  const ua = Buffer.from(sub.p256dh, 'base64url'), auth = Buffer.from(sub.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(ua), salt = crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const enc = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, enc]);
}
/* возвращает статус ответа push-сервиса: 201 — принято, 404/410 — подписка умерла */
async function send(sub, payload, v, subject, ttl) {
  const aud = new URL(sub.endpoint).origin;
  const r = await fetch(sub.endpoint, {
    method: 'POST', body: encrypt(sub, JSON.stringify(payload)), signal: AbortSignal.timeout(10000),
    headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl || 86400), Urgency: 'normal', Authorization: `vapid t=${vapidJwt(v, aud, subject)}, k=${v.pub}` },
  });
  return r.status;
}
module.exports = { makeVapid, send, encrypt };
