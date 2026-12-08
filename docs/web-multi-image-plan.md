# Deliver every web attachment to the vision model

## What happened

In the affected web turn, PhantomBot saved all three JPEGs and gave the native
Pi harness three `[attached: <path>]` references. The initial model message
contained zero image inputs. The model successfully read the third file and
then stopped normally. The web session marked the turn as trusted, so the
prompt-injection screener did not run. The web channel currently accepts up
to six images per message.

## Implementation

The ordered attachment handoff and native Pi image arguments are implemented.
The per-image delegate remains an option for a deployment that cannot accept
the whole batch.

1. Carry the current turn's uploaded images as an ordered list from the
   web session through `TurnInput` to `HarnessRequest`. Populate the list
   from files accepted by the server's upload handler. Keep the existing
   text references for history and thumbnails, and use only the attachment
   list to construct image inputs.
2. In the native Pi harness, pass each upload as a separate `@file`
   argument alongside the existing prompt file when the selected model
   supports image input. Keep the attachment list on retries of the same
   turn. If an image cannot be prepared or the model rejects the batch,
   report the failure explicitly so a partial answer cannot look complete.
3. If the deployed model or provider can handle only one image per request,
   use a vision pass per attachment and give the main model all the results,
   labeled in upload order. This adds latency and can lose detail when the
   task depends on direct comparison, so verify direct delivery first.

See the [upload handler](../src/channels/web/server.ts), the
[web session](../src/channels/web/session.ts), and the
[Pi harness](../src/harnesses/pi.ts).

## Verification

The pinned Pi package already produced one initial message with the prompt
and three image inputs in a local test. Verify the full path with the deployed
Qwen model and llama.cpp before shipping the change.

- Upload three images with different visible labels. Confirm that the
  provider receives three image inputs in upload order and that the reply
  identifies all three labels in that order.
- Cover requests with zero images, one image, and the six-image maximum.
  Check that an unsupported or unreadable image produces a clear error.
- Check a retry or fallback within the same turn and confirm the next turn
  receives only its own attachments. Reopen the web app and confirm that
  thumbnails still load from history.

Deployment requires rebuilding and updating the PhantomBot daemon.
