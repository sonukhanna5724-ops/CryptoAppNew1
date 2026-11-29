#!/usr/bin/env bash
# Claude Code PreToolUse guard for the CryptoAppNew1 branch conventions (a soft guard: it shapes what agents do,
# but doesn't stop a human using git directly).
#   - Work happens on development branches. Committing, or a non-fast-forward merge, while on main is blocked.
#   - Pushing to main requires explicit approval.
#   - Force pushes and history rewrites on main are blocked.
# Input: the PreToolUse JSON on stdin (Bash or PowerShell tool). Uses only bash, grep and sed (no jq),
# so it runs in Git Bash on Windows and on macOS/Linux.
input=$(cat)

# Pull the tool's command string out of the JSON. The patterns below are tolerant of JSON escaping.
cmd=$(printf '%s' "$input" | sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\(.*\)".*/\1/p' | head -c 20000)
[ -z "$cmd" ] && exit 0

branch=$(git -C "${CLAUDE_PROJECT_DIR:-.}" branch --show-current 2>/dev/null)
# A command that switches to main first (e.g. `git switch main; git commit ...`) counts as being on main.
if printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+(switch|checkout)[[:space:]]+main([^[:alnum:]_-]|$)'; then onmain=1
elif [ "$branch" = "main" ]; then onmain=1; else onmain=0; fi

emit() { # $1 = deny|ask, $2 = reason shown to the user and the agent
  local reason=${2//\"/\'}
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"%s"}}\n' "$1" "$reason"
  exit 0
}

# 1) Force pushes and history rewrites: never.
if printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+push([^;&|]*)([[:space:]](--force|-f|--force-with-lease)([[:space:]=]|$)|[[:space:]]\+[[:alnum:]])'; then
  emit deny "CryptoAppNew1 convention: force-push is not allowed. Re-sync your branch with 'git merge origin/main' instead."
fi
if [ "$onmain" = 1 ] && printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+(reset[[:space:]]+--hard|rebase|commit[[:space:]][^;&|]*--amend)'; then
  emit deny "CryptoAppNew1 convention: don't rewrite history on main. Use 'git revert'."
fi

# 2) No direct work on main.
if [ "$onmain" = 1 ] && printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+commit([[:space:]]|$)' \
   && ! printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+revert'; then
  emit deny "CryptoAppNew1 convention: never commit on main. Switch to a development branch and commit there."
fi
if [ "$onmain" = 1 ] && printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+(merge|pull)([[:space:]]|$)' \
   && ! printf '%s' "$cmd" | grep -Eq -- '--ff-only'; then
  emit deny "CryptoAppNew1 convention: on main, only fast-forward merges are allowed (git merge --ff-only <branch>, git pull --ff-only). Resolve conflicts on your own branch first."
fi

# 3) Approval for changes pushed to main.
if printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+push'; then
  if printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+push[^;&|]*[[:space:]:]main([^[:alnum:]_-]|$)' \
     || { [ "$onmain" = 1 ] && printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+push([[:space:]]+origin)?[[:space:]]*($|[;&|"])'; }; then
    emit ask "This pushes to GitHub main. Approve after reviewing the changes."
  fi
fi
exit 0
