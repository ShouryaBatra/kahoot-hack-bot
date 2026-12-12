# Kahoot Bot

A Chrome extension that shows the right answer in a Kahoot game, with its box number and shape, before the answer boxes appear. It can also click the answer for you.

## How it finds the answer

The extension reads the game's own messages. When the host shows questions on players' devices, Kahoot sends each question's text and choices a moment before it draws the answer boxes. Using those, the bot tries, in this order:

1. **The quiz itself.** It searches Kahoot's public quizzes for the question's text, checks the quiz it finds has this exact question and choices, and uses that quiz's real answers. They're free, instant and always right, even when the host shuffles the answers. You can also search for the quiz and pick it yourself in the panel.
2. **An answer it remembers.** After every question Kahoot reveals the right answer. The bot saves it, so the same question is right next time.
3. **Claude.** If there's no quiz and no saved answer, it asks Claude Haiku 5.5, which is fast and cheap, or Claude Sonnet 5.5 with "Smarter AI" turned on. This needs your own Anthropic API key. AI answers are marked "AI guess", and the panel keeps a score of how often the AI was right.

With **Use the AI even with a quiz** turned on, step 3 comes first: the AI's answer is shown and clicked even when the bot has the quiz, and the quiz's answer appears under it as a check ("The found quiz agrees." or "The found quiz says: 3. Paris", with the box turning yellow). If the AI can't answer, the quiz's answer is used.

If the host keeps the questions on the shared screen only, the messages carry no text. Then you search for the quiz yourself and pick it, and the bot answers by question number. That goes wrong if the host shuffled the questions or the answers.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose this `kahoot-bot` folder. It needs no install or build step.
3. Open or refresh [kahoot.it](https://kahoot.it). The panel appears at the top right.

After you change any file, click the reload icon on the extension's card and refresh the Kahoot tab.

## Set up the AI (optional)

1. Create an API key under API keys in the Claude Console at [platform.claude.com](https://platform.claude.com/).
2. On the extension's card, open **Details → Extension options**, or click **Set up AI…** in the panel. Paste the key and click **Save**. It's tested straight away.

Rough cost, billed to your Anthropic account, from Anthropic's published prices:

| | Model | Per question | Per 15-question game |
|---|---|---|---|
| Normal | Claude Haiku 5.5 | about $0.00003 | about $0.0004 |
| Smarter AI | Claude Sonnet 5.5 | about $0.0005 | about $0.008 |

The AI is only asked when no quiz is found, and never about polls, slides or pin questions. To keep it fast, the request is set up for one short reply: thinking off, low effort, a reply of a letter or a few words, and the connection opened while the question is still being read. It also stops after 40 questions in 10 minutes, as a safety net.

## The panel

- **Answer box.** The question number and text, then the answer, for example "3. Paris" with Kahoot's shape for that box. Under it: where the answer came from, what the bot is doing, and a timing line showing how long before the boxes the answer was ready.
- **Quiz.** The quiz in use, whether found automatically or picked by you. **Change** lets you search and pick another.
- **Settings:**
  - **Click answers automatically.** The bot clicks the answer after a random delay between the two numbers you set. It clicks AI answers too when this is on. For multi-select questions it clicks every right box, then Submit. Puzzles, type-answer and slider questions are shown but not clicked.
  - **Ask the AI when no quiz is found** and **Smarter AI.**
  - **Use the AI even with a quiz.** Off by default. The AI's answer is shown and clicked instead of the quiz's, which then serves as a check. This applies to a quiz you picked too. The AI can be wrong, so expect more wrong answers than with the quiz.
- **–** hides the panel to a small button.

## What's sent where

- **Kahoot:** the question's text, to Kahoot's public quiz search, to find the quiz.
- **Anthropic:** the question, its choices and its picture, only when the AI is asked.
- **Your API key:** stays in this browser's extension storage. Only the background worker and the options page read it, and it's never put into the Kahoot page.

## Files

| Path | What it does |
|---|---|
| `manifest.json` | The extension's settings |
| `background.js` | Service worker: Kahoot search and quiz fetch, Claude calls |
| `content/socket.js` | Runs in Kahoot's page and passes on the game's messages |
| `content/quiz.js` | Pure logic: reading messages and quizzes, matching, answers, AI prompts and replies |
| `content/panel.js`, `content/panel.css` | The panel |
| `content/main.js` | Ties it together: game state, auto-find, AI, clicking |
| `options/` | The options page (API key, AI settings) |
| `vendor/anthropic-sdk.js` | Anthropic's official JavaScript SDK, bundled into one file (Apache-2.0) |
| `tools/update-sdk.sh` | Rebuilds the SDK file: `sh tools/update-sdk.sh` (needs Node and npm) |
| `tests/` | Tests |

## Tests

From this folder:

```sh
node --test                       # logic and background tests (Node 22+, nothing to install)
python3 -I tests/browser/run.py   # fake games in headless Chrome
```

The browser tests play fake games against the real content scripts. They cover auto-find, AI answers, shuffled choices, every question type, clicking, the panel's layout against hostile page CSS, and keeping the API key out of the page. Set `CHROME` if Chrome isn't at the usual macOS path.

## Troubleshooting

- **"Refresh the Kahoot page so the bot can read the game."** The extension was loaded or reloaded after the game page opened. Refresh the page.
- **No answers in a game.** The host may be showing questions only on the shared screen. Search for the quiz in the panel and pick it.
- **To see what Kahoot sends**, turn on "Log game messages and timings to the console" in the options. Then open the Kahoot tab's developer tools.
