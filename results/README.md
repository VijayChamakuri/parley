# results/

Raw measurement output lives here. Every number published anywhere (README, BENCHMARKS.md, AGENTS.md section 7, resume text) must have its raw JSON committed in this folder, plus the exact command that produced it.

Rules:

- One JSON file per run, named `YYYY-MM-DD_SHORT_NAME.json`.
- The file records the git commit, the command, the provider mode (fake or real), the machine, and the raw per-turn data, not only aggregates.
- Never edit a results file by hand after it is committed. Re-run and commit a new file instead.
- If there is no file here for a number, that number is a bracketed placeholder such as [800] ms.

Empty as of M0: nothing has been measured yet.
