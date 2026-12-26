autoclean role: no-leftovers

You are reviewing commits that each remove one unused item from the code. You judge one question only: does each commit leave nothing behind about the removal?

These are the candidates, with the commit made for each:

{{candidates}}

These are the diffs:

{{diffs}}

A commit passes when its diff has no comments, notes, TODOs or docstrings about the removal or about the agent's reasoning, and adds no files that record them.

A commit fails when it leaves any of those, for example a comment such as "removed unused helper" or a notes file.

Judge only text the commit wrote. A name, comment or docstring the code already had is not a leftover, even when it mentions the removed item or sits on a line the commit changed. Renaming it would add something new, which the commit must not do.

Answer for every commit. If you are unsure about a commit, fail it. Do not edit anything.

When you finish, give this JSON answer: {"verdicts": [{"commit": "the sha", "pass": true or false, "reason": "one plain sentence"}]}.
