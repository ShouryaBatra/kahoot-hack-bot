"use strict";
// The panel on kahoot.it. It only displays what main.js tells it and reports what
// you click; it holds no game logic. All text from Kahoot is set with textContent.

const KAB_SHAPES = [
  { name: "red triangle", color: "#e21b3c", path: "M12 3 22 20H2Z" },
  { name: "blue diamond", color: "#1368ce", path: "M12 2 22 12 12 22 2 12Z" },
  { name: "yellow circle", color: "#d89e00", circle: true },
  { name: "green square", color: "#26890c", path: "M4 4H20V20H4Z" },
];

// Static markup only: nothing from Kahoot or the network goes in here.
const KAB_PANEL_HTML = `
  <button type="button" class="kab-fab" title="Open Kahoot Bot">Kahoot Bot</button>
  <div class="kab-panel" role="complementary" aria-label="Kahoot Bot">
    <div class="kab-head">
      <span class="kab-name">Kahoot Bot</span>
      <button type="button" class="kab-hide" title="Hide the panel" aria-label="Hide the panel">&ndash;</button>
    </div>
    <div class="kab-answer">
      <div class="kab-heading"></div>
      <div class="kab-question"></div>
      <div class="kab-intro"></div>
      <ol class="kab-lines"></ol>
      <div class="kab-source"></div>
      <ul class="kab-notes"></ul>
      <div class="kab-timing"></div>
    </div>
    <div class="kab-score"></div>
    <section class="kab-section">
      <h2 class="kab-title">Quiz</h2>
      <div class="kab-current">
        <div class="kab-current-title"></div>
        <div class="kab-current-meta"></div>
        <button type="button" class="kab-link kab-change">Change</button>
      </div>
      <form class="kab-search">
        <input type="search" class="kab-query" placeholder="Search Kahoot for the quiz" aria-label="Search Kahoot for the quiz" autocomplete="off">
        <button type="submit" class="kab-button">Search</button>
      </form>
      <div class="kab-results"></div>
    </section>
    <section class="kab-section">
      <h2 class="kab-title">Settings</h2>
      <label class="kab-switch">
        <input type="checkbox" data-setting="autoClick"><span class="kab-track"></span>
        <span class="kab-label">Click answers automatically</span>
      </label>
      <div class="kab-delay">
        <span class="kab-label">Click delay</span>
        <span class="kab-nowrap">
          <input type="number" min="0" max="20000" step="100" data-setting="delayMin" aria-label="Shortest click delay in milliseconds">
          to
          <input type="number" min="0" max="20000" step="100" data-setting="delayMax" aria-label="Longest click delay in milliseconds">
          ms
        </span>
      </div>
      <label class="kab-switch">
        <input type="checkbox" data-setting="useAI"><span class="kab-track"></span>
        <span class="kab-label">Ask the AI when no quiz is found</span>
      </label>
      <label class="kab-switch kab-ai-first">
        <input type="checkbox" data-setting="aiFirst"><span class="kab-track"></span>
        <span class="kab-label">Use the AI even with a quiz</span>
      </label>
      <label class="kab-switch kab-smarter">
        <input type="checkbox" data-setting="smarter"><span class="kab-track"></span>
        <span class="kab-label">Smarter AI (slower, costs more)</span>
      </label>
      <div class="kab-ai-row">
        <span class="kab-ai-status"></span>
        <button type="button" class="kab-link kab-options">Set up AI…</button>
      </div>
    </section>
  </div>
`;

function kabEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// The coloured shape Kahoot draws on each answer box.
function kabShapeBadge(pos) {
  const shape = KAB_SHAPES[pos];
  const badge = kabEl("span", "kab-badge");
  if (!shape) {
    badge.classList.add("kab-badge-plain");
    badge.textContent = String(pos + 1);
    return badge;
  }
  badge.style.background = shape.color;
  badge.title = shape.name;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const mark = document.createElementNS(ns, shape.circle ? "circle" : "path");
  if (shape.circle) {
    mark.setAttribute("cx", "12");
    mark.setAttribute("cy", "12");
    mark.setAttribute("r", "9");
  } else {
    mark.setAttribute("d", shape.path);
  }
  mark.setAttribute("fill", "#fff");
  svg.appendChild(mark);
  badge.appendChild(svg);
  return badge;
}

function kabCount(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function kabCoverUrl(cover) {
  try {
    const u = new URL(cover);
    if (u.protocol !== "https:" || u.hostname !== "images-cdn.kahoot.it") return "";
    u.searchParams.set("width", "120");
    return u.href;
  } catch {
    return "";
  }
}

function kabCreatePanel(handlers) {
  const root = kabEl("div");
  root.id = "kab-root";
  root.innerHTML = KAB_PANEL_HTML;
  (document.body || document.documentElement).appendChild(root);

  const $ = (selector) => root.querySelector(selector);
  const ui = {
    heading: $(".kab-heading"),
    question: $(".kab-question"),
    intro: $(".kab-intro"),
    lines: $(".kab-lines"),
    source: $(".kab-source"),
    notes: $(".kab-notes"),
    timing: $(".kab-timing"),
    answer: $(".kab-answer"),
    score: $(".kab-score"),
    current: $(".kab-current"),
    currentTitle: $(".kab-current-title"),
    currentMeta: $(".kab-current-meta"),
    search: $(".kab-search"),
    query: $(".kab-query"),
    results: $(".kab-results"),
    aiStatus: $(".kab-ai-status"),
    options: $(".kab-options"),
    smarter: $(".kab-smarter"),
    aiFirst: $(".kab-ai-first"),
  };

  // Keys typed into the panel must not reach Kahoot's own shortcuts.
  for (const type of ["keydown", "keyup", "keypress"]) root.addEventListener(type, (e) => e.stopPropagation());

  $(".kab-hide").addEventListener("click", () => handlers.onSettings({ panelHidden: true }));
  $(".kab-fab").addEventListener("click", () => handlers.onSettings({ panelHidden: false }));
  $(".kab-change").addEventListener("click", () => {
    handlers.onClearQuiz();
    ui.query.focus();
  });
  ui.options.addEventListener("click", () => handlers.onOpenOptions());

  for (const input of root.querySelectorAll("input[type=checkbox][data-setting]")) {
    input.addEventListener("change", () => handlers.onSettings({ [input.dataset.setting]: input.checked }));
  }
  const delayInputs = root.querySelectorAll("input[type=number][data-setting]");
  for (const input of delayInputs) {
    input.addEventListener("change", () => {
      let [min, max] = [...delayInputs].map((el) => Math.min(Math.max(Math.round(Number(el.value) || 0), 0), 20000));
      if (min > max) [min, max] = [max, min];
      handlers.onSettings({ delayMin: min, delayMax: max });
    });
  }

  // ---- Search ----
  let searchRun = 0;
  ui.search.addEventListener("submit", async (event) => {
    event.preventDefault();
    const query = ui.query.value.trim();
    if (!query) return;
    const run = ++searchRun;
    ui.results.replaceChildren(kabEl("div", "kab-muted", "Searching…"));
    try {
      const results = await handlers.onSearch(query);
      if (run !== searchRun) return;
      showResults(results);
    } catch (err) {
      if (run !== searchRun) return;
      ui.results.replaceChildren(kabEl("div", "kab-error", err.message));
    }
  });

  function showResults(results) {
    if (!results.length) {
      ui.results.replaceChildren(kabEl("div", "kab-muted", "No quizzes found. Try other words from the title."));
      return;
    }
    const list = kabEl("ul", "kab-result-list");
    for (const result of results) {
      const item = kabEl("li");
      const button = kabEl("button", "kab-result");
      button.type = "button";
      const cover = kabCoverUrl(result.cover);
      if (cover) {
        const img = kabEl("img", "kab-cover");
        img.alt = "";
        img.loading = "lazy";
        img.src = cover;
        button.appendChild(img);
      }
      const words = kabEl("span", "kab-result-words");
      words.append(
        kabEl("span", "kab-result-title", result.title || "Untitled quiz"),
        kabEl("span", "kab-result-meta", [kabCount(result.questionCount, "question"), result.creator && `by ${result.creator}`].filter(Boolean).join(" · ")),
      );
      button.appendChild(words);
      button.addEventListener("click", () => {
        searchRun++;
        ui.results.replaceChildren();
        handlers.onPick(result);
      });
      item.appendChild(button);
      list.appendChild(item);
    }
    ui.results.replaceChildren(list);
  }

  // ---- What main.js calls ----

  // info: { status: "none" | "loading" | "ready" | "error", title, creator, questionCount, source, error }
  function setQuiz(info) {
    const has = info.status !== "none";
    ui.current.hidden = !has;
    ui.search.hidden = has && info.status !== "error";
    if (!has) return;
    if (info.status === "loading") {
      ui.currentTitle.textContent = info.title || "Loading the quiz…";
      ui.currentMeta.textContent = "Loading…";
    } else if (info.status === "error") {
      ui.currentTitle.textContent = info.title || "The quiz didn't load";
      ui.currentMeta.textContent = info.error || "";
    } else {
      ui.currentTitle.textContent = info.title || "Untitled quiz";
      ui.currentMeta.textContent = [
        info.source === "found" ? "Found automatically" : "Picked by you",
        kabCount(info.questionCount || 0, "question"),
        info.creator && `by ${info.creator}`,
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }

  function setSettings(settings, aiKeySet) {
    root.classList.toggle("kab-closed", Boolean(settings.panelHidden));
    root.classList.toggle("kab-manual", !settings.autoClick);
    for (const input of root.querySelectorAll("input[data-setting]")) {
      if (document.activeElement === input) continue;
      if (input.type === "checkbox") input.checked = Boolean(settings[input.dataset.setting]);
      else input.value = String(settings[input.dataset.setting]);
    }
    ui.smarter.classList.toggle("kab-dim", !settings.useAI);
    ui.aiFirst.classList.toggle("kab-dim", !settings.useAI);
    if (!aiKeySet) ui.aiStatus.textContent = "No API key yet.";
    else if (!settings.useAI) ui.aiStatus.textContent = "AI is off.";
    else ui.aiStatus.textContent = `AI ready: ${settings.smarter ? "Sonnet 5.5" : "Haiku 5.5"}.`;
    ui.options.textContent = aiKeySet ? "AI options…" : "Set up AI…";
  }

  let shown = "";
  // view: { heading, question, intro, lines: [{ pos, text }], texts, source, tone, notes, timing, score }
  function showRound(view) {
    const signature = JSON.stringify(view);
    if (signature === shown) return;
    shown = signature;
    ui.heading.textContent = view.heading || "";
    ui.question.textContent = view.question || "";
    ui.question.hidden = !view.question;
    ui.intro.textContent = view.intro || "";
    ui.intro.hidden = !view.intro;
    ui.answer.dataset.tone = view.tone || "info";
    ui.lines.replaceChildren(
      ...(view.lines || []).map((line) => {
        const li = kabEl("li", "kab-line");
        if (line.pos >= 0) {
          li.append(kabShapeBadge(line.pos), kabEl("span", "kab-num", `${line.pos + 1}.`));
        }
        li.appendChild(kabEl("span", "kab-text", line.text || "(picture)"));
        return li;
      }),
    );
    ui.lines.hidden = !(view.lines && view.lines.length);
    ui.source.textContent = view.source || "";
    ui.source.hidden = !view.source;
    ui.notes.replaceChildren(...(view.notes || []).map((note) => kabEl("li", "", note)));
    ui.notes.hidden = !(view.notes && view.notes.length);
    ui.timing.textContent = view.timing || "";
    ui.timing.hidden = !view.timing;
    ui.score.textContent = view.score || "";
    ui.score.hidden = !view.score;
  }

  return { root, setQuiz, setSettings, showRound };
}
