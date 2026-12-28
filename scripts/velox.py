"""Independent expected results from the Python bindings for C++ Velox."""

import json
import sys

import pyarrow as pa
from pyvelox.arrow import to_arrow, to_velox
from pyvelox.plan_builder import JoinType, PlanBuilder
from pyvelox.runner import LocalRunner


def vector(rows, names):
    columns = [pa.array([row[name] for row in rows], type=pa.int64()) for name in names]
    return to_velox(pa.StructArray.from_arrays(columns, names))


def execute(plan):
    runner = LocalRunner(plan.get_plan_node())
    return [row for batch in runner.execute() for row in to_arrow(batch).to_pylist()]


def reference(case):
    left = vector(case["left"], ["id", "k", "v"])
    right = vector(case["right"], ["rid", "rk", "w"])

    def source():
        return PlanBuilder().values([left])

    yield execute(
        source()
        .filter("v > 0 OR k IS NULL")
        .project(["id", "coalesce(k, 0) * 2 + v AS x"])
        .order_by(["x DESC NULLS LAST", "id"])
        .limit(9, 1)
    )
    yield execute(
        source().aggregate(
            ["k"], ["count(*) AS n", "count(v) AS m", "min(v) AS lo",
                    "max(v) AS hi", "sum(v) AS total"]
        ).order_by(["k ASC NULLS LAST"])
    )
    yield execute(
        source().project(["id", "v > 1 AND k < 3 AS flag", "k IS NULL AS missing",
                          "if(v < 0, 0 - v, v) AS magnitude", "coalesce(k, v, 0) AS filled"])
        .order_by(["id"])
    )
    for kind in (JoinType.INNER, JoinType.LEFT, JoinType.RIGHT, JoinType.FULL):
        probe = source()
        build = probe.new_builder().values([right]).get_plan_node()
        yield execute(
            probe.hash_join(
                ["k"], ["rk"], build, ["id", "k", "v", "rid", "rk", "w"],
                "v > w" if case["filtered"] else "", kind,
            ).order_by(["id ASC NULLS LAST", "rid ASC NULLS LAST"])
        )


json.dump([list(reference(case)) for case in json.load(sys.stdin)], sys.stdout)
