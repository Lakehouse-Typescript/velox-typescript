# Velox TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start)

This package implements a collection of [Velox execution concepts](https://facebookincubator.github.io/velox/velox-in-10-min.html) in TypeScript. The public interface builds plans directly in code. A single Node.js process pulls batches through an operator tree.

| Area | Implemented behavior | Guide |
| --- | --- | --- |
| Columnar data | Flat and typed columns, constant and dictionary encodings, lazy loading, decoded views, selection bitmaps, nested arrays and maps | [Vectors](docs/VECTORS.md) |
| Expressions | Arithmetic, predicates, three-valued logic, casts, conditional selection, Unicode strings, array and map access, scalar callbacks, shared calculations | [Expressions](docs/EXPRESSIONS.md) |
| Plans | Values, scans, filter, project, limit, stable sorting, TopN, unnest, distinct, set and multiset operations | [Plans](docs/PLANS.md) |
| Substrait | Named tables, typed predicates, composite inner and left joins, grouped integer measures, ordered fetch and projection | [Substrait](docs/SUBSTRAIT.md) |
| Joins | Inner, left, right, full, semi, anti and cross, composite keys, residual predicates, null-safe equality and single-key null-aware anti | [Joins](docs/PLANS.md#join-orders-to-a-lookup) |
| Grouping | Global and keyed aggregation, per-measure filters and distinct inputs, exact accumulation for sums, means and variance, bigint totals and collection functions | [Aggregates](docs/ANALYTICS.md) |
| Windows | Ranking, distribution, offsets, frame values and aggregate windows with ROWS offsets and peer-based RANGE bounds | [Windows](docs/ANALYTICS.md) |
| Execution | Async pull, early close, cooperative cancellation, logical buffer limits, explain plans and per-operator statistics | [Diagnostics](docs/PLANS.md#streaming-and-diagnostics) |
| Arrow | Record batches, tables, IPC files and streams, schema inference, explicit schemas and incremental encoding | [Arrow](docs/ARROW.md) |
| Parquet | Files, bytes, range readers, column and predicate pushdown, streamed input and output | [Parquet](docs/PARQUET.md) |

## Choosing an execution method

Use `batches()` for columnar consumers and `rows()` for object consumers. Both support early exit. `execute()` and `toRows()` collect results in memory. Sorting and windows retain all input rows. Aggregation keeps group state, and hash joins retain the build side. For large inputs, push projections and filters into the scan, put the smaller source on the build side and use `topN` for a ranked prefix.

Use `bigint` for exact integer arithmetic and `number` for floating-point arithmetic. Explicit casts enforce signed integer widths. Choose a schema when writing files to preserve widths, timestamp units and decimal scales.

## Validation

The local unit suite exercises encoded vectors, semantic edge cases, cancellation, memory limits and real file round trips. The SQLite reference covers the shared relational and window behavior. The optional PyVelox reference executes equivalent plans with the C++ engine for expressions, aggregates, sorting, limits and joins. The package check installs a tarball in a temporary project, checks types and runs the examples.
