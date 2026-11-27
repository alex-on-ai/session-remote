---
description: Pair this computer with the Session Remote watch app
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/bin/cli.mjs" pair`

Show the user the pairing code printed above exactly as it is, and tell them to type it into the
Session Remote app on their watch within 10 minutes. If the output is an error instead of a code,
show the error and suggest running `/session-remote:status`. Do nothing else.
