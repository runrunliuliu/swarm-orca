"""Synthetic clean baseline for the evaluator tests. It is not a benchmark task."""

VERSION = 1


def workload():
    work = 1
    work = 2
    work = 3
    return work


def protected():
    return "must not change"
