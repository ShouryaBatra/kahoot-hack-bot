"use strict";
// The options page: the API key and the AI settings. Settings live in
// chrome.storage.local under "settings", shared with the panel on kahoot.it.

const DEFAULTS = { autoClick: true, delayMin: 600, delayMax: 1000, useAI: true, aiFirst: false, smarter: false, debug: false, panelHidden: false };

const keyInput = document.getElementById("api-key");
const keyStatus = document.getElementById("key-status");

function say(el, text, kind) {
  el.textContent = text;
  el.dataset.kind = kind || "";
}

function masked(key) {
  return key.length > 12 ? `${key.slice(0, 7)}…${key.slice(-4)}` : "saved";
}

async function load() {
  const { apiKey, settings } = await chrome.storage.local.get(["apiKey", "settings"]);
  keyInput.value = "";
  keyInput.placeholder = apiKey ? `Saved key: ${masked(apiKey)}` : "sk-ant-…";
  if (!keyStatus.textContent) say(keyStatus, apiKey ? "A key is saved." : "No key saved yet.");
  const current = { ...DEFAULTS, ...(settings || {}) };
  for (const input of document.querySelectorAll("input[data-setting]")) input.checked = Boolean(current[input.dataset.setting]);
}

async function send(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res || !res.ok) throw new Error((res && res.error) || "No answer from the extension.");
  return res.data;
}

document.getElementById("key-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const key = keyInput.value.trim();
  if (!key) {
    say(keyStatus, "Paste a key first.", "error");
    return;
  }
  await chrome.storage.local.set({ apiKey: key, aiKeySet: true });
  say(keyStatus, "Saved. Testing it…");
  await load();
  try {
    say(keyStatus, `Saved. ${await send({ type: "testKey" })}`, "good");
  } catch (err) {
    say(keyStatus, `Saved, but the test failed: ${err.message}`, "error");
  }
});

document.getElementById("test-key").addEventListener("click", async () => {
  say(keyStatus, "Testing…");
  try {
    say(keyStatus, await send({ type: "testKey", key: keyInput.value.trim() }), "good");
  } catch (err) {
    say(keyStatus, err.message, "error");
  }
});

document.getElementById("remove-key").addEventListener("click", async () => {
  await chrome.storage.local.remove("apiKey");
  await chrome.storage.local.set({ aiKeySet: false });
  say(keyStatus, "The key was removed.");
  await load();
});

for (const input of document.querySelectorAll("input[data-setting]")) {
  input.addEventListener("change", async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...DEFAULTS, ...(settings || {}), [input.dataset.setting]: input.checked } });
  });
}

document.getElementById("forget").addEventListener("click", async () => {
  await chrome.storage.local.remove("aiCache");
  say(document.getElementById("forget-status"), "Forgotten. Kahoot tabs that are open keep theirs until you refresh them.");
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) load();
});

load();
