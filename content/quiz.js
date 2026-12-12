"use strict";
// Pure logic: reading Kahoot's game messages and quizzes, matching a question to
// a quiz, working out which boxes are right, and talking to the AI in text.
// No page access and no chrome APIs, so the tests can load this file on its own.

// Kahoot's question types, grouped by how they are answered.
const KAB_KINDS = {
  quiz: "single",
  true_false: "single",
  multiple_select_quiz: "multi",
  jumble: "order",
  puzzle: "order",
  open_ended: "typed",
  slider: "slider",
  content: "slide",
  survey: "poll",
  multiple_select_poll: "poll",
  word_cloud: "poll",
  brainstorming: "poll",
  scale: "poll",
  nps: "poll",
  feedback: "poll",
  drop_pin: "pin",
  pin_it: "pin",
};

const KAB_LETTERS = "ABCDEFGH";

function kabKind(type) {
  return KAB_KINDS[String(type || "").toLowerCase()] || "other";
}

const KAB_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// Question and answer text from Kahoot can hold HTML (<b>, <i>, entities).
function kabPlainText(html) {
  return String(html ?? "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
      if (code[0] === "#") {
        const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
      }
      return KAB_ENTITIES[code.toLowerCase()] ?? match;
    })
    .replace(/[​-‍⁠﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// What two texts must share to count as the same question or answer.
function kabKey(text) {
  return kabPlainText(text).normalize("NFKC").toLowerCase();
}

function kabSameKeys(a, b) {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((value, i) => value === y[i]);
}

function kabImageUrl(value) {
  const url = typeof value === "string" ? value : value && typeof value === "object" ? value.url || value.src || "" : "";
  return /^https:\/\//i.test(url) ? url : "";
}

// Kahoot's image CDN can resize; a smaller picture is cheaper and quicker for the AI.
function kabSmallImage(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return "";
    if (u.hostname === "images-cdn.kahoot.it") u.searchParams.set("width", "512");
    return u.href;
  } catch {
    return "";
  }
}

// ---- Quizzes, as the background fetches them from create.kahoot.it ----------

function kabPrepareQuiz(raw) {
  const blocks = (Array.isArray(raw && raw.questions) ? raw.questions : []).map((q, index) => {
    const type = String((q && q.type) || "").toLowerCase();
    const text = kabPlainText(q && (q.question ?? q.title));
    const choices = (Array.isArray(q && q.choices) ? q.choices : []).map((c, i) => {
      const answer = kabPlainText(c && c.answer);
      return { index: i, text: answer, key: kabKey(answer), correct: Boolean(c && c.correct), hasImage: Boolean(c && c.image) };
    });
    return { index, type, kind: kabKind(type), text, key: kabKey(text), choices, range: (q && q.choiceRange) || null };
  });
  return {
    uuid: String((raw && raw.uuid) || ""),
    title: String((raw && raw.title) || ""),
    creator: String((raw && raw.creator) || ""),
    blocks,
    questions: blocks.filter((b) => b.kind !== "slide"),
  };
}

// ---- Game messages ------------------------------------------------------------

// The block's number in a message (0-based). Kahoot has sent it under both names.
function kabFrameIndex(content) {
  for (const name of ["questionIndex", "gameBlockIndex"]) {
    const raw = content[name];
    if (raw === "" || (typeof raw !== "number" && typeof raw !== "string")) continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n < 1000) return n;
  }
  return null;
}

// Turns one game message into a question or a reveal, or null for anything else
// (scores, rankings, the end of the game and the like).
function kabReadFrame(content) {
  if (!content || typeof content !== "object") return null;
  const text = kabPlainText(content.title ?? content.question ?? "");
  const index = kabFrameIndex(content);

  if ((Array.isArray(content.correctChoices) || Array.isArray(content.correctAnswers)) && !text) {
    return {
      event: "reveal",
      index,
      correctChoices: (Array.isArray(content.correctChoices) ? content.correctChoices : [])
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 0),
      correctAnswers: (Array.isArray(content.correctAnswers) ? content.correctAnswers : []).map((a) => kabPlainText(a)).filter(Boolean),
    };
  }

  const choices = (Array.isArray(content.choices) ? content.choices : []).map((c) =>
    kabPlainText(c && typeof c === "object" ? c.answer ?? c.title ?? c.text ?? "" : c ?? ""),
  );
  let type = String(content.type || content.gameBlockType || "").toLowerCase();
  if (!type) {
    if (choices.length < 2) return null;
    type = "quiz";
  }
  if (index === null && !text && !choices.length) return null;

  const answersAllowed = Number(content.numberOfAnswersAllowed) || 1;
  let kind = kabKind(type);
  if (kind === "single" && answersAllowed > 1) kind = "multi";
  return {
    event: "question",
    type,
    kind,
    index,
    total: Number(content.totalGameBlockCount) || 0,
    text,
    choices,
    image: kabImageUrl(content.image ?? (content.media && content.media.image)),
    answersAllowed,
    range: content.choiceRange && typeof content.choiceRange === "object" ? content.choiceRange : null,
  };
}

// ---- Matching a question to a quiz -------------------------------------------------

// The block a question number points to. If the game's total equals the quiz's
// count without slides, the number skips slides.
function kabBlockByNumber(quiz, frame) {
  if (frame.index === null || frame.index === undefined) return null;
  const skipSlides = frame.total && frame.total === quiz.questions.length && frame.total !== quiz.blocks.length;
  return (skipSlides ? quiz.questions : quiz.blocks)[frame.index] || null;
}

// Finds the quiz block for a question: by its text and choices when the game sends
// them, or by its number when it doesn't (questions only on the host's screen).
// Returns { block, by: "text" | "number" } or null.
function kabFindBlock(quiz, frame) {
  if (!quiz) return null;
  if (frame.text) {
    const key = kabKey(frame.text);
    const screenKeys = (frame.choices || []).map(kabKey);
    let found = quiz.blocks.filter((b) => b.key === key && b.kind !== "slide");
    if (screenKeys.length && screenKeys.every(Boolean)) {
      found = found.filter((b) => kabSameKeys(b.choices.map((c) => c.key), screenKeys));
    } else if (screenKeys.length) {
      found = found.filter((b) => b.choices.length === screenKeys.length);
    }
    if (!found.length) return null;
    const atNumber = found.length > 1 ? kabBlockByNumber(quiz, frame) : null;
    return { block: found.includes(atNumber) ? atNumber : found[0], by: "text" };
  }
  const block = kabBlockByNumber(quiz, frame);
  return block ? { block, by: "number" } : null;
}

// ---- Answers -----------------------------------------------------------------------------
// An answer is { kind, lines: [{ pos, text }], clicks: [pos], submit, anyOf, texts, value, warning }.
// pos is the box (0-based) on this player's screen, or -1 when not known yet.

function kabAnswerFromBlock(block, frame) {
  const screenKeys = (frame.choices || []).map(kabKey);
  const hasScreen = screenKeys.length > 0;
  // Without the choices from the game: a text game will send them shortly, so the box
  // isn't known yet; a game with no text at all never will, so assume the quiz's order.
  const assumeQuizOrder = !hasScreen && !frame.text;
  let warning = "";
  const posOf = (choice) => {
    if (hasScreen) return choice.key ? screenKeys.indexOf(choice.key) : -1;
    return assumeQuizOrder ? choice.index : -1;
  };
  const place = (list) => {
    let lines = list.map((c) => ({ pos: posOf(c), text: c.text }));
    if (hasScreen && lines.some((l) => l.pos < 0)) {
      lines = list.map((c) => ({ pos: c.index < screenKeys.length ? c.index : -1, text: c.text }));
      warning = "The choices on screen don't match the quiz's, so the boxes may be wrong.";
    }
    return lines;
  };

  let kind = block.kind;
  if (kind === "single" && frame.kind === "multi") kind = "multi";

  switch (kind) {
    case "single":
    case "multi": {
      const correct = block.choices.filter((c) => c.correct);
      if (!correct.length) return { kind, lines: [], clicks: [], warning: "The quiz marks no answer as right." };
      const lines = place(correct);
      const clicks = kind === "multi" ? lines.map((l) => l.pos) : [lines[0].pos];
      return { kind, lines, clicks, submit: kind === "multi", anyOf: kind === "single" && lines.length > 1, warning };
    }
    case "order":
      // A puzzle's choices are stored in the right order.
      return { kind, lines: place(block.choices), clicks: [], warning };
    case "typed":
      return { kind, texts: block.choices.map((c) => c.text).filter(Boolean), clicks: [] };
    case "slider": {
      const range = block.range || {};
      return { kind, value: range.correct, tolerance: Number(range.tolerance) || 0, clicks: [] };
    }
    default:
      return { kind, clicks: [] };
  }
}

// ---- Finding the quiz automatically ------------------------------------------------------------

const KAB_COMMON_WORDS = new Set(
  ("a an the of in on at to for from by with and or not is are was were be been this that these those it its " +
    "what which who whom whose where when why how many much do does did can could would should will " +
    "name called picture image photo logo shown below above following true false correct answer question")
    .split(" "),
);

// A question too generic to search for, such as "Whose logo is this?", would match thousands of quizzes.
function kabSearchable(text) {
  const key = kabKey(text);
  const words = key.match(/[\p{L}\p{N}]+/gu) || [];
  return key.length >= 12 && words.filter((w) => w.length > 1 && !KAB_COMMON_WORDS.has(w)).length >= 2;
}

// From quizzes a search turned up, the ones holding this question; the one whose
// question count matches the game's total comes first.
function kabChooseQuiz(quizzes, frame) {
  const fits = quizzes.filter((q) => {
    const hit = kabFindBlock(q, frame);
    return hit && hit.by === "text";
  });
  const totalFits = (q) => Boolean(frame.total) && (q.blocks.length === frame.total || q.questions.length === frame.total);
  fits.sort((a, b) => Number(totalFits(b)) - Number(totalFits(a)));
  return { chosen: fits[0] || null, others: fits.slice(1) };
}

// ---- The AI ------------------------------------------------------------------------------

// Whether the AI can answer this question: { ok } or { ok: false, wait } (the choices
// haven't arrived yet) or { ok: false, reason }.
function kabAiEligible(frame) {
  if (!["single", "multi", "order", "typed", "slider"].includes(frame.kind)) return { ok: false, reason: "type" };
  if (!frame.text) return { ok: false, reason: "no-text" };
  if (frame.kind === "typed" || frame.kind === "slider") return { ok: true };
  if (!frame.choices || !frame.choices.length) return { ok: false, wait: true };
  if (frame.choices.length > KAB_LETTERS.length) return { ok: false, reason: "type" };
  if (frame.choices.some((c) => !c)) return { ok: false, reason: "pictures" };
  return { ok: true };
}

// The message for the AI. Choices get letters, so a choice that is itself a number
// can't be mistaken for its position.
function kabBuildPrompt(frame) {
  const lines = [`Question: ${frame.text}`];
  if (frame.image) lines.push("(The question's picture is attached.)");
  const listed = (frame.choices || []).map((c, i) => `${KAB_LETTERS[i]}. ${c}`);
  switch (frame.kind) {
    case "single":
      lines.push("Choices:", ...listed, "Reply with only the letter of the correct choice.");
      break;
    case "multi":
      lines.push("Choices:", ...listed, "More than one choice can be correct. Reply with only the letters of all the correct choices, separated by commas.");
      break;
    case "order":
      lines.push("Items:", ...listed, "Put the items in the order the question asks for. Reply with only their letters in that order, separated by commas.");
      break;
    case "typed":
      lines.push("Reply with only the answer, in as few words as possible.");
      break;
    case "slider": {
      const r = frame.range;
      if (r && Number.isFinite(Number(r.start)) && Number.isFinite(Number(r.end))) {
        lines.push(`The answer is a number from ${Number(r.start)} to ${Number(r.end)}.`);
      }
      lines.push("Reply with only the number.");
      break;
    }
  }
  return { text: lines.join("\n"), image: frame.image ? kabSmallImage(frame.image) : "" };
}

function kabLettersIn(reply, count) {
  const found = String(reply).toUpperCase().match(/\b[A-H]\b/g) || [];
  return found.map((l) => KAB_LETTERS.indexOf(l)).filter((i) => i >= 0 && i < count);
}

// A reply that names a choice by its text instead of its letter.
function kabChoiceByText(reply, choices) {
  const key = kabKey(reply).replace(/[.!"'“”]+$/u, "");
  const keys = choices.map(kabKey);
  const exact = keys.indexOf(key);
  if (exact >= 0) return exact;
  const inside = keys.map((k, i) => (k && key.includes(k) ? i : -1)).filter((i) => i >= 0);
  return inside.length === 1 ? inside[0] : -1;
}

// Turns the AI's reply into an answer for this question, or null if it isn't usable.
function kabParseAiReply(frame, reply) {
  const text = String(reply ?? "").trim();
  if (!text) return null;
  const choices = frame.choices || [];
  const line = (pos) => ({ pos, text: choices[pos] });
  switch (frame.kind) {
    case "single": {
      let pos = kabLettersIn(text, choices.length)[0];
      if (pos === undefined) pos = kabChoiceByText(text, choices);
      return pos >= 0 ? { kind: "single", lines: [line(pos)], clicks: [pos] } : null;
    }
    case "multi": {
      const picked = [...new Set(kabLettersIn(text, choices.length))].sort((a, b) => a - b);
      return picked.length ? { kind: "multi", lines: picked.map(line), clicks: picked, submit: true } : null;
    }
    case "order": {
      const order = kabLettersIn(text, choices.length);
      const complete = order.length === choices.length && new Set(order).size === choices.length;
      return complete ? { kind: "order", lines: order.map(line), clicks: [] } : null;
    }
    case "typed": {
      const answer = text.split("\n")[0].replace(/^["'“”]+|["'“”.]+$/gu, "").trim();
      return answer ? { kind: "typed", texts: [answer], clicks: [] } : null;
    }
    case "slider": {
      const m = text.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
      return m ? { kind: "slider", value: Number(m[0]), tolerance: 0, clicks: [] } : null;
    }
  }
  return null;
}

// ---- Remembered answers -----------------------------------------------------------------------
// Saved by question and choice text, not position, so they still work when the choices are shuffled.

function kabCacheKey(frame) {
  const choiceKeys = (frame.choices || []).map(kabKey).sort();
  return [frame.kind, kabKey(frame.text), choiceKeys.join("\u0001"), frame.image ? "picture" : ""].join("|");
}

function kabAnswerToCache(answer) {
  return {
    kind: answer.kind,
    keys: (answer.lines || []).map((l) => kabKey(l.text)),
    texts: answer.texts || [],
    value: answer.value,
  };
}

function kabAnswerFromCache(frame, saved) {
  if (!saved || saved.kind !== frame.kind) return null;
  const choices = frame.choices || [];
  const keys = choices.map(kabKey);
  switch (saved.kind) {
    case "single":
    case "multi":
    case "order": {
      const positions = (saved.keys || []).map((k) => keys.indexOf(k));
      if (!positions.length || positions.some((p) => p < 0)) return null;
      const lines = positions.map((pos) => ({ pos, text: choices[pos] }));
      if (saved.kind === "order") return { kind: "order", lines, clicks: [] };
      if (saved.kind === "multi") return { kind: "multi", lines, clicks: positions, submit: true };
      return { kind: "single", lines, clicks: [positions[0]], anyOf: lines.length > 1 };
    }
    case "typed":
      return saved.texts && saved.texts.length ? { kind: "typed", texts: saved.texts, clicks: [] } : null;
    case "slider":
      return Number.isFinite(saved.value) ? { kind: "slider", value: saved.value, tolerance: 0, clicks: [] } : null;
  }
  return null;
}

// The right answer as Kahoot revealed it, to remember for next time.
function kabAnswerFromReveal(frame, reveal) {
  const choices = frame.choices || [];
  if ((frame.kind === "single" || frame.kind === "multi") && reveal.correctChoices.length) {
    const positions = reveal.correctChoices.filter((p) => p < choices.length && choices[p]);
    if (!positions.length) return null;
    const lines = positions.map((pos) => ({ pos, text: choices[pos] }));
    return frame.kind === "multi"
      ? { kind: "multi", lines, clicks: positions, submit: true }
      : { kind: "single", lines, clicks: [positions[0]], anyOf: lines.length > 1 };
  }
  if (frame.kind === "typed" && reveal.correctAnswers.length) return { kind: "typed", texts: reveal.correctAnswers, clicks: [] };
  return null;
}

// Whether an answer the AI gave turned out right.
function kabAnswerWasRight(answer, reveal) {
  if (!answer) return null;
  if ((answer.kind === "single" || answer.kind === "multi") && reveal.correctChoices.length) {
    const right = new Set(reveal.correctChoices);
    if (answer.kind === "multi") return answer.clicks.length === right.size && answer.clicks.every((p) => right.has(p));
    return right.has(answer.clicks[0]);
  }
  if (answer.kind === "typed" && reveal.correctAnswers.length) {
    const accepted = reveal.correctAnswers.map(kabKey);
    return answer.texts.some((t) => accepted.includes(kabKey(t)));
  }
  return null;
}

// ---- Comparing two answers -----------------------------------------------------------------------
// Used when the AI answers even though there's a quiz: the quiz's answer is then the check.

// Whether two answers to the same question agree: true, false, or null when they can't
// be compared. Choices are compared by text, so the boxes' order doesn't matter.
function kabAnswersAgree(a, b) {
  if (!a || !b || a.kind !== b.kind) return null;
  const keys = (answer) => (answer.lines || []).map((l) => kabKey(l.text));
  switch (a.kind) {
    case "single":
    case "multi":
    case "order": {
      const x = keys(a);
      const y = keys(b);
      if (!x.length || !y.length) return null;
      if (a.kind === "multi") return kabSameKeys(x, y);
      if (a.kind === "order") return x.length === y.length && x.every((k, i) => k === y[i]);
      return x.some((k) => y.includes(k)); // either may list several right choices
    }
    case "typed": {
      const y = (b.texts || []).map(kabKey);
      if (!y.length || !(a.texts || []).length) return null;
      return a.texts.some((t) => y.includes(kabKey(t)));
    }
    case "slider": {
      if (!Number.isFinite(a.value) || !Number.isFinite(b.value)) return null;
      return Math.abs(a.value - b.value) <= Math.max(Number(a.tolerance) || 0, Number(b.tolerance) || 0);
    }
  }
  return null;
}

// An answer as one line of text, such as "3. Paris" or "Au or AU".
function kabAnswerSummary(answer) {
  if (!answer) return "";
  if (answer.kind === "typed") return (answer.texts || []).join(" or ");
  if (answer.kind === "slider") return Number.isFinite(answer.value) ? String(answer.value) : "";
  const lines = answer.lines || [];
  if (answer.kind === "order") return lines.map((l) => l.text || "(picture)").join(", then ");
  const named = lines.map((l) => `${l.pos >= 0 ? `${l.pos + 1}. ` : ""}${l.text || "(picture)"}`);
  return named.join(answer.anyOf ? " or " : ", ");
}
