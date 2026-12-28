import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fromRows, agg, win, col, coalesce } from 'velox-typescript';

// Keep all values in the exact integer range shared by SQLite and JavaScript.
// Explicit null placement and a unique final key make output deterministic.
const db = new DatabaseSync(':memory:');
db.exec(
  'CREATE TABLE l(id INTEGER, k INTEGER, v INTEGER); CREATE TABLE r(rid INTEGER, rk INTEGER, w INTEGER)',
);
const insertLeft = db.prepare('INSERT INTO l VALUES (?, ?, ?)');
const insertRight = db.prepare('INSERT INTO r VALUES (?, ?, ?)');
let seed = 913044;
function draw(n) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((n * seed) / 2 ** 32);
}
function nullable(n) {
  return draw(5) === 0 ? null : draw(n) - 3;
}
let comparisons = 0;
const rounds = Number(process.argv[2] ?? 40);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
try {
  for (let iteration = 0; iteration < rounds; iteration++) {
    const batchSize = [1, 2, 7, 64][iteration % 4];
    db.exec('DELETE FROM l; DELETE FROM r;');
    const rows = Array.from({ length: iteration === 0 ? 0 : draw(43) }, (_, id) => ({
      id,
      k: nullable(8),
      v: nullable(11),
    }));
    const lookup = Array.from({ length: iteration === 1 ? 0 : draw(27) }, (_, rid) => ({
      rid,
      rk: nullable(8),
      w: nullable(11),
    }));
    for (const { id, k, v } of rows) insertLeft.run(id, k, v);
    for (const { rid, rk, w } of lookup) insertRight.run(rid, rk, w);
    const l = fromRows(rows, ['id', 'k', 'v']);
    const r = fromRows(lookup, ['rid', 'rk', 'w']);
    async function compare(plan, sql) {
      const expected = db
        .prepare(sql)
        .all()
        .map((row) => ({ ...row }));
      const actual = await plan.toRows({ batchSize });
      assert.deepEqual(actual, expected, 'iteration ' + iteration + ', batchSize ' + batchSize + ': ' + sql);
      comparisons++;
    }
    await compare(
      l
        .filter((c) => c.v.gt(0).or(c.k.isNull()))
        .project((c) => ({ id: c.id, x: coalesce(c.k, 0).mul(2).add(c.v) }))
        .topN(11, [col('x').desc(), 'id']),
      'SELECT id, coalesce(k,0)*2+v AS x FROM l WHERE v>0 OR k IS NULL ORDER BY x DESC NULLS LAST,id LIMIT 11',
    );
    await compare(
      l
        .aggregate(['k'], {
          n: agg.count(),
          m: agg.countDistinct('v'),
          total: agg.sum('v').filter(col('v').gt(0)),
          min: agg.min('v'),
          max: agg.max('v'),
          avg: agg.avg('v'),
        })
        .orderBy('k'),
      'SELECT k,count(*) AS n,count(DISTINCT v) AS m,sum(v) FILTER(WHERE v>0) AS total,min(v) AS min,max(v) AS max,avg(v) AS avg FROM l GROUP BY k ORDER BY k NULLS LAST',
    );
    for (const type of ['inner', 'left', 'right', 'full']) {
      const filtered = iteration % 2 !== 0;
      const filter = filtered ? col('v').gt(col('w')) : undefined;
      await compare(
        l.hashJoin(r, { k: 'rk' }, { type, filter }).orderBy(['id', 'rid']),
        'SELECT l.*,r.* FROM l ' +
          type +
          ' JOIN r ON l.k=r.rk' +
          (filtered ? ' AND v>w' : '') +
          ' ORDER BY id NULLS LAST,rid NULLS LAST',
      );
    }
    await compare(
      l.hashJoin(r, { k: 'rk' }, { type: 'semi' }),
      'SELECT * FROM l WHERE EXISTS(SELECT * FROM r WHERE l.k=r.rk) ORDER BY id',
    );
    await compare(
      l.hashJoin(r, { k: 'rk' }, { type: 'anti' }),
      'SELECT * FROM l WHERE NOT EXISTS(SELECT * FROM r WHERE l.k=r.rk) ORDER BY id',
    );
    await compare(
      l.hashJoin(r, { k: 'rk' }, { type: 'anti', nullAware: true }),
      'SELECT * FROM l WHERE k NOT IN (SELECT rk FROM r) ORDER BY id',
    );
    await compare(
      l
        .window(
          { partitionBy: ['k'], orderBy: ['v'] },
          { pos: win.rank(), dense: win.denseRank(), running: agg.sum('v') },
        )
        .orderBy('id'),
      'SELECT *, rank() OVER p AS pos,dense_rank() OVER p AS dense,sum(v) OVER p AS running FROM l WINDOW p AS (PARTITION BY k ORDER BY v NULLS LAST) ORDER BY id',
    );
    await compare(
      l
        .window(
          { partitionBy: ['k'], orderBy: ['id'], frame: { type: 'rows', start: -3, end: 1 } },
          {
            rn: win.rowNumber(),
            bucket: win.ntile(3),
            prev: win.lag('v', 2, -1),
            total: agg.sum('v'),
            min: agg.min('v'),
            max: agg.max('v'),
            n: agg.count('v'),
          },
        )
        .orderBy('id'),
      'SELECT *, row_number() OVER p AS rn,ntile(3) OVER p AS bucket,lag(v,2,-1) OVER p AS prev,sum(v) OVER p AS total,min(v) OVER p AS min,max(v) OVER p AS max,count(v) OVER p AS n FROM l WINDOW p AS (PARTITION BY k ORDER BY id ROWS BETWEEN 3 PRECEDING AND 1 FOLLOWING) ORDER BY id',
    );
    for (const op of ['union', 'intersect', 'except']) {
      await compare(
        l
          .select('k')
          [op](r.project({ k: col('rk') }))
          .orderBy('k'),
        'SELECT k FROM l ' + op + ' SELECT rk AS k FROM r ORDER BY k NULLS LAST',
      );
    }
  }
  console.log(
    comparisons + ' comparisons against SQLite passed across ' + rounds + ' deterministic datasets',
  );
} finally {
  db.close();
}
