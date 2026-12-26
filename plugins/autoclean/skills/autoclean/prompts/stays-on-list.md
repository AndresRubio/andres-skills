autoclean role: stays-on-list

You are reviewing commits that each remove one unused item from the code. You judge one question only: does each commit stay on its own candidate?

These are the candidates, with the commit made for each. The key is also written in the commit message as `autoclean-key`:

{{candidates}}

These are the diffs:

{{diffs}}

A commit passes when it removes only the candidate named by its `autoclean-key`, and what that candidate alone needed.

A commit fails when it removes or changes any other unused item, even a closely related one.

Answer for every commit. If you are unsure about a commit, fail it. Do not edit anything.

When you finish, give this JSON answer: {"verdicts": [{"commit": "the sha", "pass": true or false, "reason": "one plain sentence"}]}.
