#!/bin/sh
# The repository's check, run by the check-gate mod after a turn that changed code and by
# .githooks/pre-commit before a commit. It runs only the checks the current changes
# need: `npm run check` in each plugin folder that has its own package.json (issue-pipeline,
# autoclean) and changed, scripts/check-mods.sh for each other plugin folder that
# changed, scripts/check-skills.py for each skill folder that changed, and the widgets'
# tests when anything under widgets/ changed. A change to check-mods.sh or to a workflow
# other than widgets.yml runs every mod's check; a change to check-skills.py or its tests
# runs those tests and every skill's check. A change to the root README.md runs those as
# well as the widgets' tests, since skills and widgets both check their rows in it. With
# nothing changed it ends at once.
#   scripts/check.sh          checks what differs from origin/main plus the working tree
#   scripts/check.sh --all    runs every check
# Any other argument stops it with exit 2 before anything runs.
# Output follows the format check-gate reads: one `==> <step>` line per check, then
# `==> all checks passed` or `==> failed:` with one indented step per line.
set -u
cd "$(dirname "$0")/.." || exit 1

case "$*" in
  '') all=0 ;;
  --all) all=1 ;;
  *)
    echo "check.sh: unknown arguments: $*" >&2
    echo "usage: scripts/check.sh [--all]" >&2
    exit 2
    ;;
esac

# Everything that differs from where this branch left origin/main, committed or not,
# plus untracked files. Without origin/main, the working tree against HEAD.
changed() {
  base=$(git merge-base HEAD origin/main 2>/dev/null)
  {
    git diff --name-only "${base:-HEAD}" 2>/dev/null
    git ls-files --others --exclude-standard
  } | sort -u
}

selfchecked=''
mods=''
mods_all=0
skills=''
skills_all=0
widgets=0
if [ "$all" -eq 1 ]; then
  for pkg in plugins/*/package.json; do
    [ -f "$pkg" ] || continue
    name=${pkg#plugins/}
    selfchecked="$selfchecked ${name%%/*}"
  done
  mods_all=1
  skills_all=1
  widgets=1
else
  for f in $(changed); do
    case $f in
      plugins/*/*)
        mod=${f#plugins/}
        mod=${mod%%/*}
        # A folder that is gone (a renamed or removed mod) has nothing to check.
        [ -d "plugins/$mod" ] || continue
        # A folder with its own package.json checks itself; any other is a mod.
        if [ -f "plugins/$mod/package.json" ]; then
          case " $selfchecked " in *" $mod "*) ;; *) selfchecked="$selfchecked $mod" ;; esac
        else
          case " $mods " in *" $mod "*) ;; *) mods="$mods $mod" ;; esac
        fi
        ;;
      skills/*/*)
        skill=${f#skills/}
        skill=${skill%%/*}
        # A folder that is gone (a renamed or removed skill) has nothing to check.
        [ -d "skills/$skill" ] || continue
        case " $skills " in *" $skill "*) ;; *) skills="$skills $skill" ;; esac
        ;;
      widgets/*|.github/workflows/widgets.yml) widgets=1 ;;
      README.md) skills_all=1; widgets=1 ;;
      scripts/check-skills.py|scripts/test_check_skills.py) skills_all=1 ;;
      scripts/check-mods.sh|.github/workflows/*) mods_all=1 ;;
    esac
  done
fi

failed=''
ran=0

# Runs one step and records its name when it fails.
step() {
  ran=1
  echo "==> $1"
  if ! sh -c "$2"; then
    failed="$failed
  $1"
  fi
}

for name in $selfchecked; do
  step "npm run check (plugins/$name)" "cd plugins/$name && npm run --silent check"
done
if [ "$mods_all" -eq 1 ]; then
  step "scripts/check-mods.sh" "scripts/check-mods.sh"
elif [ -n "$mods" ]; then
  step "scripts/check-mods.sh$mods" "scripts/check-mods.sh$mods"
fi
if [ "$skills_all" -eq 1 ]; then
  step "scripts/test_check_skills.py" "python3 -m unittest discover -s scripts -p 'test_check_skills.py'"
  step "scripts/check-skills.py" "scripts/check-skills.py"
elif [ -n "$skills" ]; then
  step "scripts/check-skills.py$skills" "scripts/check-skills.py$skills"
fi
[ "$widgets" -eq 1 ] && step "node --test widgets/" "node --test 'widgets/**/*.test.mjs'"

if [ -n "$failed" ]; then
  echo "==> failed:$failed"
  exit 1
fi
[ "$ran" -eq 0 ] && echo "nothing under plugins/, skills/ or widgets/ changed, so there is nothing to check"
echo "==> all checks passed"
