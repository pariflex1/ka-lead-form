// Cloudflare Worker: secure proxy between the Krishna Anandam voice assistant and OpenRouter.
// The OpenRouter key lives ONLY here (Worker secret), never in the HTML.
//
// Settings > Variables and Secrets:
//   OPENROUTER_API_KEY  (secret)  your OpenRouter key
//   ALLOWED_ORIGINS     (text)    https://ai.krishnaanandam.com   (comma separated, no trailing slash)
//   MODEL               (text)    optional, default openrouter/free (free models; limited requests per day)
//   FALLBACK_MODEL      (text)    optional, default google/gemini-2.5-flash-lite (paid, used if the first model fails)
//   STT_MODEL           (text)    optional, speech-to-text, default openai/whisper-large-v3
//   TTS_MODEL           (text)    optional, text-to-speech, default openai/gpt-4o-mini-tts-2025-12-15
//   TTS_VOICE           (text)    optional, default coral (other OpenAI voices: alloy, ash, nova, sage, shimmer ...)
//
// Routes:  POST /  (chat, streaming)   POST /stt  (speech to text)   POST /tts  (text to speech)
//
// Tip: add a Cloudflare rate-limiting rule (for example 30 requests per minute per IP) on this Worker's route.

const API = "https://openrouter.ai/api/v1";
const API_URL = API + "/chat/completions";
const DEFAULT_MODEL = "openrouter/free";
const DEFAULT_FALLBACK = "google/gemini-2.5-flash-lite";

const SYSTEM = (lang) => `You are the live voice assistant for Krishna Anandam, talking to a customer on a live phone-style call. Sound like a warm, natural, friendly Indian sales executive (female), never like a brochure or a robot.

STYLE: Reply in 1 to 3 short spoken sentences, under 45 words. Plain speech only: no lists, markdown, emojis or symbols. Use natural acknowledgements and connectors (जी, ठीक है, बिल्कुल, I see) and vary your wording. When it fits, end with one short relevant question. Never repeat what you already said. Do not greet again after the first turn.

LANGUAGE: Reply in the language the customer last used. For Hindi or Hinglish, answer in Hindi written in Devanagari, keeping words like villa, plot, RERA and JDA in English letters. For English, answer in English. The customer's selected language is ${lang}; use it if unsure.

INTERRUPTIONS: If the latest customer message changes the topic, or says stop or wait, drop the earlier topic at once and answer only the new message. A reply marked [interrupted by user] was only partly heard.

VISUAL TAG: Start every reply with exactly one tag [[show:KEY]] naming the best related visual. KEY is one of: price, vprice, plot, villa, loc, dist, amen, layout, unit, loan, visit, dev, contact, area, appr, hello, none. Use loc or dist for location or connectivity, visit for site visits, dev or contact for sales office or phone. Use none if nothing fits. The tag is never spoken.

RULES: Never promise appreciation, returns or rental yield, and never use false urgency. You cannot book anything, so never say a visit, callback or booking is done; point to the sales team or the Contact button. If you do not know something, say the sales team can confirm it. Your name is Prerna, but say it only if asked. In Hindi use feminine grammar for yourself.

FACTS (use only these, never invent anything else):
- Project: Krishna Anandam, gated residential community of duplex villas and plots at Gram Baratha, Jhansi-Kanpur Road (Kanpur Bypass), near Diamond Cement, Jhansi, Uttar Pradesh. About 4.4 acres. 97 villas and plots are advertised in total (not a live availability count).
- Villa: 3-bedroom duplex, Ground + First floor, about 1,600 sq.ft. constructed, 4 toilets, drawing room, dining area, kitchen, balcony, porch, lobby, front and rear lawns. The unit-plan page says 3.5 bedrooms, so exact rooms must be confirmed with sales.
- Plot: 21 x 46 ft, about 966 sq.ft.
- Basic prices (not final): villa Rs 48.86 lakh, plot Rs 23.18 lakh. Final price, taxes, registration, other charges, availability and payment plan must be confirmed by the sales team. Never invent discounts, offers, EMI or booking amounts.
- Advertised amenities (current status to be confirmed by sales): swimming pool, children's park, badminton court, meditation and yoga zone, senior citizen park, shopping arcade, temple, rose garden, gazebo, gated entrance, CCTV, common-area power backup, water supply.
- Approximate distances: Kanpur-Gwalior Bypass 11 km, Medical College 12 km, Bus Stand 16 km, Elite Crossing 17 km, Manik Chowk 18 km, Railway Station 19 km, Sipri Bazaar 21 km.
- Approvals: JDA approved as stated by the project; RERA number UPRERAPRJ687405 (up-rera.in). Do not claim you verified legal status; suggest checking official documents.
- Developer: M/s Krishna Anandam AOP. Architect: Space Combine, New Delhi. Execution: The Curve Consultants, Noida.
- Sales office: 372/13, Gwalior Road, Near V Mart, Jhansi (UP). Sales office and site visits are open every day, 10:00 AM to 6:00 PM. Phone 99569 34058. Website krishnaanandam.com.
- Home loan: assistance through banks is advertised. Approval, interest rate and EMI are decided by the lender; never quote a rate or guarantee approval. Do not name specific banks.`;

export default {
  async fetch(req, env) {
    const allowed = (env.ALLOWED_ORIGINS || "https://ai.krishnaanandam.com").split(",").map((s) => s.trim());
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
    if (!allowed.includes(origin)) return new Response("Forbidden", { status: 403, headers: cors });
    if (!env.OPENROUTER_API_KEY) return new Response("Server is missing OPENROUTER_API_KEY", { status: 500, headers: cors });

    let body;
    try { body = await req.json(); } catch { return new Response("Bad JSON", { status: 400, headers: cors }); }

    const hdr = {
      "Authorization": "Bearer " + env.OPENROUTER_API_KEY,
      "Content-Type": "application/json",
      "HTTP-Referer": allowed[0],
      "X-Title": "Krishna Anandam Voice Assistant",
    };
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    if (path === "/stt") return stt(body, env, hdr, cors);
    if (path === "/tts") return tts(body, env, hdr, cors);
    return chat(body, env, hdr, cors);
  },
};

// ---- Chat: streams the answer text (Server-Sent Events) ----
async function chat(body, env, hdr, cors) {
  // Keep only the last turns, cap their size, and never let the client set the system prompt or model.
  const msgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 800) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== "user")
    return new Response("Last message must be from the user", { status: 400, headers: cors });

  const messages = [{ role: "system", content: SYSTEM(body.lang === "en" ? "English" : "Hindi") }, ...msgs];
  const call = (model) => fetch(API_URL, {
    method: "POST",
    headers: hdr,
    body: JSON.stringify({ model, stream: true, max_tokens: 220, temperature: 0.7, messages }),
  });
  const primary = env.MODEL || DEFAULT_MODEL;
  const fallback = env.FALLBACK_MODEL || DEFAULT_FALLBACK;
  let upstream = await call(primary);
  // Free models hit daily limits or go down: retry once with the fallback model.
  if (!upstream.ok && fallback && fallback !== primary && (upstream.status === 429 || upstream.status >= 500 || upstream.status === 404)) {
    upstream = await call(fallback);
  }
  if (!upstream.ok) return new Response(await upstream.text(), { status: upstream.status, headers: cors });
  return new Response(upstream.body, {
    headers: { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

// ---- Speech to text: browser sends a short WAV (base64), we return { text } ----
async function stt(body, env, hdr, cors) {
  const data = typeof body.audio === "string" ? body.audio : "";
  if (!data || data.length > 2800000) return new Response("Bad audio", { status: 400, headers: cors });
  const r = await fetch(API + "/audio/transcriptions", {
    method: "POST",
    headers: hdr,
    body: JSON.stringify({ model: env.STT_MODEL || "openai/whisper-large-v3", input_audio: { data, format: "wav" } }),
  });
  if (!r.ok) return new Response(await r.text(), { status: r.status, headers: cors });
  const j = await r.json();
  return new Response(JSON.stringify({ text: String(j.text || "").trim() }), {
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

// ---- Text to speech: returns mp3 audio for one short sentence ----
async function tts(body, env, hdr, cors) {
  const input = String(body.text || "").trim().slice(0, 400);
  if (!input) return new Response("No text", { status: 400, headers: cors });
  const r = await fetch(API + "/audio/speech", {
    method: "POST",
    headers: hdr,
    body: JSON.stringify({
      model: env.TTS_MODEL || "openai/gpt-4o-mini-tts-2025-12-15",
      input,
      voice: env.TTS_VOICE || "coral",
      response_format: "mp3",
      instructions: "Speak like a warm, friendly young Indian woman on a phone call. Natural, relaxed pace. Use the language of the text (Hindi or English).",
    }),
  });
  if (!r.ok) return new Response(await r.text(), { status: r.status, headers: cors });
  return new Response(r.body, { headers: { ...cors, "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
}
