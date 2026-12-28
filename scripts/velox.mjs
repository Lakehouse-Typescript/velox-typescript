import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { agg, col, coalesce, fromRows, ifElse } from 'velox-typescript';

let seed = 328;
function random(max) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed * max) / 2 ** 32);
}
const nullable = () => (random(4) === 0 ? null : random(13) - 5);
const datasets = Array.from({ length: 24 }, (_, i) => ({
  left: Array.from({ length: i === 0 ? 0 : random(49) }, (_, id) => ({ id, k: nullable(), v: nullable() })),
  right: Array.from({ length: i === 1 ? 0 : random(38) }, (_, rid) => ({
    rid,
    rk: nullable(),
    w: nullable(),
  })),
  filtered: i % 2 === 0,
}));
const script = fileURLToPath(new URL('./velox.py', import.meta.url));
const run = spawnSync(process.env.PYTHON ?? 'python3', [script], {
  input: JSON.stringify(datasets),
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
if (run.error) throw run.error;
if (run.status !== 0) throw new Error(run.stderr || 'Python reference process ended with ' + run.signal);
const expected = JSON.parse(run.stdout);
let checks = 0;
for (const [i, { left, right, filtered }] of datasets.entries()) {
  const l = fromRows(left, ['id', 'k', 'v']);
  const r = fromRows(right, ['rid', 'rk', 'w']);
  const plans = [
    l
      .filter((c) => c.v.gt(0).or(c.k.isNull()))
      .project((c) => ({ id: c.id, x: coalesce(c.k, 0).mul(2).add(c.v) }))
      .orderBy([col('x').desc(), 'id'])
      .limit(9, 1),
    l
      .aggregate(['k'], {
        n: agg.count(),
        m: agg.count('v'),
        lo: agg.min('v'),
        hi: agg.max('v'),
        total: agg.sum('v'),
      })
      .orderBy('k'),
    l
      .project((c) => ({
        id: c.id,
        flag: c.v.gt(1).and(c.k.lt(3)),
        missing: c.k.isNull(),
        magnitude: ifElse(c.v.lt(0), c.v.negate(), c.v),
        filled: coalesce(c.k, c.v, 0),
      }))
      .orderBy('id'),
    ...['inner', 'left', 'right', 'full'].map((type) =>
      l
        .hashJoin(r, { k: 'rk' }, { type, filter: filtered ? col('v').gt(col('w')) : undefined })
        .orderBy(['id', 'rid']),
    ),
  ];
  assert.equal(plans.length, expected[i].length);
  for (const [j, plan] of plans.entries()) {
    const actual = await plan.toRows({ batchSize: [1, 3, 16, 1024][i % 4] });
    assert.deepEqual(actual, expected[i][j], 'Dataset ' + i + '\n' + plan.explain());
    checks++;
  }
}
console.log(
  checks + ' comparisons against C++ Velox passed across ' + datasets.length + ' deterministic datasets',
);
