"use strict";
// Runs in kahoot.it's own page context, before Kahoot's code, so it can see the
// game's WebSocket messages. It only reads them: every message still reaches
// Kahoot unchanged. Question messages are passed to the extension's other scripts
// with window.postMessage.

(() => {
  const NativeWebSocket = window.WebSocket;
  if (typeof NativeWebSocket !== "function" || NativeWebSocket.kabWrapped) return;

  const CHANNELS = new Set(["/service/player", "/service/controller"]);

  function relay(event) {
    if (typeof event.data !== "string") return;
    let messages;
    try {
      messages = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!Array.isArray(messages)) messages = [messages];
    for (const message of messages) {
      try {
        if (!message || !CHANNELS.has(message.channel)) continue;
        const data = message.data;
        if (!data || data.type !== "message" || typeof data.content !== "string") continue;
        const content = JSON.parse(data.content);
        if (!content || typeof content !== "object") continue;
        window.postMessage({ source: "kab-socket", at: Date.now(), id: data.id ?? null, content }, location.origin);
      } catch {
        // A message the bot can't read is skipped; the game never notices.
      }
    }
  }

  class KabWebSocket extends NativeWebSocket {
    constructor(...args) {
      super(...args);
      try {
        this.addEventListener("message", relay);
      } catch {
        // Never stop the game from connecting.
      }
    }
  }
  Object.defineProperty(KabWebSocket, "kabWrapped", { value: true });
  Object.defineProperty(KabWebSocket, "name", { value: "WebSocket" });
  window.WebSocket = KabWebSocket;
})();
