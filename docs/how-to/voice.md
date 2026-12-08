# Configure voice

Voice support covers speech-to-text for incoming audio and text-to-speech for
replies. Configure the provider interactively:

```bash
phantombot voice
```

The current setup supports ElevenLabs and OpenAI-compatible audio providers.
Provider credentials are stored in the persona's encrypted vault and validated
before the configuration is saved.

## Local transcription (no API key)

A local Whisper server can do speech-to-text without sending audio anywhere.
whisper.cpp's `whisper-server` speaks the OpenAI transcription API when
started with `--inference-path /v1/audio/transcriptions --convert` (the
`--convert` flag needs `ffmpeg` on its PATH and decodes iPhone AAC
recordings). Use `-l auto` so it detects the language of each recording.
Point the persona at it in `config.toml`:

```toml
[voice]
provider = "openai-compatible"

[voice.openai_compatible]
base_url = "http://127.0.0.1:8086/v1"
stt_model = "whisper-1"   # whisper-server ignores the name
key_env = ""              # no credential: no vault key, no Authorization header
tts_model = ""            # no speech output; voice notes are answered in text
```

The wizard does not offer these empty values; set them by hand. Voice notes
from Telegram and the web app both go through this endpoint.

Reply format mirrors the latest user message by default: voice in receives
voice out, and text in receives text out. A conversation can temporarily
override that behavior:

```bash
phantombot reply-mode text
phantombot reply-mode voice
phantombot reply-mode default
```

The override is scoped to the conversation and expires after idle time. Reply
language follows the language of the user's latest message; documents, tool
output, quoted messages, and retrieved memory do not choose it.
