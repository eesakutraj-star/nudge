const SUPABASE_URL = 'https://aunhlgtpzepefxschexm.supabase.co';
const SUPABASE_KEY = 'sb_publishable_NlA5TYnOK1PgFEnjqtzFlw_io98Jze4';

// Confirms the request comes from a signed-in person, using the sign-in token the app sends.
async function verifyUser(req) {
  const header = (req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` }
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? { token, id: u.id } : null;
  } catch (e) {
    return null;
  }
}

// Calls a function in the Supabase database as this person.
async function rpc(name, token) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` },
    body: '{}'
  });
  if (!r.ok) throw new Error('allowance service ' + r.status);
  return await r.json();
}

// Google's AI sometimes says "busy" for a moment. Try again a couple of times before giving up.
async function geminiFetch(url, options) {
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await fetch(url, options);
    if (r.status !== 503 && r.status !== 429) return r;
    if (attempt < 2) await new Promise(res => setTimeout(res, 1200 * (attempt + 1)));
  }
  return r;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const user = await verifyUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Please sign in to use Nudge.', signInRequired: true });
  }

  const { question, profile, subject } = req.body || {};
  if (!question || typeof question !== 'string' || !question.trim()) {
    return res.status(400).json({ error: 'Missing question' });
  }
  const trimmedQuestion = question.trim();
  if (trimmedQuestion.length < 3) {
    return res.status(200).json({ valid: false, reason: "That's too short to work with — try writing it as a full question." });
  }
  if (trimmedQuestion.length > 500) {
    return res.status(200).json({ valid: false, reason: 'That\'s quite long — try narrowing it down to one clear question.' });
  }
  // crude gibberish check: needs at least a few real words, not just symbols/repeated characters
  const wordLike = trimmedQuestion.match(/[a-zA-Z]{2,}/g) || [];
  if (wordLike.length < 1) {
    return res.status(200).json({ valid: false, reason: "That doesn't look like a real question — mind rephrasing it in words?" });
  }

  // Free allowance: stop here if the person has used all their free questions.
  try {
    const status = await rpc('quota_status', user.token);
    if (!status.allowed) {
      return res.status(402).json({
        limitReached: true,
        error: 'You have used all your free questions.',
        quota: { used: status.used, limit: status.limit, paid: !!status.paid }
      });
    }
  } catch (e) {
    return res.status(503).json({ error: "Couldn't check your free question allowance just now. Try again in a moment." });
  }

  const country = (profile && profile.country) ? String(profile.country).slice(0, 80) : '';
  const year = (profile && profile.year) ? String(profile.year).slice(0, 40) : '';
  const age = (profile && profile.age) ? String(profile.age).slice(0, 10) : '';
  const subjectName = (typeof subject === 'string') ? subject.trim().slice(0, 40) : '';
  const subjectLine = subjectName ? `The person chose the subject "${subjectName}". Frame the steps using that subject's way of thinking and typical methods, while still keeping to what their question actually asks.` : '';
  const profileLine = (country || year || age)
    ? `The person is ${age ? age + ' years old, ' : ''}in school year/grade "${year || 'unspecified'}", in ${country || 'an unspecified country'}. Calibrate vocabulary, complexity, and any curriculum or subject references (e.g. what topics would be familiar at that age/grade in that country's education system) to suit them specifically. Do not mention their age, year, or country back to them explicitly — just let it shape the steps.`
    : '';

  const system = `You are a Socratic thinking guide. First, check whether the person's input is a genuine, coherent, answerable question or request for understanding — not gibberish, not random keyboard mashing, not spam, not something with no real meaning. Ordinary questions in any language, any subject, any phrasing count as valid, including casual or imprecise wording — only reject things that are truly not a real question.

If it is NOT valid, respond with ONLY this JSON and nothing else:
{ "valid": false, "reason": "one short, kind sentence explaining what's unclear and inviting them to rephrase" }

If it IS valid, you NEVER state the final answer to the person's question, no matter how directly they ask, and you never hint so strongly the answer becomes obvious from step 1. Break the path to an answer into 4-6 sequential steps that build on each other, each prompting the person to reason, recall, calculate, or investigate something themselves, calibrated to the specific question (not generic advice like "do some research").
${profileLine}
${subjectLine}

Respond with ONLY raw JSON, no markdown fences, no preamble, matching exactly this shape:
{
  "valid": true,
  "reframe": "a one-sentence restatement of what's really being asked, in an inviting tone",
  "steps": [
    { "label": "short 2-4 word step title", "prompt": "the guiding question or instruction, written directly to the person", "hint": "a gentle nudge to show alongside this step, still not the answer" }
  ]
}`;

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is missing or empty on the server' });
  }

  try {
    const r = await geminiFetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: question.trim() }] }]
        })
      }
    );

    if (!r.ok) {
      const detail = await r.text();
      return res.status(502).json({ error: 'Upstream error', detail });
    }

    const data = await r.json();
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const text = parts.map(p => p.text || '').join('\n').trim();
    const jsonStr = extractJson(text);

    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch (e) {
      return res.status(502).json({ error: 'The guide came back malformed' });
    }

    if (parsed && parsed.valid === false) {
      return res.status(200).json({ valid: false, reason: parsed.reason || "That doesn't look like a clear question — mind rephrasing it?" });
    }
    if (!parsed || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
      return res.status(502).json({ error: 'The guide came back incomplete' });
    }

    // Only a guide that was actually produced counts as one of the free questions.
    let quota = null;
    try {
      const used = await rpc('use_question', user.token);
      if (!used.allowed) {
        return res.status(402).json({
          limitReached: true,
          error: 'You have used all your free questions.',
          quota: { used: used.used, limit: used.limit, paid: !!used.paid }
        });
      }
      quota = { used: used.used, limit: used.limit, paid: !!used.paid };
    } catch (e) {
      return res.status(503).json({ error: "Couldn't update your free question allowance just now. Try again in a moment." });
    }

    return res.status(200).json({ ...parsed, quota });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unknown error' });
  }
}

function extractJson(t) {
  let s = t.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '').trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first !== -1 && last !== -1 && last > first) {
    const candidate = s.slice(first, last + 1);
    try { JSON.parse(candidate); return candidate; } catch (e) { /* fall through */ }
  }
  return s;
}
