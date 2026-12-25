# Prompt-cache epochs

Prompt caching is an optional optimization for self-hosted or local inference.
It preserves Phantombot's ownership of conversation history, retrieval, trust,
and durable memory while reusing an exact prompt prefix where the backend can
benefit.

```toml
[prompt_cache]
enabled = false
max_epoch_bytes = 80000
persist = false
```

Hosted-provider users should normally leave it disabled: hosted APIs manage
their own caching, and a client-side epoch can increase billed input without
controlling provider reuse.

An epoch begins from canonical history and appends completed
context/user/assistant triples. It rebases when the byte budget is reached or
when history is reconstructed. Epoch state is disposable and is never a source
of durable truth.

## Persisted epochs

By default epoch state lives in process memory, so a daemon restart or a
scheduled-task wake (a fresh process each time) starts a new epoch. The new
prompt renders earlier turns without their original turn context, so even
though the backend still holds the old prefix, the whole prompt is processed
again.

`persist = true` (or `PHANTOMBOT_PROMPT_CACHE_PERSIST=1`) writes each epoch to
`$XDG_DATA_HOME/phantombot/prompt-cache/` after every completed turn. A process
without in-memory state reads it back and continues the same prefix. The file
is still disposable: it is checked against canonical history like in-memory
state, an unreadable or stale file just starts a new epoch, and invalidation
(threat hold, trust or security change) deletes it.

## Out-of-band notifications

`phantombot notify` runs in another process (a scheduled task wake, background
work) and writes each delivered notification into the recipient's conversation
as an assistant turn prefixed `[notification]`. Treated as ordinary history,
that turn would look like rewritten history on the user's next message and
force a full rebase, so every reminder would make the following chat turn cold.

When the only difference from the epoch's history is notification turns
appended at the end, the epoch keeps appending instead. The notifications go
into that turn's context block, just before the user's message, and are kept
with the epoch turn so later turns render the same prefix. After any later
rebase they are ordinary history again. A notification is not a trust change:
it is the persona's own output, and the turn's trust is still the trust of the
message the user sends.

The same applies to per-turn notices: background-turn digests, other turns in
flight, and workspaces they hold. With caching on they go into the turn context
instead of the system prompt. A digest is shown once, so in the system prompt
it would change the prompt twice, once when it appears and once when it is
gone, and rebase the epoch both times.

## Keeping background work off the chat's slot (llama.cpp)

A llama-server with one slot holds one cached prompt. A task wake, threat
judge or fact-extraction call that runs between two chat turns replaces it,
so the next chat turn reprocesses its whole prompt even though phantombot
kept the epoch. With `[harnesses.pi] llamacpp_slots = true`, every Pi
request to the `llamacpp` provider carries llama-server's `id_slot`: slot 0
for conversation turns, slot 1 for task wakes (`tick:*`), nightly work
(`system:*`), tool-less side calls and capability delegates, and slot 2
for the threat judge, whose prompt is the persona's full system prompt and
stays the same between screens. The model's preset needs three slots:
llama-server ignores an `id_slot` it doesn't have and picks a slot itself,
which may be the chat's. With `kv-unified = true` the slots share one
context pool, and `no-cache-idle-slots = true` stops llama-server clearing
an idle slot when another one gets a task.

## Reading ahead (web channel, llama.cpp)

Three things still empty or outdate the chat's slot: a restart of
llama-server, an edit of the files in the system prompt (`MEMORY.md` after the
nightly work) and another conversation in slot 0 (`phantombot ask`). The next
message then waits while the whole prompt is read. With

```toml
[channels.web]
model_status_url = "http://127.0.0.1:8080/health"
read_ahead = true
```

phantombot looks at the slot every five seconds and, when one of these has
happened, runs a turn of the chat that is aborted at the model's first output.
Such a turn has the same system prompt, tools and history as the next message,
no per-turn context, and leaves nothing in history. A message sent meanwhile
aborts it and goes on from what has been read. It needs `llamacpp_slots`, a
llama.cpp router on the host of `model_status_url` and the same model for chat
and coding. It never loads a model that is not loaded already, and with more
than one allowed login it starts after the first message, for the login that
wrote last.

## Security boundaries

The cache key follows semantic context, not a long-lived transport conversation
ID. The epoch is discarded or rebased when:

- trust changes between trusted and untrusted input;
- a request is held by the threat screen;
- the active persona changes, including an A → B → A transition;
- the effective screening or tool surface changes;
- state is missing, corrupt, or inconsistent.

The runtime still supplies the complete correct prompt when a backend cannot
reuse the prefix. Cache preparation, completion bookkeeping, or discard errors
fall back to the ordinary path and never turn a successful model response into
a failed user turn. Cache telemetry contains metadata only, never prompt text.
