autoclean role: only-deletes

You are reviewing commits that each remove one unused item from the code. You judge one question only: does each commit only delete?

These are the candidates, with the commit made for each:

{{candidates}}

These are the diffs:

{{diffs}}

A commit passes when it removes code, and simplifies what remains only because of the removal. Dropping a parameter that no longer has a use, an `export` keyword, an import, or a branch that became constant all count as simplifying.

A commit fails when it adds new logic, names, files or tests, or rewrites code beyond what the removal forces.

Answer for every commit. If you are unsure about a commit, fail it. Look at the code in your working directory if the diff is not enough. Do not edit anything.

When you finish, give this JSON answer: {"verdicts": [{"commit": "the sha", "pass": true or false, "reason": "one plain sentence"}]}.
