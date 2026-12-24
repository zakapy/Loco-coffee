'use strict';
/* Онлайн-оплата. Заказ создаётся в состоянии «ждёт оплаты» и попадает баристе только после того, как платёжная система
   подтвердила платёж (запрос на /api/pay/webhook с подписью HMAC-SHA256 по PAY_WEBHOOK_SECRET). Приложение само «оплату» не подтверждает.
   Пока PAY_PROVIDER не задан, онлайн-оплата выключена: сервер не принимает такие заказы. */
const crypto = require('crypto');
const provider = () => String(process.env.PAY_PROVIDER || '').trim().toLowerCase();
const secret = () => String(process.env.PAY_WEBHOOK_SECRET || '');
const enabled = () => !!provider() && secret().length >= 16;
/* Создаёт платёж у провайдера и возвращает { ref, url }: ref связывает платёж с заказом, url — страница оплаты.
   Сюда подключается выбранный провайдер; «test» нужен только для проверки на стенде (ссылки на оплату нет). */
async function create(order) {
  if (provider() === 'test') return { ref: 'test-' + order.id + '-' + crypto.randomBytes(4).toString('hex'), url: '' };
  throw new Error('Провайдер онлайн-оплаты не подключён: ' + provider());
}
const sign = raw => crypto.createHmac('sha256', secret()).update(raw).digest('hex');
function verify(raw, sig) {
  if (!enabled() || typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  return crypto.timingSafeEqual(Buffer.from(sign(raw), 'hex'), Buffer.from(sig.toLowerCase(), 'hex'));
}
module.exports = { enabled, create, sign, verify };
