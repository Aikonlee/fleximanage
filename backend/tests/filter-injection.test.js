const { getMatchFilters, validateFilters } = require('../utils/filterUtils');

test.each([
  ['==', { $ne: null }], ['!=', { $regex: '.*' }], ['>', { x: 1 }],
  ['in', ['a', { $gt: 1 }]], ['in', [['nested']]], ['in', false],
  ['contains', ['.*']], ['$where', 'x'], [null, 1], ['==', undefined]
])('rejects invalid filter %s %j', (op, val) => {
  const filters = [{ key: 'name', op, val }];
  for (const validate of [validateFilters, getMatchFilters]) {
    expect(() => validate(filters)).toThrow(expect.objectContaining({ status: 400 }));
  }
});

test('supports scalar comparisons, dates and membership filters', () => {
  const match = (op, val) => getMatchFilters([{ key: 'name', op, val }])[0].name;
  expect(match('==', 'edge.1')).toEqual(/^edge\.1$/i);
  expect(match('>=', 2)).toEqual({ $gte: 2 });
  expect(match('==', false)).toBe(false);
  expect(match('==', null)).toBeNull();
  expect(match('in', 'a,b')).toEqual({ $in: ['a', 'b'] });
  expect(match('in', ['a', 'b'])).toEqual({ $in: ['a', 'b'] });
  expect(getMatchFilters([{ key: 'time', op: '<', val: '2026-01-01' }]))
    .toEqual([{ time: { $lt: new Date('2026-01-01') } }]);
});
