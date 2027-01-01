# Velox TypeScript development

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

[Build and run the first query](../README.md#quick-start)

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | Strict TypeScript build settings |
| `npm test` | Engine behavior and file round trips |
| `npm run test:reference` | Deterministic comparisons with Node's SQLite engine |
| `npm run test:velox` | Equivalent queries with the C++ engine via PyVelox |
| `npm run test:package` | Clean tarball install, public types, module loading, examples and guides |
| `npm run format:check` | Source, scripts, tests, benchmarks and examples |
| `npm run test:coverage` | Local Node.js coverage across the emitted engine and adapters |
| `npm run bench` | A million-row scan, filter, hash join, grouped total and TopN result checked against a separate loop |

The optional Velox comparison uses `PYTHON` or `python3` with [PyVelox](https://facebookincubator.github.io/velox/bindings/python/README_generated_pyvelox.html) and its matching PyArrow ABI. The local reference run used Python 3.12, PyVelox 0.2.0 and PyArrow 19.0.1.

Use `npm pack` to create a local archive and install it in another project with `npm install /path/to/velox-typescript-0.1.0.tgz`.
