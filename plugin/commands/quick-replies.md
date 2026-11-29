---
description: The one-tap replies shown on the watch (list, add, remove, or reset to the standard set)
argument-hint: "[add <text> | remove <number> | reset]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/bin/cli.mjs" quick-replies $ARGUMENTS`

Report the output above to the user as it is, in plain sentences. Do nothing else.
