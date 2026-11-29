---
description: Skip "finished" alerts while you are using this computer (on, off, or show the setting)
argument-hint: "[on|off]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/bin/cli.mjs" quiet-at-computer $ARGUMENTS`

Report the output above to the user as it is, in plain sentences. Do nothing else.
