---
description: Show sessions started from the watch in the Claude desktop app (on, off, or show the setting)
argument-hint: "[on|off]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/bin/cli.mjs" show-in-app $ARGUMENTS`

Report the output above to the user as it is, in plain sentences. Do nothing else.
