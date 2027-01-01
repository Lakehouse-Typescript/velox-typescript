// Run `npm run demo` from the repository root.

import { agg, col, fromRows, win } from 'velox-typescript';

const orders = fromRows([
  { store: 1, units: 3, price: 12 },
  { store: 2, units: 2, price: 15 },
  { store: 1, units: 1, price: 8 },
  { store: 2, units: 0, price: 10 },
]);
const stores = fromRows([
  { id: 1, city: 'Oslo' },
  { id: 2, city: 'Lima' },
]);

const report = orders
  .filter((o) => o.units.gt(0))
  .hashJoin(stores, { store: 'id' })
  .aggregate(['city'], (o) => ({
    revenue: agg.sum(o.units.mul(o.price)),
    orders: agg.count(),
  }))
  .window({ orderBy: [col('revenue').desc()] }, { rank: win.rank() })
  .orderBy('rank');

const results: { city: string; revenue: number | null; orders: number; rank: number }[] =
  await report.toRows();
console.log(results);
