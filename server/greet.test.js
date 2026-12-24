const test = require('node:test'), assert = require('node:assert');
const g = require('./greet');
test('поздравления: по 10 для мужчин и женщин, без повторов подряд', () => {
  assert.equal(g.F.length, 10); assert.equal(g.M.length, 10);
  assert.equal(new Set(g.F).size, 10); assert.equal(new Set(g.M).size, 10);
  for (const gender of ['m', 'f', ''])
    for (let id = 1; id <= 40; id++)
      for (let y = 2026; y < 2060; y++)
        assert.notEqual(g.greeting({ id, gender }, y).i, g.greeting({ id, gender }, y + 1).i);
});
test('у разных гостей в один год разные поздравления', () => {
  const s = new Set(); for (let id = 1; id <= 10; id++) s.add(g.greeting({ id, gender: 'f' }, 2027).i);
  assert.equal(s.size, 10);
});
