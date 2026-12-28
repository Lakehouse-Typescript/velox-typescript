import { RowVector, scan } from 'velox-typescript';

const events = scan<{ id: number; value: number }>(['id', 'value'], function* ({ batchSize }) {
  for (let start = 0; start < 100_000; start += batchSize) {
    const length = Math.min(batchSize, 100_000 - start);
    const id = Int32Array.from({ length }, (_, i) => start + i);
    yield new RowVector({ id, value: id.map((i) => i % 7) });
  }
});

const plan = events.filter((e) => e.value.eq(5)).limit(4);
const { rows, plan: description, stats } = await plan.analyze({ batchSize: 16 });
console.log(description);
console.log(rows.map((row) => row.id));
console.log(stats.map(({ operator, outputRows }) => [operator, outputRows]));
