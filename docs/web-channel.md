# Web channel + PWA — design note (draft for agreement)

Status: milestone 1 built on branch `web-channel` (text, images, visible
reasoning, tool calls, slash commands, voice path; option A for reasoning).
Milestone 1 is deployed on the owner's host (loopback 7790 behind Tailscale
Serve). Web push (§7, milestone 2) is built and opt-in with
`push_notifications = true`. Setup:
[docs/how-to/channels.md](how-to/channels.md#web-app-phone-pwa).

## 0. Source base (found)

The deployed `phantombot.exe` (`v1.1.430-local+gc3ebb4587c8d`) was built by
`scripts/buildLocal.ts` from the clone at
`D:\code\LocalLLM\.local\stack-update-20261108\phantombot`, branch
`codex/stack-maintenance-20261108`, HEAD `c3ebb45` (clean tracked tree, so no
`.dirty` suffix). History: `0fa9ee1` (local/native-pi, agent-room) →
`2378076` → `78085f9` → `c3ebb45`. That clone's `origin` is `D:\code\phantombot`,
but `c3ebb45` was never pushed back, which is why no checkout had it. This
branch was created from that exact commit.

## 1. Shape

```
phone (PWA) ──HTTPS──> Tailscale Serve :9443 ──> 127.0.0.1:7790  (phantombot run, web listener)
                       adds Tailscale-User-Login
```

- New adapter `src/channels/web/` (`server.ts`, `auth.ts`, `events.ts`,
  `uploads.ts`) plus static PWA in `src/channels/web/app/` (plain HTML/JS/CSS,
  no build step, so it can be tweaked in minutes like the old LocalLLM UI;
  embedded into the compiled binary, overridable from a folder for dev).
- Started by `phantombot run` like agent-room: opt-in per served persona with
  `[channels.web]` in the persona `config.toml`. Additive; never takes siblings
  down; Telegram keeps running untouched.
- Turns go through `runTurn` (orchestrator) exactly like TUI/PhantomChat, so
  memory, retrieval, threat perimeter, digests, /model etc. all behave the same.
  Conversation key `web:<login>` (one thread per owner; "new chat" = `/reset`).

```toml
[channels.web]
listen = "127.0.0.1:7790"          # loopback only; refused otherwise
allowed_logins = ["you@github"]    # Tailscale-User-Login values = trusted principal
# app_dir = "D:/code/.../app"      # optional: serve UI from disk for live tweaking
```

## 2. Auth

- Backend binds loopback only (refuses non-loopback `listen`).
- Every request must carry `Tailscale-User-Login` (set by Serve, which strips
  any client-supplied copy). Login in `allowed_logins` → **trusted** (same tier
  as an allowlisted Telegram user: no screen, slash commands allowed). Anything
  else → 403. No relay/untrusted tier in milestone 1.
- Requests from loopback without the header (e.g. a local curl) are refused
  unless `PHANTOMBOT_WEB_DEV_LOGIN` is set — used only for local testing.
- Writes must come from the app's own page (`Origin` host equal to `Host`, and
  `Sec-Fetch-Site: same-origin` when sent), else 403. Serve attaches the identity
  to every request from the owner's devices, whichever page sent it.
- Serve on a new port **:9443** (`tailscale serve --bg --https=9443
  http://127.0.0.1:7790`); existing :443/:8443/:10006/:10443 untouched.

## 3. API + streaming events

- `GET /` PWA; `GET /api/history?limit=80` recent turns from memory.
  Assistant messages can include a completed `trace` with `thinking`,
  `tools`, and `truncated`. Traces live only in daemon memory, up to eight
  turns per login and persona for 30 minutes.
- `POST /api/search {query, before?}` messages with every word of the query, newest first, 30 at a time.
  It covers the login's own web chat, and the private Telegram chat when one login and one Telegram user
  are allowed. `GET /api/history?chat=web|telegram&around|before|after=<id>` reads the chat around a result.
- `POST /api/memory {query?, group?, offset?}` what the persona has stored about its owner: facts from
  chats and notes from the drawers, newest first, 50 at a time. `/api/memory/similar {ref}` gives those
  that say nearly the same, `/api/memory/shown {turn}` those a reply had in its prompt, and
  `/api/memory/change {ref, action, text?}` does `forget`, `restore`, `correct` or `confirm`. A forgotten
  fact is not learned again from messages that were already there. The chat, journal and backups keep
  theirs. Only when exactly one login is allowed.
- `POST /api/message` (multipart: `text`, optional `image` files) → `{turnId}`
  (202), a slash-command reply (200), or 409 while a turn is in flight.
- `POST /api/voice` (multipart: `audio`) → transcript → turn.
- `GET /api/info`, `GET /api/file/<name>` (uploaded images), `POST /api/stop`.
- `GET /api/events` — **SSE** (simpler than WebSocket, auto-reconnect, works
  through Serve). Events per turn:
  - `turn.start {turnId}`
  - `snapshot {turn}` — first event on every (re)connect: the in-flight turn
  - `text {text}` — the answer streams into ONE message
  - `thinking {text}` — collapsible "Thinking" section (see §4)
  - `tool {index,title}` / `tool.done {index,ms}` — collapsible "Tools" list
  - `status {note}` — activity line (replay liveness)
  - `done {text}` — authoritative final Markdown replaces the stream
  - `error {message}`, `notice {text}` (slash-command replies)
- No segmenter, no narration bubbles: the web channel simply does not use
  `StreamSegmenter`/narration controller. Text before a tool boundary is shown
  inside the same message (dimmed as "progress" until `turn.done` reconciles).
- `POST /api/stop` = `/stop`. Slash commands typed in the box go through the
  same `handleSlashCommand` Telegram uses.
- `POST /api/steer {text, mode: "steer" | "queue"}` adds an instruction to the
  running turn without stopping it (see "Active-turn steering" below).

### Active-turn steering

While a reply runs, the composer stays enabled: Send becomes **Steer**, and a
second button **queues** the text for after the reply. Stop is unchanged.

Delivery uses native Pi 1.0.4 queues inside the existing `--print --mode json`
child; there is no RPC mode. The turn's `TurnSteering` writes each instruction
to a per-spawn inbox file (`PHANTOMBOT_PI_STEER_FILE`). The built-in steering
extension in the embedded engine reads that file while the agent runs. It calls
`pi.sendUserMessage(text, { deliverAs: "steer" | "followUp" })` and reports
each state on stdout as a `phantombot_steer` line.

- **Steer boundary:** Pi checks for steers when a model call ends and that
  message's tool calls have run, before the next model call (agent-loop
  `turn_end`). That includes a final text-only reply: the run then continues
  with the steer instead of ending. A model call in flight, such as long
  reasoning, is never interrupted, so an instruction can wait a whole
  generation.
- **Queue:** Pi takes a follow-up only when the agent would otherwise stop. The
  same run then continues with it.
- **States** (`steer` SSE event, also in the reconnect snapshot):
  - `pending` means it has not reached Pi yet.
  - `accepted` means it is in Pi's queue.
  - `delivered` means it was added to the conversation the model sees. Only
    this state is shown as "Delivered".
  - `undelivered` means the turn ended first.
  - `carried` means it was moved to the next turn.
- **Races:** an instruction the turn ended without taking starts the next turn,
  joined in submission order. It is shown as that turn's prompt, and its
  pending bubble is removed. If no turn is running when the instruction
  arrives, it is sent as an ordinary message. After Stop, pending instructions
  are marked "Not delivered" and are not run.
- **Transcript:** delivered instructions are stored once, after the prompt in
  the user row, as `[steer] …` or `[follow-up] …` lines.
- **Limits:**
  - Text only; photos wait until the reply is done.
  - Native Pi only; the Claude and Codex harnesses ignore steering.
  - If the orchestrator re-spawns Pi (retry or fallback), the new child gets
    only the instructions not yet delivered.
  - Backend independent: llama.cpp and Basalt see the same Pi messages.
- Client: marked + highlight.js (vendored, no CDN), message list, input bar
  with photo and mic buttons. History comes from the server on each connect.

## 4. Visible reasoning — needs a decision

Today Pi's `thinking_delta` becomes a payload-less `heartbeat`; reasoning only
surfaces as sampled `replay` chunks after a quiet window (#551), deliberately
ephemeral. Options:

- **A (recommended):** add an opt-in ephemeral chunk `{type:"reasoning", text}`
  emitted by the Pi parser only when the request asks for it
  (`HarnessRequest.streamReasoning`, set only by the web channel). Same rules
  as `replay`: never persisted, never logged, never in the final reply.
  Other channels unchanged.
- B: only show the existing `replay` samples (no harness change, but patchy).

Native Pi can also expose llama.cpp progress. The embedded Pi extension asks
for prompt progress and generation timing, then sends a throttled phase and
numeric sample through the harness's JSON stream. The prefill counter includes
cached tokens and the displayed processing rate only counts newly processed
tokens. The web session forwards the status next to Stop and includes the
latest sample in its authenticated in-flight snapshot.

## 5. Images

Uploads (camera or gallery, client-side downscaled to ≤2048 px JPEG) are saved
to the persona inbox. The web session carries the ordered paths separately
from the caption and transcript references. Native Pi validates every file
and attaches them to the initial message. The web channel accepts up to six
files per message and 20 MB per file.

See the [multi-image delivery plan](web-multi-image-plan.md) for passing the
uploaded files directly to the vision model.

## 6. Voice

PhantomChat/Telegram path: `sttSupport(config)` → `transcribe(config, audio,
mime)` in `src/lib/audio.ts`. Providers: `elevenlabs`, `openai-compatible`
(`/audio/transcriptions`), `none` (current: `/status` shows `voice: none`).
The browser records with MediaRecorder (webm/opus on Android, mp4/aac on iOS)
and posts the file; the web channel calls the same `transcribe`.

**Needed for voice:** an STT endpoint. Cheapest local option: a
whisper-compatible server (e.g. `whisper.cpp` server or `faster-whisper` with
an OpenAI-compatible API) on CPU with a small/base model (~0.5–1 GB RAM), run
by Server Launcher, then `[voice] provider = "openai-compatible"` pointing at
it. Alternatively ElevenLabs (paid, key in vault). Until configured, the mic
button is hidden and the server answers like PhantomChat ("voice unavailable").
Also optional: browser Web Speech API dictation into the text box (no server,
but sends audio to Google on Android).

Read-aloud (built): a header toggle, off by default, speaks replies with
`speechSynthesis` (`app/speech.js`). It feeds only the reply `text` stream,
never thinking or tools; waits for a sentence end and never speaks into an open
code fence; picks `nl-NL` or `en-US` per reply from function words (falling
back to the user's message, then the browser language); and keeps its own
one-utterance queue because iOS drops synth-queued utterances and Chrome cuts
long ones. iOS needs a gesture per launch, so the toggle, any tap and every
send call `speak()` once silently. With the persona's server voice, leaving
the app or locking the screen does not stop it: the `<audio>` element keeps
reading, with lock-screen pause via the Media Session API. A sentence iOS will
not start in the background waits, and the reply goes on from it when the app
is back on screen. The device voice pauses in the background.
The server voice makes a whole piece before any of it plays, so a long first
sentence (80+ characters) is split at its first clause break: the first audio
starts about a second sooner and the rest is made while it plays.
The persona's voice speaks English only, so a message sent with read-aloud on
tells the model to reply in English (`SPOKEN_NOTE`); every other reply follows
the language of the message.
While read-aloud is waiting on or reading a reply, and while hands-free is
on, the app holds a screen wake lock (`navigator.wakeLock`), so the screen
does not sleep and hide the app mid-reply. It is released a few seconds after
the reply has been read.

Status dot (built): the dot after the persona name is green when the app is
connected and every server behind a reply is up, yellow when voice input or
output is down, and red when the app is disconnected or the model is down.
Tapping it lists each check. `GET /api/status` probes `model_status_url` from
`[channels.web]` (a URL that answers 2xx while the model server is up, such as
llama.cpp's `/health`) and, for a local keyless OpenAI-compatible voice
endpoint, its `/models`: reachable means voice input is up, and voice output
is up when the TTS model is in the list. The model's check carries the id of the
model the chat uses, for the app's messages. The app checks on connect, on coming
back on screen and every minute.

Read-ahead (built): with `read_ahead = true` in `[channels.web]`, the model
reads the chat's prompt again in the background when llama.cpp has restarted,
the persona's memory has changed or another conversation took the chat's
slot. The context bar fills in as it reads. It never loads a model itself, but
`/model` has llama.cpp load the new one at once, so reading starts as soon as
that is up. While the model loads and after that first reads the chat, the
session sends `preparing` events (`loading`, `reading`), which the app shows
above the message box. It needs one model for chat and coding; `/model` moves
the coding model along when the two were the same. See
`docs/concepts/prompt-cache.md`.

## 7. Proactive messages / web push (milestone 2, built)

- The app's bell button asks for notification permission (iOS only prompts
  after a tap, and only in a Home Screen app), subscribes with the server's
  VAPID public key and posts the subscription to `/api/push/subscribe`.
- Keys and subscriptions are files under `<persona-dir>/web-push/` (0600),
  not the vault: `phantombot notify` runs as a separate process and must read
  them without the daemon. Encryption (RFC 8291 `aes128gcm`) and VAPID
  (RFC 8292, ES256) use `node:crypto` only (`src/channels/web/push.ts`).
- With `push_notifications = true`, `phantombot notify` sends Web Push only:
  no Telegram, no PhantomChat. Each notification is also stored in every
  allowed login's web conversation. Undelivered (no subscription, or every
  send failed): error log, a "not delivered to the phone" row in the chat,
  exit 1. 404/410 subscriptions are deleted.
- The service worker always calls `showNotification` (iOS revokes a
  subscription after silent pushes), tells an open app to reload its history,
  and on tap focuses the app or opens it.
- A chat reply that finishes while the app is away is pushed to that login
  with the start of the reply. Away means the app reported itself hidden
  (`POST /api/presence`, sent on `visibilitychange`) or no event stream is
  open. Tapping it opens the app, which reads the rest of a reply that read
  aloud was waiting on.

## 8. Testing (milestone 1)

- Unit tests: auth (login gate, loopback-only, header absent), event mapping
  from `HarnessChunk` → SSE, upload handling, config parsing, `run` wiring.
- Live test: separate dev instance (`bun run src/index.ts run`) with its own
  XDG config/data dirs, `PHANTOMBOT_SANDBOX=1`, a test persona (not
  `pineapple_claire`), on port 7791 and no Tailscale Serve — so the live
  daemon, its runLock and its memory are never touched.
- No deploy, restart or Serve change without your OK.
