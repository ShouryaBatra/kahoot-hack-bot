"use strict";
// Plays a fake game against the real content scripts and checks what they do.
// Each question: intro (text, no choices) at 0 s, choices at 2 s, answer boxes at
// 3 s, reveal at 5.5 s. Results go into #results as PASS / FAIL lines.

(async () => {
  const { mode, serverSends, log, fixtures } = window.TEST;
  const results = [];
  const check = (name, ok, detail) => results.push(`${ok ? "PASS" : "FAIL"} [${mode}] ${name}${ok || detail === undefined ? "" : ` (got ${JSON.stringify(detail)})`}`);
  const started = performance.now();
  const at = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, started + ms - performance.now())));
  const panel = () => document.getElementById("kab-root");
  const text = (selector) => (panel() && panel().querySelector(selector) ? panel().querySelector(selector).textContent.trim() : "");
  const game = document.getElementById("game");

  const quiz = (await fixtures).mixed;
  const plainText = (html) => html.replace(/<[^>]+>/g, "");
  // The host's shuffle: each list moves one step to the right.
  const shuffle = (list) => (list.length > 1 ? [list[list.length - 1], ...list.slice(0, -1)] : list.slice());

  // The game opens its connection, as Kahoot's code would.
  new WebSocket("wss://fake.kahoot.it/cometd/123456");

  const clicks = [];
  let submitted = 0;

  function boxes(choices, multi) {
    game.replaceChildren(
      ...choices.map((choice, pos) => {
        const button = document.createElement("button");
        button.dataset.functionalSelector = `answer-${pos}`;
        button.textContent = choice;
        button.addEventListener("click", () => clicks.push({ pos, at: performance.now() - started }));
        return button;
      }),
    );
    if (multi) {
      const submit = document.createElement("button");
      submit.dataset.functionalSelector = "multi-select-submit-button";
      submit.textContent = "Submit";
      submit.addEventListener("click", () => submitted++);
      game.appendChild(submit);
    }
  }

  // Plays block `index` of the fixture quiz from time t0, and returns what happened.
  async function play(index, t0, options = {}) {
    const block = quiz.questions[index];
    // Type-answer and slider questions send no choices: that would give the answer away.
    const typedIn = block.type === "open_ended" || block.type === "slider";
    const shown = options.order || (typedIn ? [] : shuffle(block.choices.map((c) => c.answer)));
    const withText = !options.noText;
    const base = { gameBlockType: block.type, gameBlockIndex: index, totalGameBlockCount: quiz.questions.length };
    if (block.type === "multiple_select_quiz") base.numberOfAnswersAllowed = block.choices.length;
    const correctPositions = block.choices.filter((c) => c.correct).map((c) => shown.indexOf(c.answer));
    const before = clicks.length;
    const round = { index, shown, correctPositions };

    await at(t0);
    serverSends(withText ? { ...base, title: block.question } : base, 1);
    await at(t0 + 2000);
    if (withText && shown.length) serverSends({ ...base, title: block.question, choices: shown.map((answer) => ({ answer })) }, 2);
    else if (!withText) serverSends(base, 2);
    await at(t0 + 2950);
    round.beforeBoxes = { intro: text(".kab-intro"), lines: text(".kab-lines"), source: text(".kab-source"), notes: text(".kab-notes"), tone: panel().querySelector(".kab-answer").dataset.tone };
    await at(t0 + 3000);
    if (shown.length && block.type !== "jumble") boxes(withText ? shown : shown.map(() => ""), block.type === "multiple_select_quiz");
    if (options.during) await options.during(t0);
    await at(t0 + 5400);
    round.afterClick = { lines: text(".kab-lines"), source: text(".kab-source"), notes: text(".kab-notes"), timing: text(".kab-timing") };
    round.clicks = clicks.slice(before).map((c) => c.pos);
    await at(t0 + 5500);
    const reveal = block.type === "open_ended" ? { correctAnswers: block.choices.map((c) => c.answer) } : { correctChoices: correctPositions };
    serverSends(reveal, 8);
    game.replaceChildren();
    if (withText) serverSends(base, 10); // a later message about the same question, with no text
    await at(t0 + 6000);
    round.afterReveal = { notes: text(".kab-notes"), score: text(".kab-score"), question: text(".kab-question") };
    return round;
  }

  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  const line = (pos, answer) => `${pos + 1}.${answer}`;

  if (mode === "found") {
    const r = [];
    for (let i = 0; i < quiz.questions.length; i++) r.push(await play(i, 1000 + i * 7000));
    const [slide, france, sun, colours, jumble, typed, slider, survey, nike, heinz, prime] = r;

    check("searched once, with the first question's text", log.searches.length === 1 && log.searches[0] === "What is the capital of France?", log.searches);
    check("picked the quiz whose total matches, not the decoy listed first", log.quizLoads.includes(quiz.uuid) && text(".kab-current-title") === quiz.title, text(".kab-current-title"));
    check("the AI was never needed", log.ai.length === 0, log.ai.length);
    check("slide: nothing to answer, not clicked", slide.beforeBoxes.intro.includes("Info slide") && slide.clicks.length === 0, slide.beforeBoxes);
    check("France: '3. Paris' shown before the boxes", france.beforeBoxes.lines === line(france.correctPositions[0], "Paris"), france.beforeBoxes.lines);
    check("France: labelled as found automatically", france.beforeBoxes.source === `Found automatically: ${quiz.title}`, france.beforeBoxes.source);
    check("France: clicked the shuffled box once", sameSet(france.clicks, france.correctPositions), france.clicks);
    check("France: a textless message after the reveal isn't a new question", france.afterReveal.question === "What is the capital of France?", france.afterReveal.question);
    check("France: timing shows the head start", /Answer ready \d+\.\d s before the boxes/.test(france.afterClick.timing), france.afterClick.timing);
    check("true/false: clicked the right box", sameSet(sun.clicks, sun.correctPositions), sun.clicks);
    check("multi-select: clicked every right box, then Submit", sameSet(colours.clicks, colours.correctPositions) && submitted === 1, { clicks: colours.clicks, submitted });
    check("puzzle: shows the order, clicks nothing", jumble.beforeBoxes.intro.startsWith("Correct order") && jumble.clicks.length === 0, jumble.beforeBoxes);
    check("type answer: shows the text, clicks nothing", typed.beforeBoxes.lines.includes("Au") && typed.clicks.length === 0, typed.beforeBoxes);
    check("slider: shows the value", slider.beforeBoxes.lines === "8", slider.beforeBoxes.lines);
    check("poll: no right answer, not clicked", survey.beforeBoxes.intro.includes("poll") && survey.clicks.length === 0, survey.beforeBoxes);
    check("same question text twice: told apart by the choices", nike.beforeBoxes.lines === line(nike.correctPositions[0], "Nike") && heinz.beforeBoxes.lines === line(heinz.correctPositions[0], "Heinz"), [nike.beforeBoxes.lines, heinz.beforeBoxes.lines]);
    check("two right answers: says any is right, clicks one", prime.beforeBoxes.intro === "Any of these is right:" && prime.clicks.length === 1 && prime.correctPositions.includes(prime.clicks[0]), prime);
  }

  if (mode === "ai") {
    const france = await play(1, 1000);
    const sun = await play(2, 8000);
    const survey = await play(7, 15000);
    const typed = await play(5, 22000);
    const sunAgain = await play(2, 29000, { order: ["True", "False"] });

    check("France: the AI's answer shown before the boxes", france.beforeBoxes.lines === line(france.correctPositions[0], "Paris") && france.beforeBoxes.source.startsWith("AI guess (Haiku 5.5"), france.beforeBoxes);
    check("France: clicked, because auto-click is on", sameSet(france.clicks, france.correctPositions), france.clicks);
    check("the AI's message lists the choices by letter", /Choices:\nA\. Madrid\nB\. Berlin\nC\. Paris\nD\. Rome\nReply with only the letter/.test(log.ai[0] || ""), log.ai[0]);
    check("a wrong AI answer is still clicked, then marked wrong", sun.clicks.length === 1 && !sun.correctPositions.includes(sun.clicks[0]) && sun.afterReveal.notes.includes("The AI was wrong"), sun);
    check("the poll isn't sent to the AI", !log.ai.some((p) => p.includes("enjoy")), log.ai);
    check("type answer: the AI's text is shown", typed.beforeBoxes.lines === "Au", typed.beforeBoxes.lines);
    check("the score counts right and wrong", typed.afterReveal.score === "AI right 2 of 3 this game", typed.afterReveal.score);
    check("a question seen before uses the revealed answer, without the AI", log.ai.length === 3 && sameSet(sunAgain.clicks, sunAgain.correctPositions) && sunAgain.beforeBoxes.source === "Remembered from an earlier game", { ai: log.ai.length, sunAgain });
    check("the connection is warmed when a question starts", log.warm > 0, log.warm);
  }

  if (mode === "late") {
    // The AI answers at 2.3 s (wrongly), the slow search finds the quiz at 2.9 s, the click is at 3.3 s.
    const france = await play(1, 1000);
    check("the AI answered first", log.ai.length === 1, log.ai.length);
    check("the found quiz replaced the AI's wrong answer before the click", sameSet(france.clicks, france.correctPositions) && france.afterClick.source.startsWith("Found automatically"), france);
  }

  if (mode === "aifirst") {
    const france = await play(1, 1000);
    const sun = await play(2, 8000);
    const colours = await play(3, 15000);

    check("the switch is on in the panel", panel().querySelector('input[data-setting="aiFirst"]').checked);
    check("the quiz is still found", text(".kab-current-title") === quiz.title, text(".kab-current-title"));
    check("the AI is asked even though the quiz was found", log.ai.length === 3, log.ai.length);
    check("France: the AI's answer is shown, not the quiz's", france.beforeBoxes.source.startsWith("AI guess (Haiku 5.5") && !france.beforeBoxes.lines.includes("Paris"), france.beforeBoxes);
    check("France: the quiz's answer is shown as a check", france.beforeBoxes.notes.includes(`The found quiz says: ${france.correctPositions[0] + 1}. Paris`), france.beforeBoxes.notes);
    check("France: the box turns yellow when they disagree", france.beforeBoxes.tone === "warn", france.beforeBoxes.tone);
    check("France: the AI's answer is clicked, even though it's wrong", france.clicks.length === 1 && !france.correctPositions.includes(france.clicks[0]), france.clicks);
    check("true/false: says the quiz agrees, and clicks the right box", sun.beforeBoxes.notes.includes("The found quiz agrees.") && sun.beforeBoxes.tone === "ai" && sameSet(sun.clicks, sun.correctPositions), sun);
    check("multi-select: the AI failed, so the quiz's answer is clicked", colours.beforeBoxes.notes.includes("Showing the quiz's answer instead") && colours.beforeBoxes.source.startsWith("Found automatically") && sameSet(colours.clicks, colours.correctPositions) && submitted === 1, colours);
    check("the score counts the AI's answers", colours.afterReveal.score === "AI right 1 of 2 this game", colours.afterReveal.score);
  }

  if (mode === "manual") {
    const france = await play(1, 1000, {
      during: async (t0) => {
        await at(t0 + 3500);
        check("with auto-click off, nothing was clicked", clicks.length === 0, clicks);
        check("with auto-click off, it says to click yourself", text(".kab-notes").includes("Click it yourself."), text(".kab-notes"));
        panel().querySelector('input[data-setting="autoClick"]').click(); // turn it on mid-question
      },
    });
    check("turning auto-click on mid-question clicks the answer", sameSet(france.clicks, france.correctPositions), france.clicks);
    check("the setting is saved", window.TEST.store.settings.autoClick === true, window.TEST.store.settings);
  }

  if (mode === "shapes") {
    await at(500);
    const query = panel().querySelector(".kab-query");
    query.value = "everything mixed";
    panel().querySelector(".kab-search button").click();
    await at(1500);
    const titles = [...panel().querySelectorAll(".kab-result-title")].map((el) => el.textContent);
    check("search results show titles as text, never as HTML", titles[0] === '<img src=x onerror="window.__xss=1">Evil title' && !panel().querySelector(".kab-results img:not(.kab-cover)") && !window.__xss, titles);
    panel().querySelectorAll(".kab-result")[1].click();
    await at(2500);
    check("the picked quiz is shown", text(".kab-current-title") === quiz.title && text(".kab-current-meta").startsWith("Picked by you"), text(".kab-current-meta"));

    const france = await play(1, 3000, { noText: true, order: ["Berlin", "Paris", "Rome", "Madrid"] });
    const nike = await play(8, 10000, { noText: true, order: ["Apple", "Nike", "Adidas", "Puma"] });
    check("no text: the answer comes from the question number", france.beforeBoxes.lines === line(1, "Paris") && france.beforeBoxes.notes.includes("Matched by question number"), france.beforeBoxes);
    check("no text: the right box is clicked", sameSet(france.clicks, [1]) && sameSet(nike.clicks, [1]), [france.clicks, nike.clicks]);
    check("no AI key and no text: the AI isn't asked", log.ai.length === 0, log.ai.length);
  }

  if (mode === "noframes") {
    await at(1000);
    boxes(["", "", "", ""], false);
    await at(1500);
    check("answer boxes but no game messages: says to refresh", text(".kab-notes").includes("Refresh the Kahoot page"), text(".kab-notes"));
    game.replaceChildren();
  }

  if (mode === "layout") {
    await at(500);
    const root = panel().getBoundingClientRect();
    const input = panel().querySelector(".kab-query").getBoundingClientRect();
    const button = panel().querySelector(".kab-search .kab-button").getBoundingClientRect();
    check("the panel is 320 px wide despite the page's CSS", Math.round(root.width) === 320, root.width);
    check("the search box fills its row", input.width > 180, input.width);
    check("the Search button stays small", button.width < 110 && button.width > 40, button.width);
    check("the search box and button sit side by side", Math.abs(input.top - button.top) < 8, [input.top, button.top]);
    panel().querySelector(".kab-hide").click();
    await at(800);
    check("hiding leaves only the small button", getComputedStyle(panel().querySelector(".kab-panel")).display === "none" && getComputedStyle(panel().querySelector(".kab-fab")).display === "block");
    panel().querySelector(".kab-fab").click();
    await at(1100);
    check("the small button opens it again", getComputedStyle(panel().querySelector(".kab-panel")).display === "block");
  }

  check("the API key never appears in the page", !document.documentElement.outerHTML.includes("SECRET"));

  const out = document.getElementById("results");
  out.textContent = results.join("\n");
  document.title = "done";
})().catch((err) => {
  document.getElementById("results").textContent = `FAIL [crash] ${err && err.stack ? err.stack : err}`;
});
