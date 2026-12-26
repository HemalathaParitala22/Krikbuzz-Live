const ABUSE_TERMS = /\b(idiot|moron|stupid|fuck|shit|bitch|asshole|kill yourself)\b/i;

function ballCommentary(ball) {
  if (ball.wicket) return `${ball.batsman} is out; ${ball.bowler} takes a wicket.`;
  if (ball.extraType) return `${ball.extraType} conceded; ${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"} from the delivery.`;
  if (ball.runs === 0) return `${ball.bowler} keeps it tight to ${ball.batsman}; no run.`;
  if (ball.runs === 4) return `${ball.batsman} finds the boundary for four.`;
  if (ball.runs === 6) return `${ball.batsman} sends it over the rope for six.`;
  return `${ball.batsman} takes ${ball.runs} run${ball.runs === 1 ? "" : "s"}.`;
}

function modelConfig() {
  if (!process.env.LLM_API_KEY) return null;
  return {
    apiKey: process.env.LLM_API_KEY,
    baseUrl: (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: process.env.LLM_MODEL || "gpt-4o-mini",
  };
}

async function askModel(system, user) {
  const config = modelConfig();
  if (!config) return null;
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      temperature: 0.2,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error(`LLM request failed with status ${response.status}`);
  const result = await response.json();
  const content = result.choices && result.choices[0] && result.choices[0].message
    ? result.choices[0].message.content
    : "";
  return typeof content === "string" ? content.trim() : "";
}

async function generateCommentary(ball) {
  const fallback = ballCommentary(ball);
  const facts = JSON.stringify({
    batter: ball.batsman,
    bowler: ball.bowler,
    batterRuns: ball.runs,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: ball.wicket,
  });
  try {
    const generated = await askModel(
      "Write one short cricket commentary line using only the supplied delivery facts. Never infer context, history, score, or outcome not present.",
      facts,
    );
    return generated ? generated.replace(/\s+/g, " ").slice(0, 180) : fallback;
  } catch (error) {
    console.error("Commentary generation failed:", error.message);
    return fallback;
  }
}

async function moderateChat(text) {
  if (ABUSE_TERMS.test(text)) return false;
  const result = await askModel(
    'Moderate this cricket fan chat message for targeted abuse, harassment, or hateful slurs. Reply only with JSON: {"allowed":true} or {"allowed":false}.',
    text,
  );
  if (result === null) return true;
  try {
    const decision = JSON.parse(result);
    if (typeof decision.allowed !== "boolean") throw new Error("Missing allowed decision");
    return decision.allowed;
  } catch {
    throw new Error("LLM moderation returned an invalid decision");
  }
}

async function generateGroundedAnswer(question, facts, safeAnswer) {
  try {
    const generated = await askModel(
      "Answer only by reproducing the supplied verified answer exactly. Do not add, remove, or infer any facts.",
      JSON.stringify({ question, facts, verifiedAnswer: safeAnswer }),
    );
    return generated === safeAnswer ? generated : safeAnswer;
  } catch (error) {
    console.error("Match answer generation failed:", error.message);
    return safeAnswer;
  }
}

module.exports = { ballCommentary, generateCommentary, generateGroundedAnswer, moderateChat };
