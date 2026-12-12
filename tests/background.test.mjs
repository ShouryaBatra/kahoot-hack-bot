// Tests for background.js with chrome and fetch stubbed: which requests go to
// Kahoot and to the Claude API, and what comes back. Nothing real is called.
import { test } from "node:test";
import assert from "node:assert/strict";

const store = {};
let listener = null;
let optionsOpened = false;

globalThis.chrome = {
  runtime: {
    id: "kahoot-bot-test",
    onMessage: { addListener: (fn) => (listener = fn) },
    openOptionsPage: async () => {
      optionsOpened = true;
    },
  },
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        for (const key of [].concat(keys)) if (key in store) out[key] = store[key];
        return out;
      },
    },
  },
};

const calls = [];
let reply = () => json(500, {});
globalThis.fetch = async (url, init = {}) => {
  const call = {
    url: String(url),
    method: init.method || "GET",
    headers: Object.fromEntries(new Headers(init.headers || {})),
    body: typeof init.body === "string" ? JSON.parse(init.body) : null,
  };
  calls.push(call);
  return reply(call);
};

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function message(text, extra = {}) {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 120, output_tokens: 1 },
    ...extra,
  };
}

await import("../background.js");

function send(msg, senderId = "kahoot-bot-test") {
  return new Promise((resolve) => {
    const open = listener(msg, { id: senderId }, resolve);
    if (!open) resolve("not handled");
  });
}

test("only the extension's own known messages are handled", async () => {
  assert.equal(await send({ type: "nope" }), "not handled");
  assert.equal(await send({ type: "searchQuizzes", query: "x" }, "someone-else"), "not handled");
  assert.equal(await send({ type: "toString" }), "not handled");
});

test("the Kahoot search is encoded, and only quizzes come back", async () => {
  calls.length = 0;
  reply = () =>
    json(200, {
      entities: [
        { card: { type: "quiz", uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Maths & more", number_of_questions: 12, creator_username: "teach", cover: "https://images-cdn.kahoot.it/c1" } },
        { card: { type: "course", uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", title: "A course" } },
      ],
    });
  const res = await send({ type: "searchQuizzes", query: "What's 2+2? & more", limit: 10 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, [{ uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Maths & more", cover: "https://images-cdn.kahoot.it/c1", questionCount: 12, creator: "teach" }]);
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, "https://create.kahoot.it/rest/kahoots/");
  assert.equal(url.searchParams.get("query"), "What's 2+2? & more");
  assert.equal(url.searchParams.get("limit"), "10");
});

test("a quiz is fetched once, mapped, and kept", async () => {
  calls.length = 0;
  const uuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  reply = () =>
    json(200, {
      card: { title: "Card title", creator_username: "maker" },
      kahoot: { title: "Real title", questions: [{ type: "quiz", question: "Q?", choices: [{ answer: "A", correct: true, image: { id: "x" } }] }, { type: "content", title: "Slide" }] },
    });
  const first = await send({ type: "getQuiz", uuid });
  assert.deepEqual(first.data, {
    uuid,
    title: "Real title",
    creator: "maker",
    questions: [
      { type: "quiz", question: "Q?", choices: [{ answer: "A", correct: true, image: true }], choiceRange: null },
      { type: "content", question: "Slide", choices: [], choiceRange: null },
    ],
  });
  await send({ type: "getQuiz", uuid });
  assert.equal(calls.length, 1);
  assert.equal((await send({ type: "getQuiz", uuid: "../../etc" })).ok, false);
});

test("without a key, the AI says how to add one", async () => {
  const res = await send({ type: "askAI", prompt: { text: "Q" } });
  assert.deepEqual(res, { ok: false, error: "No API key yet. Add one in the bot's options." });
  assert.equal(await send({ type: "warmAI" }).then((r) => r.data), false);
});

test("the warm-up is a free call, and isn't repeated within 45 s", async () => {
  store.apiKey = "sk-ant-test-key";
  calls.length = 0;
  reply = () => json(200, { id: "claude-haiku-5-5", type: "model", display_name: "Claude Haiku 5.5" });
  assert.equal((await send({ type: "warmAI", smarter: false })).data, true);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/models/claude-haiku-5-5");
  assert.equal(calls[0].headers.authorization, "Bearer sk-ant-test-key");
  assert.equal((await send({ type: "warmAI", smarter: false })).data, false);
  assert.equal(calls.length, 1);
});

test("Haiku is asked with thinking off, low effort and a tiny reply", async () => {
  calls.length = 0;
  reply = () => json(200, message("B"));
  const res = await send({ type: "askAI", prompt: { text: "Question: Q\nChoices:\nA. x\nB. y\nReply with only the letter of the correct choice." }, smarter: false });
  assert.equal(res.ok, true);
  assert.equal(res.data.text, "B");
  assert.equal(res.data.refused, false);
  assert.equal(res.data.model, "Haiku 5.5");
  const call = calls[0];
  assert.equal(call.url, "https://api.anthropic.com/v1/messages");
  assert.equal(call.headers.authorization, "Bearer sk-ant-test-key");
  assert.equal(call.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(call.headers["anthropic-beta"], undefined);
  assert.equal(call.body.model, "claude-haiku-5-5");
  assert.equal(call.body.max_tokens, 32);
  assert.deepEqual(call.body.thinking, { type: "disabled" });
  assert.deepEqual(call.body.output_config, { effort: "low" });
  assert.equal("temperature" in call.body, false);
  assert.match(call.body.system, /Reply with only the answer/);
  assert.deepEqual(call.body.messages, [{ role: "user", content: [{ type: "text", text: "Question: Q\nChoices:\nA. x\nB. y\nReply with only the letter of the correct choice." }] }]);
});

test("Smarter uses Sonnet 5.5 with thinking off and the refusal fallback", async () => {
  calls.length = 0;
  reply = () => json(200, message("A", { model: "claude-sonnet-5" }));
  const res = await send({ type: "askAI", prompt: { text: "Q", image: "https://images-cdn.kahoot.it/p?width=512" }, smarter: true });
  assert.equal(res.data.model, "Sonnet 5"); // the fallback model answered
  const call = calls[0];
  assert.equal(call.body.model, "claude-sonnet-5-5");
  assert.deepEqual(call.body.thinking, { type: "between_tools" });
  assert.equal(call.body.fallbacks, "default");
  assert.equal(call.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  assert.deepEqual(call.body.messages[0].content[0], { type: "image", source: { type: "url", url: "https://images-cdn.kahoot.it/p?width=512" } });
});

test("a refusal is reported, not treated as an answer", async () => {
  reply = () => json(200, message("", { stop_reason: "refusal", content: [] }));
  const res = await send({ type: "askAI", prompt: { text: "Q" } });
  assert.equal(res.data.refused, true);
});

test("if the API can't use the picture, it asks again without it", async () => {
  calls.length = 0;
  reply = (call) =>
    call.body.messages[0].content.some((b) => b.type === "image")
      ? json(400, { type: "error", error: { type: "invalid_request_error", message: "Unable to download the file." } })
      : json(200, message("C"));
  const res = await send({ type: "askAI", prompt: { text: "Q", image: "https://example.com/broken.png" } });
  assert.equal(res.data.text, "C");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages[0].content.length, 1);
});

test("a rejected key gets a plain explanation", async () => {
  reply = () => json(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
  const res = await send({ type: "askAI", prompt: { text: "Q" } });
  assert.deepEqual(res, { ok: false, error: "The API key was rejected. Check it in the bot's options." });
});

test("testing a key uses the key typed in, and opening options works", async () => {
  calls.length = 0;
  reply = () => json(200, { id: "claude-haiku-5-5", type: "model" });
  const res = await send({ type: "testKey", key: "sk-ant-typed" });
  assert.deepEqual(res, { ok: true, data: "The key works." });
  assert.equal(calls[0].headers.authorization, "Bearer sk-ant-typed");
  assert.equal((await send({ type: "openOptions" })).ok, true);
  assert.equal(optionsOpened, true);
});

test("a flood of AI questions is cut off at 40 in 10 minutes", async () => {
  reply = () => json(200, message("A"));
  const answers = [];
  for (let i = 0; i < 45; i++) answers.push(await send({ type: "askAI", prompt: { text: `Q${i}` } }));
  const refused = answers.filter((a) => !a.ok);
  assert.ok(answers[0].ok);
  assert.ok(refused.length >= 5);
  assert.equal(refused[0].error, "The AI was asked 40 questions in 10 minutes, so it's paused for a bit.");
});
