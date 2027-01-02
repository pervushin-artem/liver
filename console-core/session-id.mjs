/** Номер разговора (сессии) Claude или потока Codex — UUID в любом регистре. */
export const isSessionId = (value) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value ?? ""));
