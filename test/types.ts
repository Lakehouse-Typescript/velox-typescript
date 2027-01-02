import { agg, col, fromColumns, fromRows, lit, PlanBuilder, win, type JoinOptions } from 'velox-typescript';

import { fromSubstrait, type NamedTableQuery, type RelationalQuery } from 'velox-typescript/substrait';

interface Order {
  id: number;
  city: string;
  price: bigint;
  tax?: bigint;
}
const orders: Order[] = [{ id: 2, city: 'Lima', price: 24n }];
const plan = fromRows(orders);
const [o] = await plan.toRows();
const tax: bigint | null | undefined = o.tax;
const [group] = await plan.aggregate(['city'], (c) => ({ sum: agg.sum(c.price), n: agg.count() })).toRows();
const sum: bigint | null = group.sum;
const city: string = group.city;
const count: number = group.n;
const [projected] = await plan.project((c) => ({ amount: c.price.add(3n), id: c.id })).toRows();
const amount: bigint | null = projected.amount;
const id: number | null = projected.id;
const lookup = fromRows([{ id: 1, x: 'text' }]);
const [joined] = await plan.hashJoin(lookup, ['id'], { type: 'left' }).toRows();
const missing: string | null = joined.x;
const rightId: number | null = joined['right.id'];
const [prefixed] = await plan.hashJoin(lookup, ['id'], { rightPrefix: 'r_' }).toRows();
const rightName: string = prefixed.r_x;
const [windowed] = await plan
  .window({ orderBy: ['id'] }, (c) => ({ n: win.rowNumber(), previous: win.lag(c.price) }))
  .toRows();
const previous: bigint | null = windowed.previous;
const position: number = windowed.n;
const [row] = await fromColumns({ x: new Float64Array([1]), y: [3n, null] }).toRows();
const x: number = row.x;
const y: bigint | null = row.y;
const q: PlanBuilder<{ n: number }> = fromRows([{ n: 2 }]);
const [value] = await q.project({ n: col<number>('n').mul(lit(2)) }).toRows();
const n: number | null = value.n;
// @ts-expect-error Projected column names come from the projection.
projected.tax;
// @ts-expect-error A left join can return a null build-side value.
const bad: string = joined.x;
const options: JoinOptions = { type: 'left' };
const [wide] = await plan.hashJoin(lookup, ['id'], options).toRows();
// @ts-expect-error The runtime join type may omit right-side fields.
const unsafe: string = wide.x;
const [semi] = await plan.hashJoin(lookup, ['id'], { type: 'semi' }).toRows();
// @ts-expect-error A semi join returns probe fields only.
semi.x;
// @ts-expect-error Column names are checked at plan construction.
plan.filter((c) => c.quantity.gt(1));
// @ts-expect-error Grouping requires an existing column.
plan.aggregate(['quantity'], { n: agg.count() });
// @ts-expect-error Select accepts existing columns.
plan.select('nonexistent');
// @ts-expect-error Numeric values preserve their representation.
const imprecise: number | null = group.sum;
void [
  tax,
  sum,
  city,
  count,
  amount,
  id,
  missing,
  rightId,
  rightName,
  previous,
  position,
  x,
  y,
  n,
  bad,
  unsafe,
  imprecise,
];

const [flat] = await fromRows([{ k: 1, items: [1, 2] }])
  .unnest('items', 'item', { ordinality: 'pos' })
  .toRows();
const item: number | null = flat.item;
const pos: number | null = flat.pos;
const key: number = flat.k;
void [item, pos, key];
// @ts-expect-error The original array is replaced by the element column.
flat.items;
// @ts-expect-error No field named customer in the input.
plan.orderBy('customer');
// @ts-expect-error Join keys must exist on both inputs.
plan.hashJoin(lookup, ['city']);
// @ts-expect-error Mapping targets are checked against the right input.
plan.hashJoin(lookup, { id: 'missing' });

declare const compiled: NamedTableQuery;
const bound: PlanBuilder = fromSubstrait(compiled, (path, fields) => {
  const table: readonly string[] = path;
  const firstName: string = fields[0].name;
  void [table, firstName];
  return plan;
});
// @ts-expect-error The resolver binds a plan synchronously. Source batches may still be async.
fromSubstrait(compiled, async () => plan);
// @ts-expect-error A raw wire payload goes through compileNamedTableQuery first.
fromSubstrait(new Uint8Array(), () => plan);
void bound;

declare const relational: RelationalQuery;
// A join can resolve tables with different column sets.
const distinctTables: PlanBuilder = fromSubstrait(relational, ([name]) =>
  name === 'orders' ? plan : lookup,
);
// @ts-expect-error Each branch must return a plan.
fromSubstrait(relational, ([name]) => (name === 'orders' ? plan : null));
void distinctTables;

declare const fields: ('id' | 'city')[];
const [picked] = await plan.select('price', ...fields).toRows();
picked.price.toString();
// @ts-expect-error The list can omit city.
picked.city.toUpperCase();
const [dynamicGroup] = await plan.aggregate(fields, { n: agg.count() }).toRows();
dynamicGroup.n.toFixed();
// @ts-expect-error A measure is guaranteed, a dynamic group key is not.
dynamicGroup.city.toUpperCase();
