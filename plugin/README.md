# Session Remote plugin

Follow and steer your coding-agent sessions from an Apple Watch. Works with Claude Code. This is an independent product; it is not made or endorsed by Anthropic.

## Install

```sh
claude plugin install session-remote --marketplace alex-on-ai/session-remote
```

Then, inside a session, run `/session-remote:pair` and type the 8-digit code into the Session Remote app on your watch. Needs Node.js 20 or newer on the computer.

**Status: early preview.** The plugin installs and connects, but the watch app is still in private testing and is not on the App Store yet, so there is nothing public to pair it with.

## What you get on the watch

- A list of the sessions that are open on this computer, with their status.
- "Finished" with the reply, and "needs approval" with the command or file being asked about.
- Approve or deny from the wrist. The normal dialog on the computer stays usable the whole time; whichever answer comes first wins, and if the watch never answers nothing changes on the computer.
- Dictate a message into an open, idle session.

What it cannot do unless you turn on "start from watch" (below): start a new session, reopen a closed one, or do anything while Claude Code is closed. It cannot stop a running turn. If a session runs in auto mode it rarely asks for approval, so there is little to approve.

## Start from watch (optional, off by default)

Run `/session-remote:start-from-watch on` and the watch gets a **New session** button at the top of its list: one tap and it is recording, in the folder you used last (tap the folder to pick another). Say or type the request and a session starts on the computer with no window open. The watch shows each step while it starts.

- The plugin runs the `claude` command you already have, through your login shell, exactly as `claude -p` in a terminal would: your login, your settings, your permission rules. It does not read or pass on any login or key.
- Only folders Claude Code was already used in on this computer (while the plugin was paired) are offered.
- Anything your permission rules do not allow is asked on the watch and refused if nobody answers within about ten minutes.
- The session ends its process after each reply. The reply stays on the watch, a follow-up continues the same session, and on the computer you can open it with `claude --resume`.
- At most three watch-started sessions run at once.
- While this is on, the background agent keeps running until you log out, instead of exiting when the last session closes. With always-on (below) it also comes back by itself after a restart.

`/session-remote:start-from-watch off` turns it off again.

### In the Claude app too

On a Mac with the Claude desktop app, a session you start from the watch appears in the app's session list as soon as its first reply is in. The plugin hands it over with Claude Code's own `claude --desktop --resume`, and from then on it is an ordinary session of the app: continue it at the computer or from the watch. Turn this off with `/session-remote:show-in-app off`; the session then stays in the background and you open it with `claude --resume`.

## Voice button (optional, off by default)

`/session-remote:voice on` adds a record button to the watch: tap, speak for up to a minute, tap again, and the text is sent as your message. The recording goes to your computer end to end encrypted, is turned into text there by a speech-to-text program you already have (`mlx-whisper` on an Apple silicon Mac, or `openai-whisper`; both need `ffmpeg`), and is deleted right after. Nothing is sent to a speech service. Without one of those programs the watch keeps its normal keyboard and dictation.

To keep the wait short, the computer gets ready while you are still talking: when a recording begins it loads the speech model (and keeps it loaded for ten minutes; the default model takes about 2.5 GB of memory meanwhile), and for a new session it starts Claude Code in that folder. Claude Code is sent nothing until your words arrive, and is stopped after two minutes if none do.

## Several computers, one watch

Install the plugin on each computer and pair each one with its own code (watch: Settings, Add computer). The watch shows every computer's sessions in one list, alerts for all of them, and names the computer next to each session. `/session-remote:name <text>` changes the name a computer has on the watch; by default it is the computer's own name.

## One-tap replies

Under each reply the watch offers one-tap answers: Continue, Yes, No, Run the tests. `/session-remote:quick-replies add <text>` adds your own (for example `Commit and push`), `remove <number>` drops one, `reset` brings back the standard set; up to eight. You can also add replies on the watch itself (Settings, One-tap replies). The first three are offered as buttons right on a "finished" alert, next to a Reply button for a spoken or typed message, so you can answer without opening the app.

## Hands-free

- The speaker button under a reply reads it aloud on the watch. "Read replies aloud" in the watch's settings does it automatically for the session on screen.
- Double Tap (pinch twice) presses the main button: Approve on a request, Speak or Reply in a session.
- Siri and the Action Button: "Ask Sessions" sends a spoken message to your most recent free session without opening the app; "Speak to Session" opens it already recording; "Open Top Session" opens the one that needs you.
- The watch face complication and the Smart Stack widget show what waits for you across all computers; a tap opens the session that needs you most.

## When the watch alerts

- An approval request always alerts.
- A finished reply alerts only if nobody used this computer's keyboard or mouse in the last minute (macOS). Turn that off with `/session-remote:quiet-at-computer off`.
- Turns the app starts by itself (a channel waking a background session, a turn that ends without any text) never alert.
- Sessions show the name the app gave them when there is one; otherwise the first prompt you typed, without attachment paths.

## Alert text (optional, off by default)

Alerts normally say only "Session finished" or "Approval needed", because alerts pass through the relay and Apple outside the end-to-end encryption. To see the session name and a short summary in the alert, run `/session-remote:alert-text on`. With it on, that text is readable by the relay and Apple. Turn it off with `/session-remote:alert-text off`.

## How it works, and what it never does

- It is a set of hooks plus a small background agent. Pairing a watch turns on **always-on**: the agent is registered with your account's own service manager (a launchd agent on macOS, a systemd user unit on Linux), so it runs whenever you are logged in, also after a restart, and the watch finds the computer any time it is awake. `/session-remote:always-on off` removes that again; the agent then runs only while a session is open and the watch shows the computer as asleep in between. Nothing else is installed outside the plugin and `~/.session-remote`.
- A computer that is asleep cannot be reached. The watch says so ("asleep or off", with when it was last seen) and keeps showing what it knew.
- It never reads, stores or sends your Claude login, API keys or tokens, and it never calls a model. It starts Claude Code only if you turn on "start from watch". Your sessions run exactly as they would without the plugin.
- Until a watch is paired, the hooks do nothing and start nothing.
- When an interactive session starts, the plugin adds one short note to it: that you paired a watch, and that a message beginning with the plugin's fixed line is yours. Without it a careful model may decline a message it only sees arriving through a hook. Permission rules are not changed by it.
- What leaves the computer after pairing: session titles (the first line of your prompt), folder names, the computer's name, your one-tap replies, the latest reply, and the command or file in an approval request. All of it is end-to-end encrypted between this computer and your watch; the relay in between forwards ciphertext. Push notifications contain no prompt or reply text.
- Company-managed machines can block third-party plugin hooks; the plugin then stays silent.

`/session-remote:status` shows the connection state and paired devices. Deleting `~/.session-remote` removes all state.

## Verified, and not

Verified on Claude Code 2.1.212 in the terminal, through the public relay:

- The approval hook and the local dialog run side by side; an answer from the watch closes the dialog ("Allowed by PermissionRequest hook").
- A dictated message wakes an idle session, and "finished" carries the reply.
- The watch app (simulator) paired with a plugin computer by code, dictated a prompt, approved the request and showed the reply.
- Start from watch (Claude Code 2.1.332, macOS, zsh): a simulated watch started a session through the public relay, got the reply, and a follow-up resumed the same session.
- One-shot runs (`claude -p`) are not held up by the plugin: its listening hook leaves at once there.

Not verified: an approval asked by a watch-started session, start from watch on Linux, Windows or other shells, the desktop app and the VS Code extension, what Claude Code does when the hook reaches its timeout, many dictated messages in a row (Claude Code limits how often hooks may continue a turn), Windows, a physical watch.

A session only listens for dictated messages if a watch was already paired when it started, or after its next reply.
