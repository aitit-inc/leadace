#!/usr/bin/env bash
# The cloud image puts node 22 first on PATH, and its npm refuses
# backend/package-lock.json. Claude Code sources CLAUDE_ENV_FILE before every Bash call.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
for dir in /usr/local/bin /opt/node24/bin; do
  if [ -x "$dir/node" ] && "$dir/node" --version | grep -q '^v24\.'; then
    echo "export PATH=\"$dir:\$PATH\"" >> "$CLAUDE_ENV_FILE"
    exit 0
  fi
done
