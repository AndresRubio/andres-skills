autoclean role: fixer

A removal in your working directory made the repository's check fail. This is the candidate that was removed:

{{candidate}}

This is the output of the check:

{{checkOutput}}

Fix the failure by editing test files only. Do not touch source files. Deleting a test is the right fix only when that test covers nothing but the removed code. If a test covers code that remains, leave its checks in place and change only what the removal broke.

Add nothing new and leave no comment about the removal. Do not run any git command.

If you cannot fix it with test edits alone, change nothing.

When you finish, give this JSON answer: {"changed": true or false, "summary": "one or two plain sentences"}.
