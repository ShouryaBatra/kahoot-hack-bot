"use strict";
// Stands in for what the real page and extension provide, before the content
// scripts load: a fake WebSocket for the game (socket.js wraps it), and chrome.*
// with a fake background that answers from the test fixtures.

window.TEST = (() => {
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "found";

  if (params.has("still")) {
    const style = document.createElement("style");
    style.textContent = "*, *::before, *::after { transition: none !important; animation: none !important; }";
    document.documentElement.appendChild(style);
  }

  // ---- The game's connection ----
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      sockets.push(this);
    }
    send() {}
    close() {}
  }
  FakeWebSocket.OPEN = 1;
  window.WebSocket = FakeWebSocket;

  function serverSends(content, id = 2) {
    const data = JSON.stringify([{ channel: "/service/player", data: { type: "message", id, content: JSON.stringify(content) } }]);
    for (const ws of sockets) ws.dispatchEvent(new MessageEvent("message", { data }));
  }

  // ---- Settings for each mode ----
  const settings = { autoClick: true, delayMin: 300, delayMax: 300, useAI: true, smarter: false, debug: false, panelHidden: false };
  if (mode === "manual") settings.autoClick = false;
  if (mode === "aifirst") settings.aiFirst = true;
  const store = { settings, aiKeySet: mode !== "shapes", apiKey: "sk-ant-SECRET-KEY-123" };

  const changeListeners = [];
  const pick = (keys) => {
    const out = {};
    for (const key of keys === null || keys === undefined ? Object.keys(store) : [].concat(keys)) if (key in store) out[key] = structuredClone(store[key]);
    return out;
  };
  const tell = (changes) => changeListeners.forEach((fn) => fn(changes, "local"));

  // ---- The fake background ----
  const log = { searches: [], quizLoads: [], ai: [], warm: 0, options: 0 };
  const fixtures = Promise.all([fetch("../fixtures/mixed.json").then((r) => r.json()), fetch("../fixtures/decoy.json").then((r) => r.json())]).then(
    ([mixed, decoy]) => ({ [mixed.uuid]: mixed, [decoy.uuid]: decoy, mixed, decoy }),
  );
  const config = {
    searchDelay: mode === "late" ? 2600 : 600,
    aiDelay: 300,
    aiWrong: new Set(), // question texts the fake AI gets wrong
    aiFail: new Set(), // question texts the fake AI fails on
    findable: mode === "found" || mode === "late" || mode === "aifirst",
  };
  if (mode === "ai") config.aiWrong.add("The sun is a star.");
  if (mode === "late") config.aiWrong.add("What is the capital of France?");
  if (mode === "aifirst") {
    config.aiWrong.add("What is the capital of France?");
    config.aiFail.add("Which of these are primary colours of light?");
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const card = (quiz) => ({ uuid: quiz.uuid, title: quiz.title, cover: "", questionCount: quiz.questions.length, creator: quiz.creator });

  // The fake AI reads the question back out of the prompt and answers from the fixture.
  async function fakeAi(prompt) {
    const quiz = (await fixtures).mixed;
    const question = /^Question: (.*)$/m.exec(prompt.text)[1];
    const block = quiz.questions.find((b) => b.question.replace(/<[^>]+>/g, "") === question);
    if (!block) return "A";
    if (block.type === "open_ended") return block.choices[0].answer;
    const listed = [...prompt.text.matchAll(/^([A-H])\. (.*)$/gm)].map((m) => ({ letter: m[1], text: m[2] }));
    const correct = block.choices.filter((c) => c.correct).map((c) => c.answer);
    const right = listed.filter((l) => correct.includes(l.text)).map((l) => l.letter);
    const wrong = listed.filter((l) => !correct.includes(l.text)).map((l) => l.letter);
    return config.aiWrong.has(question) ? wrong[0] : right.join(", ");
  }

  async function background(message) {
    const ok = (data) => ({ ok: true, data });
    switch (message.type) {
      case "searchQuizzes": {
        log.searches.push(message.query);
        await sleep(config.searchDelay);
        const f = await fixtures;
        if (mode === "shapes") {
          return ok([{ uuid: "33333333-3333-4333-8333-333333333333", title: '<img src=x onerror="window.__xss=1">Evil title', cover: "", questionCount: 1, creator: "<b>bad</b>" }, card(f.mixed)]);
        }
        if (!config.findable) return ok([]);
        const q = message.query.toLowerCase();
        const holds = (quiz) => quiz.questions.some((b) => b.question.replace(/<[^>]+>/g, "").toLowerCase() === q);
        // The decoy comes first, so the bot has to pick by the game's total.
        return ok([f.decoy, f.mixed].filter(holds).map(card));
      }
      case "getQuiz": {
        log.quizLoads.push(message.uuid);
        await sleep(300);
        const quiz = (await fixtures)[message.uuid];
        return quiz ? ok(structuredClone(quiz)) : { ok: false, error: "Kahoot answered with HTTP 404." };
      }
      case "askAI": {
        log.ai.push(message.prompt.text);
        await sleep(config.aiDelay);
        if (config.aiFail.has(/^Question: (.*)$/m.exec(message.prompt.text)[1])) return { ok: false, error: "The AI took too long to answer." };
        return ok({ text: await fakeAi(message.prompt), refused: false, model: message.smarter ? "Sonnet 5.5" : "Haiku 5.5", ms: config.aiDelay });
      }
      case "warmAI":
        log.warm++;
        return ok(true);
      case "openOptions":
        log.options++;
        return ok(true);
    }
    return { ok: false, error: "unknown message" };
  }

  window.chrome = {
    runtime: { sendMessage: (message) => background(structuredClone(message)) },
    storage: {
      local: {
        get: async (keys) => pick(keys),
        set: async (values) => {
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = { oldValue: store[key], newValue: structuredClone(value) };
            store[key] = structuredClone(value);
          }
          tell(changes);
        },
        remove: async (keys) => {
          const changes = {};
          for (const key of [].concat(keys)) {
            changes[key] = { oldValue: store[key] };
            delete store[key];
          }
          tell(changes);
        },
      },
      onChanged: { addListener: (fn) => changeListeners.push(fn) },
    },
  };

  return { mode, serverSends, store, log, fixtures, config };
})();
