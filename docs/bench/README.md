# Generated waterfall charts

`pnpm bench:md` creates a `waterfall-RUN_ID.svg` for each committed real-mode benchmark. See [BENCHMARKS.md](../../BENCHMARKS.md) for the input JSON and commands. The chart places each stage after the sum of the earlier stage medians. Each median has its own sample count.
