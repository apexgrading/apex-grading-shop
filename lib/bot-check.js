// Server side of the Cloudflare Turnstile check + a per-person limit, for public forms
// (newsletter, "notify me"). Stops bots signing strangers up and making us email them.
import { checkRateLimit, recordFailedAttempt, getClientIp } from "./rate-limit";

// Returns { ok, reason } — reason is Cloudflare's own error code when it says no
export async function verifyBotToken(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return { ok: true, reason: "not-set-up" };
  if (!token) return { ok: false, reason: "no-token-from-browser" };
  try {
    const form = new URLSearchParams({ secret, response: String(token) });
    if (ip && ip !== "unknown") form.set("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form, cache: "no-store" });
    const j = await r.json();
    return { ok: !!j.success, reason: (j["error-codes"] || []).join(",") || (j.success ? "" : "unknown") + (j.hostname ? " host=" + j.hostname : "") };
  } catch (e) {
    return { ok: false, reason: "cloudflare-unreachable" };
  }
}

// Returns null when the request may go ahead, or { error, status } to send back.
export async function guardPublicForm(request, body, action, { perHour = 5 } = {}) {
  const ip = getClientIp(request);
  if (body?.website) return { error: "Something went wrong.", status: 400 }; // hidden field only bots fill in
  if (!(await checkRateLimit(ip, action, { maxAttempts: perHour, windowMinutes: 60 }))) {
    return { error: "Too many tries — please wait a while and try again.", status: 429 };
  }
  await recordFailedAttempt(ip, action); // counts every attempt
  if (looksLikeSpamEmail(body?.email)) {
    try { await recordFailedAttempt("check", `${action}-blocked:spam-email`); } catch {}
    return { error: "Please use a different email address.", status: 400 };
  }
  const check = await verifyBotToken(body?.botToken, ip);
  if (!check.ok) {
    console.warn(`[bot-check] ${action} human check failed: ${check.reason}`);
    try { await recordFailedAttempt("check", `${action}-check:${String(check.reason).slice(0, 80)}`); } catch {}
    // Blocked since 1 Dec 2026 (a bot was signing up every few days with no token). Only if Cloudflare itself
    // can't be reached do we let it through, so a Cloudflare outage never stops real people.
    if (check.reason !== "cloudflare-unreachable") {
      return { error: "We couldn't confirm you're a person — please refresh the page and try again.", status: 403 };
    }
  }
  return null;
}

// Spam bots use Gmail's 'dots don't count' trick: random letters chopped up by lots of dots
// (e.g. w.ewuhaho.b.a6.89@gmail.com). Real people rarely have more than 2 dots in a Gmail name.
export function looksLikeSpamEmail(e) {
  const m = String(e || "").trim().toLowerCase().match(/^([^@]+)@(gmail|googlemail)\.com$/);
  return !!(m && (m[1].match(/\./g) || []).length >= 3);
}

export const looksLikeEmail = (e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(e || ""));
