// Shared by the server (token creation) and the browser (live connection).
// Change the model here when Google retires one.
export const GEMINI_LIVE_MODEL = "gemini-4-live"

// Google's ephemeral token docs use v1beta. If connecting with the token fails, try "v1alpha".
export const GEMINI_LIVE_API_VERSION = "v1beta"

// A Live API connection lasts about 10 minutes, so interviews end before that
export const MAX_INTERVIEW_SECONDS = 9 * 60

// Sent as a hidden first message so the interviewer greets the candidate
export const INTERVIEW_START_MESSAGE = "(The candidate has joined the call. Greet them by name and start the interview.)"
