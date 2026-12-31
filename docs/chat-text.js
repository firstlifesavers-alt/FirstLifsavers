/* Chat message text rendering: escape HTML first, then color links and
   @mentions. Shared by the portal (window.renderChatBody) and unit tests
   (module.exports). Only http/https URLs become links. */
(function (global) {
  "use strict";

  function escHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /**
   * Render a chat message body to safe HTML.
   * mentions: [{handle, name, user_id}] known mentions from the API.
   * meHandle: my own handle (rendered highlighted), or null.
   */
  function renderChatBody(text, mentions, meHandle) {
    const known = {};
    (mentions || []).forEach(function (m) {
      if (m && m.handle) known[String(m.handle).toLowerCase()] = m;
    });
    const me = meHandle ? String(meHandle).toLowerCase() : null;
    const src = String(text == null ? "" : text);
    // Tokenize on the RAW text: URLs and @mentions; escape everything else.
    const tokenRe =
      /(https?:\/\/[^\s<>"']+)|(^|[^\w@])(@[a-zA-Z0-9][a-zA-Z0-9_-]*)/g;
    let html = "";
    let last = 0;
    let match;
    while ((match = tokenRe.exec(src)) !== null) {
      const tokenStart = match.index + (match[2] ? match[2].length : 0);
      html += escHtml(src.slice(last, tokenStart));
      if (match[1]) {
        // URL: trim trailing punctuation that is not part of the link.
        let url = match[1];
        let trail = "";
        while (/[.,;:!?]$/.test(url)) {
          trail = url.slice(-1) + trail;
          url = url.slice(0, -1);
        }
        while (url.endsWith(")") && !url.includes("(")) {
          trail = ")" + trail;
          url = url.slice(0, -1);
        }
        html += '<a class="chat-link" href="' + escHtml(url) +
          '" target="_blank" rel="noopener noreferrer">' + escHtml(url) + "</a>" +
          escHtml(trail);
        last = match.index + match[1].length;
      } else {
        const raw = match[3];
        const handle = raw.slice(1).toLowerCase();
        if (handle === "all") {
          html += '<span class="mention mention-all">@all</span>';
        } else if (known[handle]) {
          const cls = me && handle === me ? "mention mention-me" : "mention";
          html += '<span class="' + cls + '" title="' +
            escHtml(known[handle].name || raw) + '">' + escHtml(raw) + "</span>";
        } else {
          html += escHtml(raw);
        }
        last = tokenStart + raw.length;
      }
    }
    html += escHtml(src.slice(last));
    return html.replace(/\n/g, "<br>");
  }

  /**
   * True when the text contains a real @all mention token: at the start
   * or after a non-word, non-@ character, and not glued to more handle
   * characters. So "@all", "hi @all!" match; "a@all" (email-like),
   * "@allison" and "@all-hands" do not.
   */
  function containsAllMention(text) {
    return /(^|[^\w@])@all(?![a-zA-Z0-9_-])/i.test(String(text == null ? "" : text));
  }

  /**
   * Highlight valid @mentions for the composer backdrop overlay. The
   * visible text is character-for-character the input text (newlines
   * kept, everything escaped) so the overlay lines up exactly with the
   * transparent textarea on top of it. members: [{handle}] or [handle].
   * @all gets its own amber class; unknown handles stay plain, so
   * deleting part of a mention un-highlights it automatically.
   */
  function renderComposerHighlights(text, members) {
    const known = {};
    (members || []).forEach(function (m) {
      const handle = typeof m === "string" ? m : m && m.handle;
      if (handle) known[String(handle).toLowerCase()] = true;
    });
    const src = String(text == null ? "" : text);
    const tokenRe = /(^|[^\w@])(@[a-zA-Z0-9][a-zA-Z0-9_-]*)/g;
    let html = "";
    let last = 0;
    let match;
    while ((match = tokenRe.exec(src)) !== null) {
      const tokenStart = match.index + (match[1] ? match[1].length : 0);
      html += escHtml(src.slice(last, tokenStart));
      const raw = match[2];
      const handle = raw.slice(1).toLowerCase();
      if (handle === "all") {
        html += '<span class="composer-mention composer-mention-all">' +
          escHtml(raw) + "</span>";
      } else if (known[handle]) {
        html += '<span class="composer-mention">' + escHtml(raw) + "</span>";
      } else {
        html += escHtml(raw);
      }
      last = tokenStart + raw.length;
    }
    html += escHtml(src.slice(last));
    // A trailing newline needs a following character or the backdrop
    // would be one line shorter than the textarea.
    if (src.endsWith("\n")) html += " ";
    return html;
  }

  global.renderChatBody = renderChatBody;
  global.containsAllMention = containsAllMention;
  global.renderComposerHighlights = renderComposerHighlights;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      renderChatBody: renderChatBody,
      escHtml: escHtml,
      containsAllMention: containsAllMention,
      renderComposerHighlights: renderComposerHighlights,
    };
  }
})(typeof window !== "undefined" ? window : globalThis);
