const test = require('node:test'), assert = require('node:assert');
test('подпись платёжного уведомления', () => {
  process.env.PAY_PROVIDER = 'test'; process.env.PAY_WEBHOOK_SECRET = 'abcdefghij1234567890';
  const pay = require('./pay'), raw = '{"ref":"x","status":"paid"}';
  assert.ok(pay.enabled()); assert.ok(pay.verify(raw, pay.sign(raw)));
  assert.ok(!pay.verify(raw + ' ', pay.sign(raw))); assert.ok(!pay.verify(raw, '0'.repeat(64))); assert.ok(!pay.verify(raw, undefined));
  delete process.env.PAY_PROVIDER; assert.ok(!pay.enabled());
});
