/**
 * Notification turns: what `phantombot notify` writes into a conversation.
 *
 * A notification is the persona speaking unprompted, from another process (a
 * scheduled task wake, an incident). It is persisted as an assistant turn so a
 * reply has something to anchor to, and it is marked by a text prefix so the
 * prompt builder can recognise it without a schema change.
 */

/** Prefix of a delivered notification turn. */
export const NOTIFICATION_PREFIX = "[notification]";

/** Prefix of a notification that could not be delivered to the phone. */
export const UNDELIVERED_NOTIFICATION_PREFIX = "[notification — not delivered to the phone]";

/** True for an assistant turn that `notify` wrote out of band. */
export function isNotificationTurn(turn: { role: string; text: string }): boolean {
  return turn.role === "assistant" && turn.text.startsWith("[notification");
}
