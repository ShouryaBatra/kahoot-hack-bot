// Tests for content/quiz.js. Run from the kahoot-bot folder: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const here = new URL(".", import.meta.url);
const read = (path) => fs.readFileSync(new URL(path, here), "utf8");

const q = vm.createContext({ URL });
vm.runInContext(read("../content/quiz.js"), q, { filename: "quiz.js" });

// Values made inside the vm have its own Array and Object, so compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));
const mixedRaw = JSON.parse(read("fixtures/mixed.json"));
const decoyRaw = JSON.parse(read("fixtures/decoy.json"));
const mixed = q.kabPrepareQuiz(mixedRaw);
const decoy = q.kabPrepareQuiz(decoyRaw);

// A question as the game would send it, with the choices in this player's box order.
function frame(text, choices = [], extra = {}) {
  return q.kabReadFrame({ type: "quiz", questionIndex: 1, totalGameBlockCount: 11, title: text, choices: choices.map((answer) => ({ answer })), ...extra });
}

test("plain text and keys ignore HTML, entities, spacing and case", () => {
  assert.equal(q.kabPlainText("What is the capital of <b>France</b>?"), "What is the capital of France?");
  assert.equal(q.kabPlainText("Tom &amp; Jerry&#39;s &#x41;&nbsp; show<br>time"), "Tom & Jerry's A show time");
  assert.equal(q.kabKey("  PARIS​ "), "paris");
  assert.equal(q.kabKey("Ｐａｒｉｓ"), "paris"); // full-width letters
});

test("a quiz is prepared with the right kinds, and slides are counted apart", () => {
  assert.deepEqual(plain(mixed.blocks.map((b) => b.kind)), ["slide", "single", "single", "multi", "order", "typed", "slider", "poll", "single", "single", "single"]);
  assert.equal(mixed.blocks.length, 11);
  assert.equal(mixed.questions.length, 10);
  assert.equal(mixed.blocks[1].text, "What is the capital of France?");
});

test("game messages are read as questions and reveals; others are ignored", () => {
  const intro = q.kabReadFrame({ type: "quiz", gameBlockIndex: 3, totalGameBlockCount: 11, title: "Hi <i>there</i>", image: "https://images-cdn.kahoot.it/abc" });
  assert.equal(intro.event, "question");
  assert.equal(intro.index, 3);
  assert.equal(intro.text, "Hi there");
  assert.equal(intro.choices.length, 0);
  assert.equal(intro.image, "https://images-cdn.kahoot.it/abc");

  const choices = q.kabReadFrame({ type: "quiz", questionIndex: "2", title: "Q", choices: [{ answer: "A" }, { title: "B" }, { text: "C" }, "D"] });
  assert.deepEqual(plain(choices.choices), ["A", "B", "C", "D"]);
  assert.equal(choices.index, 2);

  assert.equal(q.kabReadFrame({ type: "quiz", questionIndex: 0, numberOfAnswersAllowed: 2, title: "Q", choices: [{ answer: "a" }, { answer: "b" }] }).kind, "multi");

  const shapes = q.kabReadFrame({ gameBlockType: "quiz", gameBlockIndex: 4, totalGameBlockCount: 15 });
  assert.equal(shapes.event, "question");
  assert.equal(shapes.text, "");
  assert.equal(shapes.index, 4);

  const reveal = q.kabReadFrame({ correctChoices: [2, "1"], correctAnswers: [], points: 900 });
  assert.equal(reveal.event, "reveal");
  assert.deepEqual(plain(reveal.correctChoices), [2, 1]);

  assert.equal(q.kabReadFrame({ rank: 3, totalScore: 1200 }), null);
  assert.equal(q.kabReadFrame(null), null);
});

test("a question is found by its text even when the choices are shuffled", () => {
  const f = frame("What is the capital of France?", ["Madrid", "Rome", "Paris", "Berlin"]);
  const hit = q.kabFindBlock(mixed, f);
  assert.equal(hit.by, "text");
  assert.equal(hit.block.index, 1);
  const answer = q.kabAnswerFromBlock(hit.block, f);
  assert.deepEqual(plain(answer.lines), [{ pos: 2, text: "Paris" }]);
  assert.deepEqual(plain(answer.clicks), [2]);
});

test("questions with the same text are told apart by their choices", () => {
  const nike = q.kabFindBlock(mixed, frame("Whose logo is this?", ["Puma", "Nike", "Adidas", "Apple"]));
  const heinz = q.kabFindBlock(mixed, frame("Whose logo is this?", ["Lego", "Chanel", "Ikea", "Heinz"]));
  assert.equal(nike.block.index, 8);
  assert.equal(heinz.block.index, 9);
});

test("a question whose choices don't match isn't taken from the wrong quiz", () => {
  assert.equal(q.kabFindBlock(decoy, frame("What is the capital of France?", ["Berlin", "Paris", "Rome", "Madrid"])), null);
  assert.equal(q.kabFindBlock(mixed, frame("What is the capital of Spain?", ["Madrid", "Rome"])), null);
});

test("before the choices arrive, the answer text is known but not its box", () => {
  const f = frame("What is the capital of France?");
  const answer = q.kabAnswerFromBlock(q.kabFindBlock(mixed, f).block, f);
  assert.deepEqual(plain(answer.lines), [{ pos: -1, text: "Paris" }]);
});

test("with no text at all, the question number is used, with or without slides", () => {
  const withSlides = q.kabReadFrame({ type: "quiz", questionIndex: 1, totalGameBlockCount: 11 });
  const hit = q.kabFindBlock(mixed, withSlides);
  assert.equal(hit.by, "number");
  assert.equal(hit.block.index, 1);
  assert.deepEqual(plain(q.kabAnswerFromBlock(hit.block, withSlides).clicks), [1]); // the quiz's own order

  const skippingSlides = q.kabReadFrame({ type: "quiz", questionIndex: 0, totalGameBlockCount: 10 });
  assert.equal(q.kabFindBlock(mixed, skippingSlides).block.index, 1);
});

test("answers for every kind of question", () => {
  const multi = q.kabFindBlock(mixed, frame("Which of these are primary colours of light?", ["Green", "Blue", "Yellow", "Red"], { type: "multiple_select_quiz" }));
  const multiAnswer = q.kabAnswerFromBlock(multi.block, frame("x", ["Green", "Blue", "Yellow", "Red"]));
  assert.deepEqual(plain(multiAnswer.clicks), [3, 1, 0]);
  assert.equal(multiAnswer.submit, true);

  const jumbleFrame = frame("Order these from smallest to largest", ["100", "1", "1000", "10"], { type: "jumble" });
  const jumble = q.kabAnswerFromBlock(q.kabFindBlock(mixed, jumbleFrame).block, jumbleFrame);
  assert.deepEqual(plain(jumble.lines.map((l) => l.pos)), [1, 3, 0, 2]);
  assert.deepEqual(plain(jumble.clicks), []);

  const typedFrame = frame("Type the chemical symbol for gold", [], { type: "open_ended" });
  assert.deepEqual(plain(q.kabAnswerFromBlock(q.kabFindBlock(mixed, typedFrame).block, typedFrame).texts), ["Au", "AU"]);

  const sliderFrame = frame("How many legs does a spider have?", [], { type: "slider" });
  assert.equal(q.kabAnswerFromBlock(q.kabFindBlock(mixed, sliderFrame).block, sliderFrame).value, 8);

  const primeFrame = frame("Which of these is a prime number?", ["11", "9", "7", "4"]);
  const prime = q.kabAnswerFromBlock(q.kabFindBlock(mixed, primeFrame).block, primeFrame);
  assert.equal(prime.anyOf, true);
  assert.deepEqual(plain(prime.lines.map((l) => l.pos)), [2, 0]);
  assert.deepEqual(plain(prime.clicks), [2]);
});

test("the quiz that matches the game's total wins; a quiz without the question is left out", () => {
  const intro = frame("What is the capital of France?");
  const both = q.kabChooseQuiz([decoy, mixed], intro);
  assert.equal(both.chosen.uuid, mixed.uuid);
  assert.equal(both.others.length, 1);

  const withChoices = frame("What is the capital of France?", ["Lille", "Nice", "Paris", "Lyon"], { totalGameBlockCount: 2 });
  assert.equal(q.kabChooseQuiz([mixed, decoy], withChoices).chosen.uuid, decoy.uuid);
  assert.equal(q.kabChooseQuiz([mixed], withChoices).chosen, null);
});

test("generic questions aren't searched for", () => {
  assert.equal(q.kabSearchable("Whose logo is this?"), false);
  assert.equal(q.kabSearchable("What is this?"), false);
  assert.equal(q.kabSearchable("What is the capital of France?"), true);
  assert.equal(q.kabSearchable("SpongeBob arrives at the Krusty Krab at 8:00 AM"), true);
});

test("what the AI may answer", () => {
  assert.equal(q.kabAiEligible(frame("Q", ["a", "b"])).ok, true);
  assert.equal(q.kabAiEligible(frame("Q")).wait, true);
  assert.equal(q.kabAiEligible(frame("Q", ["a", ""])).reason, "pictures");
  assert.equal(q.kabAiEligible(frame("", ["a", "b"])).reason, "no-text");
  assert.equal(q.kabAiEligible(frame("Q", ["a", "b"], { type: "survey" })).ok, false);
  assert.equal(q.kabAiEligible(frame("Q", [], { type: "open_ended" })).ok, true);
});

test("the AI's message lists choices by letter and asks for the right format", () => {
  const single = q.kabBuildPrompt(frame("What is 2 + 2?", ["3", "4", "5", "22"], { image: "https://images-cdn.kahoot.it/xyz?auto=webp" }));
  assert.equal(
    single.text,
    "Question: What is 2 + 2?\n(The question's picture is attached.)\nChoices:\nA. 3\nB. 4\nC. 5\nD. 22\nReply with only the letter of the correct choice.",
  );
  assert.equal(single.image, "https://images-cdn.kahoot.it/xyz?auto=webp&width=512");
  assert.match(q.kabBuildPrompt(frame("Q", ["a", "b"], { numberOfAnswersAllowed: 2 })).text, /letters of all the correct choices/);
  assert.match(q.kabBuildPrompt(frame("Q", ["a", "b"], { type: "jumble" })).text, /^Items:$/m);
  assert.match(q.kabBuildPrompt(frame("Q", [], { type: "open_ended" })).text, /as few words as possible/);
  assert.match(q.kabBuildPrompt(frame("Q", [], { type: "slider", choiceRange: { start: 0, end: 20 } })).text, /from 0 to 20\.\nReply with only the number\.$/);
  assert.equal(q.kabBuildPrompt(frame("Q", ["a", "b"])).image, "");
});

test("the AI's reply becomes boxes, and anything odd is rejected", () => {
  const f = frame("Capital of France?", ["Berlin", "Paris", "Rome", "Madrid"]);
  assert.deepEqual(plain(q.kabParseAiReply(f, "B").clicks), [1]);
  assert.deepEqual(plain(q.kabParseAiReply(f, " b. ").clicks), [1]);
  assert.deepEqual(plain(q.kabParseAiReply(f, "Answer: C").clicks), [2]);
  assert.deepEqual(plain(q.kabParseAiReply(f, "Paris").clicks), [1]); // named by text
  assert.equal(q.kabParseAiReply(f, "F"), null); // no sixth choice
  assert.equal(q.kabParseAiReply(f, "I'm not sure"), null);
  assert.equal(q.kabParseAiReply(f, ""), null);

  const multi = frame("Q", ["a", "b", "c", "d"], { numberOfAnswersAllowed: 4 });
  assert.deepEqual(plain(q.kabParseAiReply(multi, "D, A, A").clicks), [0, 3]);

  const order = frame("Q", ["w", "x", "y", "z"], { type: "jumble" });
  assert.deepEqual(plain(q.kabParseAiReply(order, "C, A, D, B").lines.map((l) => l.pos)), [2, 0, 3, 1]);
  assert.equal(q.kabParseAiReply(order, "C, A, D"), null);
  assert.equal(q.kabParseAiReply(order, "C, A, C, B"), null);

  assert.deepEqual(plain(q.kabParseAiReply(frame("Q", [], { type: "open_ended" }), '"Au."').texts), ["Au"]);
  assert.equal(q.kabParseAiReply(frame("Q", [], { type: "slider" }), "About 1,250.5").value, 1250.5);
});

test("remembered answers survive shuffled choices", () => {
  const first = frame("Capital of France?", ["Berlin", "Paris", "Rome", "Madrid"]);
  const later = frame("Capital of France?", ["Madrid", "Rome", "Berlin", "Paris"]);
  assert.equal(q.kabCacheKey(first), q.kabCacheKey(later));
  const saved = plain(q.kabAnswerToCache(q.kabParseAiReply(first, "B")));
  const again = q.kabAnswerFromCache(later, saved);
  assert.deepEqual(plain(again.clicks), [3]);
  assert.equal(q.kabAnswerFromCache(frame("Capital of France?", ["Lyon", "Nice"]), saved), null);
});

test("the reveal tells whether the AI was right and gives the real answer", () => {
  const f = frame("Capital of France?", ["Berlin", "Paris", "Rome", "Madrid"]);
  const reveal = q.kabReadFrame({ correctChoices: [1] });
  assert.equal(q.kabAnswerWasRight(q.kabParseAiReply(f, "B"), reveal), true);
  assert.equal(q.kabAnswerWasRight(q.kabParseAiReply(f, "C"), reveal), false);
  assert.deepEqual(plain(q.kabAnswerFromReveal(f, reveal).lines), [{ pos: 1, text: "Paris" }]);

  const multi = frame("Q", ["a", "b", "c"], { numberOfAnswersAllowed: 3 });
  const multiReveal = q.kabReadFrame({ correctChoices: [0, 2] });
  assert.equal(q.kabAnswerWasRight(q.kabParseAiReply(multi, "A, C"), multiReveal), true);
  assert.equal(q.kabAnswerWasRight(q.kabParseAiReply(multi, "A"), multiReveal), false);
});

test("the AI's answer is compared with the quiz's by choice text, and the quiz's reads as one line", () => {
  const answerFor = (f) => q.kabAnswerFromBlock(q.kabFindBlock(mixed, f).block, f);

  const france = frame("What is the capital of France?", ["Rome", "Madrid", "Berlin", "Paris"]);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(france, "D"), answerFor(france)), true);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(france, "A"), answerFor(france)), false);
  assert.equal(q.kabAnswerSummary(answerFor(france)), "4. Paris");

  const prime = frame("Which of these is a prime number?", ["11", "9", "7", "4"]);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(prime, "C"), answerFor(prime)), true); // 7 is one of the two right ones
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(prime, "B"), answerFor(prime)), false);
  assert.equal(q.kabAnswerSummary(answerFor(prime)), "3. 7 or 1. 11");

  const colours = frame("Which of these are primary colours of light?", ["Green", "Blue", "Yellow", "Red"], { type: "multiple_select_quiz", numberOfAnswersAllowed: 4 });
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(colours, "D, B, A"), answerFor(colours)), true);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(colours, "A, B"), answerFor(colours)), false); // one missing
  assert.equal(q.kabAnswerSummary(answerFor(colours)), "4. Red, 2. Blue, 1. Green");

  const jumble = frame("Order these from smallest to largest", ["100", "1", "1000", "10"], { type: "jumble" });
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(jumble, "B, D, A, C"), answerFor(jumble)), true);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(jumble, "B, A, D, C"), answerFor(jumble)), false);
  assert.equal(q.kabAnswerSummary(answerFor(jumble)), "1, then 10, then 100, then 1000");

  const typed = frame("Type the chemical symbol for gold", [], { type: "open_ended" });
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(typed, "au"), answerFor(typed)), true);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(typed, "Ag"), answerFor(typed)), false);
  assert.equal(q.kabAnswerSummary(answerFor(typed)), "Au or AU");

  const slider = frame("How many legs does a spider have?", [], { type: "slider" });
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(slider, "8"), answerFor(slider)), true);
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(slider, "6"), answerFor(slider)), false);
  assert.equal(q.kabAnswerSummary(answerFor(slider)), "8");

  // Different kinds, or nothing to compare, can't be judged.
  assert.equal(q.kabAnswersAgree(q.kabParseAiReply(france, "D"), answerFor(typed)), null);
  assert.equal(q.kabAnswersAgree(null, answerFor(france)), null);
});
