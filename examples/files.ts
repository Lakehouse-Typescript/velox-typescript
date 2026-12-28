import { field, schema } from 'arrow-typescript';
import { agg, fromRows } from 'velox-typescript';
import { fromIPC, toIPC } from 'velox-typescript/arrow';
import { fromParquet, toParquet } from 'velox-typescript/parquet';

const input = fromRows([
  { item: 'apple', quantity: 4n },
  { item: 'pear', quantity: 8n },
  { item: 'apple', quantity: 9n },
]);

const bytes = await toParquet(input, [
  { name: 'item', type: 'string' },
  { name: 'quantity', type: 'long' },
]);
const selected = await fromParquet(bytes, { filter: { column: 'quantity', op: 'gt', value: 5n } });
const totals = selected.aggregate(['item'], { total: agg.sum('quantity') }).orderBy('item');
const output = schema([field('item', 'utf8'), field('total', 'int64')]);
const ipc = await toIPC(totals, output);
console.log(await fromIPC(ipc).toRows());
