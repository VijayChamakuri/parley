export const PHONE_RECORDING_NOTICE = "Hi, thanks for calling. This call may be recorded.";
export const PHONE_GREETING = "How can I help you today?";
export const PHONE_DISCLOSURE = `${PHONE_RECORDING_NOTICE} ${PHONE_GREETING}`;
export const PHONE_TIMEOUT_GOODBYE = "Thanks for calling. Goodbye.";

// ---- M6 fixed lines (ADR 0011) ----------------------------------------------

/** After a caller asks to leave a message. */
export const VOICEMAIL_PROMPT =
  "Sure. Please leave your message after this, and hang up when you're done.";
/** Over capacity or draining: the disclosure plays first, then this. */
export const VOICEMAIL_UNAVAILABLE_PROMPT =
  "We can't take your call right now. Please leave a message after this, and we'll call you back.";
/** Said once before a warm transfer. */
export const TRANSFER_LINE = "One moment, I'm connecting you with someone from the team.";
/** transfer_to_human with no transfer number. */
export const NO_TRANSFER_LINE =
  "Sorry, nobody is available to take your call right now. Please leave a message after this, and we'll call you back.";
/** A provider failed and could not recover (phone): then voicemail. */
export const FAILURE_VOICEMAIL_LINE =
  "Sorry, I'm having trouble right now. Please leave a message after this, and we'll call you back.";
/** A provider failed and could not recover (browser demo). */
export const FAILURE_LINE = "Sorry, I'm having trouble right now. Please try again in a moment.";
/** A call to a number no business owns. */
export const UNKNOWN_NUMBER_LINE = "Sorry, this number is not in service. Goodbye.";
