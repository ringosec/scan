# Bench

These are our own cases. They catch regressions in the code scan and are not a measure of accuracy on real code.

`node scripts/bench.mjs` runs the scan engine over `cases/<plugin>/<rule>/` and compares each rule with `expected.json`.
Each rule that is on by default has at least 3 vulnerable cases (`vuln-N.js`) and 3 safe look-alikes (`safe-N.js`).
A case counts only for the rule whose folder it is in; what other rules say about it is ignored.

`expected.json` records, per rule, how many vulnerable cases are found, which are missed and which safe ones are flagged.
Names under `missed` and `false` are known gaps. Any difference fails, better or worse: update the file in the same change.

Do not delete or reword a case to make the bench pass.

The cases are vulnerable on purpose. Never run them or copy them into real code.
