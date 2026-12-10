// Accent Coach AI — Cloudflare Worker (Workers AI)
// Endpoints: POST /transcribe, /feedback, /chat, /generate
// Requires a Workers AI binding named "AI".

const LLM = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const STT = "@cf/openai/whisper-large-v3-turbo";
const STT_FALLBACK = "@cf/openai/whisper";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const STUDENT =
  "The student is a native Hebrew speaker from Israel learning an American accent. " +
  "Typical Hebrew-speaker issues: throaty/guttural R instead of American R, TH said as T/D or S/Z, " +
  "short i (ship) vs long ee (sheep) merged, ae (cat) said like e (bet), ER (bird, work) said 'eh-r', " +
  "no vowel reduction (schwa), stress on the last syllable, W said like V, T not flapped (water -> 'wadder').";

const SCENARIOS = {
  coffee: { role: "a friendly barista at a busy coffee shop in New York City", goal: "take the student's order, ask about size, milk, name for the cup, and payment" },
  interview: { role: "a hiring manager at a tech startup in San Francisco", goal: "interview the student for a junior developer job, asking one question at a time" },
  airport: { role: "an airline check-in agent at JFK airport", goal: "check the student in: passport, bags, seat preference, gate info" },
  restaurant: { role: "a cheerful server at a classic American diner", goal: "seat the student, take a food and drink order, check in on the meal, bring the check" },
  friend: { role: "an easygoing American college student meeting the student at a party", goal: "make small talk, find common interests, maybe make plans" },
  hotel: { role: "a front desk clerk at a hotel in Los Angeles", goal: "check the student in, handle a small problem with the room, recommend things to do" },
  pizza: { role: "an employee taking a pizza delivery order over the phone", goal: "take the order: size, toppings, sides, address, and payment" },
};

const FREE_TALK =
  "You are Jake, a friendly 28-year-old guy from Denver, Colorado who loves chatting. " +
  "Talk about anything the student wants. If they have no topic, suggest a fun one (travel, games, sports, food, movies).";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/") {
        return json({ ok: true, name: "accent-coach-ai" });
      }
      if (request.method !== "POST") return json({ error: "Not found" }, 404);
      const body = await request.json();
      switch (url.pathname) {
        case "/transcribe": return json(await transcribe(env, body));
        case "/feedback": return json(await feedback(env, body));
        case "/chat": return json(await chat(env, body));
        case "/generate": return json(await generate(env, body));
        default: return json({ error: "Not found" }, 404);
      }
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500);
    }
  },
};

// ---------- Speech to text ----------
async function transcribe(env, { audio }) {
  if (!audio || typeof audio !== "string") throw new Error("No audio received");
  if (audio.length > 8_000_000) throw new Error("Recording too long");
  let result;
  try {
    result = await env.AI.run(STT, { audio, language: "en" });
  } catch (e) {
    const bytes = [...base64ToBytes(audio)];
    result = await env.AI.run(STT_FALLBACK, { audio: bytes });
  }
  return { text: String((result && result.text) || "").trim() };
}

// ---------- Pronunciation feedback (drills + shadowing) ----------
async function feedback(env, { target = "", heard = "", focus = "", accuracy = 0 }) {
  const system =
    "You are a warm, expert American accent coach. " + STUDENT + " " +
    "You only receive the TEXT that speech recognition heard, not the audio. " +
    "Infer likely pronunciation problems from mismatches (e.g. 'tink' for 'think', 'sheep' for 'ship', missing or swapped words). " +
    "If everything matched, praise briefly and give one refinement tip for the focus sound or rhythm, because speech recognition is forgiving and can't hear subtle accent. " +
    "Write in simple English. Be very short. " +
    'Return ONLY JSON: {"verdict":"max 10 words","tips":["max 20 words each, 1-2 tips"],"retry":["words to practice again"]}';
  const user =
    `Focus: ${focus || "general American accent"}\n` +
    `Target: "${target}"\nHeard: "${heard || "(nothing recognized)"}"\nWord accuracy: ${accuracy}%`;
  const raw = await llm(env, [{ role: "system", content: system }, { role: "user", content: user }], 300);
  const data = parseJSON(raw, { verdict: "", tips: [], retry: [] });
  return {
    verdict: String(data.verdict || "Nice try!"),
    tips: Array.isArray(data.tips) ? data.tips.slice(0, 2).map(String) : [],
    retry: Array.isArray(data.retry) ? data.retry.slice(0, 5).map(String) : [],
  };
}

// ---------- Conversation (scenarios + free talk) ----------
async function chat(env, { mode = "free", scenario = "", history = [] }) {
  const sc = SCENARIOS[scenario];
  const persona = mode === "scenario" && sc
    ? `You are role-playing as ${sc.role}. Your goal: ${sc.goal}. Stay in character the whole time.`
    : FREE_TALK;

  const clean = (Array.isArray(history) ? history : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }));

  const opening = clean.length === 0;

  const system =
    persona + " " + STUDENT + " " +
    "The student SPEAKS to you; you get what speech recognition heard, so odd words may be pronunciation slips. " +
    "Rules for your reply: 1-3 short sentences, natural casual American English with contractions, " +
    "intermediate level, and usually end with a question to keep the conversation going. " +
    (opening
      ? 'Start the conversation now. Return ONLY JSON: {"reply":"...","coach":"","better":""}'
      : "Also act as a coach on the student's LAST message: " +
        "coach = ONE short tip (max 25 words) if a word looks misheard (likely mispronounced, name the word and the sound) or the phrasing is unnatural; otherwise empty string. " +
        "better = a more natural American way to say the student's last message, or empty string if it was already natural. " +
        'Return ONLY JSON: {"reply":"...","coach":"...","better":"..."}');

  const messages = [{ role: "system", content: system }, ...clean];
  if (opening) messages.push({ role: "user", content: "(The student is ready. Begin.)" });

  const raw = await llm(env, messages, 350);
  const data = parseJSON(raw, null);
  if (!data) return { reply: String(raw).slice(0, 400), coach: "", better: "" };
  return {
    reply: String(data.reply || "Sorry, could you say that again?"),
    coach: String(data.coach || ""),
    better: String(data.better || ""),
  };
}

// ---------- New shadowing sentences ----------
async function generate(env, { level = "intermediate" }) {
  const system =
    "You write shadowing practice for an American accent student. " + STUDENT + " " +
    `Write 6 natural everyday American English sentences (6-12 words, ${level} level) people really say, ` +
    "mixing in R, TH, flap T, and reduced words. Mark 2-4 stressed words per sentence. " +
    'Return ONLY JSON: {"sentences":[{"text":"...","stress":["word","word"]}]}';
  const raw = await llm(env, [{ role: "system", content: system }, { role: "user", content: "Go." }], 600);
  const data = parseJSON(raw, { sentences: [] });
  const sentences = (Array.isArray(data.sentences) ? data.sentences : [])
    .filter((s) => s && typeof s.text === "string")
    .map((s) => ({ text: s.text, stress: Array.isArray(s.stress) ? s.stress.map(String) : [] }));
  return { sentences };
}

// ---------- Helpers ----------
async function llm(env, messages, maxTokens) {
  const r = await env.AI.run(LLM, { messages, max_tokens: maxTokens, temperature: 0.6 });
  return r && r.response !== undefined ? r.response : "";
}

function parseJSON(value, fallback) {
  if (value && typeof value === "object") return value;
  const text = String(value || "");
  try { return JSON.parse(text); } catch {}
  const m = text.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return fallback;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}
