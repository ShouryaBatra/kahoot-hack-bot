"use strict";
// Ties it together on kahoot.it: reads the game messages that socket.js passes on,
// finds the quiz, asks the AI when there's no quiz (or always, with aiFirst), shows the
// answer in the panel, and clicks it when auto-click is on. Runs from document_start so no message is missed.

const KAB_DEFAULTS = {
  autoClick: true,
  delayMin: 600,
  delayMax: 1000,
  useAI: true,
  aiFirst: false, // the AI answers even when there's a quiz; the quiz's answer is then a check
  smarter: false,
  debug: false,
  panelHidden: false,
};
const KAB_CACHE_MAX = 2000;
const KAB_LOOP_MS = 100;
const KAB_FIND_RESULTS = 3;

const kab = {
  settings: { ...KAB_DEFAULTS },
  aiKeySet: false,
  panel: null,
  quiz: null, // the prepared quiz in use
  quizSource: "", // "picked" (by you) or "found" (automatically)
  quizStatus: { status: "none" },
  candidates: [], // other quizzes from the last search that also had the question
  searched: new Set(), // question texts already searched for
  rejected: new Set(), // found quizzes you replaced with "Change"
  finding: 0, // searches in progress
  round: null, // the current question
  seq: 0,
  framesSeen: false,
  boxesWithoutFrames: false,
  score: { right: 0, judged: 0 },
  pickRun: 0,
};

// ---- Talking to the background ---------------------------------------------------

async function kabSend(message) {
  let res;
  try {
    res = await chrome.runtime.sendMessage(message);
  } catch (err) {
    const text = String((err && err.message) || err);
    if (/context invalidated|receiving end does not exist/i.test(text)) throw new Error("The extension was reloaded. Refresh the page.");
    throw new Error(text);
  }
  if (!res) throw new Error("The extension didn't answer. Refresh the page.");
  if (!res.ok) throw new Error(res.error || "Something went wrong.");
  return res.data;
}

// ---- Settings --------------------------------------------------------------------------

async function kabLoadSettings() {
  try {
    const { settings, aiKeySet } = await chrome.storage.local.get(["settings", "aiKeySet"]);
    kab.settings = { ...KAB_DEFAULTS, ...(settings && typeof settings === "object" ? settings : {}) };
    kab.aiKeySet = Boolean(aiKeySet);
  } catch {
    // Keep the defaults.
  }
  kabRender();
}

function kabSaveSettings(change) {
  kab.settings = { ...kab.settings, ...change };
  try {
    chrome.storage.local.set({ settings: kab.settings }).catch(() => {});
  } catch {
    // The extension was reloaded; the setting still applies on this page.
  }
  kabRender();
  if (kab.round) kabWork(kab.round);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !(changes.settings || changes.aiKeySet)) return;
  if (changes.settings) kab.settings = { ...KAB_DEFAULTS, ...(changes.settings.newValue || {}) };
  if (changes.aiKeySet) kab.aiKeySet = Boolean(changes.aiKeySet.newValue);
  kabRender();
  if (kab.round) kabWork(kab.round);
});

// ---- Remembered answers ------------------------------------------------------------------

let kabCacheMemory = null;

async function kabCacheAll() {
  if (!kabCacheMemory) {
    try {
      const { aiCache } = await chrome.storage.local.get("aiCache");
      kabCacheMemory = aiCache && typeof aiCache === "object" ? aiCache : {};
    } catch {
      kabCacheMemory = {};
    }
  }
  return kabCacheMemory;
}

async function kabCacheGet(key) {
  return (await kabCacheAll())[key] || null;
}

async function kabCachePut(key, value) {
  const cache = await kabCacheAll();
  delete cache[key];
  cache[key] = { ...value, at: Date.now() };
  const keys = Object.keys(cache);
  for (let i = 0; i < keys.length - KAB_CACHE_MAX; i++) delete cache[keys[i]];
  try {
    chrome.storage.local.set({ aiCache: cache }).catch(() => {});
  } catch {
    // Kept in memory for this page.
  }
}

// ---- Game messages ------------------------------------------------------------------------

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== location.origin) return;
  const data = event.data;
  if (!data || data.source !== "kab-socket" || !data.content) return;
  if (kab.settings.debug) console.debug("[kahoot-bot] game message", data.id, data.content);
  const frame = kabReadFrame(data.content);
  if (!frame) return;
  kab.framesSeen = true;
  kab.boxesWithoutFrames = false;
  if (frame.event === "reveal") kabOnReveal(frame);
  else kabOnQuestion(frame, typeof data.at === "number" ? data.at : Date.now());
});

function kabRoundFrame(r) {
  return { kind: r.kind, index: r.index, total: r.total, text: r.text, choices: r.choices, image: r.image, range: r.range };
}

function kabOnQuestion(frame, at) {
  let r = kab.round;
  // After the reveal, Kahoot can send more messages about the same question with no
  // text (results and the like). They aren't a new question.
  if (r && r.revealed && frame.index === r.index && !frame.text && !frame.choices.length && r.text) return;
  const sameQuestion =
    r && !r.revealed && r.index === frame.index && (!frame.text || !r.text || kabKey(frame.text) === kabKey(r.text));
  if (!sameQuestion) {
    // Back to the first question means a new game. (A lower number alone doesn't:
    // the host may have shuffled the question order.)
    if (r && frame.index === 0 && r.index > 0) {
      kab.score = { right: 0, judged: 0 };
      kab.searched.clear();
    }
    kabCancelClick(r);
    r = kab.round = {
      seq: ++kab.seq,
      index: frame.index,
      total: frame.total,
      type: frame.type,
      kind: frame.kind,
      text: frame.text,
      choices: [],
      image: frame.image,
      range: frame.range,
      introAt: at,
      choicesAt: 0,
      boxesAt: 0,
      answerAt: 0,
      answer: null, // the answer shown and clicked
      source: "",
      how: "",
      quizAnswer: null, // the quiz's answer, if a quiz has this question
      quizHow: "",
      recalled: null, // { answer, source } from memory or the AI
      recall: null,
      aiAnswer: null,
      aiRight: null,
      click: { state: "" },
      revealed: false,
      notInPick: false,
      timingLogged: false,
    };
  }
  if (frame.text) r.text = frame.text;
  if (frame.image) r.image = frame.image;
  if (frame.range) r.range = frame.range;
  if (frame.total) r.total = frame.total;
  r.type = frame.type || r.type;
  r.kind = frame.kind;
  if (frame.choices.length && !r.choices.length) {
    r.choices = frame.choices;
    r.choicesAt = at;
  }
  kabWork(r);
  if (!sameQuestion && (r.source !== "quiz" || kabAiFirst()) && kab.settings.useAI && kab.aiKeySet && r.text) {
    kabSend({ type: "warmAI", smarter: Boolean(kab.settings.smarter) }).catch(() => {});
  }
}

function kabOnReveal(frame) {
  const r = kab.round;
  if (!r || r.revealed) return;
  r.revealed = true;
  kabCancelClick(r);
  const asked = kabRoundFrame(r);
  if (r.aiAnswer) {
    const right = kabAnswerWasRight(r.aiAnswer, frame);
    if (right !== null) {
      r.aiRight = right;
      kab.score.judged++;
      if (right) kab.score.right++;
    }
  }
  // Remember the real answer, so the same question is right and free next time.
  if (r.text && r.source !== "quiz") {
    const real = kabAnswerFromReveal(asked, frame);
    if (real) kabCachePut(kabCacheKey(asked), { ...kabAnswerToCache(real), from: "reveal" });
  }
  kabRender();
}

// ---- Working out the answer ------------------------------------------------------------------

const KAB_NOTHING_TO_ANSWER = new Set(["slide", "poll", "pin", "other"]);

function kabWork(r) {
  if (!r || r !== kab.round || r.revealed) return;
  if (KAB_NOTHING_TO_ANSWER.has(r.kind)) {
    kabRender();
    return;
  }
  const frame = kabRoundFrame(r);
  let hit = kabFindBlock(kab.quiz, frame);
  if (!hit && kab.quizSource !== "picked") {
    // Another quiz from the last search may be the one being played.
    const other = kab.candidates.find((q) => (kabFindBlock(q, frame) || {}).by === "text");
    if (other) {
      kab.candidates = kab.candidates.filter((q) => q !== other).concat(kab.quiz ? [kab.quiz] : []);
      kabUseQuiz(other, "found");
      hit = kabFindBlock(other, frame);
    }
  }
  r.quizAnswer = hit ? kabAnswerFromBlock(hit.block, frame) : null;
  r.quizHow = hit ? hit.by : "";
  r.notInPick = !hit && Boolean(kab.quiz && kab.quizSource === "picked" && r.text);
  if (!hit) kabMaybeFind(r);
  if (!hit || kabAiFirst()) kabMaybeRecall(r);
  kabPickAnswer(r);
  kabRender();
}

// Whether the AI answers even when there's a quiz (the "Use the AI even with a quiz"
// switch). It needs the AI to be on and a key.
function kabAiFirst() {
  return Boolean(kab.settings.aiFirst && kab.settings.useAI && kab.aiKeySet);
}

// The AI may still answer this question: it hasn't been asked yet (the choices are on
// their way) or it's thinking.
function kabAiPending(r) {
  const state = r.recall ? r.recall.state : "";
  return !state || state === "looking" || state === "asking";
}

// Chooses the answer the panel shows and auto-click uses. Normally the quiz's answer
// wins, since it's always right. With aiFirst, the AI's (or a remembered) answer wins,
// and the quiz's answer is used only if the AI can't answer.
function kabPickAnswer(r) {
  let pick = null;
  const fromQuiz = r.quizAnswer && { answer: r.quizAnswer, source: "quiz", how: r.quizHow };
  if (fromQuiz && !kabAiFirst()) pick = fromQuiz;
  else if (r.recalled) pick = r.recalled;
  else if (fromQuiz && !kabAiPending(r)) pick = fromQuiz;
  if (pick) {
    kabSetAnswer(r, pick.answer, pick.source, pick.how);
  } else {
    r.answer = null;
    r.source = "";
    r.how = "";
  }
}

function kabAnswerReady(answer) {
  if (!answer) return false;
  if (answer.lines && answer.lines.length) return answer.lines.every((l) => l.pos >= 0);
  return Boolean(answer.texts && answer.texts.length) || Number.isFinite(answer.value);
}

function kabSetAnswer(r, answer, source, how) {
  r.answer = answer;
  r.source = source;
  r.how = how || "";
  if (!r.answerAt && kabAnswerReady(answer)) r.answerAt = Date.now();
}

// Searches Kahoot with the question's text and keeps the quiz that holds it.
async function kabMaybeFind(r) {
  if (kab.quizSource === "picked" || !r.text || !kabSearchable(r.text)) return;
  const key = kabKey(r.text);
  if (kab.searched.has(key)) return;
  kab.searched.add(key);
  kab.finding++;
  kabRender();
  try {
    const results = await kabSend({ type: "searchQuizzes", query: r.text, limit: 10 });
    const loaded = await Promise.all(
      results.slice(0, KAB_FIND_RESULTS).map((result) => kabSend({ type: "getQuiz", uuid: result.uuid }).catch(() => null)),
    );
    const usable = loaded.filter((raw) => raw && !kab.rejected.has(raw.uuid)).map(kabPrepareQuiz);
    const { chosen, others } = kabChooseQuiz(usable, kabRoundFrame(r));
    if (chosen && kab.quizSource !== "picked") {
      kab.candidates = others;
      kabUseQuiz(chosen, "found");
    }
  } catch (err) {
    if (kab.settings.debug) console.debug("[kahoot-bot] quiz search failed", err);
  } finally {
    kab.finding--;
    if (kab.round) kabWork(kab.round);
    else kabRender();
  }
}

// No quiz (or aiFirst): use a remembered answer if there is one, otherwise ask the AI.
async function kabMaybeRecall(r) {
  if (r.recall && r.recall.state !== "no-ai") return; // once per question
  const frame = kabRoundFrame(r);
  const eligible = kabAiEligible(frame);
  if (eligible.wait) return; // the choices are still on their way
  if (!eligible.ok) {
    r.recall = { state: "skip", reason: eligible.reason };
    return;
  }
  r.recall = { state: "looking" };
  const key = kabCacheKey(frame);
  const saved = await kabCacheGet(key);
  const remembered = saved && kabAnswerFromCache(frame, saved);
  if (remembered) {
    r.recall = { state: "done", from: saved.from, model: saved.model || "" };
    r.recalled = { answer: remembered, source: saved.from === "reveal" ? "remembered" : "ai-saved" };
    kabPickAnswer(r);
    kabRender();
    return;
  }
  if (!kab.settings.useAI || !kab.aiKeySet) {
    r.recall = { state: "no-ai" };
    kabPickAnswer(r);
    kabRender();
    return;
  }
  r.recall = { state: "asking" };
  kabRender();
  try {
    const res = await kabSend({ type: "askAI", prompt: kabBuildPrompt(frame), smarter: Boolean(kab.settings.smarter) });
    if (res.refused) throw new Error("The AI declined this question.");
    const answer = kabParseAiReply(frame, res.text);
    if (!answer) throw new Error("The AI gave no usable answer.");
    r.recall = { state: "done", from: "ai", model: res.model, ms: res.ms };
    r.aiAnswer = answer;
    r.recalled = { answer, source: "ai" };
    kabCachePut(key, { ...kabAnswerToCache(answer), from: "ai", model: res.model });
  } catch (err) {
    r.recall = { state: "failed", error: err.message };
  }
  kabPickAnswer(r);
  kabRender();
}

// ---- Choosing a quiz ----------------------------------------------------------------------------

function kabUseQuiz(quiz, source) {
  kab.quiz = quiz;
  kab.quizSource = source;
  kab.quizStatus = { status: "ready", title: quiz.title, creator: quiz.creator, questionCount: quiz.questions.length, source };
  kabRenderQuiz();
}

async function kabPick(result) {
  const run = ++kab.pickRun;
  kab.quizStatus = { status: "loading", title: result.title };
  kabRenderQuiz();
  try {
    const raw = await kabSend({ type: "getQuiz", uuid: result.uuid });
    if (run !== kab.pickRun) return;
    kab.candidates = [];
    kabUseQuiz(kabPrepareQuiz(raw), "picked");
    if (kab.round) kabWork(kab.round);
  } catch (err) {
    if (run !== kab.pickRun) return;
    kab.quizStatus = { status: "error", title: result.title, error: err.message };
    kabRenderQuiz();
  }
}

function kabClearQuiz() {
  kab.pickRun++;
  if (kab.quiz && kab.quizSource === "found") kab.rejected.add(kab.quiz.uuid);
  kab.quiz = null;
  kab.quizSource = "";
  kab.candidates = [];
  kab.quizStatus = { status: "none" };
  kabRenderQuiz();
  if (kab.round) kabWork(kab.round);
  else kabRender();
}

// ---- Clicking ------------------------------------------------------------------------------------

function kabFindBoxes() {
  const boxes = new Map();
  for (const el of document.querySelectorAll('[data-functional-selector^="answer-"]')) {
    if (el.closest("#kab-root")) continue;
    const match = /^answer-(\d+)$/.exec(el.getAttribute("data-functional-selector") || "");
    if (match) boxes.set(Number(match[1]), el);
  }
  return boxes;
}

function kabFindSubmit() {
  const tagged = document.querySelector('[data-functional-selector="multi-select-submit-button"]');
  if (tagged && !tagged.closest("#kab-root")) return tagged;
  return [...document.querySelectorAll("button")].find((b) => !b.closest("#kab-root") && /^submit$/i.test(b.textContent.trim())) || null;
}

function kabCancelClick(r) {
  if (!r || !r.click) return;
  if (r.click.timer) clearTimeout(r.click.timer);
  if (r.click.state === "waiting") r.click = { state: "" };
}

function kabLoop() {
  const boxes = kabFindBoxes();
  if (!kab.framesSeen) {
    const stuck = boxes.size > 0;
    if (stuck !== kab.boxesWithoutFrames) {
      kab.boxesWithoutFrames = stuck;
      kabRender();
    }
    return;
  }
  const r = kab.round;
  if (!r || r.revealed) return;
  if (boxes.size && !r.boxesAt) {
    r.boxesAt = Date.now();
    kabRender();
  }
  if (r.boxesAt && r.answerAt && !r.timingLogged && kab.settings.debug) {
    r.timingLogged = true;
    console.info("[kahoot-bot] timing", { question: r.index, choicesBeforeBoxesMs: r.choicesAt ? r.boxesAt - r.choicesAt : null, answerBeforeBoxesMs: r.boxesAt - r.answerAt, source: r.source });
  }
  kabMaybeClick(r, boxes);
}

function kabMaybeClick(r, boxes) {
  if (r.click.state || !kab.settings.autoClick || !boxes.size) return;
  const answer = r.answer;
  if (!answer || !answer.clicks || !answer.clicks.length || answer.clicks.some((p) => p < 0)) return;
  const min = Math.max(0, Number(kab.settings.delayMin) || 0);
  const max = Math.max(min, Number(kab.settings.delayMax) || 0);
  const delay = min + Math.random() * (max - min);
  r.click = { state: "waiting", timer: setTimeout(() => kabClick(r), delay) };
  kabRender();
}

function kabSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function kabClick(r) {
  if (r !== kab.round || r.revealed) return;
  if (!kab.settings.autoClick) {
    r.click = { state: "" };
    kabRender();
    return;
  }
  const answer = r.answer; // the best answer now: a found quiz may have replaced the AI's
  const boxes = kabFindBoxes();
  const targets = (answer && answer.clicks ? answer.clicks : []).map((pos) => boxes.get(pos));
  if (!targets.length || targets.some((el) => !el)) {
    r.click = { state: "failed" };
    kabRender();
    return;
  }
  r.click = { state: "clicking" };
  if (answer.submit) {
    for (const el of targets) {
      if (r !== kab.round || r.revealed) return;
      el.click();
      await kabSleep(150);
    }
    const submit = kabFindSubmit();
    if (!submit) {
      r.click = { state: "no-submit" };
      kabRender();
      return;
    }
    submit.click();
  } else {
    targets[0].click();
  }
  r.click = { state: "clicked" };
  kabRender();
}

// ---- What the panel shows ----------------------------------------------------------------------------

function kabSeconds(ms) {
  return `${(Math.abs(ms) / 1000).toFixed(1)} s`;
}

function kabTiming(r) {
  const parts = [];
  if (r.choicesAt && r.boxesAt) {
    const lead = r.boxesAt - r.choicesAt;
    parts.push(lead >= 0 ? `Choices came ${kabSeconds(lead)} before the boxes.` : `Choices came ${kabSeconds(lead)} after the boxes.`);
  }
  if (r.answerAt && r.boxesAt) {
    const lead = r.boxesAt - r.answerAt;
    parts.push(lead >= 0 ? `Answer ready ${kabSeconds(lead)} before the boxes.` : `Answer came ${kabSeconds(lead)} after the boxes.`);
  } else if (r.answerAt && r.choicesAt) {
    parts.push(`Answer ready ${kabSeconds(Math.max(0, r.answerAt - r.choicesAt))} after the choices arrived.`);
  }
  return parts.join(" ");
}

function kabSourceLabel(r) {
  switch (r.source) {
    case "quiz":
      return `${kab.quizSource === "found" ? "Found automatically" : "From your quiz"}: ${kab.quiz ? kab.quiz.title : ""}`;
    case "remembered":
      return "Remembered from an earlier game";
    case "ai-saved":
      return `AI guess (${(r.recall && r.recall.model) || "saved"}), saved from an earlier game`;
    case "ai":
      return `AI guess (${r.recall.model}, ${kabSeconds(r.recall.ms || 0)})`;
  }
  return "";
}

// With aiFirst and a quiz that has this question: whether the quiz agrees with the
// answer shown, or why the quiz's own answer is shown instead of the AI's.
function kabQuizNote(r) {
  if (!kabAiFirst() || !r.quizAnswer) return null;
  if (r.source === "quiz") {
    const recall = r.recall || {};
    if (recall.state === "failed") return { text: `${recall.error} Showing the quiz's answer instead.` };
    return { text: "The AI can't answer this one, so this is the quiz's answer." };
  }
  const quizName = kab.quizSource === "picked" ? "Your quiz" : "The found quiz";
  const agrees = kabAnswersAgree(r.answer, r.quizAnswer);
  if (agrees) return { text: `${quizName} agrees.`, agrees };
  const says = kabAnswerSummary(r.quizAnswer);
  return says ? { text: `${quizName} says: ${says}`, agrees } : null;
}

function kabClickNote(r, answer) {
  if (!answer.clicks || !answer.clicks.length) {
    if (answer.kind === "order") return "Puzzles aren't clicked. Drag them into this order yourself.";
    if (answer.kind === "typed") return "Type it yourself.";
    if (answer.kind === "slider") return "Set the slider yourself.";
    return "";
  }
  if (answer.clicks.some((p) => p < 0)) return "The box number shows when the choices appear.";
  if (!kab.settings.autoClick) return "Click it yourself.";
  switch (r.click.state) {
    case "waiting":
    case "clicking":
      return "Clicking…";
    case "clicked":
      return "Clicked.";
    case "failed":
      return "Couldn't find the answer box. Click it yourself.";
    case "no-submit":
      return "Picked the answers but couldn't find Submit. Click Submit yourself.";
  }
  return r.revealed ? "" : "Clicks when the answer boxes appear.";
}

function kabView() {
  const view = { heading: "", question: "", intro: "", lines: [], source: "", tone: "info", notes: [], timing: "", score: "" };
  if (kab.score.judged) view.score = `AI right ${kab.score.right} of ${kab.score.judged} this game`;
  const r = kab.round;
  if (!r) {
    view.heading = "Waiting for a question";
    view.notes.push(
      kab.boxesWithoutFrames
        ? "Refresh the Kahoot page so the bot can read the game."
        : "Join a game. The answer shows here as soon as a question starts.",
    );
    return view;
  }

  view.heading = r.index === null ? "Question" : r.total ? `Question ${r.index + 1} of ${r.total}` : `Question ${r.index + 1}`;
  view.question = r.text || "The question is only on the host's screen.";
  view.timing = kabTiming(r);

  const nothing = { slide: "Info slide, nothing to answer.", poll: "A poll has no right answer.", pin: "Pin questions aren't supported. Answer it yourself.", other: "The bot doesn't know this question type. Answer it yourself." };
  if (nothing[r.kind]) {
    view.intro = nothing[r.kind];
    return view;
  }

  const answer = r.answer;
  if (answer) {
    switch (answer.kind) {
      case "single":
        view.intro = answer.anyOf ? "Any of these is right:" : "Answer:";
        view.lines = answer.lines;
        break;
      case "multi":
        view.intro = "Pick all of these, then Submit:";
        view.lines = answer.lines;
        break;
      case "order":
        view.intro = "Correct order, first to last:";
        view.lines = answer.lines;
        break;
      case "typed":
        view.intro = answer.texts.length > 1 ? "Type any of these:" : "Type:";
        view.lines = answer.texts.map((text) => ({ pos: -1, text }));
        break;
      case "slider":
        view.intro = "Slide to:";
        view.lines = [{ pos: -1, text: `${answer.value}${answer.tolerance ? ` (give or take ${answer.tolerance})` : ""}` }];
        break;
    }
    if (answer.warning) view.notes.push(answer.warning);
    if (!view.lines.length && !answer.warning) view.notes.push("The quiz has no answer for this question.");
    view.source = kabSourceLabel(r);
    view.tone = r.source === "quiz" || r.source === "remembered" ? "quiz" : "ai";
    const quizNote = kabQuizNote(r);
    if (quizNote) {
      view.notes.push(quizNote.text);
      if (quizNote.agrees === false) view.tone = "warn";
    }
    if (r.how === "number") view.notes.push("Matched by question number. It's wrong if the host shuffled the questions or answers.");
    const clickNote = kabClickNote(r, answer);
    if (clickNote) view.notes.push(clickNote);
  } else {
    const recall = r.recall || {};
    if (kab.finding) view.notes.push("Looking for the quiz…");
    if (recall.state === "asking") view.notes.push("Asking the AI…");
    if (recall.state === "failed") view.notes.push(recall.error);
    if (r.notInPick) view.notes.push("This question isn't in the quiz you picked.");
    if (!r.text && !kab.quiz) view.notes.push("This game doesn't send the questions, so search for the quiz below and pick it.");
    else if (recall.reason === "pictures") view.notes.push("The choices are pictures, so the AI can't answer this one.");
    else if (recall.state === "no-ai" && !kab.finding) {
      view.notes.push(kab.aiKeySet ? "No quiz found. Search for it below." : "No quiz found. Search for it below, or set up AI to get a guess.");
    } else if (!view.notes.length && r.text && !r.choices.length && ["single", "multi", "order"].includes(r.kind)) {
      view.notes.push("Waiting for the choices…");
    }
    view.tone = view.notes.length && !kab.finding && recall.state !== "asking" ? "warn" : "info";
  }

  if (r.aiRight === true) view.notes.push("The AI was right.");
  if (r.aiRight === false) view.notes.push("The AI was wrong. The right answer is saved for next time.");
  return view;
}

function kabRender() {
  if (!kab.panel) return;
  kab.panel.setSettings(kab.settings, kab.aiKeySet);
  kab.panel.showRound(kabView());
}

function kabRenderQuiz() {
  if (kab.panel) kab.panel.setQuiz(kab.quizStatus);
}

// ---- Start ----------------------------------------------------------------------------------------------

function kabStart() {
  if (kab.panel) return;
  kab.panel = kabCreatePanel({
    onSearch: (query) => kabSend({ type: "searchQuizzes", query, limit: 20 }),
    onPick: kabPick,
    onClearQuiz: kabClearQuiz,
    onSettings: kabSaveSettings,
    onOpenOptions: () => kabSend({ type: "openOptions" }).catch(() => {}),
  });
  kabRenderQuiz();
  kabRender();
  setInterval(kabLoop, KAB_LOOP_MS);
}

kabLoadSettings();
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", kabStart, { once: true });
else kabStart();
