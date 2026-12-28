import assert from 'node:assert/strict';
import { agg, col, fromColumns, RowVector, scan } from 'velox-typescript';

// Generate batches on demand so a larger input exercises the pipeline
// without first materializing the complete source in the benchmark.
const size = Number(process.argv[2] ?? 1_000_000);
assert.ok(Number.isSafeInteger(size) && size >= 1 && size <= 100_000_000);
const partitions = 64;
const config = { batchSize: 4096, maxBufferedRows: 128 };
const stores = fromColumns({
  id: Int32Array.from({ length: 128 }, (_, i) => i),
  region: Int32Array.from({ length: 128 }, (_, i) => i % partitions),
});
const input = scan(
  ['store', 'quantity', 'cents'],
  function* ({ batchSize }) {
    for (let start = 0; start < size; start += batchSize) {
      const n = Math.min(batchSize, size - start);
      const store = new Uint16Array(n),
        quantity = new Uint16Array(n),
        cents = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        const index = start + i;
        store[i] = index % 128;
        quantity[i] = index % 9;
        cents[i] = (index % 997) + 10;
      }
      yield new RowVector({ store, quantity, cents });
    }
  },
  'sales',
);

const plan = input
  .filter((c) => c.quantity.gte(3))
  .hashJoin(stores, { store: 'id' })
  .aggregate(['region'], (c) => ({ total: agg.sum(c.quantity.mul(c.cents)), orders: agg.count() }))
  .topN(5, [col('total').desc(), 'region']);

const start = performance.now();
const { rows, stats } = await plan.analyze(config);
const elapsed = performance.now() - start;
const check = new Map();
for (let i = 0; i < size; i++) {
  if (i % 9 < 3) continue;
  const region = i % partitions;
  const row = check.get(region) ?? { region, total: 0, orders: 0 };
  row.total += (i % 9) * ((i % 997) + 10);
  row.orders++;
  check.set(region, row);
}
assert.deepEqual(
  rows,
  [...check.values()].sort((a, b) => b.total - a.total || a.region - b.region).slice(0, 5),
);
assert.ok(stats.every((s) => s.peakBufferedRows <= config.maxBufferedRows));
console.table(
  stats.map(({ operator, inputRows, outputRows, peakBufferedRows }) => ({
    operator,
    inputRows,
    outputRows,
    peakBufferedRows,
  })),
);
console.log(size + ' rows verified in ' + elapsed.toFixed(1) + ' ms of query time');
