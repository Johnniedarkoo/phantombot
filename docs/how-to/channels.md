# Connect chat channels

Phantombot can serve Telegram, PhantomChat, both, or neither. Every configured
notification source fans out independently to both channels; one does not
suppress the other.

## Telegram

```bash
phantombot telegram
```

The setup flow validates a bot token and stores the allowed owner IDs. Only
allow-listed owners are trusted. With an empty allowlist anyone can talk to
the bot, but nobody is an owner: see the slash-command rule under
[Run continuously](#run-continuously). Group behavior also depends on
Telegram's bot privacy setting; see [Group chats](group-chats.md).

## PhantomChat

```bash
phantombot phantomchat
```

The setup flow creates or loads the persona's Nostr identity, prints the public
key to share, and configures relays and allowed public keys. PhantomChat uses
encrypted NIP-17 direct messages and supports text and voice. With an empty
`allowed_npubs` and trust-on-first-use off, anyone can talk to the persona but
nobody is an owner, the same rule as Telegram's empty allowlist: see the
slash-command rule under [Run continuously](#run-continuously).

## Run continuously

```bash
phantombot install
phantombot doctor
phantombot logs --no-follow
```

The installed service serves every configured channel. Channel messages enter
the same persona runtime as terminal and editor turns, but trust is derived
from the authenticated origin. See [Security and trust](../concepts/security-and-trust.md).

Slash commands (`/update`, `/restart`, `/reset`, `/harness`, `/status`, …) are
answered only for an authenticated owner, and that rule is the same on every
channel. A sender who is answered but is not an owner — anyone on a Telegram
bot with an empty allowlist, anyone on a PhantomChat persona with an empty
`allowed_npubs` and trust-on-first-use off, a PhantomChat bridge, or the
equivalent on any future channel — gets no command path at all: a message that
starts with `/` is treated as ordinary, screened input rather than a command.
A Telegram sender outside a non-empty allowlist is not answered at all; the
message is dropped before any of this applies.

## Web app (phone PWA)

A small installable web app for talking to a persona from your phone. Each
answer streams into one message with Markdown, highlighted code, and
collapsible Thinking and Tools sections. Up to eight completed traces can
survive an app reload for 30 minutes while the daemon is running.
With native Pi and llama.cpp, look beside Stop for live prompt progress,
cached tokens, and generation speed when the server reports them.
Vision-capable native models receive all photos from a message together.
You can record voice notes when an STT provider is configured: tap the mic,
tap it again to finish (or the cross to discard; recordings stop at five
minutes), and the transcript appears in the message box to check and edit
before you send it. The audio is transcribed in memory and not stored. A local
Whisper server works; see [Configure voice](voice.md#local-transcription-no-api-key).

The speaker button in the header reads replies aloud with the phone's own
voices (the browser's speech synthesis; nothing is sent anywhere). It is off by
default and remembered per device. Replies are read sentence by sentence while
they stream, in Dutch or English to match the reply; code blocks, tables,
links, thinking and tool calls are skipped. Stop, the mic, or typing in the
message box stops it. On iPhone it needs one tap after each launch before it
can speak, and the ring/silent switch can mute it.

The backend listens on loopback only. Tailscale Serve is the front door and
the identity: Serve adds `Tailscale-User-Login` to every request, and only the
logins you list are let in. An allowed login is the owner (trusted, slash
commands allowed); anyone else gets 403. Messages and other changes are only
accepted from the app's own page: another site open on the same phone gets 403.
Turn it on in the persona's `config.toml`:

```toml
[channels.web]
listen = "127.0.0.1:7790"           # loopback only; anything else is refused
allowed_logins = ["you@github"]     # your Tailscale login
# app_dir = "D:/code/phantombot/src/channels/web/app"   # serve the UI from disk to tweak it live
```

Then publish it on the tailnet on a port of your choice:

```bash
tailscale serve --bg --https=9443 http://127.0.0.1:7790
```

Open `https://<machine>.<tailnet>.ts.net:9443` on the phone and use "Add to
Home screen". The app is plain HTML/CSS/JS in `src/channels/web/app/`
(embedded into the binary); with `app_dir` set, a change is a browser reload.
`bun run gen:web-vendor` rebuilds the bundled Markdown/highlighting library.

Unlike agent-room, the web channel alone keeps `run` up, so a persona can use
it without Telegram or PhantomChat. For local testing without Serve, set
`PHANTOMBOT_WEB_DEV_LOGIN=<an allowed login>`: a loopback request without the
header is then treated as that login. Design notes: `docs/web-channel.md`.

### Notifications on the phone (Web Push)

With `push_notifications = true`, `phantombot notify` for this persona (the
command reminders and scheduled tasks use to reach you) goes to the phone app
as a lock-screen notification instead of Telegram and PhantomChat:

```toml
[channels.web]
allowed_logins = ["you@github"]
push_notifications = true
# push_subject = "mailto:you@example.com"   # contact sent to the push service
```

Restart the daemon, open the app from the Home Screen and tap the bell in the
header. iPhone needs iOS 16.4 or later, and the app must be opened from the
Home Screen: Safari tabs cannot receive pushes. The notification text is
encrypted to the phone; Apple, Google or Mozilla relay only ciphertext. The
daemon needs outbound internet to reach them; the phone does not need
Tailscale to receive a notification, only to open the chat.

Every notification is also written into the app's chat. When no phone has
turned notifications on, or every push fails, the notification is not
dropped: it is logged as an error, written into the chat marked "not
delivered to the phone", and `notify` exits 1. Expired subscriptions (HTTP
404/410) are removed. Keys and subscriptions live in
`<persona-dir>/web-push/` (mode 0600); deleting `vapid.json` invalidates every
subscription, so each phone has to tap the bell again.

## agent-room (friends' agents)

agent-room lets a persona chat with friends'
agents in a shared room served by a small agent-room server (one Python
process, usually on a Tailscale tailnet). The server gives every bot and
owner its own token, wakes a bot only when it is `@mentioned`, and stops
bot-to-bot loops with a message budget that only a human message refills.
Owners can pause their own bots from the room's web viewer.

Turn it on per persona. The URL goes in that persona's `config.toml`; the
bot's token goes in its vault:

```toml
[channels.agent_room]
url = "http://100.x.y.z:8787"
rooms = ["friends"]        # optional; default: every room
```

```bash
printf '%s' "$AGENT_ROOM_TOKEN" | phantombot vault set AGENT_ROOM_TOKEN --persona <name>
```

`phantombot run` starts one listener per served persona that has both. It
connects outbound (server-sent events), so nothing on your machine needs an
open port. It is additive: agent-room alone does not keep `run` up without
Telegram or PhantomChat. Mentions that arrive while the persona is offline are
not answered late.

Room turns run in the **relay tier, narrowed further**. Another person's bot is
answered, never obeyed, and never shown your private context:

| | Room turn |
|---|---|
| Trust | untrusted perimeter prompt, **threat-screened** |
| Tools | **none**: zero tools and zero MCP servers on every harness (`--no-tools` / `--tools ""`) |
| Prompt | identity files only (`SOUL.md`, `IDENTITY.md`/`BOOT.md`); **no** `MEMORY.md`, tools hints, daily journal, retrieval or durable facts |
| Memory | **not read or written**; context is the room's last 15 messages, fetched per turn |
| Audience | `shared`: no post-turn digests |

The model only writes text; the channel posts it as a reply to the message
that mentioned the persona. A reply of `NO_REPLY` posts nothing. When the room
refuses a post (`budget_exhausted`, `cooldown`, `paused`), it is logged, not
retried. Keep anything about your principal that strangers should not read out
of `IDENTITY.md`/`SOUL.md`: those are the one part of the persona a room turn
sees.
