// The extension's service worker. It does the network calls the page can't:
// Kahoot's public quiz search and quiz data (the page would be blocked by CORS),
// and the Claude API, with the key that only this worker and the options page read.

import Anthropic from "./vendor/anthropic-sdk.js";

const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const MODEL_NAMES = { [HAIKU]: "Haiku 5.5", [SONNET]: "Sonnet 5.5", "claude-sonnet-5": "Sonnet 5" };

const SYSTEM_PROMPT =
  "You answer Kahoot quiz questions. Reply with only the answer, in exactly the format the message asks for, with no explanation.";

const KAHOOT_API = "https://create.kahoot.it/rest/kahoots/";
const QUIZ_CACHE_SIZE = 30;
const WARM_EVERY_MS = 45_000;
// A safety net on spending: a real game asks far fewer, but a script on the page
// could fake question messages to run up calls.
const AI_LIMIT = 40;
const AI_LIMIT_WINDOW_MS = 10 * 60_000;

const quizCache = new Map();
const aiCalls = [];
let client = null;
let clientKey = "";
let lastApiCallAt = 0;

const handlers = { searchQuizzes, getQuiz, askAI, warmAI, testKey, openOptions };

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const handler = message && Object.hasOwn(handlers, message.type) ? handlers[message.type] : null;
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message))
    .then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: errorText(err) }),
    );
  return true; // the answer is sent asynchronously
});

// ---- Kahoot ------------------------------------------------------------------------

async function getJson(url) {
  const res = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Kahoot answered with HTTP ${res.status}.`);
  return res.json();
}

async function searchQuizzes({ query, limit = 20 }) {
  const text = String(query || "").trim().slice(0, 200);
  if (!text) return [];
  const params = new URLSearchParams({
    query: text,
    limit: String(Math.min(Math.max(Number(limit) || 20, 1), 50)),
    cursor: "0",
    searchCluster: "1",
    includeExtendedCounters: "false",
    inventoryItemId: "NONE",
  });
  const data = await getJson(`${KAHOOT_API}?${params}`);
  return (Array.isArray(data.entities) ? data.entities : [])
    .map((entity) => entity && entity.card)
    .filter((card) => card && card.type === "quiz" && card.uuid)
    .map((card) => ({
      uuid: String(card.uuid),
      title: String(card.title || ""),
      cover: String(card.cover || ""),
      questionCount: Number(card.number_of_questions) || 0,
      creator: String(card.creator_username || ""),
    }));
}

async function getQuiz({ uuid }) {
  const id = String(uuid || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("That isn't a Kahoot quiz id.");
  if (quizCache.has(id)) return quizCache.get(id);
  const data = await getJson(`${KAHOOT_API}${id}/card/?includeKahoot=true`);
  const kahoot = data.kahoot || {};
  const questions = (Array.isArray(kahoot.questions) ? kahoot.questions : []).map((q) => ({
    type: q.type,
    question: q.question ?? q.title ?? "",
    choices: Array.isArray(q.choices) ? q.choices.map((c) => ({ answer: c.answer ?? "", correct: Boolean(c.correct), image: Boolean(c.image) })) : [],
    choiceRange: q.choiceRange || null,
  }));
  const quiz = {
    uuid: id,
    title: String(kahoot.title || (data.card && data.card.title) || ""),
    creator: String((data.card && data.card.creator_username) || kahoot.creator_username || ""),
    questions,
  };
  quizCache.set(id, quiz);
  if (quizCache.size > QUIZ_CACHE_SIZE) quizCache.delete(quizCache.keys().next().value);
  return quiz;
}

// ---- Claude ------------------------------------------------------------------------

async function getClient() {
  const { apiKey } = await chrome.storage.local.get("apiKey");
  if (!apiKey) throw new Error("No API key yet. Add one in the bot's options.");
  if (!client || clientKey !== apiKey) {
    client = newClient(apiKey);
    clientKey = apiKey;
  }
  return client;
}

function newClient(apiKey) {
  // An answer that arrives after the question has ended is useless, so fail fast.
  // dangerouslyAllowBrowser adds the header the API needs for calls from a browser;
  // the key stays in this worker and is never sent to the Kahoot page.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, timeout: 5000, maxRetries: 1 });
}

function createMessage(api, model, prompt, withImage) {
  const content = [];
  if (withImage && prompt.image) content.push({ type: "image", source: { type: "url", url: prompt.image } });
  content.push({ type: "text", text: prompt.text });
  const params = {
    model,
    max_tokens: 32, // the reply is a letter or a few words
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content }],
    output_config: { effort: "low" },
  };
  if (model === SONNET) {
    // Thinking off on Sonnet 5.5 is "between_tools". If Sonnet declines a question,
    // Anthropic's server-side fallback retries it on another model.
    return api.beta.messages.create({
      ...params,
      thinking: { type: "between_tools" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  }
  return api.messages.create({ ...params, thinking: { type: "disabled" } });
}

async function askAI({ prompt, smarter }) {
  if (!prompt || typeof prompt.text !== "string" || !prompt.text.trim()) throw new Error("Nothing to ask.");
  const image = typeof prompt.image === "string" && prompt.image.startsWith("https://") ? prompt.image : "";
  const request = { text: prompt.text.slice(0, 4000), image };
  const api = await getClient();
  const now = Date.now();
  while (aiCalls.length && now - aiCalls[0] > AI_LIMIT_WINDOW_MS) aiCalls.shift();
  if (aiCalls.length >= AI_LIMIT) throw new Error(`The AI was asked ${AI_LIMIT} questions in 10 minutes, so it's paused for a bit.`);
  aiCalls.push(now);
  const model = smarter ? SONNET : HAIKU;
  const started = Date.now();
  let res;
  try {
    res = await createMessage(api, model, request, true);
  } catch (err) {
    // A picture the API couldn't fetch shouldn't cost the answer: try once without it.
    if (!image || !(err instanceof Anthropic.BadRequestError)) throw err;
    res = await createMessage(api, model, request, false);
  }
  lastApiCallAt = Date.now();
  const text = (res.content || [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  return {
    text,
    refused: res.stop_reason === "refusal",
    model: MODEL_NAMES[res.model] || res.model || MODEL_NAMES[model],
    ms: Date.now() - started,
  };
}

// Called when a question starts: wakes this worker and opens the connection to the
// API with a call that costs nothing, so the real request doesn't pay for the setup.
async function warmAI({ smarter }) {
  if (Date.now() - lastApiCallAt < WARM_EVERY_MS) return false;
  const { apiKey } = await chrome.storage.local.get("apiKey");
  if (!apiKey) return false;
  lastApiCallAt = Date.now();
  try {
    await (await getClient()).models.retrieve(smarter ? SONNET : HAIKU);
    return true;
  } catch {
    return false;
  }
}

async function testKey({ key }) {
  const apiKey = String(key || (await chrome.storage.local.get("apiKey")).apiKey || "").trim();
  if (!apiKey) throw new Error("Enter an API key first.");
  await newClient(apiKey).models.retrieve(HAIKU);
  return "The key works.";
}

async function openOptions() {
  await chrome.runtime.openOptionsPage();
  return true;
}

function errorText(err) {
  if (err instanceof Anthropic.AuthenticationError) return "The API key was rejected. Check it in the bot's options.";
  if (err instanceof Anthropic.PermissionDeniedError) return "This API key isn't allowed to use that model.";
  if (err instanceof Anthropic.RateLimitError) return "The Claude API is limiting this key right now. Try again shortly.";
  if (err instanceof Anthropic.APIConnectionTimeoutError) return "The AI took too long to answer.";
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach the Claude API.";
  if (err instanceof Anthropic.BadRequestError) return `The Claude API refused the request: ${err.message}`;
  if (err instanceof Anthropic.APIError) return `Claude API error${err.status ? ` ${err.status}` : ""}: ${err.message}`;
  if (err && err.name === "TimeoutError") return "Kahoot took too long to answer.";
  return String((err && err.message) || err || "Something went wrong.");
}
