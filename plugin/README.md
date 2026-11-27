# Session Remote plugin

Follow and steer your coding-agent sessions from an Apple Watch. Works with Claude Code. This is an independent product; it is not made or endorsed by Anthropic.

## Install

```sh
claude plugin install session-remote --marketplace alex-on-ai/session-remote
```

Then, inside a session, run `/session-remote:pair` and type the 8-digit code into the Session Remote app on your watch. Needs Node.js 20 or newer on the computer.

**Status: early preview.** The watch app is in private testing and is not on the App Store yet, and the relay is not open for new computers, so pairing does not work for the public yet.

## What you get on the watch

- A list of the sessions that are open on this computer, with their status.
- "Finished" with the reply, and "needs approval" with the command or file being asked about.
- Approve or deny from the wrist. The normal dialog on the computer stays usable the whole time; whichever answer comes first wins, and if the watch never answers nothing changes on the computer.
- Dictate a message into an open, idle session.

What it cannot do: start a new session, reopen a closed one, stop a running turn, or do anything while Claude Code is closed. If a session runs in auto mode it rarely asks for approval, so there is little to approve.

## How it works, and what it never does

- It is a set of hooks plus a small background agent that the first session starts and that exits a few minutes after the last session closes. Nothing is installed outside the plugin and `~/.session-remote`.
- It never reads, stores or sends your Claude login, API keys or tokens, and it never starts Claude Code or calls a model. Your session runs exactly as it would without the plugin.
- Until a watch is paired, the hooks do nothing and start nothing.
- What leaves the computer after pairing: session titles (the first line of your prompt), folder names, the latest reply, and the command or file in an approval request. All of it is end-to-end encrypted between this computer and your watch; the relay in between forwards ciphertext. Push notifications contain no prompt or reply text.
- Company-managed machines can block third-party plugin hooks; the plugin then stays silent.

`/session-remote:status` shows the connection state and paired devices. Deleting `~/.session-remote` removes all state.

## Verified, and not

Verified on Claude Code 2.1.212 in the terminal, through the public relay:

- The approval hook and the local dialog run side by side; an answer from the watch closes the dialog ("Allowed by PermissionRequest hook").
- A dictated message wakes an idle session, and "finished" carries the reply.
- The watch app (simulator) paired with a plugin computer by code, dictated a prompt, approved the request and showed the reply.

Not verified: the desktop app and the VS Code extension, what Claude Code does when the hook reaches its timeout, many dictated messages in a row (Claude Code limits how often hooks may continue a turn), Windows, a physical watch.

A session only listens for dictated messages if a watch was already paired when it started, or after its next reply.
