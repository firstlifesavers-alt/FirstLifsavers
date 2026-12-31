/* ==========================================================================
   First LifeSavers Portal — single-page app (vanilla JS, no dependencies)
   Served as static files (GitHub Pages), possibly from a subfolder such as
   /portal/, so every path here is relative and routing is hash-based.

   API: see API-CONTRACT.md. Base URL comes from config.js
   (window.PORTAL_CONFIG.API_BASE). Auth token lives in localStorage and is
   sent as "Authorization: Bearer <token>".

   SECURITY: every piece of user/API data rendered into HTML goes through
   esc(). Never interpolate raw data into innerHTML.
   ========================================================================== */
"use strict";

/* ------------------------------ Config/state ----------------------------- */

const API_BASE = ((window.PORTAL_CONFIG || {}).API_BASE || "").replace(/\/+$/, "");
const TOKEN_KEY = "fls_portal_token";
const USER_KEY = "fls_portal_user";

const state = {
  token: localStorage.getItem(TOKEN_KEY) || null,
  user: null,
  chatUnread: 0,
};
try {
  state.user = JSON.parse(localStorage.getItem(USER_KEY) || "null");
} catch (e) {
  state.user = null;
}
let flashMsg = null; // one-shot success/info message shown above next view

function saveSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}
function saveUser(user) {
  state.user = user;
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}
function clearSession() {
  state.token = null;
  state.user = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}
function flash(message) {
  flashMsg = message;
}

/* ------------------------------- Escaping -------------------------------- */

/** Escape any value for safe interpolation into HTML text/attributes. */
function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* ------------------------------- API client ------------------------------ */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * Call the portal API.
 * opts: { method, body (object -> JSON), formData (FormData, multipart),
 *         auth (default true) }
 * Throws ApiError with the API's {error} message. On 401 the session is
 * cleared and the user is sent back to the login view.
 */
async function api(path, opts) {
  opts = opts || {};
  const headers = {};
  let body;
  if (opts.formData) {
    body = opts.formData; // browser sets multipart boundary; don't set type
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  if (opts.auth !== false && state.token) {
    headers["Authorization"] = "Bearer " + state.token;
  }
  let res;
  try {
    res = await fetch(API_BASE + path, {
      method: opts.method || "GET",
      headers: headers,
      body: body,
    });
  } catch (e) {
    throw new ApiError(
      "Could not reach the portal server. Check your connection and try again.", 0);
  }
  const data = await res.json().catch(function () { return {}; });
  if (!res.ok) {
    if (res.status === 401 && opts.auth !== false) {
      clearSession();
      if (!location.hash.startsWith("#/instructor-login") &&
          !location.hash.startsWith("#/student-login")) {
        location.hash = state.user && state.user.role === "student"
          ? "#/student-login" : "#/instructor-login";
      }
    }
    throw new ApiError(data.error || ("Request failed (" + res.status + ")."), res.status);
  }
  return data;
}

/** Fetch a binary file (qualification proof) with auth and trigger download. */
async function downloadProof(qualificationId, filename) {
  const res = await fetch(
    API_BASE + "/api/admin/qualifications/" +
      encodeURIComponent(qualificationId) + "/proof",
    { headers: { Authorization: "Bearer " + state.token } });
  if (!res.ok) {
    const data = await res.json().catch(function () { return {}; });
    throw new ApiError(data.error || "Could not download proof file.", res.status);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "proof";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
}

/* ---------------------------- Date formatting ---------------------------- */

/** "2027-03-05" -> "Mar 5, 2027" (parsed as a local date, no TZ shift). */
function fmtDate(value) {
  if (!value) return "—";
  const m = String(value).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(value);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** ISO datetime -> "Sat, Mar 6, 2027, 9:00 AM". */
function fmtDateTime(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (isNaN(d)) return String(value);
  return d.toLocaleString(undefined, {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  });
}

/** Value for <input type="datetime-local"> from an ISO string. */
function toLocalInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const pad = function (n) { return String(n).padStart(2, "0"); };
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
    "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

function todayISO() {
  const d = new Date();
  const pad = function (n) { return String(n).padStart(2, "0"); };
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

function daysUntil(dateOnly) {
  if (!dateOnly) return null;
  const m = String(dateOnly).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target - today) / 86400000);
}

/* -------------------------------- Badges --------------------------------- */

/** Certificate expiry badge: Active green / Expiring soon amber /
    Expired red / Revoked gray. */
function certBadge(cert) {
  if (cert.status === "pending_approval") {
    return '<span class="badge amber">Pending approval</span>';
  }
  if (cert.status === "rejected") return '<span class="badge red">Rejected</span>';
  if (cert.status === "revoked") return '<span class="badge gray">Revoked</span>';
  const days = daysUntil(cert.expiry_date);
  if (cert.status === "expired" || (days !== null && days < 0)) {
    return '<span class="badge red">Expired</span>';
  }
  if (days !== null && days <= 90) {
    const label = days === 0 ? "Expires today" : "Expires in " + days + "d";
    return '<span class="badge amber">' + esc(label) + "</span>";
  }
  return '<span class="badge green">Active</span>';
}

const STATUS_BADGES = {
  active: "green", approved: "green", confirmed: "green", open: "green",
  scheduled: "green", sent: "green", valid: "green",
  pending: "amber", pending_approval: "amber",
  waitlisted: "amber", queued: "amber",
  suspended: "red", rejected: "red", expired: "red", cancelled: "red",
  failed: "red", revoked: "gray", completed: "gray", filled: "gray",
  closed: "gray",
};
function genderSelectHtml(name, selected) {
  return '<select name="' + esc(name) + '" required>' + optionsHtml([
    { value: "male", label: "Male" },
    { value: "female", label: "Female" },
  ], selected || "", "Select…") + "</select>";
}
function qualSummaryLabel(q) {
  return q.type_name + (q.organization ? " · " + q.organization : "") +
    (q.implied ? " (included with " + q.included_with + ")" : "");
}
function genderLabel(gender) {
  return gender === "male" ? "Male" : gender === "female" ? "Female" : "Not set";
}
const QUALIFICATIONS_HELP =
  "A qualification means: this instructor is approved to teach a certificate " +
  "under an organization — for example BLS under the AHA, or First Aid under " +
  "the Red Cross. It controls which certificates they can issue. Instructors " +
  "submit proof and an admin approves it, or an admin assigns it directly.";

function statusBadge(status) {
  if (!status) return "";
  const cls = STATUS_BADGES[status] || "gray";
  const raw = status.replace(/_/g, " ");
  const label = raw.charAt(0).toUpperCase() + raw.slice(1);
  return '<span class="badge ' + cls + '">' + esc(label) + "</span>";
}

/* --------------------------- Small HTML helpers -------------------------- */

const LOGO_SVG =
  '<img class="brand-mark" src="assets/favicon.svg" alt="" width="36" height="36">' +
  '<img class="brand-logo" src="assets/logo-horizontal-white.svg" ' +
  'alt="First LifeSavers">';

/* Small stroke icons (24x24) for nav, tabs and quick actions. */
const ICON_PATHS = {
  home: "M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z",
  award: "M12 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12Zm-3.5 1L7 21l5-2.5L17 21l-1.5-5",
  cert: "M5 3h14v18H5zM9 8h6M9 12h6M9 16h4",
  users: "M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm13 9v-1a4 4 0 0 0-3-3.9M15.5 2.2a4 4 0 0 1 0 7.6",
  calendar: "M5 5h14v16H5zM5 10h14M8 3v4M16 3v4",
  briefcase: "M3 8h18v12H3zM9 8V5h6v3M3 13h18",
  badge: "M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4",
  mail: "M3 6h18v12H3zM3 7l9 6 9-6",
  sliders: "M5 7h9M18 7h1M5 12h3M12 12h7M5 17h11M20 17h-1M16 5v4M10 10v4M18 15v4",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  user: "M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 10v-1a7 7 0 0 1 14 0v1",
  coin: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-14v10M15 9.5c-.6-1-1.7-1.5-3-1.5-1.7 0-3 .9-3 2.2 0 3 6 1.6 6 4.1 0 1.3-1.3 2.2-3 2.2-1.4 0-2.6-.6-3.2-1.7",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v5l3 2",
  plus: "M12 5v14M5 12h14",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  menu: "M4 7h16M4 12h16M4 17h16",
  x: "M6 6l12 12M18 6L6 18",
  chevron: "M9 6l6 6-6 6",
  book: "M5 3h14v18H5zM5 17h14",
  chat: "M21 12a8 8 0 0 1-8 8H4l-1 1V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8ZM8 11h8M8 14h5",
  bell: "M18 9a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7ZM10 20a2.2 2.2 0 0 0 4 0",
  reply: "M9 17l-5-5 5-5M4 12h9a7 7 0 0 1 7 7v1",
  smile: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8.5 14a4.5 4.5 0 0 0 7 0M9 9h.01M15 9h.01",
  megaphone: "M3 11v3l4 1 2 5h2l-1.8-5.2L21 18V5L7 10H3zM21 9a4 4 0 0 1 0 5",
  send: "M22 2 11 13M22 2l-7 20-4-9-9-4z",
  image: "M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2Zm0 16H5V5h14v14ZM8.5 11l2.5 3 3.5-4.5L19 15H5l3.5-4Z",
  edit: "M17 3a2.8 2.8 0 1 1 4 4L8 20l-5 1 1-5z",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6",
};
function icon(name, cls) {
  return '<svg class="icon ' + esc(cls || "") + '" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="1.9" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true"><path d="' +
    esc(ICON_PATHS[name] || ICON_PATHS.grid) + '"/></svg>';
}
function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  return ((parts[0] || "?")[0] + (parts.length > 1 ? parts[parts.length - 1][0] : ""))
    .toUpperCase();
}

/**
 * Profile picture with initials fallback. person: {id, name, has_avatar,
 * avatar_version} — has_avatar is only true when the API says this viewer
 * may see the picture, so private pictures simply render as initials.
 */
function avatarHtml(person, cls) {
  const attrs = person && person.has_avatar && person.id
    ? ' data-avatar-user="' + esc(person.id) + '"' +
      ' data-avatar-version="' + esc(person.avatar_version || "") + '"'
    : "";
  return '<span class="avatar ' + esc(cls || "") + '"' + attrs +
    ' aria-hidden="true">' + esc(initials(person && person.name)) + "</span>";
}

const avatarUrlCache = new Map(); // "userId@version" -> Promise<objectURL|null>
function clearAvatarCache(userId) {
  [...avatarUrlCache.keys()].forEach(function (key) {
    if (key.startsWith(userId + "@")) avatarUrlCache.delete(key);
  });
}
function fetchAvatarUrl(userId, version) {
  const key = userId + "@" + (version || "");
  if (!avatarUrlCache.has(key)) {
    avatarUrlCache.set(key, (async function () {
      try {
        const headers = {};
        if (state.token) headers.Authorization = "Bearer " + state.token;
        const res = await fetch(API_BASE + "/api/users/" +
          encodeURIComponent(userId) + "/avatar?v=" +
          encodeURIComponent(version || ""), { headers: headers });
        if (!res.ok) return null;
        return URL.createObjectURL(await res.blob());
      } catch (e) {
        return null;
      }
    })());
  }
  return avatarUrlCache.get(key);
}
/** Replace initials with the real picture wherever the API allowed it. */
function hydrateAvatars(root) {
  (root || document).querySelectorAll(
    "[data-avatar-user]:not([data-avatar-loaded])").forEach(function (el) {
    el.dataset.avatarLoaded = "1";
    fetchAvatarUrl(el.dataset.avatarUser, el.dataset.avatarVersion)
      .then(function (url) {
        if (!url || !document.body.contains(el)) return;
        el.innerHTML = '<img class="avatar-img" src="' + url + '" alt="">';
        el.classList.add("has-picture");
      });
  });
}

function loadingHtml() {
  return '<div class="spinner" role="status" aria-label="Loading"></div>' +
    '<p class="loading-text">Loading…</p>';
}
function emptyHtml(title, text) {
  return '<div class="card empty"><h2>' + esc(title) + "</h2>" +
    (text ? "<p>" + esc(text) + "</p>" : "") + "</div>";
}
function pageHead(title, actionsHtml) {
  return '<div class="page-head"><h1>' + esc(title) + "</h1>" +
    (actionsHtml ? '<div class="btn-row">' + actionsHtml + "</div>" : "") + "</div>";
}
/* Management screens show the existing LIST first, then the add option
   below it (Abe's rule, same on every screen). The add form lives in a
   collapsible section so the list is what you see when the page opens;
   it opens by itself when editing or when the list is empty.
   Every list also gets, at its top (Abe, 2026-12-31): a prominent
   "+ Add ..." button so a long list never forces scrolling to the
   bottom, and a search box that filters the loaded list as you type.
   opts: { addLabel, addHref, searchPlaceholder, search:false }.
   Without addHref the top button opens the collapsible add section
   below the list and focuses its first field (wireListTools). */
function listHeadHtml(title, count, opts) {
  opts = opts || {};
  let addBtn = "";
  if (opts.addLabel && opts.addHref) {
    addBtn = '<a class="btn list-add-btn" href="' + esc(opts.addHref) +
      '">+ ' + esc(opts.addLabel) + "</a>";
  } else if (opts.addLabel) {
    addBtn = '<button type="button" class="btn list-add-btn" data-open-add>' +
      "+ " + esc(opts.addLabel) + "</button>";
  }
  const search = opts.search === false ? "" :
    '<div class="list-tools"><div class="list-search">' +
      '<input type="search" data-list-search autocomplete="off" ' +
        'placeholder="' + esc(opts.searchPlaceholder || "Search…") + '" ' +
        'aria-label="Search ' + esc(title) + '">' +
      '<button type="button" class="list-search-clear" data-list-clear ' +
        'aria-label="Clear search" hidden>&times;</button>' +
    "</div></div>";
  return '<div class="list-head"><h2>' + esc(title) +
    ' <span class="count-pill" data-list-count>' + esc(count) +
    "</span></h2>" + addBtn + "</div>" + search;
}
function listBodyHtml(bodyHtml) {
  return '<div data-list-body>' + bodyHtml + "</div>" +
    '<p class="muted list-no-matches" data-list-no-matches hidden>' +
    'No matches for “<span data-list-query></span>”. ' +
    "Try a different search.</p>";
}
function listSectionHtml(title, count, bodyHtml, opts) {
  return '<section class="card list-card" data-list-card>' +
    listHeadHtml(title, count, opts) + listBodyHtml(bodyHtml) + "</section>";
}
/* Same header/search for lists that are not one card (organization,
   directory and job cards). The body is wrapped so search can scope
   to it; mark each card with data-search-item. */
function listScopeHtml(title, count, bodyHtml, opts) {
  return '<div data-list-card>' + listHeadHtml(title, count, opts) +
    listBodyHtml(bodyHtml) + "</div>";
}
/* Wire every list's search box + top Add button in the current view.
   Filtering is client-side over the already-loaded rows/cards and
   matches their visible text (name, email, phone, organization,
   certificate, title, location, status, serial, ...). Rows keep
   their action handlers; clearing restores the full list. */
function wireListTools(root) {
  (root || document).querySelectorAll("[data-list-card]").forEach(function (card) {
    const body = card.querySelector("[data-list-body]");
    const input = card.querySelector("[data-list-search]");
    const clearBtn = card.querySelector("[data-list-clear]");
    const countPill = card.querySelector("[data-list-count]");
    const noMatches = card.querySelector("[data-list-no-matches]");
    if (body && input) {
      let items = Array.from(body.querySelectorAll("[data-search-item]"));
      if (!items.length) {
        items = Array.from(body.querySelectorAll("tbody tr"));
      }
      const total = items.length;
      const apply = function () {
        const query = input.value.trim().toLowerCase();
        const terms = query.split(/\s+/).filter(Boolean);
        let visible = 0;
        items.forEach(function (item) {
          const extra = item.getAttribute("data-search-text") || "";
          const fieldValues = Array.from(
            item.querySelectorAll("input, select, textarea")
          ).map(function (f) { return f.value || ""; }).join(" ");
          const haystack = (item.textContent + " " + extra + " " +
            fieldValues).toLowerCase();
          const show = terms.every(function (t) {
            return haystack.includes(t);
          });
          item.hidden = !show;
          if (show) visible += 1;
        });
        // Grouped lists (qualifications by organization): hide a group
        // heading + table when none of its rows match.
        body.querySelectorAll("table").forEach(function (table) {
          const rows = Array.from(table.querySelectorAll("tbody tr"));
          if (!rows.length) return;
          const anyVisible = rows.some(function (r) { return !r.hidden; });
          const wrap = table.closest(".table-wrap") || table;
          wrap.hidden = !anyVisible;
          const heading = wrap.previousElementSibling;
          if (heading && heading.tagName === "H3") {
            heading.hidden = !anyVisible;
          }
        });
        if (countPill) {
          countPill.textContent = query
            ? visible + " of " + total : String(total);
        }
        if (clearBtn) clearBtn.hidden = !query;
        if (noMatches) {
          noMatches.hidden = !(query && visible === 0);
          const q = noMatches.querySelector("[data-list-query]");
          if (q) q.textContent = input.value.trim();
        }
      };
      input.addEventListener("input", apply);
      input.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && input.value) {
          input.value = "";
          apply();
        }
      });
      if (clearBtn) {
        clearBtn.addEventListener("click", function () {
          input.value = "";
          apply();
          input.focus();
        });
      }
    }
    const addBtn = card.querySelector("[data-open-add]");
    if (addBtn) {
      addBtn.addEventListener("click", function () {
        const view = document.getElementById("view") || document;
        const target = Array.from(view.querySelectorAll("details.add-card"))
          .find(function (el) {
            return !!(card.compareDocumentPosition(el) &
              Node.DOCUMENT_POSITION_FOLLOWING);
          });
        if (!target) return;
        target.open = true;
        target.scrollIntoView({ behavior: "smooth", block: "start" });
        const first = target.querySelector(
          ".add-body input:not([type=hidden]):not([type=file]), " +
          ".add-body select, .add-body textarea");
        if (first) {
          setTimeout(function () { first.focus({ preventScroll: true }); }, 350);
        }
      });
    }
  });
}
function addSectionHtml(title, bodyHtml, open) {
  return '<details class="card add-card"' + (open ? " open" : "") + ">" +
    '<summary><span class="add-plus" aria-hidden="true">+</span> ' +
    esc(title) + "</summary>" +
    '<div class="add-body">' + bodyHtml + "</div></details>";
}
/** Filter tabs. items: [{href,label,active}] — hrefs are hash routes we build. */
function tabsHtml(items) {
  return '<nav class="tabs">' + items.map(function (t) {
    return '<a href="' + esc(t.href) + '"' + (t.active ? ' class="active"' : "") +
      ">" + esc(t.label) + "</a>";
  }).join("") + "</nav>";
}
function optionsHtml(items, selected, placeholder) {
  let html = placeholder ? '<option value="">' + esc(placeholder) + "</option>" : "";
  html += items.map(function (it) {
    const sel = String(it.value) === String(selected == null ? "" : selected)
      ? " selected" : "";
    return '<option value="' + esc(it.value) + '"' + sel + ">" + esc(it.label) + "</option>";
  }).join("");
  return html;
}
function fieldHtml(label, inputHtml, hint) {
  return '<div class="field"><label>' + esc(label) + "</label>" + inputHtml +
    (hint ? '<div class="hint">' + esc(hint) + "</div>" : "") + "</div>";
}
function inputHtml(name, type, value, attrs) {
  return '<input type="' + esc(type || "text") + '" name="' + esc(name) +
    '" value="' + esc(value == null ? "" : value) + '"' + (attrs || "") + ">";
}


/** IDs from <select>/dataset are strings; send numbers back as numbers when
    the ID is numeric, otherwise pass the string through unchanged. */
function idValue(value) {
  const n = Number(value);
  return Number.isInteger(n) && String(n) === String(value).trim() ? n : value;
}

/* ------------------------------ Form helpers ----------------------------- */

/** Collect named form fields into an object; empty strings are dropped
    unless keepEmpty is set (PATCH forms that may clear a field). */
function collect(form, keepEmpty) {
  const out = {};
  new FormData(form).forEach(function (value, key) {
    if (value instanceof File) return;
    const v = String(value).trim();
    if (v === "" && !keepEmpty) return;
    out[key] = v;
  });
  return out;
}

function showAlert(box, type, message) {
  if (!box) return;
  box.className = "alert " + type;
  box.textContent = message;
  box.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/**
 * Wire a form: prevent default, disable submit button while handler runs,
 * show API errors in the form's .alert box. Handler may return a success
 * message string to display, or navigate/flash itself.
 */
function bindForm(form, handler) {
  if (!form) return;
  form.addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const alertBox = form.querySelector(".alert");
    const btn = form.querySelector('button[type="submit"]');
    const btnText = btn ? btn.innerHTML : "";
    if (btn) { btn.disabled = true; btn.textContent = "Working…"; }
    try {
      const message = await handler(form);
      if (typeof message === "string" && message) {
        showAlert(alertBox, "success", message);
      }
    } catch (err) {
      showAlert(alertBox, "error", err.message || "Something went wrong.");
    } finally {
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.innerHTML = btnText;
      }
    }
  });
}

/** Confirm dialog for destructive actions (suspend / revoke / reject …). */
function confirmAction(message) {
  return window.confirm(message);
}

/** Run an async action, then refresh the current view; alert on error. */
async function actAndRefresh(fn, successMessage) {
  try {
    await fn();
    if (successMessage) flash(successMessage);
    route();
  } catch (err) {
    window.alert(err.message || "Something went wrong.");
  }
}

/* ------------------------------ App shell/nav ---------------------------- */

function navItemsFor(user) {
  if (!user) return [];
  if (user.role === "admin") {
    // One login: the admin is also an instructor. Show the admin tools AND
    // the full instructor nav (no separate instructor account needed).
    return [
      { href: "#/dashboard", label: "Dashboard", short: "Home", icon: "home", group: "Overview", tab: true },
      { href: "#/issue", label: "Issue certificate", short: "Issue", icon: "award", group: "Instructor", tab: true },
      { href: "#/chat", label: "Instructor chat", short: "Chat", icon: "chat", group: "Instructor", tab: true, badge: true },
      { href: "#/classes", label: "My classes", short: "Classes", icon: "calendar", group: "Instructor", tab: true },
      { href: "#/students", label: "My students", icon: "users", group: "Instructor" },
      { href: "#/certificates", label: "My certificates", icon: "cert", group: "Instructor" },
      { href: "#/my/qualifications", label: "My qualifications", icon: "badge", group: "Instructor" },
      { href: "#/my/instructor-certificate", label: "My instructor certificate", icon: "award", group: "Instructor" },
      { href: "#/directory", label: "Directory", icon: "book", group: "Instructor" },
      { href: "#/admin/instructors", label: "Instructors & tokens", icon: "users", group: "Admin" },
      { href: "#/admin/certificate-approvals", label: "Certificate approvals", icon: "cert", group: "Admin", approvalBadge: true },
      { href: "#/admin/certificate-design", label: "Certificate design", icon: "award", group: "Admin" },
      { href: "#/admin/qualifications", label: "Qualification approvals", icon: "badge", group: "Admin" },
      { href: "#/admin/certificate-types", label: "Certificate types", icon: "sliders", group: "Admin" },
      { href: "#/admin/organizations", label: "Organizations", icon: "book", group: "Admin" },
      { href: "#/admin/instructor-feedback", label: "Instructor feedback", icon: "chat", group: "Admin", feedbackBadge: true },
      { href: "#/jobs", label: "Jobs — post & assign", icon: "briefcase", group: "Admin" },
      { href: "#/admin/emails", label: "Email outbox", icon: "mail", group: "Admin" },
      { href: "#/account", label: "Account", icon: "user", group: "Account" },
    ];
  }
  if (user.role === "instructor") {
    return [
      { href: "#/dashboard", label: "Dashboard", short: "Home", icon: "home", group: "Overview", tab: true },
      { href: "#/issue", label: "Issue certificate", short: "Issue", icon: "award", group: "Instructor", tab: true },
      { href: "#/chat", label: "Instructor chat", short: "Chat", icon: "chat", group: "Instructor", tab: true, badge: true },
      { href: "#/classes", label: "My classes", short: "Classes", icon: "calendar", group: "Instructor", tab: true },
      { href: "#/students", label: "My students", icon: "users", group: "Instructor" },
      { href: "#/certificates", label: "Certificates", icon: "cert", group: "Instructor" },
      { href: "#/my/qualifications", label: "Qualifications", icon: "badge", group: "Instructor" },
      { href: "#/my/instructor-certificate", label: "My instructor certificate", icon: "award", group: "Instructor" },
      { href: "#/jobs", label: "Jobs", icon: "briefcase", group: "Instructor" },
      { href: "#/directory", label: "Directory", icon: "book", group: "Instructor" },
      { href: "#/tokens", label: "Tokens", icon: "coin", group: "Account" },
      { href: "#/account", label: "Account", icon: "user", group: "Account" },
    ];
  }
  // Student: deliberately simple — certificates first, classes, account.
  return [
    { href: "#/dashboard", label: "See my certificates", short: "Certificates", icon: "award", group: "Overview", tab: true },
    { href: "classes.html", label: "Upcoming classes", short: "Classes", icon: "calendar", group: "Overview", tab: true, external: true },
    { href: "#/account", label: "Account", short: "Account", icon: "user", group: "Account", tab: true },
  ];
}

function isNavActive(currentPath, item) {
  if (item.external) return false;
  const itemPath = item.href.slice(1).split("?")[0];
  if (itemPath === "/dashboard") {
    return currentPath === "/dashboard" || currentPath === "/" || currentPath === "";
  }
  return currentPath === itemPath || currentPath.startsWith(itemPath + "/");
}

function groupedNavHtml(user, currentPath, linkClass) {
  const groups = [];
  navItemsFor(user).forEach(function (item) {
    let g = groups.find(function (x) { return x.name === item.group; });
    if (!g) { g = { name: item.group, items: [] }; groups.push(g); }
    g.items.push(item);
  });
  return groups.map(function (g) {
    const isAdmin = g.name === "Admin";
    return '<div class="nav-group' + (isAdmin ? " nav-group-admin" : "") + '">' +
      '<div class="nav-group-title">' +
      (isAdmin ? icon("badge") + "<span>Admin</span>" +
        '<span class="admin-tag">Settings</span>' : esc(g.name)) +
      "</div>" +
      g.items.map(function (item) {
        const active = isNavActive(currentPath, item);
        return '<a class="' + linkClass + (active ? " active" : "") + '" href="' +
          esc(item.href) + '"' + (active ? ' aria-current="page"' : "") + ">" +
          icon(item.icon) + "<span>" + esc(item.label) + "</span>" +
          (item.badge
            ? '<span class="nav-badge" data-chat-badge hidden></span>' : "") +
          (item.approvalBadge
            ? '<span class="nav-badge" data-approval-badge hidden></span>' : "") +
          (item.feedbackBadge
            ? '<span class="nav-badge" data-feedback-badge hidden></span>' : "") +
          "</a>";
      }).join("") + "</div>";
  }).join("");
}

function brandHtml(href) {
  return '<a class="wordmark" href="' + esc(href) +
    '" aria-label="First LifeSavers portal">' + LOGO_SVG +
    '<span class="wordmark-sub">Portal</span></a>';
}

function userCardHtml(user) {
  // Clicking the profile (picture + name) opens the Account page.
  return '<div class="user-card">' +
    '<a class="profile-link" href="#/account" aria-label="Open your account" ' +
      'title="Open your account">' +
      avatarHtml(user) +
      '<span class="user-meta"><strong>' + esc(user.name) + "</strong><span>" +
      esc(user.role) + "</span></span></a>" +
    '<button type="button" class="icon-btn logout-btn" aria-label="Log out" title="Log out">' +
    icon("logout") + "</button></div>";
}

const AUTH_PATHS = ["/login", "/instructor-login", "/student-login",
  "/signup-instructor", "/claim", "/setup"];
/* Public header actions: ONE row always, both buttons keep their
   text. On mobile only the heart icon shows on the left (name text
   hidden by CSS) so "See my certificates" + "Login" fit. */
function publicHeaderActionsHtml(currentPath) {
  const showStudent = currentPath !== "/student-login";
  const showInstructor = currentPath !== "/instructor-login";
  return '<nav class="header-actions" aria-label="Portal">' +
    (showStudent
      ? '<a class="btn btn-header-ghost btn-my-certs" href="#/student-login" ' +
        'aria-label="See my certificates">' +
        '<span class="label-full">See my certificates</span>' +
        '<span class="label-short">My certificates</span></a>'
      : "") +
    (showInstructor
      ? '<a class="btn btn-login btn-instructor-login" href="#/instructor-login" ' +
        'aria-label="Instructor login" title="Instructor login">' +
        icon("user", "login-icon") +
        '<span class="label-full">Login</span></a>'
      : "") +
    "</nav>";
}

function renderShell(currentPath) {
  const user = state.user;
  const app = document.getElementById("app");

  if (!user) {
    // Public shell: logo left, separate-login buttons right, ONE row.
    app.innerHTML =
      '<header class="site-header public-header no-print"><div class="bar">' +
        brandHtml("#/dashboard") +
        publicHeaderActionsHtml(currentPath) +
      "</div></header>" +
      '<main class="page" id="view"></main>' +
      '<footer class="site-footer no-print">First LifeSavers — CPR / AED / First Aid / BLS training.</footer>';
    return;
  }

  const items = navItemsFor(user);
  const tabs = items.filter(function (i) { return i.tab; }).slice(0, 4);
  const showMore = items.length > tabs.length;
  const bottomTabs = tabs.map(function (item) {
    const active = isNavActive(currentPath, item);
    return '<a class="tab-item' + (active ? " active" : "") + '" href="' + esc(item.href) + '"' +
      (active ? ' aria-current="page"' : "") + ">" +
      '<span class="tab-icon-wrap">' + icon(item.icon) +
      (item.badge ? '<span class="nav-badge tab-badge" data-chat-badge hidden></span>' : "") +
      "</span><span>" + esc(item.short || item.label) + "</span></a>";
  }).join("") + (showMore
    ? '<button type="button" class="tab-item" id="more-btn" aria-haspopup="true" ' +
      'aria-expanded="false"><span class="tab-icon-wrap">' + icon("menu") +
      '<span class="nav-badge-dot" data-chat-badge-dot hidden></span></span>' +
      "<span>More</span></button>"
    : "");

  app.innerHTML =
    // Desktop: proper portal sidebar.
    '<aside class="sidebar no-print">' +
      '<div class="sidebar-brand">' + brandHtml("#/dashboard") + "</div>" +
      '<nav class="sidebar-nav" aria-label="Main">' +
        groupedNavHtml(user, currentPath, "side-link") +
      "</nav>" +
      '<div class="sidebar-foot">' + (user.role !== "student"
          ? '<a class="side-link notifications-link" href="#/chat?notifications=1">' +
            icon("bell") + "<span>Notifications</span>" +
            '<span class="nav-badge" data-chat-badge hidden></span></a>'
          : "") + userCardHtml(user) + "</div>" +
    "</aside>" +
    // Mobile/tablet: compact top app bar.
    '<header class="topbar no-print">' +
      brandHtml("#/dashboard") +
      '<div class="topbar-actions">' +
        (user.role !== "student"
          ? '<a class="icon-btn chat-bell" href="#/chat?notifications=1" ' +
            'aria-label="Chat notifications" title="Chat notifications">' +
            icon("bell") + '<span class="nav-badge" data-chat-badge hidden></span></a>'
          : "") +
        '<a class="profile-link profile-link-top" href="#/account" ' +
          'aria-label="Open your account" title="Open your account">' +
          avatarHtml(user) + "</a>" +
        '<button type="button" class="icon-btn logout-btn" aria-label="Log out" title="Log out">' +
          icon("logout") + "</button>" +
      "</div>" +
    "</header>" +
    '<div class="shell-main">' +
      '<main class="page" id="view"></main>' +
      '<footer class="site-footer no-print">First LifeSavers — CPR / AED / First Aid / BLS training.</footer>' +
    "</div>" +
    // Mobile/tablet: bottom tab bar + "More" drawer with every section.
    '<nav class="bottom-tabs no-print" aria-label="Main">' + bottomTabs + "</nav>" +
    '<div class="drawer-backdrop no-print" id="drawer-backdrop" hidden></div>' +
    '<div class="drawer no-print" id="nav-drawer" role="dialog" aria-modal="true" ' +
      'aria-label="All portal sections" hidden>' +
      '<div class="drawer-head">' + brandHtml("#/dashboard") +
        '<button type="button" class="icon-btn" id="drawer-close" aria-label="Close menu">' +
          icon("x") + "</button></div>" +
      '<nav class="drawer-nav" aria-label="All sections">' +
        groupedNavHtml(user, currentPath, "side-link") +
      "</nav>" +
      '<div class="drawer-foot">' + (user.role !== "student"
          ? '<a class="side-link notifications-link" href="#/chat?notifications=1">' +
            icon("bell") + "<span>Notifications</span>" +
            '<span class="nav-badge" data-chat-badge hidden></span></a>'
          : "") + userCardHtml(user) + "</div>" +
    "</div>";

  document.querySelectorAll(".logout-btn").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      try { await api("/api/auth/logout", { method: "POST", body: {} }); }
      catch (e) { /* session may already be gone; log out locally anyway */ }
      const wasStudent = state.user && state.user.role === "student";
      clearSession();
      location.hash = wasStudent ? "#/student-login" : "#/instructor-login";
      route();
    });
  });

  const drawer = document.getElementById("nav-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  const moreBtn = document.getElementById("more-btn");
  function setDrawer(open) {
    drawer.hidden = !open;
    backdrop.hidden = !open;
    document.body.classList.toggle("drawer-open", open);
    if (moreBtn) moreBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      const close = document.getElementById("drawer-close");
      if (close) close.focus();
    }
  }
  if (moreBtn) moreBtn.addEventListener("click", function () { setDrawer(true); });
  backdrop.addEventListener("click", function () { setDrawer(false); });
  document.getElementById("drawer-close")
    .addEventListener("click", function () { setDrawer(false); });
  drawer.querySelectorAll("a").forEach(function (a) {
    a.addEventListener("click", function () { setDrawer(false); });
  });
  drawer.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") setDrawer(false);
  });
  setChatBadge(state.chatUnread || 0);
  refreshChatBadge();
  refreshApprovalBadge();
  hydrateAvatars(app);
}

/* Portal home helpers: greeting banner + quick-action cards. */
function portalHero(title, subtitle) {
  return '<section class="portal-hero"><div class="portal-hero-text"><h1>' +
    esc(title) + "</h1>" +
    (subtitle ? "<p>" + esc(subtitle) + "</p>" : "") +
    '</div><img class="portal-hero-logo" ' +
    'src="assets/logo-horizontal-white.svg" alt="First LifeSavers"></section>';
}
function avatarPromptHtml() {
  if (!state.user || state.user.role === "student" || state.user.has_avatar) {
    return "";
  }
  return '<div class="alert info">Add a profile picture so other instructors ' +
    'recognize you in chat. <a href="#/account">Upload it in Account</a> — ' +
    "you choose who can see it (private, instructors only, or public).</div>";
}
function instructorCertBannerHtml() {
  const u = state.user;
  if (!u || u.role === "student" || !u.instructor_certificate) return "";
  const cert = u.instructor_certificate;
  const days = daysUntil(cert.expiry_date);
  if (cert.expired || (days !== null && days < 0)) {
    return '<div class="alert error">Your First LifeSavers instructor ' +
      "certificate expired on " + esc(fmtDate(cert.expiry_date)) +
      (u.role === "admin"
        ? ". Renew it in Admin → Instructors & tokens."
        : " — ask an admin to renew it. Until then you can't teach " +
          "or issue certificates.") +
      ' <a href="#/my/instructor-certificate">View certificate</a></div>';
  }
  if (days !== null && days <= 30) {
    return '<div class="alert info">Your instructor certificate expires ' +
      "on " + esc(fmtDate(cert.expiry_date)) + " (" + esc(days) +
      ' days). Ask an admin to renew it. ' +
      '<a href="#/my/instructor-certificate">View certificate</a></div>';
  }
  return "";
}
function quickActionsHtml(actions) {
  return '<nav class="quick-actions" aria-label="Quick actions">' +
    actions.map(function (a) {
      return '<a class="quick-card" href="' + esc(a.href) + '">' +
        '<span class="quick-icon">' + icon(a.icon) + "</span>" +
        '<span class="quick-text"><strong>' + esc(a.label) + "</strong>" +
        (a.desc ? "<span>" + esc(a.desc) + "</span>" : "") + "</span>" +
        icon("chevron", "quick-chevron") + "</a>";
    }).join("") + "</nav>";
}

function setView(html) {
  const view = document.getElementById("view");
  const flashHtml = flashMsg
    ? '<div class="alert success" role="status">' + esc(flashMsg) + "</div>" : "";
  flashMsg = null;
  view.innerHTML = flashHtml + html;
  hydrateAvatars(view);
  wireListTools(view);
  // Edit forms live below the list; when an Edit link was clicked, bring
  // the opened edit section into view instead of leaving it off-screen.
  if (/[?&]edit=/.test(location.hash)) {
    const editCard = view.querySelector(".add-card[open]");
    if (editCard) {
      requestAnimationFrame(function () {
        editCard.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  }
}
function setLoading() { setView(loadingHtml()); }
function setError(err) {
  setView('<div class="alert error" role="alert">' +
    esc(err.message || "Something went wrong.") + "</div>" +
    '<p><button type="button" class="btn ghost" onclick="location.reload()">Reload</button></p>');
}

/* --------------------------------- Router -------------------------------- */
/* Hash routes, e.g. #/students/12, #/certificates?filter=expiring30,
   #/claim?token=abc. roles: null = public, "auth" = any logged-in user,
   otherwise an array of allowed roles. */

const ROUTES = [
  { pattern: /^\/login$/, handler: viewLogin, roles: null },
  { pattern: /^\/instructor-login$/, handler: viewInstructorLogin, roles: null },
  { pattern: /^\/student-login$/, handler: viewStudentLogin, roles: null },
  { pattern: /^\/signup-instructor$/, handler: viewSignupInstructor, roles: null },
  { pattern: /^\/claim$/, handler: viewClaim, roles: null },
  { pattern: /^\/setup$/, handler: viewSetup, roles: null },
  { pattern: /^\/verify(?:\/([^/]+))?$/, handler: viewVerify, roles: null },
  { pattern: /^\/?$/, handler: viewDashboard, roles: "auth" },
  { pattern: /^\/dashboard$/, handler: viewDashboard, roles: "auth" },
  { pattern: /^\/account$/, handler: viewAccount, roles: "auth" },
  { pattern: /^\/certificate\/([^/]+)$/, handler: viewCertificate, roles: "auth" },
  // Admin
  { pattern: /^\/admin\/instructors$/, handler: viewAdminInstructors, roles: ["admin"] },
  { pattern: /^\/admin\/qualifications$/, handler: viewAdminQualifications, roles: ["admin"] },
  { pattern: /^\/admin\/organizations$/, handler: viewAdminOrganizations, roles: ["admin"] },
  { pattern: /^\/admin\/certificate-types$/, handler: viewAdminCertTypes, roles: ["admin"] },
  { pattern: /^\/admin\/emails$/, handler: viewAdminEmails, roles: ["admin"] },
  { pattern: /^\/admin\/certificate-approvals$/, handler: viewAdminCertificateApprovals, roles: ["admin"] },
  { pattern: /^\/admin\/certificate-design$/, handler: viewAdminCertificateDesign, roles: ["admin"] },
  { pattern: /^\/admin\/instructor-feedback$/, handler: viewAdminInstructorFeedback, roles: ["admin"] },
  { pattern: /^\/admin\/instructors\/([^/]+)\/instructor-certificate$/, handler: viewAdminInstructorCertificate, roles: ["admin"] },
  { pattern: /^\/my\/instructor-certificate$/, handler: viewMyInstructorCertificate, roles: ["instructor", "admin"] },
  // Instructor (+ admin where the API allows)
  { pattern: /^\/my\/qualifications$/, handler: viewMyQualifications, roles: ["instructor", "admin"] },
  { pattern: /^\/tokens$/, handler: viewTokens, roles: ["instructor"] },
  { pattern: /^\/directory$/, handler: viewDirectory, roles: ["instructor", "admin"] },
  { pattern: /^\/chat$/, handler: viewChat, roles: ["instructor", "admin"] },
  { pattern: /^\/issue$/, handler: viewIssueCertificate, roles: ["instructor", "admin"] },
  { pattern: /^\/students$/, handler: viewStudents, roles: ["instructor", "admin"] },
  { pattern: /^\/students\/([^/]+)$/, handler: viewStudentDetail, roles: ["instructor", "admin"] },
  { pattern: /^\/certificates$/, handler: viewCertificates, roles: "auth" },
  { pattern: /^\/classes$/, handler: viewClasses, roles: ["instructor", "admin"] },
  { pattern: /^\/classes\/([^/]+)$/, handler: viewClassDetail, roles: ["instructor", "admin"] },
  { pattern: /^\/jobs$/, handler: viewJobs, roles: ["instructor", "admin"] },
];

function parseHash() {
  let hash = location.hash.replace(/^#/, "");
  if (!hash) hash = "/dashboard";
  const qIndex = hash.indexOf("?");
  const path = qIndex === -1 ? hash : hash.slice(0, qIndex);
  const query = new URLSearchParams(qIndex === -1 ? "" : hash.slice(qIndex + 1));
  return { path: path, query: query };
}

let routeSeq = 0; // guards against slow views overwriting a newer navigation

async function route() {
  const seq = ++routeSeq;
  stopChatPolling();
  const parsed = parseHash();
  const path = parsed.path;

  // Refresh the cached user once per navigation when we have a token but
  // no user (e.g. first load with only a token in storage).
  if (state.token && !state.user) {
    try {
      const me = await api("/api/auth/me");
      saveUser(me.user);
    } catch (e) { /* api() already cleared the session on 401 */ }
  }

  let match = null;
  let params = [];
  for (const r of ROUTES) {
    const m = path.match(r.pattern);
    if (m) { match = r; params = m.slice(1).map(decodeURIComponent); break; }
  }

  renderShell(path);

  if (!match) {
    setView(emptyHtml("Page not found", "That page doesn't exist in the portal.") +
      '<p style="text-align:center"><a class="btn" href="#/dashboard">Go to dashboard</a></p>');
    return;
  }
  // Old combined login redirects to the separate logins.
  if (path === "/login" && !state.user) {
    location.hash = parsed.query.get("as") === "student"
      ? "#/student-login" : "#/instructor-login";
    return;
  }
  // Logged-in users don't need the auth screens.
  if (state.user && ["/login", "/instructor-login", "/student-login",
      "/signup-instructor", "/setup"].includes(path)) {
    location.hash = "#/dashboard";
    return;
  }
  if (match.roles !== null && !state.user) {
    location.hash = "#/instructor-login";
    return;
  }
  if (Array.isArray(match.roles) && !match.roles.includes(state.user.role)) {
    setView(emptyHtml("Not available",
      "Your account (" + state.user.role + ") doesn't have access to this page."));
    return;
  }
  try {
    await match.handler(params, parsed.query, seq);
  } catch (err) {
    if (seq === routeSeq) setError(err);
  }
}

/** True while this navigation is still the latest (check after awaits). */
function stillCurrent(seq) { return seq === routeSeq; }

window.addEventListener("hashchange", route);

/* ------------------------------ Auth views ------------------------------- */

function authCard(title, innerHtml) {
  return '<div class="auth-wrap"><div class="card"><h1>' + esc(title) + "</h1>" +
    innerHtml + "</div></div>";
}

function viewLogin(params, query) {
  // Legacy route: route() redirects #/login to the separate logins.
  location.hash = query && query.get("as") === "student"
    ? "#/student-login" : "#/instructor-login";
}

function authShellHtml(title, subtitle, cardHtml, points) {
  return '<div class="auth-shell">' +
    '<section class="auth-intro">' +
      '<img class="auth-logo" src="assets/logo-stacked.svg" ' +
      'alt="First LifeSavers">' +
      "<h1>" + title + "</h1><p>" + subtitle + "</p>" +
      '<ul class="auth-points">' + points.map(function (pt) {
        return "<li>" + icon(pt[0]) + "<span>" + esc(pt[1]) + "</span></li>";
      }).join("") + "</ul>" +
    "</section>" +
    '<div class="auth-main">' + cardHtml + "</div></div>";
}

function viewInstructorLogin() {
  setView(authShellHtml(
    "Instructor login",
    "For First LifeSavers instructors and admin.",
    '<div class="card auth-card"><h1>Instructor login</h1>' +
      '<p class="muted">Log in with your instructor email and password.</p>' +
      '<form id="login-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Email", inputHtml("email", "email", "", ' required autocomplete="email" inputmode="email"')) +
      fieldHtml("Password", inputHtml("password", "password", "", ' required autocomplete="current-password"')) +
      '<button type="submit" class="btn block btn-large">Log in as instructor</button></form>' +
      '<div class="auth-links">' +
        '<p class="small">New instructor? <a href="#/signup-instructor">Apply for an instructor account</a></p>' +
        '<p class="small">Student? <a href="#/student-login">See my certificates</a></p>' +
        '<p class="small">Just looking for a class? <a href="classes.html">See upcoming classes</a></p>' +
      "</div></div>",
    [["award", "Issue and renew certificates"],
     ["calendar", "Open classes and take sign-ups"],
     ["clock", "See expirations before they lapse"]]));
  bindForm(document.getElementById("login-form"), async function (form) {
    const data = collect(form);
    data.login_type = "instructor";
    const res = await api("/api/auth/login", { method: "POST", body: data, auth: false });
    saveSession(res.token, res.user);
    flash(res.user.role === "student"
      ? "Here are your certificates, " + res.user.name + "."
      : "Welcome back, " + res.user.name + ".");
    location.hash = "#/dashboard";
    route();
  });
}

function viewStudentLogin(params, query) {
  const magicToken = query.get("token") || "";
  setView(authShellHtml(
    "See my certificates",
    "For students: view, download and print your First LifeSavers certificates.",
    '<div class="card auth-card"><h1>See my certificates</h1>' +
      '<p class="muted">Log in with the email your certificate was issued to.</p>' +
      '<div class="alert" role="alert" id="magic-alert" hidden></div>' +
      '<form id="student-login-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Email", inputHtml("email", "email", "", ' required autocomplete="email" inputmode="email"')) +
      fieldHtml("Password", inputHtml("password", "password", "", ' required autocomplete="current-password"')) +
      '<button type="submit" class="btn block btn-large">See my certificates</button></form>' +
      '<div class="auth-links">' +
        "<p class=\"small\">First time here? Your instructor emails you an " +
        'invite link to set a password. <a href="#/claim">Request a claim link</a></p>' +
      "</div>" +
      '<form id="magic-form" novalidate style="margin-top:1rem">' +
        '<div class="alert" role="alert"></div>' +
        fieldHtml("No password handy? Email me a sign-in link",
          inputHtml("email", "email", "", ' required autocomplete="email" inputmode="email"')) +
        '<button type="submit" class="btn secondary block">Email me a sign-in link</button>' +
      "</form>" +
      '<div class="auth-links">' +
        '<p class="small">Instructor? <a href="#/instructor-login">Instructor login</a></p>' +
        '<p class="small">Looking for a class? <a href="classes.html">See upcoming classes</a></p>' +
      "</div></div>",
    [["award", "Your certificates and expiry dates"],
     ["cert", "Download and print anytime"],
     ["calendar", "Book your next class or renewal"]]));
  bindForm(document.getElementById("student-login-form"), async function (form) {
    const data = collect(form);
    data.login_type = "student";
    const res = await api("/api/auth/login", { method: "POST", body: data, auth: false });
    saveSession(res.token, res.user);
    flash(res.user.role === "student"
      ? "Here are your certificates, " + res.user.name + "."
      : "Welcome back, " + res.user.name + ".");
    location.hash = "#/dashboard";
    route();
  });
  bindForm(document.getElementById("magic-form"), async function (form) {
    const res = await api("/api/auth/student-magic-link-request",
      { method: "POST", body: collect(form), auth: false });
    form.reset();
    return res.message ||
      "If a student account exists for that email, a sign-in link is on its way.";
  });
  if (magicToken) {
    const alertBox = document.getElementById("magic-alert");
    alertBox.hidden = false;
    alertBox.className = "alert info";
    alertBox.textContent = "Signing you in…";
    api("/api/auth/student-magic-link",
      { method: "POST", body: { token: magicToken }, auth: false })
      .then(function (res) {
        saveSession(res.token, res.user);
        flash("Here are your certificates, " + res.user.name + ".");
        location.hash = "#/dashboard";
        route();
      })
      .catch(function (err) {
        alertBox.className = "alert error";
        alertBox.textContent = err.message;
      });
  }
}

function viewSignupInstructor() {
  setView(authCard("Instructor signup",
    '<p class="muted">Apply for an instructor account. An admin reviews every ' +
    'application before you can log in and issue certificates.</p>' +
    '<form id="signup-form" novalidate><div class="alert" role="alert"></div>' +
    fieldHtml("Full name", inputHtml("name", "text", "", ' required autocomplete="name"')) +
    fieldHtml("Email", inputHtml("email", "email", "", ' required autocomplete="email"')) +
    fieldHtml("Phone", inputHtml("phone", "tel", "", ' autocomplete="tel"')) +
    fieldHtml("Gender *", genderSelectHtml("gender", "")) +
    fieldHtml("Password", inputHtml("password", "password", "", ' required autocomplete="new-password"')) +
    '<button type="submit" class="btn block">Submit application</button></form>' +
    '<p class="small" style="margin-top:1rem">Already approved? <a href="#/instructor-login">Instructor login</a></p>'));
  bindForm(document.getElementById("signup-form"), async function (form) {
    const res = await api("/api/auth/signup-instructor",
      { method: "POST", body: collect(form), auth: false });
    form.reset();
    return res.message ||
      "Application received. You'll be able to log in once an admin approves your account.";
  });
}

function viewClaim(params, query) {
  const token = query.get("token") || "";
  if (token) {
    // Arrived from the claim email link: set a password to finish.
    setView(authCard("See my certificates",
      '<p class="muted">Choose a password to access your certificates.</p>' +
      '<form id="claim-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Your name (optional)", inputHtml("name", "text", "", ' autocomplete="name"')) +
      fieldHtml("New password", inputHtml("password", "password", "", ' required autocomplete="new-password"')) +
      '<button type="submit" class="btn block">Create my account</button></form>'));
    bindForm(document.getElementById("claim-form"), async function (form) {
      const data = collect(form);
      data.token = token;
      const res = await api("/api/auth/student-claim",
        { method: "POST", body: data, auth: false });
      saveSession(res.token, res.user);
      flash("Your student account is ready — here are your certificates.");
      location.hash = "#/dashboard";
      route();
    });
    return;
  }
  setView(authCard("See my certificates",
    '<p class="muted">Enter the email your certificate was issued to and we\'ll ' +
    'email you a link to set a password and see/download your certificates.</p>' +
    '<form id="claim-request-form" novalidate><div class="alert" role="alert"></div>' +
    fieldHtml("Email", inputHtml("email", "email", "", ' required autocomplete="email"')) +
    '<button type="submit" class="btn block">Email me a claim link</button></form>' +
    '<p class="small" style="margin-top:1rem">Already have an account? <a href="#/student-login">See my certificates</a></p>'));
  bindForm(document.getElementById("claim-request-form"), async function (form) {
    const res = await api("/api/auth/student-claim-request",
      { method: "POST", body: collect(form), auth: false });
    form.reset();
    return res.message ||
      "If a student record exists for that email, a claim link is on its way.";
  });
}

function viewSetup() {
  setView(authCard("First admin setup",
    '<p class="muted">One-time setup: create the first admin account using the ' +
    'setup code configured on the server.</p>' +
    '<form id="setup-form" novalidate><div class="alert" role="alert"></div>' +
    fieldHtml("Setup code", inputHtml("setup_code", "password", "", ' required autocomplete="off"')) +
    fieldHtml("Full name", inputHtml("name", "text", "", ' required autocomplete="name"')) +
    fieldHtml("Email", inputHtml("email", "email", "", ' required autocomplete="email"')) +
    fieldHtml("Gender", genderSelectHtml("gender", "")) +
    fieldHtml("Password", inputHtml("password", "password", "", ' required autocomplete="new-password"')) +
    '<button type="submit" class="btn block">Create admin account</button></form>' +
    '<p class="small" style="margin-top:1rem">Already set up? <a href="#/instructor-login">Instructor login</a></p>'));
  bindForm(document.getElementById("setup-form"), async function (form) {
    await api("/api/setup/first-admin",
      { method: "POST", body: collect(form), auth: false });
    flash("Admin account created. Log in to continue.");
    location.hash = "#/instructor-login";
    route();
  });
}


/* --------------------------- Profile picture ----------------------------- */

const AVATAR_PRIVACY_OPTIONS = [
  { value: "private", label: "Private",
    desc: "Only you (and admin) can see it. Everyone else sees your initials." },
  { value: "instructors", label: "Instructors only",
    desc: "Other approved instructors can see it in chat and the directory. " +
      "It is not on the public page." },
  { value: "public", label: "Public",
    desc: "Instructors can see it, and it also shows on the published " +
      "public instructors page." },
];

/** Resize/crop to a 512x512 JPEG in the browser so uploads stay small. */
async function resizeProfilePicture(file) {
  const bitmap = await createImageBitmap(file);
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  const scale = Math.max(size / bitmap.width, size / bitmap.height);
  const w = bitmap.width * scale;
  const h = bitmap.height * scale;
  ctx.drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h);
  if (bitmap.close) bitmap.close();
  const blob = await new Promise(function (resolve) {
    canvas.toBlob(resolve, "image/jpeg", 0.85);
  });
  if (!blob) throw new Error("Could not process that picture.");
  return new File([blob], "profile.jpg", { type: "image/jpeg" });
}

function profilePictureCardHtml(u) {
  const privacy = u.avatar_privacy || "instructors";
  return '<section class="card profile-picture-card">' +
    "<h2>Profile picture</h2>" +
    '<div class="profile-picture-row">' +
      '<span id="account-avatar-preview">' + avatarHtml(u, "avatar-lg") + "</span>" +
      '<div class="profile-picture-controls">' +
        '<label class="btn secondary profile-upload-label" for="profile-picture-file">' +
          (u.has_avatar ? "Replace picture" : "Upload picture") + "</label>" +
        '<input type="file" id="profile-picture-file" class="visually-hidden" ' +
          'accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp">' +
        '<button type="button" class="btn" id="profile-picture-upload" disabled>' +
          "Save picture</button>" +
        (u.has_avatar
          ? '<button type="button" class="btn danger-ghost" ' +
            'id="profile-picture-remove">Remove picture</button>'
          : "") +
        '<p class="hint muted small">JPG, PNG or WebP. It is resized to a ' +
          "small square before uploading.</p>" +
        '<div class="alert" id="profile-picture-alert" role="alert"></div>' +
      "</div>" +
    "</div>" +
    "<h3>Who can see my picture?</h3>" +
    '<div class="privacy-options" role="radiogroup" aria-label="Profile picture privacy">' +
      AVATAR_PRIVACY_OPTIONS.map(function (opt) {
        return '<label class="privacy-option">' +
          '<input type="radio" name="avatar-privacy" value="' + opt.value + '"' +
            (privacy === opt.value ? " checked" : "") + ">" +
          "<span><strong>" + esc(opt.label) + "</strong>" +
          '<span class="muted small">' + esc(opt.desc) + "</span></span></label>";
      }).join("") +
    "</div>" +
    '<p class="hint muted small">New pictures start as “Instructors only” ' +
      "unless you choose otherwise. Changes take effect immediately.</p>" +
  "</section>";
}

function wireProfilePictureCard() {
  const fileInput = document.getElementById("profile-picture-file");
  if (!fileInput) return;
  const uploadBtn = document.getElementById("profile-picture-upload");
  const preview = document.getElementById("account-avatar-preview");
  const alertBox = document.getElementById("profile-picture-alert");
  let chosenFile = null;

  fileInput.addEventListener("change", function () {
    chosenFile = fileInput.files && fileInput.files[0];
    uploadBtn.disabled = !chosenFile;
    if (chosenFile) {
      const url = URL.createObjectURL(chosenFile);
      preview.innerHTML = '<span class="avatar avatar-lg has-picture">' +
        '<img class="avatar-img" src="' + url + '" alt=""></span>';
    }
  });

  uploadBtn.addEventListener("click", async function () {
    if (!chosenFile) return;
    uploadBtn.disabled = true;
    uploadBtn.textContent = "Uploading…";
    try {
      let file = chosenFile;
      try {
        file = await resizeProfilePicture(chosenFile);
      } catch (e) {
        if (chosenFile.size > 2 * 1024 * 1024) {
          throw new Error("That picture is too large (over 2MB) and " +
            "could not be resized. Please choose a smaller picture.");
        }
      }
      const selected = document.querySelector(
        'input[name="avatar-privacy"]:checked');
      const form = new FormData();
      form.set("picture", file);
      if (selected) form.set("privacy", selected.value);
      const res = await api("/api/auth/profile-picture",
        { method: "POST", formData: form });
      clearAvatarCache(state.user.id);
      saveUser(res.user);
      flash("Profile picture saved.");
      route();
    } catch (err) {
      showAlert(alertBox, "error", err.message || "Upload failed.");
      uploadBtn.disabled = false;
      uploadBtn.textContent = "Save picture";
    }
  });

  const removeBtn = document.getElementById("profile-picture-remove");
  if (removeBtn) {
    removeBtn.addEventListener("click", function () {
      if (!confirmAction("Remove your profile picture?")) return;
      actAndRefresh(async function () {
        const res = await api("/api/auth/profile-picture", { method: "DELETE" });
        clearAvatarCache(state.user.id);
        saveUser(res.user);
      }, "Profile picture removed.");
    });
  }

  document.querySelectorAll('input[name="avatar-privacy"]').forEach(function (radio) {
    radio.addEventListener("change", async function () {
      try {
        const res = await api("/api/auth/profile", {
          method: "PATCH", body: { avatar_privacy: radio.value },
        });
        clearAvatarCache(state.user.id);
        saveUser(res.user);
        showAlert(alertBox, "success", "Privacy saved — it takes effect immediately.");
      } catch (err) {
        showAlert(alertBox, "error", err.message || "Could not save privacy.");
      }
    });
  });
}

function viewAccount() {
  const u = state.user;
  const isInstructorUser = u.role === "instructor" || u.role === "admin";
  const ic = u.instructor_certificate;
  setView(pageHead(state.user.role === "student" ? "Change password" : "Account") +
    instructorCertBannerHtml() +
    (isInstructorUser && ic
      ? '<section class="card"><h2>My instructor certificate</h2>' +
        "<p>First LifeSavers Instructor Certificate <strong>" + esc(ic.serial) +
        "</strong> — valid until <strong>" + esc(fmtDate(ic.expiry_date)) +
        "</strong>" + (ic.expired ? ' <span class="badge red">Expired</span>' : "") +
        '. An admin renews it each year.</p>' +
        '<a class="btn secondary" href="#/my/instructor-certificate">' +
        "View / download my instructor certificate</a></section>"
      : "") +
    (isInstructorUser ? profilePictureCardHtml(u) : "") +
    '<div class="grid cols-2">' +
    '<section class="card"><h2>Your details</h2>' +
      (isInstructorUser && !u.gender
        ? '<div class="alert info">Please select your gender (male or female) below.</div>'
        : "") +
      '<form id="profile-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Name", inputHtml("name", "text", u.name || "", " required")) +
      fieldHtml("Phone", inputHtml("phone", "tel", u.phone || "")) +
      (isInstructorUser
        ? fieldHtml("Gender *", genderSelectHtml("gender", u.gender || ""))
        : "") +
      '<button type="submit" class="btn">Save details</button></form>' +
      '<dl class="kv" style="margin-top:1rem">' +
      "<dt>Email</dt><dd>" + esc(u.email) + "</dd>" +
      "<dt>Role</dt><dd>" + esc(u.role) + "</dd>" +
      (u.role === "instructor"
        ? "<dt>Certificate mode</dt><dd>" + esc(u.certificate_mode || "—") + "</dd>" +
          "<dt>Token balance</dt><dd>" + esc(u.token_balance == null ? "—" : u.token_balance) + "</dd>"
        : "") +
    "</dl></section>" +
    '<section class="card"><h2>Change password</h2>' +
      '<form id="password-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Current password", inputHtml("current_password", "password", "", ' required autocomplete="current-password"')) +
      fieldHtml("New password", inputHtml("new_password", "password", "", ' required autocomplete="new-password"')) +
      '<button type="submit" class="btn">Change password</button></form></section>' +
    "</div>");
  bindForm(document.getElementById("profile-form"), async function (form) {
    const res = await api("/api/auth/profile",
      { method: "PATCH", body: collect(form) });
    saveUser(res.user);
    flash("Details saved.");
    route();
  });
  bindForm(document.getElementById("password-form"), async function (form) {
    await api("/api/auth/change-password", { method: "POST", body: collect(form) });
    form.reset();
    return "Password changed.";
  });
  wireProfilePictureCard();
}

/** Public certificate verification by serial (linked from printed certs). */
async function viewVerify(params) {
  const serial = params[0] || "";
  setView('<div class="auth-wrap"><div class="card"><h1>Verify a certificate</h1>' +
    '<form id="verify-form" novalidate><div class="alert" role="alert"></div>' +
    fieldHtml("Certificate serial", inputHtml("serial", "text", serial, ' required'),
      "Printed on the certificate, e.g. FL-2026-000123.") +
    '<button type="submit" class="btn block">Verify</button></form>' +
    '<div id="verify-result" style="margin-top:1rem"></div></div></div>');
  const result = document.getElementById("verify-result");
  async function check(value) {
    result.innerHTML = loadingHtml();
    try {
      const cert = await api("/api/certificates/verify/" + encodeURIComponent(value),
        { auth: false });
      result.innerHTML =
        '<div class="alert ' + (cert.valid ? "success" : "error") + '">' +
        (cert.valid ? "This certificate is valid." : "This certificate is not currently valid.") +
        "</div><dl class=\"kv\">" +
        "<dt>Student</dt><dd>" + esc(cert.student_name) + "</dd>" +
        "<dt>Certificate</dt><dd>" + esc(cert.type_name) + "</dd>" +
        "<dt>Organization</dt><dd>" + esc(cert.organization || "—") + "</dd>" +
        "<dt>Issued</dt><dd>" + esc(fmtDate(cert.issue_date)) + "</dd>" +
        "<dt>Expires</dt><dd>" + esc(fmtDate(cert.expiry_date)) + "</dd>" +
        "<dt>Status</dt><dd>" + statusBadge(cert.status) + "</dd></dl>";
    } catch (err) {
      result.innerHTML = '<div class="alert error" role="alert">' + esc(err.message) + "</div>";
    }
  }
  bindForm(document.getElementById("verify-form"), async function (form) {
    await check(collect(form).serial);
  });
  if (serial) check(serial);
}

/* ------------------------- Shared list renderers ------------------------- */

/** Certificates table used by admin/instructor/student lists. */
function certificatesTable(certs, opts) {
  opts = opts || {};
  if (!certs.length) return '<p class="muted">No certificates found.</p>';
  const rows = certs.map(function (c) {
    const actions = [];
    if (c.status === "pending_approval") {
      actions.push('<span class="muted small">Waiting for admin approval</span>');
    } else if (c.status === "rejected") {
      actions.push('<span class="muted small">Not valid' +
        (c.approval_reason ? ": " + esc(c.approval_reason) : "") + "</span>");
    } else {
      actions.push('<a class="btn small ghost" href="#/certificate/' + esc(c.id) + '">Print</a>');
    }
    if (opts.canManage && c.status !== "revoked" &&
        c.status !== "pending_approval" && c.status !== "rejected") {
      actions.push('<button type="button" class="btn small secondary" data-cert-renew="' +
        esc(c.id) + '">Renew</button>');
      actions.push('<button type="button" class="btn small danger-ghost" data-cert-revoke="' +
        esc(c.id) + '">Revoke</button>');
    }
    return "<tr>" +
      "<td><strong>" + esc(c.student_name) + "</strong>" +
        (c.student_email ? '<br><span class="muted small">' + esc(c.student_email) + "</span>" : "") + "</td>" +
      "<td>" + esc(c.type_name) +
        (c.organization ? '<br><span class="muted small">' + esc(c.organization) + "</span>" : "") + "</td>" +
      (opts.showInstructor ? "<td>" + esc(c.instructor_name || "—") + "</td>" : "") +
      "<td>" + esc(fmtDate(c.issue_date)) + "</td>" +
      "<td>" + esc(fmtDate(c.expiry_date)) + "</td>" +
      "<td>" + certBadge(c) + "</td>" +
      '<td class="small muted">' + esc(c.serial || "") + "</td>" +
      '<td><div class="btn-row">' + actions.join("") + "</div></td></tr>";
  }).join("");
  return '<div class="table-wrap"><table><thead><tr>' +
    "<th>Student</th><th>Certificate</th>" +
    (opts.showInstructor ? "<th>Instructor</th>" : "") +
    "<th>Issued</th><th>Expires</th><th>Status</th><th>Serial</th><th></th>" +
    "</tr></thead><tbody>" + rows + "</tbody></table></div>";
}

/** Wire Renew/Revoke buttons inside a container (certificates table). */
function wireCertActions(container) {
  container.querySelectorAll("[data-cert-renew]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const issueDate = window.prompt(
        "Renewal issue date (YYYY-MM-DD). Leave as-is for today:", todayISO());
      if (issueDate === null) return;
      actAndRefresh(async function () {
        await api("/api/certificates/" + encodeURIComponent(btn.dataset.certRenew) + "/renew",
          { method: "POST", body: issueDate ? { issue_date: issueDate } : {} });
      }, "Certificate renewed. A copy was emailed to the student.");
    });
  });
  container.querySelectorAll("[data-cert-revoke]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!confirmAction("Revoke this certificate? It will no longer be valid. " +
          "If a token was charged, it is refunded.")) return;
      actAndRefresh(async function () {
        await api("/api/certificates/" + encodeURIComponent(btn.dataset.certRevoke) + "/revoke",
          { method: "POST", body: {} });
      }, "Certificate revoked.");
    });
  });
}

function statCard(label, value, href, alertWhenPositive) {
  const alert = alertWhenPositive && Number(value) > 0 ? " alert" : "";
  const inner = '<div class="num">' + esc(value == null ? "—" : value) + "</div>" +
    '<div class="label">' + esc(label) + "</div>";
  return href
    ? '<a class="card stat-card' + alert + '" href="' + esc(href) + '">' + inner + "</a>"
    : '<div class="card stat-card' + alert + '">' + inner + "</div>";
}

/* ------------------------------- Dashboards ------------------------------ */

async function viewDashboard(params, query, seq) {
  const role = state.user.role;
  if (role === "admin") return viewAdminDashboard(seq);
  if (role === "instructor") return viewInstructorDashboard(seq);
  return viewStudentDashboard(seq);
}

/* Unread in-app notifications (approvals, renewals) shown on dashboards. */
async function notificationsCardHtml() {
  try {
    const data = await api("/api/notifications");
    const unread = (data.items || []).filter(function (n) { return !n.read_at; });
    if (!unread.length) return "";
    return '<section class="card notifications-card"><h2>Notifications ' +
      '<span class="count-pill">' + esc(unread.length) + "</span></h2>" +
      unread.slice(0, 8).map(function (n) {
        return '<div class="list-item"><div class="main"><strong>' +
          esc(n.title) + "</strong>" +
          (n.body ? "<p>" + esc(n.body) + "</p>" : "") +
          '<p class="muted small">' + esc(fmtDateTime(n.created_at)) +
          (n.link ? ' · <a href="' + esc(n.link) + '">Open</a>' : "") +
          "</p></div></div>";
      }).join("") +
      '<button type="button" class="btn small secondary" ' +
        'id="notifications-read">Mark all read</button></section>';
  } catch (e) {
    return "";
  }
}
function wireNotificationsCard() {
  const btn = document.getElementById("notifications-read");
  if (!btn) return;
  btn.addEventListener("click", function () {
    actAndRefresh(async function () {
      await api("/api/notifications/read", { method: "POST", body: {} });
    }, "Notifications marked read.");
  });
}

async function viewAdminDashboard(seq) {
  setLoading();
  const results = await Promise.all([
    api("/api/admin/dashboard"), notificationsCardHtml(),
  ]);
  if (!stillCurrent(seq)) return;
  const data = results[0];
  const notificationsHtml = results[1];
  const c = data.counts || {};
  setView(portalHero("Welcome back, " + state.user.name,
      "Admin and instructor in one account — teach, issue certificates " +
      "(all types, no tokens), and run the portal from here.") +
    instructorCertBannerHtml() +
    notificationsHtml +
    avatarPromptHtml() +
    quickActionsHtml([
      { href: "#/issue", label: "Issue certificate", desc: "Create a certificate for a student", icon: "award" },
      { href: "#/students", label: "My students", desc: "Students, notes and certificates", icon: "users" },
      { href: "#/classes", label: "My classes", desc: "Classes and sign-ups", icon: "calendar" },
      { href: "#/certificates?filter=expiring30", label: "Expiring soon", desc: "Renewals coming due", icon: "clock" },
      { href: "#/admin/qualifications?status=pending", label: "Approvals", desc: "Instructor qualification proofs", icon: "badge" },
      { href: "#/admin/certificate-approvals", label: "Certificate approvals", desc: "Certificates waiting for your approval", icon: "cert" },
      { href: "#/admin/certificate-design", label: "Certificate design", desc: "Preview student + instructor certificates", icon: "award" },
      { href: "#/jobs", label: "Jobs", desc: "Classes that need an instructor", icon: "briefcase" },
      { href: "#/chat", label: "Instructor chat", desc: "Chat, mentions and announcements", icon: "chat" },
    ]) +
    '<div class="grid stats">' +
      statCard("Pending instructors", c.pending_instructors, "#/admin/instructors?status=pending", true) +
      statCard("Pending qualifications", c.pending_qualifications, "#/admin/qualifications?status=pending", true) +
      statCard("Certificates pending approval", c.pending_certificate_approvals, "#/admin/certificate-approvals", true) +
      statCard("Instructor certs expiring (30d)", c.instructor_certificates_expiring, "#/admin/instructors?status=expiring", true) +
      statCard("Instructor certs expired", c.instructor_certificates_expired, "#/admin/instructors?status=expired", true) +
      statCard("Instructors", c.instructors, "#/admin/instructors") +
      statCard("Students", c.students, "#/students") +
      statCard("Certificates", c.certificates, "#/certificates") +
      statCard("Expiring in 30 days", c.expiring30, "#/certificates?filter=expiring30", true) +
      statCard("Expired", c.expired, "#/certificates?filter=expired") +
      statCard("Open jobs", c.open_jobs, "#/jobs") +
      statCard("Upcoming classes", c.upcoming_classes, "#/classes") +
      statCard("Queued emails", c.queued_emails, "#/admin/emails?status=queued", true) +
    "</div>");
  wireNotificationsCard();
}

async function viewInstructorDashboard(seq) {
  setLoading();
  const results = await Promise.all([
    api("/api/my/tokens"),
    api("/api/certificates?filter=expiring30"),
    api("/api/my/qualifications"),
    notificationsCardHtml(),
  ]);
  if (!stillCurrent(seq)) return;
  const tokens = results[0];
  const expiring = results[1].items || [];
  const quals = results[2].items || [];
  const approved = quals.filter(function (q) { return q.status === "approved"; });
  // Keep the cached user (nav/account) in sync with token state.
  saveUser(Object.assign({}, state.user,
    { token_balance: tokens.balance, certificate_mode: tokens.mode }));
  setView(portalHero("Welcome back, " + state.user.name,
      "Your teaching portal — issue certificates, manage students and " +
      "classes, and stay ahead of expirations.") +
    instructorCertBannerHtml() +
    (results[3] || "") +
    avatarPromptHtml() +
    quickActionsHtml([
      { href: "#/issue", label: "Issue certificate", desc: "Create a certificate for a student", icon: "award" },
      { href: "#/students", label: "My students", desc: "Students, notes and certificates", icon: "users" },
      { href: "#/classes", label: "My classes", desc: "Classes and sign-ups", icon: "calendar" },
      { href: "#/certificates?filter=expiring30", label: "Expiring soon", desc: "Renewals coming due", icon: "clock" },
      { href: "#/chat", label: "Instructor chat", desc: "Chat, mentions and announcements", icon: "chat" },
      { href: "#/my/instructor-certificate", label: "My instructor certificate", desc: "View, download, renewal date", icon: "award" },
    ]) +
    '<div class="grid stats">' +
      statCard(tokens.mode === "tokens" ? "Token balance" : "Certificate mode",
        tokens.mode === "tokens" ? tokens.balance : "Free", "#/tokens",
        tokens.mode === "tokens" && tokens.balance === 0) +
      statCard("Approved qualifications", approved.length, "#/my/qualifications") +
      statCard("Certificates expiring in 30 days", expiring.length,
        "#/certificates?filter=expiring30", true) +
    "</div>" +
    '<section class="card"><h2>Expiring soon</h2>' +
      (expiring.length
        ? certificatesTable(expiring, { canManage: true })
        : '<p class="muted">None of your certificates expire in the next 30 days.</p>') +
    "</section>" +
    (approved.length === 0
      ? '<div class="alert info">You have no approved qualifications yet, so you ' +
        'can\'t issue certificates. <a href="#/my/qualifications">Submit a qualification</a> ' +
        "with proof for admin approval.</div>"
      : ""));
  wireCertActions(document.getElementById("view"));
  wireNotificationsCard();
}

async function viewStudentDashboard(seq) {
  setLoading();
  const data = await api("/api/certificates?filter=all");
  if (!stillCurrent(seq)) return;
  const certs = data.items || [];
  setView(portalHero("Hello, " + state.user.name,
      "Here are your First LifeSavers certificates — view, download and print them anytime.") +
    quickActionsHtml([
      { href: "#/dashboard", label: "See my certificates", desc: "Your certificates and expiry dates", icon: "award" },
      { href: "classes.html", label: "Upcoming classes", desc: "Book your next class or renewal", icon: "calendar" },
    ]) +
    (certs.length
      ? '<section class="card">' + certificatesTable(certs, {}) + "</section>"
      : emptyHtml("No certificates yet",
          "When an instructor issues you a certificate, it will appear here.")));
}

/* ----------------------------- Admin: instructors ------------------------ */

async function viewAdminInstructors(params, query, seq) {
  setLoading();
  const status = query.get("status") || "";
  const results = await Promise.all([
    api("/api/admin/instructors" + (status ? "?status=" + encodeURIComponent(status) : "")),
    api("/api/admin/settings"),
  ]);
  if (!stillCurrent(seq)) return;
  const instructors = results[0].items || [];
  const settings = results[1] || {};

  const tabs = ["", "pending", "active", "expiring", "expired",
    "suspended", "rejected"].map(function (s) {
    return {
      href: "#/admin/instructors" + (s ? "?status=" + s : ""),
      label: s === "expiring" ? "Cert expiring"
        : s === "expired" ? "Cert expired"
        : s ? s.charAt(0).toUpperCase() + s.slice(1) : "All",
      active: status === s,
    };
  });

  const rows = instructors.map(function (ins) {
    const quals = (ins.qualifications || []).map(function (q) {
      return esc(qualSummaryLabel(q)) + " (" + esc(q.status) + ")";
    }).join("<br>") || '<span class="muted">None</span>';
    const actions = [];
    const isSelf = state.user && ins.id === state.user.id;
    if (ins.status === "pending") {
      actions.push('<button type="button" class="btn small" data-ins-approve="' + esc(ins.id) + '">Approve</button>');
      actions.push('<button type="button" class="btn small danger-ghost" data-ins-reject="' + esc(ins.id) + '">Reject</button>');
    }
    if (ins.status === "active" && !isSelf && ins.role !== "admin") {
      actions.push('<button type="button" class="btn small danger-ghost" data-ins-suspend="' + esc(ins.id) + '">Suspend</button>');
    }
    if (ins.status === "suspended") {
      actions.push('<button type="button" class="btn small" data-ins-reactivate="' + esc(ins.id) + '">Reactivate</button>');
    }
    if (ins.role === "admin" && !isSelf) {
      actions.push('<button type="button" class="btn small ghost" data-ins-demote="' + esc(ins.id) +
        '" data-ins-name="' + esc(ins.name) + '">Remove admin</button>');
    }
    if (ins.role === "instructor" && ins.status === "active") {
      actions.push('<button type="button" class="btn small ghost" data-ins-promote="' + esc(ins.id) +
        '" data-ins-name="' + esc(ins.name) + '">Make admin</button>');
    }
    if (isSelf) {
      actions.push('<span class="muted small">This is you — you cannot suspend yourself.</span>');
    }
    actions.push('<button type="button" class="btn small ghost" data-ins-tokens="' + esc(ins.id) +
      '" data-ins-name="' + esc(ins.name) + '">Grant tokens</button>');
    if (ins.status === "active" && ins.instructor_certificate) {
      actions.push('<a class="btn small ghost" href="#/admin/instructors/' +
        esc(ins.id) + '/instructor-certificate">Instructor cert</a>');
      actions.push('<button type="button" class="btn small secondary" ' +
        'data-ins-renew-cert="' + esc(ins.id) + '" data-ins-name="' +
        esc(ins.name) + '">Renew cert (1 year)</button>');
    }
    if (ins.has_avatar) {
      actions.push('<button type="button" class="btn small danger-ghost" ' +
        'data-ins-remove-pic="' + esc(ins.id) + '" data-ins-name="' +
        esc(ins.name) + '">Remove picture</button>');
    }
    actions.push('<button type="button" class="btn small ghost" data-ins-edit="' + esc(ins.id) +
      '" data-ins-name="' + esc(ins.name) + '" data-ins-phone="' + esc(ins.phone || "") +
      '" data-ins-gender="' + esc(ins.gender || "") + '">Edit</button>');
    return "<tr>" +
      '<td><div class="instructor-cell">' + avatarHtml(ins, "avatar-sm") +
        "<div><strong>" + esc(ins.name) + "</strong>" +
        (ins.role === "admin" ? ' <span class="badge navy">Admin</span>' : "") +
        "<br><span class=\"muted small\">" +
        esc(ins.email) + (ins.phone ? "<br>" + esc(ins.phone) : "") +
        "<br>" + esc(genderLabel(ins.gender)) +
        (ins.has_avatar
          ? "<br>Picture: " + esc(ins.avatar_privacy || "instructors")
          : "") +
        (ins.instructor_certificate
          ? "<br>Instructor cert until " +
            esc(fmtDate(ins.instructor_certificate.expiry_date)) +
            (ins.instructor_certificate.expired
              ? ' <span class="badge red">Expired</span>'
              : (daysUntil(ins.instructor_certificate.expiry_date) <= 30
                ? ' <span class="badge amber">Expiring</span>' : ""))
          : "") +
        "</span></div></div></td>" +
      "<td>" + statusBadge(ins.status) + "</td>" +
      '<td class="small">' + quals + "</td>" +
      "<td>" +
        '<select data-ins-mode="' + esc(ins.id) + '" aria-label="Certificate mode for ' + esc(ins.name) + '">' +
          optionsHtml([
            { value: "free", label: "Free" },
            { value: "tokens", label: "Tokens" },
          ], ins.certificate_mode || "free") +
        "</select>" +
        '<div class="small muted" style="margin-top:.3rem">Balance: <strong>' +
          esc(ins.token_balance == null ? 0 : ins.token_balance) + "</strong></div>" +
        '<label class="small muted" style="display:block;margin-top:.45rem">' +
          "Certificate approval</label>" +
        '<select data-ins-approval="' + esc(ins.id) +
          '" aria-label="Certificate approval for ' + esc(ins.name) + '">' +
          optionsHtml([
            { value: "inherit", label: "Use global setting" },
            { value: "always", label: "Always needs approval" },
            { value: "never", label: "Never needs approval" },
          ], ins.certificate_approval_mode || "inherit") +
        "</select>" +
      "</td>" +
      "<td>" +
        '<label class="checkbox-row"><input type="checkbox" data-ins-directory="' + esc(ins.id) + '"' +
          (ins.can_see_directory ? " checked" : "") + "> Can see directory</label>" +
        '<label class="checkbox-row"><input type="checkbox" data-ins-public="' + esc(ins.id) + '"' +
          (ins.show_on_public_page ? " checked" : "") + "> Show on public page</label>" +
      "</td>" +
      '<td><div class="btn-row">' + actions.join("") + "</div></td></tr>";
  }).join("");

  setView(pageHead("Instructors") + tabsHtml(tabs) +
    listSectionHtml("Instructors", instructors.length,
      instructors.length
        ? '<div class="table-wrap"><table><thead><tr><th>Instructor</th><th>Status</th>' +
          "<th>Qualifications</th><th>Certificates</th><th>Directory</th><th>Actions</th>" +
          "</tr></thead><tbody>" + rows + "</tbody></table></div>"
        : '<p class="muted">No instructors in this list yet. Add the first one below.</p>',
      { addLabel: "Add instructor",
        searchPlaceholder: "Search name, email, phone or qualification…" }) +
    addSectionHtml("Add instructor",
      '<form id="add-instructor-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Full name *", inputHtml("name", "text", "", " required")) +
        fieldHtml("Email *", inputHtml("email", "email", "", " required")) +
        fieldHtml("Phone", inputHtml("phone", "tel")) +
        fieldHtml("Gender *", genderSelectHtml("gender", "")) +
        fieldHtml("Password", inputHtml("password", "password"),
          "Leave blank to generate a temporary password (shown once).") +
        fieldHtml("Certificate mode",
          '<select name="certificate_mode">' +
            optionsHtml([{ value: "free", label: "Free" }, { value: "tokens", label: "Tokens" }], "free") +
          "</select>") +
      "</div>" +
      '<button type="submit" class="btn">Add instructor</button></form>',
      !instructors.length) +
    '<section class="card"><h2>Certificate approval</h2>' +
      '<label class="checkbox-row"><input type="checkbox" id="global-cert-approval"' +
        (settings.certificates_need_admin_approval ? " checked" : "") +
        "> Certificates issued by instructors need admin approval</label>" +
      '<p class="hint muted small">When on, an instructor-issued certificate ' +
      "stays <strong>pending</strong> (not valid, not downloadable) until you " +
      'approve it in <a href="#/admin/certificate-approvals">Certificate ' +
      "approvals</a>. You can override this per instructor in the list above " +
      "(always / never). Your own certificates never need approval. " +
      "Default is off.</p>" +
      "<h2 style=\"margin-top:1.2rem\">Directory visibility</h2>" +
      '<label class="checkbox-row"><input type="checkbox" id="global-directory"' +
        (settings.instructors_can_see_directory ? " checked" : "") +
        "> Instructors can see the instructor directory (global setting)</label>" +
      '<p class="hint muted small">An instructor sees the directory only when this ' +
      "global setting AND their personal “Can see directory” flag are both on.</p>" +
      "<h2 style=\"margin-top:1.2rem\">Public instructors page</h2>" +
      '<label class="checkbox-row"><input type="checkbox" id="public-published"' +
        (settings.public_instructors_published ? " checked" : "") +
        "> Publish the public instructors page</label>" +
      '<label class="checkbox-row"><input type="checkbox" id="public-phone"' +
        (settings.public_instructors_show_phone ? " checked" : "") +
        "> Show phone numbers on the public page</label>" +
      '<p class="hint muted small">When published, anyone can see the list of ' +
      "active instructors (name, gender, and what they can teach) at " +
      '<a href="instructors.html" target="_blank" rel="noopener">instructors.html</a>. ' +
      "Phone numbers stay hidden unless you turn them on. " +
      "Use “Show on public page” per instructor to hide someone.</p></section>");
  const view = document.getElementById("view");

  document.getElementById("global-cert-approval")
    .addEventListener("change", function (ev) {
      actAndRefresh(async function () {
        await api("/api/admin/settings", {
          method: "PATCH",
          body: { certificates_need_admin_approval: ev.target.checked },
        });
      }, ev.target.checked
        ? "Instructor certificates now need your approval."
        : "Instructor certificates no longer need approval.");
    });
  view.querySelectorAll("[data-ins-approval]").forEach(function (select) {
    select.addEventListener("change", function () {
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" +
          encodeURIComponent(select.dataset.insApproval),
          { method: "PATCH",
            body: { certificate_approval_mode: select.value } });
      }, "Certificate approval setting updated.");
    });
  });
  view.querySelectorAll("[data-ins-renew-cert]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!confirmAction("Renew " + btn.dataset.insName +
          "'s instructor certificate for one more year?")) return;
      actAndRefresh(async function () {
        const res = await api("/api/admin/instructors/" +
          encodeURIComponent(btn.getAttribute("data-ins-renew-cert")) +
          "/renew-instructor-certificate", { method: "POST", body: {} });
        flash(btn.dataset.insName + " renewed until " +
          fmtDate(res.item.expiry_date) + ".");
      });
    });
  });
  document.getElementById("global-directory").addEventListener("change", function (ev) {
    actAndRefresh(async function () {
      await api("/api/admin/settings", {
        method: "PATCH",
        body: { instructors_can_see_directory: ev.target.checked },
      });
    }, "Directory setting saved.");
  });

  [["public-published", "public_instructors_published"],
   ["public-phone", "public_instructors_show_phone"]].forEach(function (pair) {
    document.getElementById(pair[0]).addEventListener("change", function (ev) {
      const body = {};
      body[pair[1]] = ev.target.checked;
      actAndRefresh(async function () {
        await api("/api/admin/settings", { method: "PATCH", body: body });
      }, "Public page setting saved.");
    });
  });

  bindForm(document.getElementById("add-instructor-form"), async function (form) {
    const res = await api("/api/admin/instructors",
      { method: "POST", body: collect(form) });
    flash(res.temp_password
      ? "Instructor created. Temporary password (shown once — share it securely): " + res.temp_password
      : "Instructor created.");
    route();
  });

  function instructorAction(attr, path, confirmMsg, doneMsg) {
    view.querySelectorAll("[" + attr + "]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (confirmMsg && !confirmAction(confirmMsg)) return;
        actAndRefresh(async function () {
          await api("/api/admin/instructors/" +
            encodeURIComponent(btn.getAttribute(attr)) + path,
            { method: "POST", body: {} });
        }, doneMsg);
      });
    });
  }
  instructorAction("data-ins-approve", "/approve", null, "Instructor approved.");
  instructorAction("data-ins-reject", "/reject",
    "Reject this instructor application?", "Application rejected.");
  instructorAction("data-ins-suspend", "/suspend",
    "Suspend this instructor? They will not be able to log in.", "Instructor suspended.");
  instructorAction("data-ins-reactivate", "/reactivate", null, "Instructor reactivated.");
  view.querySelectorAll("[data-ins-promote]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!confirmAction("Make " + btn.dataset.insName +
          " an admin? They will get all admin settings, and stay an instructor too.")) return;
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" +
          encodeURIComponent(btn.getAttribute("data-ins-promote")) + "/promote",
          { method: "POST", body: {} });
      }, btn.dataset.insName + " is now an admin.");
    });
  });
  view.querySelectorAll("[data-ins-demote]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!confirmAction("Remove admin from " + btn.dataset.insName +
          "? They stay an instructor.")) return;
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" +
          encodeURIComponent(btn.getAttribute("data-ins-demote")) + "/demote",
          { method: "POST", body: {} });
      }, "Admin removed from " + btn.dataset.insName + ".");
    });
  });
  view.querySelectorAll("[data-ins-remove-pic]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!confirmAction("Remove " + btn.dataset.insName +
          "'s profile picture? They can upload a new one.")) return;
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" +
          encodeURIComponent(btn.getAttribute("data-ins-remove-pic")) +
          "/profile-picture", { method: "DELETE" });
        clearAvatarCache(btn.getAttribute("data-ins-remove-pic"));
      }, "Profile picture removed.");
    });
  });
  view.querySelectorAll("[data-ins-public]").forEach(function (box) {
    box.addEventListener("change", function () {
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" + encodeURIComponent(box.dataset.insPublic),
          { method: "PATCH", body: { show_on_public_page: box.checked } });
      }, "Public page visibility updated.");
    });
  });

  view.querySelectorAll("[data-ins-mode]").forEach(function (select) {
    select.addEventListener("change", function () {
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" + encodeURIComponent(select.dataset.insMode),
          { method: "PATCH", body: { certificate_mode: select.value } });
      }, "Certificate mode updated.");
    });
  });
  view.querySelectorAll("[data-ins-directory]").forEach(function (box) {
    box.addEventListener("change", function () {
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" + encodeURIComponent(box.dataset.insDirectory),
          { method: "PATCH", body: { can_see_directory: box.checked } });
      }, "Directory visibility updated.");
    });
  });
  view.querySelectorAll("[data-ins-tokens]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const amountRaw = window.prompt(
        "Tokens to grant to " + btn.dataset.insName +
        " (use a negative number to correct a balance):", "8");
      if (amountRaw === null) return;
      const amount = parseInt(amountRaw, 10);
      if (isNaN(amount) || amount === 0) { window.alert("Enter a non-zero whole number."); return; }
      const note = window.prompt("Note (optional, e.g. payment reference):", "") || "";
      actAndRefresh(async function () {
        await api("/api/admin/instructors/" + encodeURIComponent(btn.dataset.insTokens) + "/tokens",
          { method: "POST", body: { amount: amount, note: note } });
      }, "Tokens updated.");
    });
  });
  view.querySelectorAll("[data-ins-edit]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const name = window.prompt("Instructor name:", btn.dataset.insName);
      if (name === null) return;
      const phone = window.prompt("Phone:", btn.dataset.insPhone);
      if (phone === null) return;
      const genderRaw = window.prompt("Gender (male or female):", btn.dataset.insGender || "");
      if (genderRaw === null) return;
      const gender = genderRaw.trim().toLowerCase();
      if (gender && gender !== "male" && gender !== "female") {
        window.alert("Gender must be male or female.");
        return;
      }
      actAndRefresh(async function () {
        const body = { name: name.trim(), phone: phone.trim() };
        if (gender) body.gender = gender;
        await api("/api/admin/instructors/" + encodeURIComponent(btn.dataset.insEdit),
          { method: "PATCH", body: body });
      }, "Instructor updated.");
    });
  });
}

/**
 * Organization dropdown + "can teach" certificate dropdown that only shows
 * the certificates that organization can give (e.g. AHA -> BLS, CPR/AED).
 * Returns HTML; call wireOrgCertDropdowns(form, organizations) after render.
 */
function orgCertFieldsHtml(organizations) {
  return fieldHtml("Organization *",
      '<select name="organization_id" required data-org-select>' + optionsHtml(
        organizations.map(function (o) {
          return { value: o.id, label: o.display_name +
            (o.short_name && o.name !== o.short_name ? " — " + o.name : "") };
        }), "", "Choose organization…") + "</select>") +
    fieldHtml("Can teach (certificate) *",
      '<select name="certificate_type_id" required data-cert-select>' +
      '<option value="">Choose organization first…</option></select>');
}
function wireOrgCertDropdowns(scope, organizations) {
  const orgSelect = scope.querySelector("[data-org-select]");
  const certSelect = scope.querySelector("[data-cert-select]");
  if (!orgSelect || !certSelect) return;
  orgSelect.addEventListener("change", function () {
    const org = organizations.find(function (o) {
      return String(o.id) === orgSelect.value;
    });
    const types = org ? (org.certificate_types || []).filter(function (x) {
      return x.active;
    }) : [];
    certSelect.innerHTML = types.length
      ? optionsHtml(types.map(function (x) {
          return { value: x.id, label: x.name };
        }), "", "Choose certificate…")
      : '<option value="">This organization has no certificates yet</option>';
  });
}

/* --------------------------- Admin: qualifications ----------------------- */

async function viewAdminQualifications(params, query, seq) {
  setLoading();
  const status = query.get("status") || "pending";
  const results = await Promise.all([
    api("/api/admin/qualifications" + (status ? "?status=" + encodeURIComponent(status) : "")),
    api("/api/admin/instructors?status=active"),
    api("/api/organizations"),
  ]);
  if (!stillCurrent(seq)) return;
  const quals = results[0].items || [];
  const instructors = results[1].items || [];
  const organizations = results[2].items || [];

  const tabs = ["pending", "approved", "rejected", ""].map(function (s) {
    return {
      href: "#/admin/qualifications?status=" + s,
      label: s ? s.charAt(0).toUpperCase() + s.slice(1) : "All",
      active: status === s,
    };
  });

  const rows = quals.map(function (q) {
    const actions = [];
    if (q.has_proof) {
      actions.push('<button type="button" class="btn small ghost" data-qual-proof="' + esc(q.id) +
        '" data-qual-file="' + esc(q.proof_filename || "proof") + '">Download proof</button>');
    }
    if (q.status === "pending") {
      actions.push('<button type="button" class="btn small" data-qual-approve="' + esc(q.id) + '">Approve</button>');
      actions.push('<button type="button" class="btn small danger-ghost" data-qual-reject="' + esc(q.id) + '">Reject</button>');
    }
    return "<tr>" +
      "<td><strong>" + esc(q.instructor_name) + "</strong></td>" +
      "<td>" + esc(q.type_name) + "</td>" +
      "<td>" + esc(q.organization || "—") + "</td>" +
      "<td>" + esc(fmtDate(q.expiry_date)) + "</td>" +
      "<td>" + statusBadge(q.status) +
        (q.admin_note ? '<br><span class="muted small">' + esc(q.admin_note) + "</span>" : "") + "</td>" +
      "<td>" + esc(fmtDate(q.created_at)) + "</td>" +
      '<td><div class="btn-row">' + actions.join("") + "</div></td></tr>";
  }).join("");

  setView(pageHead("Qualifications") + tabsHtml(tabs) +
        listSectionHtml("Qualifications", quals.length,
      quals.length
        ? '<div class="table-wrap"><table><thead><tr><th>Instructor</th><th>Type</th>' +
          "<th>Organization</th><th>Expires</th><th>Status</th><th>Submitted</th><th>Actions</th>" +
          "</tr></thead><tbody>" + rows + "</tbody></table></div>"
        : '<p class="muted">No qualifications in this list yet. Assign one below.</p>',
      { addLabel: "Assign qualification",
        searchPlaceholder: "Search instructor, certificate or organization…" }) +
    addSectionHtml("Assign what an instructor can teach",
      '<p class="muted small">Creates an approved qualification immediately, no proof needed. ' +
      "Pick the organization first — the certificate list only shows what that " +
      "organization can give. An instructor can teach for multiple organizations: " +
      "assign one qualification per organization/certificate (for example BLS " +
      "under the AHA and First Aid under the Red Cross).</p>" +
      '<form id="assign-qual-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Instructor *",
          '<select name="instructor_id" required>' + optionsHtml(
            instructors.map(function (i) { return { value: i.id, label: i.name + " (" + i.email + ")" }; }),
            "", "Choose instructor…") + "</select>") +
        orgCertFieldsHtml(organizations) +
        fieldHtml("Qualification expiry", inputHtml("expiry_date", "date")) +
      "</div>" +
      '<button type="submit" class="btn">Assign qualification</button></form>', !quals.length) +
    '<section class="card"><h2>What is a qualification?</h2>' +
      '<p class="muted small">' + esc(QUALIFICATIONS_HELP) + "</p></section>");
  wireOrgCertDropdowns(document.getElementById("assign-qual-form"), organizations);
  bindForm(document.getElementById("assign-qual-form"), async function (form) {
    const data = collect(form);
    data.instructor_id = idValue(data.instructor_id);
    data.certificate_type_id = idValue(data.certificate_type_id);
    await api("/api/admin/qualifications", { method: "POST", body: data });
    flash("Qualification assigned.");
    route();
  });

  const view = document.getElementById("view");
  view.querySelectorAll("[data-qual-proof]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      try {
        await downloadProof(btn.dataset.qualProof, btn.dataset.qualFile);
      } catch (err) {
        window.alert(err.message);
      }
    });
  });
  function qualDecision(attr, path, confirmMsg, doneMsg) {
    view.querySelectorAll("[" + attr + "]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (confirmMsg && !confirmAction(confirmMsg)) return;
        const note = window.prompt("Admin note (optional):", "");
        if (note === null) return;
        actAndRefresh(async function () {
          await api("/api/admin/qualifications/" +
            encodeURIComponent(btn.getAttribute(attr)) + path,
            { method: "POST", body: note ? { admin_note: note } : {} });
        }, doneMsg);
      });
    });
  }
  qualDecision("data-qual-approve", "/approve", null, "Qualification approved.");
  qualDecision("data-qual-reject", "/reject",
    "Reject this qualification?", "Qualification rejected.");
}

/* --------------------------- Admin: organizations ------------------------ */

async function viewAdminOrganizations(params, query, seq) {
  setLoading();
  const results = await Promise.all([
    api("/api/organizations?all=1"),
    api("/api/certificate-types?all=1"),
  ]);
  if (!stillCurrent(seq)) return;
  const organizations = results[0].items || [];
  const types = results[1].items || [];

  const cards = organizations.map(function (org) {
    const checks = types.map(function (type) {
      const checked = (org.certificate_type_ids || []).includes(type.id);
      return '<label class="checkbox-row"><input type="checkbox" ' +
        'data-org-cert="' + esc(org.id) + '" value="' + esc(type.id) + '"' +
        (checked ? " checked" : "") + "> " + esc(type.name) +
        (type.active ? "" : ' <span class="muted small">(inactive)</span>') +
        "</label>";
    }).join("");
    const orgTypes = (org.certificate_types || []).filter(function (x) { return x.active; });
    const ruleRows = (org.implications || []).map(function (rule, idx) {
      return '<div class="list-item"><div class="main"><strong>' +
        esc(rule.from_name) + " → " + esc(rule.to_name) + "</strong>" +
        '<p class="muted small">Qualifying for ' + esc(rule.from_name) +
        " under " + esc(org.display_name) + " also qualifies for " +
        esc(rule.to_name) + ".</p></div>" +
        '<button type="button" class="btn small danger-ghost" data-rule-remove="' +
        esc(org.id) + '" data-rule-index="' + idx + '">Remove rule</button></div>';
    }).join("");
    const typeOptions = orgTypes.map(function (x) {
      return { value: x.id, label: x.name };
    });
    const isFls = org.name === "First LifeSavers";
    return '<section class="card" data-search-item><h2>' + esc(org.display_name) +
      (isFls ? ' <span class="badge red">Our own certificates</span>' : "") +
      (org.short_name && org.name !== org.short_name
        ? ' <span class="muted small">' + esc(org.name) + "</span>" : "") +
      (org.active ? "" : ' <span class="badge amber">Inactive</span>') + "</h2>" +
      (isFls
        ? '<p class="muted small"><strong>First LifeSavers holds its ' +
          "own certificates</strong>, the same way the Red Cross and " +
          "the AHA hold theirs. Tick the certificates First " +
          "LifeSavers holds — instructors qualified under First " +
          "LifeSavers teach and issue these through First " +
          "LifeSavers.</p>"
        : '<p class="muted small">Certificates this organization can give — ' +
          "instructors can only be qualified for these under " +
          esc(org.display_name) + ":</p>") + checks +
      '<div class="btn-row" style="margin-top:.8rem">' +
      '<button type="button" class="btn small" data-org-save="' + esc(org.id) +
        '">Save certificates</button>' +
      '<button type="button" class="btn small ghost" data-org-toggle="' + esc(org.id) +
        '" data-org-active="' + (org.active ? "1" : "0") + '">' +
        (org.active ? "Deactivate" : "Reactivate") + "</button>" +
      "</div>" +
      '<h3 style="margin-top:1.2rem">Included qualifications (stages)</h3>' +
      '<p class="muted small">The stages of this organization — rules ' +
      'like “BLS also qualifies for Heartsaver”: ' +
      "an instructor qualified for the first certificate under " +
      esc(org.display_name) + " can also teach and issue the second, with no " +
      "separate qualification needed.</p>" +
      (ruleRows || '<p class="muted small">No rules yet for this organization.</p>') +
      '<form class="form-grid" data-rule-form="' + esc(org.id) + '" novalidate>' +
        fieldHtml("Qualifying for…",
          '<select name="from_certificate_type_id" required>' +
          optionsHtml(typeOptions, "", "Choose certificate…") + "</select>") +
        fieldHtml("…also qualifies for",
          '<select name="to_certificate_type_id" required>' +
          optionsHtml(typeOptions, "", "Choose certificate…") + "</select>") +
        '<div class="field"><label>&nbsp;</label>' +
        '<button type="submit" class="btn small secondary">Add rule</button></div>' +
      "</form></section>";
  }).join("");

  setView(pageHead("Organizations") +
    listScopeHtml("Organizations", organizations.length,
      cards || '<section class="card"><p class="muted">No organizations yet. Add the first one below.</p></section>',
      { addLabel: "Add organization",
        searchPlaceholder: "Search organization or certificate…" }) +
    addSectionHtml("Add organization",
      '<form id="add-org-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Organization name *",
          inputHtml("name", "text", "", ' required placeholder="American Heart Association"')) +
        fieldHtml("Short name", inputHtml("short_name", "text", "", ' placeholder="AHA"')) +
      "</div>" +
      '<button type="submit" class="btn">Add organization</button></form>', !organizations.length) +
    '<section class="card"><h2>Organizations &amp; their certificates</h2>' +
    '<p class="muted small">An organization is who the instructor is certified ' +
    "under — for example the AHA or the Red Cross. Select which certificates " +
    "each organization can give. When you assign what an instructor can teach, " +
    "the certificate dropdown only shows that organization's certificates " +
    "(for example BLS under the AHA, First Aid under the Red Cross). " +
    "One instructor can teach for multiple organizations. " +
    "<strong>First LifeSavers is one of these organizations</strong>: " +
    "we hold our own certificates, the same way the Red Cross does. " +
    "In the First LifeSavers card above, tick which certificates " +
    "First LifeSavers holds and set its stages. Under each " +
    "organization you can set included qualifications (stages) — " +
    "for example, BLS under First LifeSavers (or under the AHA) " +
    "also qualifies an instructor for Heartsaver.</p></section>");
  bindForm(document.getElementById("add-org-form"), async function (form) {
    await api("/api/admin/organizations", { method: "POST", body: collect(form) });
    flash("Organization added. Now select its certificates in its card above.");
    route();
  });
  const view = document.getElementById("view");
  view.querySelectorAll("[data-org-save]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const orgId = btn.getAttribute("data-org-save");
      const ids = Array.from(
        view.querySelectorAll('[data-org-cert="' + orgId + '"]:checked')
      ).map(function (box) { return Number(box.value); });
      actAndRefresh(async function () {
        await api("/api/admin/organizations/" + encodeURIComponent(orgId),
          { method: "PATCH", body: { certificate_type_ids: ids } });
      }, "Certificates saved for this organization.");
    });
  });
  function saveImplications(orgId, rules, message) {
    return actAndRefresh(async function () {
      await api("/api/admin/organizations/" + encodeURIComponent(orgId),
        { method: "PATCH", body: { implications: rules } });
    }, message);
  }
  view.querySelectorAll("[data-rule-form]").forEach(function (form) {
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      const orgId = form.getAttribute("data-rule-form");
      const org = organizations.find(function (o) {
        return String(o.id) === String(orgId);
      });
      const data = collect(form);
      const fromId = Number(data.from_certificate_type_id);
      const toId = Number(data.to_certificate_type_id);
      if (!fromId || !toId) { window.alert("Choose both certificates."); return; }
      if (fromId === toId) {
        window.alert("A certificate cannot imply itself.");
        return;
      }
      const rules = (org.implications || []).map(function (r) {
        return {
          from_certificate_type_id: r.from_certificate_type_id,
          to_certificate_type_id: r.to_certificate_type_id,
        };
      });
      if (rules.some(function (r) {
        return r.from_certificate_type_id === fromId &&
          r.to_certificate_type_id === toId;
      })) {
        window.alert("That rule already exists.");
        return;
      }
      rules.push({
        from_certificate_type_id: fromId, to_certificate_type_id: toId,
      });
      saveImplications(orgId, rules, "Rule added.");
    });
  });
  view.querySelectorAll("[data-rule-remove]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const orgId = btn.getAttribute("data-rule-remove");
      const org = organizations.find(function (o) {
        return String(o.id) === String(orgId);
      });
      const rules = (org.implications || [])
        .filter(function (r, idx) {
          return idx !== Number(btn.dataset.ruleIndex);
        })
        .map(function (r) {
          return {
            from_certificate_type_id: r.from_certificate_type_id,
            to_certificate_type_id: r.to_certificate_type_id,
          };
        });
      if (!confirmAction("Remove this included-qualification rule?")) return;
      saveImplications(orgId, rules, "Rule removed.");
    });
  });
  view.querySelectorAll("[data-org-toggle]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const makeActive = btn.dataset.orgActive !== "1";
      actAndRefresh(async function () {
        await api("/api/admin/organizations/" +
          encodeURIComponent(btn.getAttribute("data-org-toggle")),
          { method: "PATCH", body: { active: makeActive } });
      }, makeActive ? "Organization reactivated." : "Organization deactivated.");
    });
  });
}

/* ------------------------- Admin: certificate types ---------------------- */

async function viewAdminCertTypes(params, query, seq) {
  setLoading();
  const data = await api("/api/certificate-types?all=1");
  if (!stillCurrent(seq)) return;
  const types = data.items || [];
  const editId = query.get("edit") || "";
  const editing = types.find(function (t) { return String(t.id) === editId; }) || null;

  const rows = types.map(function (t) {
    return "<tr><td><strong>" + esc(t.name) + "</strong>" +
        (t.description ? '<br><span class="muted small">' + esc(t.description) + "</span>" : "") + "</td>" +
      "<td>" + esc(t.code || "—") + "</td>" +
      "<td>" + esc(t.validity_months) + " months</td>" +
      "<td>" + (t.active
        ? '<span class="badge green">Active</span>'
        : '<span class="badge gray">Inactive</span>') + "</td>" +
      '<td><div class="btn-row">' +
        '<a class="btn small ghost" href="#/admin/certificate-types?edit=' + esc(t.id) + '">Edit</a>' +
        '<button type="button" class="btn small ' + (t.active ? "danger-ghost" : "secondary") +
          '" data-type-toggle="' + esc(t.id) + '" data-type-active="' + (t.active ? "1" : "0") + '">' +
          (t.active ? "Deactivate" : "Reactivate") + "</button>" +
      "</div></td></tr>";
  }).join("");

  setView(pageHead("Certificate types") +
        listSectionHtml("Certificate types", types.length,
      types.length
        ? '<div class="table-wrap"><table><thead><tr><th>Name</th><th>Code</th>' +
          "<th>Validity</th><th>Status</th><th>Actions</th></tr></thead><tbody>" +
          rows + "</tbody></table></div>"
        : '<p class="muted">No certificate types yet. Add the first one below.</p>',
      { addLabel: "Add certificate type",
        searchPlaceholder: "Search name or code…" }) +
        addSectionHtml(editing ? "Edit certificate type" : "Add certificate type",
      '<form id="type-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Name *", inputHtml("name", "text", editing ? editing.name : "", " required"),
          "e.g. CPR/AED, BLS, First Aid") +
        fieldHtml("Code", inputHtml("code", "text", editing ? editing.code : "")) +
        fieldHtml("Validity (months) *",
          inputHtml("validity_months", "number", editing ? editing.validity_months : 24, ' required min="1"')) +
        fieldHtml("Description", inputHtml("description", "text", editing ? editing.description : "")) +
      "</div>" +
      '<div class="btn-row"><button type="submit" class="btn">' +
        (editing ? "Save changes" : "Add type") + "</button>" +
        (editing ? '<a class="btn ghost" href="#/admin/certificate-types">Cancel edit</a>' : "") +
      "</div></form>", !!editing || !types.length));
  bindForm(document.getElementById("type-form"), async function (form) {
    const data = collect(form, true);
    data.validity_months = Number(data.validity_months);
    if (editing) {
      await api("/api/admin/certificate-types/" + encodeURIComponent(editing.id),
        { method: "PATCH", body: data });
      flash("Certificate type saved.");
      location.hash = "#/admin/certificate-types";
    } else {
      await api("/api/admin/certificate-types", { method: "POST", body: data });
      flash("Certificate type added.");
    }
    route();
  });

  document.getElementById("view").querySelectorAll("[data-type-toggle]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const makeActive = btn.dataset.typeActive !== "1";
      if (!makeActive && !confirmAction(
        "Deactivate this certificate type? Instructors won't be able to issue it.")) return;
      actAndRefresh(async function () {
        await api("/api/admin/certificate-types/" + encodeURIComponent(btn.dataset.typeToggle),
          { method: "PATCH", body: { active: makeActive } });
      }, makeActive ? "Type reactivated." : "Type deactivated.");
    });
  });
}

/* ----------------------------- Admin: email ------------------------------ */

async function viewAdminEmails(params, query, seq) {
  setLoading();
  const status = query.get("status") || "";
  const data = await api("/api/admin/emails" +
    (status ? "?status=" + encodeURIComponent(status) : ""));
  if (!stillCurrent(seq)) return;
  const emails = Array.isArray(data) ? data : (data.items || []);
  const emailInfo = data.email || {};
  const counts = emailInfo.counts || {};
  const gmailOn = !!emailInfo.gmail_configured;

  const tabs = ["", "queued", "sent", "failed"].map(function (s) {
    return {
      href: "#/admin/emails" + (s ? "?status=" + s : ""),
      label: s ? s.charAt(0).toUpperCase() + s.slice(1) : "All",
      active: status === s,
    };
  });

  const rows = emails.map(function (e) {
    return "<tr><td>" + esc(e.to_email) + "</td>" +
      "<td>" + esc(e.subject) +
        (e.body_preview ? '<br><span class="muted small">' + esc(e.body_preview) + "</span>" : "") + "</td>" +
      "<td>" + statusBadge(e.status) +
        (e.error ? '<br><span class="small" style="color:var(--red)">' + esc(e.error) + "</span>" : "") + "</td>" +
      "<td>" + esc(e.provider || "—") + "</td>" +
      "<td>" + esc(fmtDateTime(e.created_at)) + "</td>" +
      "<td>" + esc(e.sent_at ? fmtDateTime(e.sent_at) : "—") + "</td></tr>";
  }).join("");

  const statusCard =
    '<section class="card"><h2>Gmail sending</h2>' +
    (gmailOn
      ? '<div class="alert success">Gmail connected — portal emails are ' +
        "sent by Gmail through your Google Sheet Apps Script, and every " +
        "send is logged in the sheet.</div>"
      : '<div class="alert info"><strong>Gmail not connected yet.</strong> ' +
        "Emails are queued safely below and will send once Gmail is " +
        "connected. Sender name will be “First LifeSavers”.</div>") +
    '<div class="grid stats">' +
      statCard("Queued", counts.queued || 0) +
      statCard("Sent", counts.sent || 0) +
      statCard("Failed", counts.failed || 0, null, (counts.failed || 0) > 0) +
    "</div>" +
    '<form id="test-email-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Send a test email to",
          inputHtml("to", "email", state.user.email || "", " required")) +
      "</div>" +
      '<div class="btn-row"><button type="submit" class="btn secondary">' +
        "Send test email</button></div></form>" +
    '<details style="margin-top:1rem"><summary><strong>' +
      "How to connect Gmail (one-time setup)</strong></summary>" +
      '<ol class="small" style="line-height:1.7">' +
      "<li>Create a Google Sheet named <strong>First LifeSavers Email Log</strong> " +
        "in the Gmail account that should send the emails.</li>" +
      "<li>Extensions → Apps Script: paste <code>Code.gs</code> from the " +
        "<code>google-apps-script</code> folder in the portal repository, " +
        "then run <code>setupSheet</code> once.</li>" +
      "<li>Project Settings → Script Properties: add <code>EMAIL_SECRET</code> " +
        "with a long random value you make up.</li>" +
      "<li>Deploy → New deployment → Web app (Execute as: Me, Who has " +
        "access: Anyone). Copy the Web app URL.</li>" +
      "<li>GitHub repo → Settings → Secrets and variables → Actions: add " +
        "<code>GMAIL_SCRIPT_URL</code> (the URL) and " +
        "<code>GMAIL_SCRIPT_SECRET</code> (the same secret). Never paste " +
        "the secret in chat.</li>" +
      "<li>Run the deploy workflow (Actions → Deploy portal), then come " +
        "back here and send a test email.</li></ol>" +
      '<p class="hint muted small">Full click-by-click steps are in ' +
      "<code>google-apps-script/README.md</code> in the repository. " +
      "Gmail quota: about 500 recipients/day on a free Gmail account, " +
      "about 1,500–2,000/day on Google Workspace.</p></details></section>";

  setView(pageHead("Email outbox",
      '<button type="button" class="btn" id="process-emails">Send queued emails now</button>') +
    statusCard +
    tabsHtml(tabs) +
    listSectionHtml("Emails", emails.length,
      emails.length
        ? '<div class="table-wrap"><table><thead><tr><th>To</th><th>Subject</th>' +
          "<th>Status</th><th>Provider</th><th>Queued</th><th>Sent</th></tr></thead><tbody>" +
          rows + "</tbody></table></div>"
        : '<p class="muted">No emails in this list.</p>',
      { searchPlaceholder: "Search email, subject or status…" }));

  document.getElementById("process-emails").addEventListener("click", function (ev) {
    ev.target.disabled = true;
    actAndRefresh(async function () {
      const res = await api("/api/admin/emails/process", { method: "POST", body: {} });
      flash(res.message ||
        ("Email processing done: " + (res.sent || 0) + " sent, " +
          (res.failed || 0) + " failed, " + (res.skipped || 0) + " skipped."));
    });
  });
  bindForm(document.getElementById("test-email-form"), async function (form) {
    const res = await api("/api/admin/emails/test",
      { method: "POST", body: collect(form) });
    flash(res.message || "Test email queued.");
    route();
  });
}

/* ------------------------- Instructor: qualifications -------------------- */

async function viewMyQualifications(params, query, seq) {
  setLoading();
  const results = await Promise.all([
    api("/api/my/qualifications"),
    api("/api/organizations"),
  ]);
  if (!stillCurrent(seq)) return;
  const quals = results[0].items || [];
  const impliedQuals = results[0].implied_items || [];
  const organizations = results[1].items || [];

  // Group by organization: one instructor can teach for several
  // organizations (e.g. BLS under the AHA and First Aid under Red Cross).
  const byOrg = new Map();
  quals.forEach(function (q) {
    const org = q.organization || "Other";
    if (!byOrg.has(org)) byOrg.set(org, []);
    byOrg.get(org).push(q);
  });
  impliedQuals.forEach(function (q) {
    const org = q.organization || "Other";
    if (!byOrg.has(org)) byOrg.set(org, []);
    byOrg.get(org).push(q);
  });
  const groupedHtml = [...byOrg.entries()].map(function (entry) {
    const org = entry[0];
    const rows = entry[1].map(function (q) {
      if (q.implied) {
        return "<tr><td><strong>" + esc(q.type_name) + "</strong> " +
          '<span class="badge navy">Included with ' + esc(q.included_with) +
          "</span></td>" +
          "<td>—</td>" +
          "<td>" + statusBadge("approved") +
          '<br><span class="muted small">No separate proof ' +
          "needed.</span></td>" +
          "<td>—</td></tr>";
      }
      const days = daysUntil(q.expiry_date);
      const expiryNote = q.status === "approved" && days !== null && days < 0
        ? ' <span class="badge red">Expired</span>'
        : q.status === "approved" && days !== null && days <= 90
          ? ' <span class="badge amber">Expires in ' + esc(days) + "d</span>" : "";
      return "<tr><td><strong>" + esc(q.type_name) + "</strong></td>" +
        "<td>" + esc(fmtDate(q.expiry_date)) + expiryNote + "</td>" +
        "<td>" + statusBadge(q.status) +
          (q.admin_note ? '<br><span class="muted small">' + esc(q.admin_note) + "</span>" : "") + "</td>" +
        "<td>" + esc(fmtDate(q.created_at)) + "</td></tr>";
    }).join("");
    return "<h3>" + esc(org) + "</h3>" +
      '<div class="table-wrap"><table><thead><tr><th>Can teach</th>' +
      "<th>Expires</th><th>Status</th><th>Submitted</th></tr></thead><tbody>" +
      rows + "</tbody></table></div>";
  }).join("");

  setView(pageHead("My qualifications") +
        listSectionHtml("Your qualifications by organization", quals.length + impliedQuals.length,
      byOrg.size
        ? groupedHtml
        : '<p class="muted">No qualifications yet. Submit your first one below.</p>',
      { addLabel: "Add a qualification",
        searchPlaceholder: "Search certificate or organization…" }) +
    addSectionHtml("Add a qualification",
      '<p class="muted small">You can teach for multiple organizations — ' +
      "add one qualification per organization/certificate (for example BLS " +
      "under the AHA and First Aid under the Red Cross). Choose the " +
      "organization, then the certificate you can teach under it, and upload " +
      "proof of your instructor certification (PDF, JPG, PNG or WebP, up to " +
      "8 MB). An admin approves it before you can issue that certificate type.</p>" +
      '<form id="qual-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        orgCertFieldsHtml(organizations) +
        fieldHtml("Qualification expiry", inputHtml("expiry_date", "date")) +
        fieldHtml("Proof file *",
          '<input type="file" name="proof" required accept=".pdf,.jpg,.jpeg,.png,.webp">') +
      "</div>" +
      '<button type="submit" class="btn">Submit for approval</button></form>', !byOrg.size) +
    '<section class="card"><h2>What is a qualification?</h2>' +
      '<p class="muted small">' + esc(QUALIFICATIONS_HELP) + "</p></section>");
  wireOrgCertDropdowns(document.getElementById("qual-form"), organizations);
  bindForm(document.getElementById("qual-form"), async function (form) {
    const fileInput = form.querySelector('input[name="proof"]');
    if (!fileInput.files.length) throw new Error("Please attach a proof file.");
    if (fileInput.files[0].size > 8 * 1024 * 1024) {
      throw new Error("Proof file is larger than 8 MB.");
    }
    const formData = new FormData(form);
    // Drop empty optional fields so the API doesn't see blank strings.
    if (!formData.get("expiry_date")) formData.delete("expiry_date");
    await api("/api/my/qualifications", { method: "POST", formData: formData });
    flash("Qualification submitted. An admin will review it.");
    route();
  });
}

/* ------------------------------ Instructor: tokens ----------------------- */

async function viewTokens(params, query, seq) {
  setLoading();
  const data = await api("/api/my/tokens");
  if (!stillCurrent(seq)) return;
  saveUser(Object.assign({}, state.user,
    { token_balance: data.balance, certificate_mode: data.mode }));
  const ledger = data.items || [];
  const rows = ledger.map(function (entry) {
    const delta = Number(entry.delta);
    return "<tr><td>" + esc(fmtDateTime(entry.created_at)) + "</td>" +
      '<td><strong style="color:' + (delta >= 0 ? "var(--green)" : "var(--red)") + '">' +
        esc((delta > 0 ? "+" : "") + delta) + "</strong></td>" +
      "<td>" + esc(entry.reason || "—") + "</td>" +
      "<td>" + esc(entry.certificate_id || "—") + "</td></tr>";
  }).join("");

  setView(pageHead("Tokens") +
    
    '<div class="grid stats">' +
      statCard("Token balance", data.balance) +
      statCard("Certificate mode", data.mode === "tokens" ? "Tokens (1 per certificate)" : "Free") +
    "</div>" +
        listSectionHtml("Token history", ledger.length,
      ledger.length
        ? '<div class="table-wrap"><table><thead><tr><th>When</th><th>Change</th>' +
          "<th>Reason</th><th>Certificate</th></tr></thead><tbody>" + rows + "</tbody></table></div>"
        : '<p class="muted">No token activity yet.</p>',
      { addLabel: data.mode === "tokens" ? "Request tokens" : "",
        searchPlaceholder: "Search reason or certificate…" }) +
        (data.mode === "tokens"
      ? addSectionHtml("Request more tokens",
        '<form id="token-request-form" novalidate><div class="alert" role="alert"></div>' +
        '<div class="form-grid">' +
          fieldHtml("How many tokens?", inputHtml("amount", "number", 8, ' required min="1"')) +
          fieldHtml("Note", inputHtml("note", "text", "", ' placeholder="e.g. paid by Zelle"')) +
        "</div>" +
        '<button type="submit" class="btn">Send request to admin</button></form>')
      : '<div class="alert info">Your account is in free mode — issuing certificates ' +
        "doesn't use tokens.</div>"));
  const form = document.getElementById("token-request-form");
  if (form) {
    bindForm(form, async function (f) {
      const data2 = collect(f);
      data2.amount = Number(data2.amount);
      await api("/api/my/tokens/request", { method: "POST", body: data2 });
      f.reset();
      return "Request sent. The admin will add tokens after payment.";
    });
  }
}

/* -------------------------------- Directory ------------------------------ */

async function viewDirectory(params, query, seq) {
  setLoading();
  let data;
  try {
    data = await api("/api/directory");
  } catch (err) {
    if (!stillCurrent(seq)) return;
    if (err.status === 403) {
      setView(pageHead("Instructor directory") +
        emptyHtml("Directory not available",
          "The admin hasn't enabled directory access for your account."));
      return;
    }
    throw err;
  }
  if (!stillCurrent(seq)) return;
  const people = data.items || [];
  const cards = people.map(function (p) {
    const quals = (p.qualifications || []).map(function (q) {
      return '<span class="badge navy">' + esc(qualSummaryLabel(q)) + "</span>";
    }).join(" ");
    return '<article class="card" style="margin-bottom:0" data-search-item>' +
      '<div class="instructor-head">' + avatarHtml(p) +
      "<div><h3>" + esc(p.name) +
      (p.role === "admin" ? ' <span class="badge navy">Admin</span>' : "") + "</h3>" +
      '<p class="muted small">' + esc(genderLabel(p.gender)) +
      (p.phone ? "<br>" + esc(p.phone) : "") + "</p></div></div>" +
      "<p>" + (quals || '<span class="muted small">No approved qualifications listed.</span>') + "</p></article>";
  }).join("");
  setView(pageHead("Instructor directory") +
    listScopeHtml("Instructors", people.length,
      people.length
        ? '<div class="grid cols-3">' + cards + "</div>"
        : emptyHtml("No instructors listed", "Nobody is in the directory yet."),
      { searchPlaceholder: "Search name, phone or qualification…" }));
}

/* --------------------------------- Students ------------------------------ */

async function viewStudents(params, query, seq) {
  setLoading();
  const isAdmin = state.user.role === "admin";
  const requests = [api("/api/students")];
  if (isAdmin) requests.push(api("/api/admin/instructors?status=active"));
  const results = await Promise.all(requests);
  if (!stillCurrent(seq)) return;
  const students = results[0].items || [];
  const instructors = isAdmin ? (results[1].items || []) : [];

  const rows = students.map(function (s) {
    return "<tr><td><strong>" + esc(s.name) + "</strong></td>" +
      "<td>" + esc(s.email || "—") + "</td>" +
      "<td>" + esc(s.phone || "—") + "</td>" +
      (isAdmin ? "<td>" + esc(s.instructor_name || "—") + "</td>" : "") +
      "<td>" + esc(fmtDate(s.created_at)) + "</td>" +
      "<td>" + (s.has_account
        ? '<span class="badge green">Has account</span>'
        : '<span class="badge amber">Invite pending</span>') + "</td>" +
      '<td><div class="btn-row">' +
        '<a class="btn small ghost" href="#/students/' + esc(s.id) + '">Open</a>' +
        '<button type="button" class="btn small secondary" data-student-invite="' +
          esc(s.id) + '">' + (s.has_account ? "Email sign-in link" : "Resend invite") +
        "</button></div></td></tr>";
  }).join("");

  setView(pageHead(isAdmin ? "Students" : "My students",
      '<a class="btn" href="#/issue">Issue certificate</a>') +
        listSectionHtml(isAdmin ? "Students" : "My students", students.length,
      students.length
        ? '<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th>' +
          (isAdmin ? "<th>Instructor</th>" : "") +
          "<th>Added</th><th>Account</th><th></th></tr></thead><tbody>" + rows + "</tbody></table></div>"
        : '<p class="muted">No students found. Add the first one below.</p>',
      { addLabel: "Add student",
        searchPlaceholder: "Search name, email or phone…" }) +
    addSectionHtml("Add student",
      '<form id="add-student-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Full name *", inputHtml("name", "text", "", " required")) +
        fieldHtml("Email", inputHtml("email", "email")) +
        fieldHtml("Phone", inputHtml("phone", "tel")) +
        (isAdmin
          ? fieldHtml("Owning instructor",
              '<select name="instructor_id">' + optionsHtml(
                instructors.map(function (i) { return { value: i.id, label: i.name }; }),
                "", "None (admin)") + "</select>")
          : "") +
      "</div>" +
      '<button type="submit" class="btn">Add student</button></form>', !students.length));
  bindForm(document.getElementById("add-student-form"), async function (form) {
    const data = collect(form);
    if (data.instructor_id) data.instructor_id = idValue(data.instructor_id);
    const res = await api("/api/students", { method: "POST", body: data });
    flash("Student added. An invite email was queued for them.");
    if (res.item && res.item.id) location.hash = "#/students/" + res.item.id;
    route();
  });
  document.getElementById("view")
    .querySelectorAll("[data-student-invite]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        actAndRefresh(async function () {
          const res = await api("/api/students/" +
            encodeURIComponent(btn.dataset.studentInvite) + "/invite",
            { method: "POST", body: {} });
          flash(res.message || "Invite email queued.");
        });
      });
    });
}

async function viewStudentDetail(params, query, seq) {
  setLoading();
  const id = params[0];
  const data = await api("/api/students/" + encodeURIComponent(id));
  if (!stillCurrent(seq)) return;
  const s = data.item || {};
  const certs = data.certificates || [];
  const notes = data.notes || [];
  const classes = data.classes || [];

  const notesHtml = notes.length
    ? notes.map(function (n) {
        return '<div class="list-item"><div class="main"><p>' + esc(n.body) + "</p>" +
          '<p class="muted small">' + esc(n.author_name || "") + " · " +
          esc(fmtDateTime(n.created_at)) + "</p></div></div>";
      }).join("")
    : '<p class="muted">No notes yet.</p>';

  const classesHtml = classes.length
    ? classes.map(function (cl) {
        return '<div class="list-item"><div class="main"><strong>' + esc(cl.title) +
          '</strong><br><span class="muted small">' + esc(fmtDateTime(cl.starts_at)) +
          (cl.location ? " · " + esc(cl.location) : "") + "</span></div>" +
          statusBadge(cl.status) + "</div>";
      }).join("")
    : '<p class="muted">Not enrolled in any classes.</p>';

  setView(pageHead(s.name || "Student",
      '<a class="btn" href="#/issue?student_id=' + esc(s.id) + '">Issue certificate</a>' +
      '<a class="btn ghost" href="#/students">All students</a>') +
    '<div class="grid cols-2">' +
    '<section class="card"><h2>Details</h2>' +
      '<form id="edit-student-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Full name", inputHtml("name", "text", s.name, " required")) +
      fieldHtml("Email", inputHtml("email", "email", s.email)) +
      fieldHtml("Phone", inputHtml("phone", "tel", s.phone)) +
      '<button type="submit" class="btn secondary">Save details</button></form>' +
      '<dl class="kv" style="margin-top:1rem">' +
        (s.instructor_name ? "<dt>Instructor</dt><dd>" + esc(s.instructor_name) + "</dd>" : "") +
        "<dt>Student account</dt><dd>" +
          (s.has_account ? "Has an account (See my certificates)"
            : "No account yet — invite by email") + "</dd>" +
        "<dt>Added</dt><dd>" + esc(fmtDate(s.created_at)) + "</dd></dl>" +
      '<button type="button" class="btn secondary" id="student-invite-btn">' +
        (s.has_account ? "Email sign-in link" : "Send / resend invite email") +
      "</button></section>" +
    '<section class="card"><h2>Notes</h2>' + notesHtml +
      '<form id="note-form" novalidate style="margin-top:1rem"><div class="alert" role="alert"></div>' +
      fieldHtml("Add a note", '<textarea name="body" required placeholder="e.g. Needs evening class, paid in full…"></textarea>') +
      '<button type="submit" class="btn">Add note</button></form></section>' +
    "</div>" +
    '<section class="card"><h2>Certificates</h2>' +
      certificatesTable(certs, { canManage: true, showInstructor: state.user.role === "admin" }) +
    "</section>" +
    '<section class="card"><h2>Classes</h2>' + classesHtml + "</section>");

  bindForm(document.getElementById("edit-student-form"), async function (form) {
    await api("/api/students/" + encodeURIComponent(id),
      { method: "PATCH", body: collect(form, true) });
    flash("Student details saved.");
    route();
  });
  document.getElementById("student-invite-btn")
    .addEventListener("click", function () {
      actAndRefresh(async function () {
        const res = await api("/api/students/" + encodeURIComponent(id) +
          "/invite", { method: "POST", body: {} });
        flash(res.message || "Invite email queued.");
      });
    });
  bindForm(document.getElementById("note-form"), async function (form) {
    await api("/api/students/" + encodeURIComponent(id) + "/notes",
      { method: "POST", body: collect(form) });
    flash("Note added.");
    route();
  });
  wireCertActions(document.getElementById("view"));
}

/* --------------------------- Issue certificate --------------------------- */
/* Instructor: type limited to approved, unexpired qualifications; token
   rules apply. Admin (who also acts as an instructor with the same login):
   ALL active types, no qualification limit, no tokens shown or deducted. */

async function viewIssueCertificate(params, query, seq) {
  setLoading();
  const isAdmin = state.user.role === "admin";
  const requests = [api("/api/students")];
  if (isAdmin) {
    requests.push(api("/api/certificate-types"));
  } else {
    requests.push(api("/api/my/qualifications"), api("/api/my/tokens"));
  }
  const results = await Promise.all(requests);
  if (!stillCurrent(seq)) return;
  const students = results[0].items || [];

  let typeOptions = [];
  let tokenNote = "";
  if (isAdmin) {
    typeOptions = (results[1].items || []).map(function (t) {
      return { value: t.id, label: t.name };
    });
    tokenNote = '<div class="alert info">Admin issuing: every active certificate ' +
      "type is available and no tokens are used.</div>";
  } else {
    const quals = (results[1].items || []).filter(function (q) {
      const days = daysUntil(q.expiry_date);
      return q.status === "approved" && (days === null || days >= 0);
    }).concat((results[1].implied_items || []).map(function (q) {
      return {
        certificate_type_id: q.certificate_type_id || q.to_certificate_type_id,
        type_name: q.type_name, organization: q.organization,
        status: "approved", expiry_date: null,
      };
    }).filter(function (q) { return q.certificate_type_id; }));
    const seen = {};
    quals.forEach(function (q) {
      if (!seen[q.certificate_type_id]) {
        seen[q.certificate_type_id] = true;
        typeOptions.push({
          value: q.certificate_type_id,
          label: q.type_name + (q.organization ? " (" + q.organization + ")" : ""),
        });
      }
    });
    const tokens = results[2];
    tokenNote = tokens.mode === "tokens"
      ? '<div class="alert ' + (tokens.balance > 0 ? "info" : "error") + '">' +
        "Token balance: <strong>" + esc(tokens.balance) + "</strong> — issuing uses 1 token." +
        (tokens.balance > 0 ? "" : ' <a href="#/tokens">Request more tokens</a>') + "</div>"
      : '<div class="alert info">Free mode: issuing certificates doesn\'t use tokens.</div>';
  }

  const preselectStudent = query.get("student_id") || "";
  const approvalNote = !isAdmin && state.user.certificate_approval_required
    ? '<div class="alert info">Certificates you issue need admin ' +
      "approval: they stay pending (not valid or downloadable) until " +
      "an admin approves them.</div>"
    : "";
  setView(pageHead("Issue certificate") + instructorCertBannerHtml() +
    tokenNote + approvalNote +
    (typeOptions.length === 0
      ? emptyHtml("No certificate types available",
          isAdmin
            ? "Add an active certificate type first."
            : "You need an approved, unexpired qualification before issuing. Submit one under Qualifications.")
      : '<section class="card">' +
        '<form id="issue-form" novalidate><div class="alert" role="alert"></div>' +
        '<div class="field"><label>Student</label>' +
          '<label class="checkbox-row"><input type="radio" name="student_mode" value="existing" checked> Existing student</label>' +
          '<label class="checkbox-row"><input type="radio" name="student_mode" value="new"> New student</label>' +
        "</div>" +
        '<div id="existing-student">' +
          fieldHtml("Choose student *",
            '<select name="student_id">' + optionsHtml(
              students.map(function (s) {
                return { value: s.id, label: s.name + (s.email ? " (" + s.email + ")" : "") };
              }), preselectStudent, "Choose student…") + "</select>") +
        "</div>" +
        '<div id="new-student" hidden><div class="form-grid">' +
          fieldHtml("Full name *", inputHtml("new_name", "text")) +
          fieldHtml("Email", inputHtml("new_email", "email"),
            "The certificate is emailed here.") +
          fieldHtml("Phone", inputHtml("new_phone", "tel")) +
        "</div></div>" +
        '<div class="form-grid">' +
          fieldHtml("Certificate type *",
            '<select name="certificate_type_id" required>' +
              optionsHtml(typeOptions, "", "Choose type…") + "</select>") +
          fieldHtml("Issue date", inputHtml("issue_date", "date", todayISO())) +
          fieldHtml("Organization", inputHtml("organization", "text", "",
            ' placeholder="AHA / Red Cross"'),
            isAdmin ? "Shown on the certificate." :
              "Leave blank to use your qualification's organization.") +
        "</div>" +
        '<button type="submit" class="btn">Issue certificate</button>' +
        "</form></section>"));

  const form = document.getElementById("issue-form");
  if (!form) return;
  form.querySelectorAll('input[name="student_mode"]').forEach(function (radio) {
    radio.addEventListener("change", function () {
      const isNew = form.student_mode.value === "new";
      document.getElementById("existing-student").hidden = isNew;
      document.getElementById("new-student").hidden = !isNew;
    });
  });
  bindForm(form, async function (f) {
    const data = collect(f);
    const body = {
      certificate_type_id: idValue(data.certificate_type_id),
    };
    if (data.issue_date) body.issue_date = data.issue_date;
    if (data.organization) body.organization = data.organization;
    if (data.student_mode === "new") {
      if (!data.new_name) throw new Error("Enter the new student's name.");
      body.new_student = {
        name: data.new_name, email: data.new_email || "", phone: data.new_phone || "",
      };
    } else {
      if (!data.student_id) throw new Error("Choose a student, or switch to “New student”.");
      body.student_id = idValue(data.student_id);
    }
    const res = await api("/api/certificates", { method: "POST", body: body });
    flash(res.item && res.item.status === "pending_approval"
      ? "Certificate submitted — it is pending admin approval and is " +
        "not valid yet. The student was emailed."
      : "Certificate issued and emailed to the student with a link to " +
        "see/download it.");
    if (res.item && res.item.id) location.hash = "#/certificate/" + res.item.id;
    else location.hash = "#/certificates";
    route();
  });
}

/* ------------------------------ Certificates ----------------------------- */

const CERT_FILTERS = [
  { value: "all", label: "All" },
  { value: "pending", label: "Pending approval" },
  { value: "active", label: "Active" },
  { value: "expiring30", label: "Expiring 30d" },
  { value: "expiring60", label: "Expiring 60d" },
  { value: "expiring90", label: "Expiring 90d" },
  { value: "expired", label: "Expired" },
  { value: "revoked", label: "Revoked" },
];

async function viewCertificates(params, query, seq) {
  setLoading();
  const filter = query.get("filter") || "all";
  const data = await api("/api/certificates?filter=" +
    encodeURIComponent(filter));
  if (!stillCurrent(seq)) return;
  const certs = data.items || [];
  const role = state.user.role;
  const title = role === "admin" ? "Certificates (all instructors)"
    : role === "instructor" ? "My certificates" : "See my certificates";

  const tabs = CERT_FILTERS.map(function (f) {
    return {
      href: "#/certificates?filter=" + f.value,
      label: f.label,
      active: filter === f.value,
    };
  });

  setView(pageHead(title) +
    tabsHtml(tabs) +
    listSectionHtml(title, certs.length,
      certificatesTable(certs, {
        canManage: role !== "student",
        showInstructor: role === "admin",
      }),
      { addLabel: role !== "student" ? "Issue certificate" : "",
        addHref: "#/issue",
        searchPlaceholder: "Search student, certificate, serial or status…" }));

  wireCertActions(document.getElementById("view"));
}

/* ------------------------- Certificate print view ------------------------ */
/* certificateHtml() is the ONE certificate design. certificate-sample.html
   mirrors this exact markup/classes with demo data for previewing. */

const SEAL_SVG =
  '<svg class="cert-seal" viewBox="0 0 120 120" role="img" aria-label="First LifeSavers seal">' +
    '<defs><path id="seal-circle" d="M60,60 m-44,0 a44,44 0 1,1 88,0 a44,44 0 1,1 -88,0"/></defs>' +
    '<circle cx="60" cy="60" r="58" fill="#182945"/>' +
    '<circle cx="60" cy="60" r="52" fill="none" stroke="#D3213A" stroke-width="2"/>' +
    '<circle cx="60" cy="60" r="34" fill="#ffffff"/>' +
    '<text font-size="10.5" font-weight="700" letter-spacing="2.5" fill="#ffffff">' +
      '<textPath href="#seal-circle">FIRST LIFESAVERS • CERTIFIED • </textPath></text>' +
    '<path d="M60 82 C48 70 42 63 42 55 C42 48 47 44 53 44 C57 44 60 47 60 50 ' +
      'C60 47 63 44 67 44 C73 44 78 48 78 55 C78 63 72 70 60 82 Z" fill="#D3213A"/>' +
    '<path d="M57 52 h6 v5 h5 v6 h-5 v5 h-6 v-5 h-5 v-6 h5 Z" fill="#ffffff"/>' +
  "</svg>";

function certificateHtml(cert) {
  const revoked = cert.status === "revoked";
  return '<div class="certificate-sheet"><div class="certificate-inner">' +
    (revoked ? '<div class="cert-stamp">Revoked</div>' : "") +
    '<img class="cert-logo" src="assets/logo-horizontal.svg" alt="First LifeSavers">' +
    '<div class="cert-rule"><span></span><span class="cert-rule-diamond"></span><span></span></div>' +
    '<h2 class="cert-title">Certificate of Completion</h2>' +
    '<p class="cert-presented">This is to certify that</p>' +
    '<div class="cert-name">' + esc(cert.student_name) + "</div>" +
    '<p class="cert-presented">has successfully completed the requirements for</p>' +
    '<div class="cert-type">' + esc(cert.type_name) + "</div>" +
    (cert.organization
      ? '<p class="cert-org">through <strong>' + esc(cert.organization) + "</strong></p>"
      : "") +
    '<div class="certificate-details">' +
      '<div><div class="label">Issue date</div><div class="value">' +
        esc(fmtDate(cert.issue_date)) + "</div></div>" +
      '<div><div class="label">Expiration date</div><div class="value">' +
        esc(fmtDate(cert.expiry_date)) + "</div></div>" +
      '<div><div class="label">Instructor</div><div class="value">' +
        esc(cert.instructor_name || "First LifeSavers") + "</div></div>" +
      '<div><div class="label">Certificate no.</div><div class="value">' +
        esc(cert.serial || "—") + "</div></div>" +
    "</div>" +
    '<div class="cert-bottom">' +
      '<div class="cert-signature">' +
        '<div class="cert-signature-name">' + esc(cert.instructor_name || "") + "</div>" +
        '<div class="cert-signature-line"></div>' +
        '<div class="cert-signature-label">Instructor signature</div>' +
      "</div>" +
      '<div class="cert-seal-wrap">' + SEAL_SVG + "</div>" +
      '<div class="cert-verify-box">' +
        '<div class="cert-verify-title">Verify this certificate</div>' +
        '<p>Serial <strong>' + esc(cert.serial || "—") + "</strong><br>" +
        "at firstlifesavers.com/portal<br>(Verify a certificate)</p>" +
      "</div>" +
    "</div>" +
  "</div></div>";
}


/* ---------------- Certificate downloads (PDF / image) ------------------ */
/* Letter 8.5x11 landscape or business-card 3.5x2, as PDF or PNG image,
   generated in the browser by cert-download.js. Pending/rejected
   certificates never reach this menu (viewCertificate blocks them). */

function certDownloadMenuHtml() {
  const options = [
    ["letter", "pdf", "Letter PDF", "8.5 × 11 in"],
    ["letter", "png", "Letter image", "8.5 × 11 in PNG"],
    ["card", "pdf", "Business card PDF", "3.5 × 2 in"],
    ["card", "png", "Business card image", "3.5 × 2 in PNG"],
  ];
  return '<section class="card no-print cert-download-card">' +
    "<h2>Download certificate</h2>" +
    '<p class="muted small">Full-size letter (8.5 × 11 in) or ' +
      "wallet-size business card (3.5 × 2 in), as a PDF or an image.</p>" +
    '<div class="cert-download-grid">' +
    options.map(function (o) {
      return '<button type="button" class="btn secondary cert-download-btn" ' +
        'data-cert-download="' + o[0] + "-" + o[1] + '">' +
        "<strong>" + o[2] + "</strong><span>" + o[3] + "</span></button>";
    }).join("") +
    "</div>" +
    '<div class="btn-row" style="margin-top:.7rem">' +
      '<button type="button" class="btn ghost" data-cert-print>' +
        "Print instead</button></div>" +
    "</section>";
}

function wireCertDownloads(container, data) {
  if (!container) return;
  container.querySelectorAll("[data-cert-download]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      const parts = btn.dataset.certDownload.split("-");
      btn.disabled = true;
      try {
        await window.CertDownload.downloadCertificate(data, parts[0], parts[1]);
        flash("Certificate downloaded (" + btn.textContent.trim() + ").");
      } catch (err) {
        window.alert(err.message || "Could not generate the download.");
      } finally {
        btn.disabled = false;
      }
    });
  });
  container.querySelectorAll("[data-cert-print]").forEach(function (btn) {
    btn.addEventListener("click", function () { window.print(); });
  });
}

function studentCertDownloadData(cert) {
  return {
    name: cert.student_name,
    title: "Certificate of Completion",
    cardTitle: "Certificate",
    presented: "This is to certify that",
    actionLines: ["has successfully completed the requirements for"],
    typeLines: [cert.type_name],
    orgLine: cert.organization ? "through " + cert.organization : "",
    details: [
      ["Issue date", fmtDate(cert.issue_date)],
      ["Expiration date", fmtDate(cert.expiry_date)],
      ["Instructor", cert.instructor_name || "First LifeSavers"],
      ["Certificate no.", cert.serial || "—"],
    ],
    serial: cert.serial,
    signatureName: cert.instructor_name || "",
    signatureLabel: "Instructor signature",
    stamp: cert.status === "revoked" ? "Revoked" : "",
    filenameBase: (cert.student_name || "certificate") + "-" +
      (cert.type_name || "") + "-" + (cert.serial || ""),
  };
}

function instructorCertDownloadData(cert) {
  const sorted = (cert.qualifications || []).slice().sort(function (a, b) {
    const aFls = a.organization === "First LifeSavers" ? 0 : 1;
    const bFls = b.organization === "First LifeSavers" ? 0 : 1;
    return aFls - bFls;
  });
  return {
    name: cert.instructor_name,
    title: "Instructor Certificate",
    cardTitle: "Instructor Certificate",
    presented: "This is to certify that",
    actionLines: ["is authorized to teach through First LifeSavers" +
      (sorted.length ? ", approved to teach" : "")],
    typeLines: sorted.map(qualSummaryLabel),
    orgLine: "",
    noteLine: "First LifeSavers holds its own certificates, the same " +
      "way the Red Cross and the AHA hold theirs. This certificate " +
      "authorizes teaching through First LifeSavers only — it is not " +
      "a certification from the AHA, the Red Cross, or any other " +
      "organization or platform.",
    details: [
      ["Issued / renewed", fmtDate(cert.issued_date)],
      ["Valid until", fmtDate(cert.expiry_date)],
      ["Certificate no.", cert.serial || "—"],
    ],
    serial: cert.serial,
    signatureName: "First LifeSavers",
    signatureLabel: "Authorized signature",
    stamp: cert.expired ? "Expired" : "",
    filenameBase: (cert.instructor_name || "instructor") +
      "-instructor-certificate-" + (cert.serial || ""),
  };
}

async function viewCertificate(params, query, seq) {
  setLoading();
  const data = await api("/api/certificates/" + encodeURIComponent(params[0]));
  if (!stillCurrent(seq)) return;
  const cert = data.item || data;
  if (cert.status === "pending_approval" || cert.status === "rejected") {
    setView(pageHead("Certificate") +
      '<div class="alert ' +
        (cert.status === "pending_approval" ? "info" : "error") + '">' +
        (cert.status === "pending_approval"
          ? "This certificate is pending admin approval. It becomes " +
            "valid and downloadable once an admin approves it."
          : "This certificate was rejected and is not valid." +
            (cert.approval_reason
              ? " Reason: " + esc(cert.approval_reason) : "")) +
      "</div>" +
      '<section class="card"><dl class="kv">' +
      "<dt>Student</dt><dd>" + esc(cert.student_name) + "</dd>" +
      "<dt>Certificate</dt><dd>" + esc(cert.type_name) + "</dd>" +
      "<dt>Serial</dt><dd>" + esc(cert.serial) + "</dd>" +
      "<dt>Status</dt><dd>" + certBadge(cert) + "</dd></dl></section>");
    return;
  }
  setView(
    '<div class="toolbar no-print">' +
      '<a class="btn ghost" href="#/certificates">&larr; Certificates</a>' +
      certBadge(cert) +
    "</div>" +
    certificateHtml(cert) +
    certDownloadMenuHtml());
  wireCertDownloads(document.getElementById("view"),
    studentCertDownloadData(cert));
}

/* --------------------- Instructor certificate -------------------------- */
/* Same design family as the student certificate, clearly an Instructor
   Certificate, with what they can teach by organization. */

function instructorCertificateHtml(cert) {
  const sorted = (cert.qualifications || []).slice().sort(function (a, b) {
    const aFls = a.organization === "First LifeSavers" ? 0 : 1;
    const bFls = b.organization === "First LifeSavers" ? 0 : 1;
    return aFls - bFls;
  });
  const quals = sorted.map(function (q) {
    const label = esc(qualSummaryLabel(q));
    return q.organization === "First LifeSavers"
      ? '<span class="cert-fls-qual">' + label + "</span>" : label;
  });
  return '<div class="certificate-sheet"><div class="certificate-inner">' +
    (cert.expired ? '<div class="cert-stamp">Expired</div>' : "") +
    '<img class="cert-logo" src="assets/logo-horizontal.svg" alt="First LifeSavers">' +
    '<div class="cert-rule"><span></span><span class="cert-rule-diamond"></span><span></span></div>' +
    '<h2 class="cert-title">Instructor Certificate</h2>' +
    '<p class="cert-presented">This is to certify that</p>' +
    '<div class="cert-name">' + esc(cert.instructor_name) + "</div>" +
    '<p class="cert-presented">is authorized to teach through ' +
      "<strong>First LifeSavers</strong>" +
      (quals.length ? ", approved to teach" : "") + "</p>" +
    (quals.length
      ? '<div class="cert-type cert-type-small">' + quals.join("<br>") + "</div>"
      : "") +
    '<p class="cert-note">First LifeSavers holds its own certificates, ' +
      "the same way the Red Cross and the AHA hold theirs. This " +
      "certificate authorizes teaching through First LifeSavers only — " +
      "it is not a certification from the AHA, the Red Cross, or any " +
      "other organization or platform.</p>" +
    '<div class="certificate-details">' +
      '<div><div class="label">Issued / renewed</div><div class="value">' +
        esc(fmtDate(cert.issued_date)) + "</div></div>" +
      '<div><div class="label">Valid until</div><div class="value">' +
        esc(fmtDate(cert.expiry_date)) + "</div></div>" +
      '<div><div class="label">Certificate no.</div><div class="value">' +
        esc(cert.serial || "—") + "</div></div>" +
    "</div>" +
    '<div class="cert-bottom">' +
      '<div class="cert-signature">' +
        '<div class="cert-signature-name">First LifeSavers</div>' +
        '<div class="cert-signature-line"></div>' +
        '<div class="cert-signature-label">Authorized signature</div>' +
      "</div>" +
      '<div class="cert-seal-wrap">' + SEAL_SVG + "</div>" +
      '<div class="cert-verify-box">' +
        '<div class="cert-verify-title">Verify this certificate</div>' +
        "<p>Serial <strong>" + esc(cert.serial || "—") + "</strong><br>" +
        "at app.firstlifesavers.com<br>(Verify a certificate)</p>" +
      "</div>" +
    "</div>" +
  "</div></div>";
}

function instructorCertPageHtml(data, opts) {
  opts = opts || {};
  const cert = data.item || {};
  const renewals = data.renewals || [];
  return '<div class="toolbar no-print">' +
      '<a class="btn ghost" href="' + esc(opts.backHref || "#/dashboard") +
        '">&larr; Back</a>' +
      (cert.expired
        ? '<span class="badge red">Expired</span>'
        : '<span class="badge green">Valid until ' +
          esc(fmtDate(cert.expiry_date)) + "</span>") +
      '<span class="spacer"></span>' +
      (opts.canRenew
        ? '<button type="button" class="btn secondary" id="renew-inst-cert">' +
          "Renew (1 year)</button>"
        : "") +
    "</div>" +
    (cert.expired
      ? '<div class="alert error no-print">This instructor certificate ' +
        "expired on " + esc(fmtDate(cert.expiry_date)) + ". " +
        (opts.canRenew
          ? "Renew it to restore teaching/issuing."
          : "Ask an admin to renew it — until then teaching and issuing " +
            "certificates are blocked.") + "</div>"
      : '<p class="muted no-print">Valid for one year of teaching ' +
        "through First LifeSavers. First LifeSavers holds its own " +
        "certificates, like the Red Cross and the AHA hold theirs — " +
        "this certificate is for teaching on First LifeSavers, not " +
        "eligibility on other platforms. An admin renews it before " +
        esc(fmtDate(cert.expiry_date)) + ".</p>") +
    instructorCertificateHtml(cert) +
    certDownloadMenuHtml() +
    (renewals.length
      ? '<section class="card no-print"><h2>Renewal history</h2>' +
        renewals.map(function (r) {
          return '<div class="list-item"><div class="main">' +
            "<strong>Renewed until " + esc(fmtDate(r.new_expiry_date)) +
            "</strong><br><span class=\"muted small\">" +
            esc(fmtDateTime(r.created_at)) +
            (r.renewed_by_name
              ? " by " + esc(r.renewed_by_name) : "") +
            (r.previous_expiry_date
              ? " · previous expiry " + esc(fmtDate(r.previous_expiry_date))
              : "") + "</span></div></div>";
        }).join("") + "</section>"
      : "");
}

function wireInstructorCertPage(instructorId, instructorName, cert) {
  if (cert) {
    wireCertDownloads(document.getElementById("view"),
      instructorCertDownloadData(cert));
  }
  const renewBtn = document.getElementById("renew-inst-cert");
  if (renewBtn) {
    renewBtn.addEventListener("click", function () {
      if (!confirmAction("Renew " + (instructorName || "this instructor") +
          "'s instructor certificate for one more year?")) return;
      actAndRefresh(async function () {
        const res = await api("/api/admin/instructors/" +
          encodeURIComponent(instructorId) +
          "/renew-instructor-certificate", { method: "POST", body: {} });
        flash("Renewed until " + fmtDate(res.item.expiry_date) + ".");
      });
    });
  }
}

async function viewMyInstructorCertificate(params, query, seq) {
  setLoading();
  const data = await api("/api/my/instructor-certificate");
  if (!stillCurrent(seq)) return;
  setView(pageHead("My instructor certificate") +
    instructorCertPageHtml(data, { backHref: "#/account" }));
  wireInstructorCertPage(state.user.id, state.user.name, data.item);
}

async function viewAdminInstructorCertificate(params, query, seq) {
  setLoading();
  const data = await api("/api/admin/instructors/" +
    encodeURIComponent(params[0]) + "/instructor-certificate");
  if (!stillCurrent(seq)) return;
  const name = data.item ? data.item.instructor_name : "";
  setView(pageHead("Instructor certificate" + (name ? " — " + name : "")) +
    instructorCertPageHtml(data, {
      backHref: "#/admin/instructors", canRenew: true,
    }));
  wireInstructorCertPage(params[0], name, data.item);
}

/* -------------------- Admin: certificate design ------------------------ */

function sampleStudentCert() {
  return {
    student_name: "Yaakov Cohen", type_name: "CPR/AED",
    organization: "AHA", instructor_name: "Sample Instructor",
    issue_date: todayISO(),
    expiry_date: (function () {
      const d = new Date(); d.setFullYear(d.getFullYear() + 2);
      return d.toISOString().slice(0, 10);
    })(),
    serial: "FLS-SAMPLE-000001", status: "active",
  };
}
function sampleInstructorCert() {
  return {
    instructor_name: "Sample Instructor",
    qualifications: [
      { type_name: "BLS", organization: "First LifeSavers" },
      { type_name: "Heartsaver", organization: "First LifeSavers",
        implied: true, included_with: "BLS" },
      { type_name: "BLS", organization: "AHA" },
      { type_name: "Heartsaver", organization: "AHA",
        implied: true, included_with: "BLS" },
      { type_name: "First Aid", organization: "Red Cross" },
    ],
    issued_date: todayISO(),
    expiry_date: (function () {
      const d = new Date(); d.setFullYear(d.getFullYear() + 1);
      return d.toISOString().slice(0, 10);
    })(),
    serial: "FLS-INST-SAMPLE", expired: false,
  };
}

async function viewAdminCertificateDesign(params, query, seq) {
  setView(pageHead("Certificate design") +
    '<p class="muted">This is exactly how certificates look when printed ' +
      "or saved as PDF (sample data). Real certificates use the same " +
      "design with the real names, dates and serial. Validity periods " +
      'are set in <a href="#/admin/certificate-types">Certificate types</a>; ' +
      "instructor certificates are valid for one year.</p>" +
    '<section class="card"><div class="page-head" style="margin-bottom:.6rem">' +
      "<h2>Student certificate</h2>" +
      '<div class="btn-row"><button type="button" class="btn secondary" ' +
        'data-print-preview="student">Print sample</button>' +
        '<a class="btn ghost" href="certificate-sample.html" target="_blank" ' +
        'rel="noopener">Open sample page</a></div></div>' +
      '<div class="cert-preview" data-preview="student">' +
        certificateHtml(sampleStudentCert()) + "</div>" +
      '<div data-download-scope="student">' + certDownloadMenuHtml() +
      "</div></section>" +
    '<section class="card"><div class="page-head" style="margin-bottom:.6rem">' +
      "<h2>Instructor certificate</h2>" +
      '<div class="btn-row"><button type="button" class="btn secondary" ' +
        'data-print-preview="instructor">Print sample</button></div></div>' +
      '<p class="muted small">Every approved instructor gets one. ' +
        "First LifeSavers holds its own certificates, the same way " +
        "the Red Cross and the AHA hold theirs — this certificate " +
        "authorizes teaching through First LifeSavers only, not " +
        "eligibility on other platforms. Which certificates First " +
        "LifeSavers holds, and their stages (for example BLS also " +
        "qualifies for Heartsaver), are set in " +
        '<a href="#/admin/organizations">Admin → Organizations</a>. ' +
        "It expires after one year; renew it from Admin → " +
        "Instructors &amp; tokens.</p>" +
      '<div class="cert-preview" data-preview="instructor">' +
        instructorCertificateHtml(sampleInstructorCert()) +
      "</div>" +
      '<div data-download-scope="instructor">' + certDownloadMenuHtml() +
      "</div></section>");
  wireCertDownloads(
    document.querySelector('[data-download-scope="student"]'),
    studentCertDownloadData(sampleStudentCert()));
  wireCertDownloads(
    document.querySelector('[data-download-scope="instructor"]'),
    instructorCertDownloadData(sampleInstructorCert()));
  document.getElementById("view")
    .querySelectorAll("[data-print-preview]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        document.body.dataset.printPreview = btn.dataset.printPreview;
        window.print();
        setTimeout(function () {
          delete document.body.dataset.printPreview;
        }, 500);
      });
    });
}


/* ------------------- Admin: instructor feedback ------------------------ */
/* Feedback visitors send from the public instructors page. Nothing is
   shown publicly until an admin approves it here. */

function feedbackStarsHtml(rating) {
  if (!rating) return "";
  let stars = "";
  for (let i = 1; i <= 5; i++) stars += i <= rating ? "★" : "☆";
  return '<span class="feedback-stars" aria-label="' + esc(rating) +
    ' out of 5 stars">' + stars + "</span> ";
}

async function viewAdminInstructorFeedback(params, query, seq) {
  setLoading();
  const status = query.get("status") || "pending";
  const data = await api("/api/admin/instructor-feedback?status=" +
    encodeURIComponent(status));
  if (!stillCurrent(seq)) return;
  const items = data.items || [];
  const counts = data.counts || {};
  const tabs = [
    ["pending", "Pending" + (counts.pending ? " (" + counts.pending + ")" : "")],
    ["approved", "Approved / shown" +
      (counts.approved ? " (" + counts.approved + ")" : "")],
    ["hidden", "Hidden" + (counts.hidden ? " (" + counts.hidden + ")" : "")],
    ["all", "All"],
  ].map(function (t) {
    return {
      href: "#/admin/instructor-feedback?status=" + t[0],
      label: t[1], active: status === t[0],
    };
  });

  const rows = items.map(function (f) {
    const actions = [];
    if (f.status !== "approved") {
      actions.push('<button type="button" class="btn small" ' +
        'data-feedback-approve="' + esc(f.id) + '">Approve — show</button>');
    }
    if (f.status !== "hidden") {
      actions.push('<button type="button" class="btn small secondary" ' +
        'data-feedback-hide="' + esc(f.id) + '">Hide</button>');
    }
    actions.push('<button type="button" class="btn small danger-ghost" ' +
      'data-feedback-delete="' + esc(f.id) + '">Delete</button>');
    return '<div class="list-item feedback-admin-item" data-search-item><div class="main">' +
      "<strong>" + esc(f.instructor_name || "Instructor") + "</strong> " +
      feedbackStarsHtml(f.rating) +
      (f.status === "pending"
        ? '<span class="badge amber">Pending</span>'
        : f.status === "approved"
          ? '<span class="badge green">Shown</span>'
          : '<span class="badge gray">Hidden</span>') +
      '<p class="feedback-body">' + esc(f.body) + "</p>" +
      '<span class="muted small">From ' +
        esc(f.author_name || "Anonymous") +
        (f.author_email ? " · " + esc(f.author_email) : "") +
        " · " + esc(fmtDateTime(f.created_at)) + "</span></div>" +
      '<div class="btn-row">' + actions.join("") + "</div></div>";
  }).join("");

  setView(pageHead("Instructor feedback") +
    '<p class="muted">Feedback visitors send from the public ' +
      "instructors page. It is <strong>not shown publicly</strong> " +
      "until you approve it. Hide it to take it off the page.</p>" +
    tabsHtml(tabs) +
    listSectionHtml("Feedback", items.length,
      rows || '<p class="muted">No feedback here yet. When a visitor ' +
        "sends feedback from the public instructors page, it waits " +
        "here for your approval.</p>",
      { searchPlaceholder: "Search instructor, feedback or sender…" }));

  const view = document.getElementById("view");
  function decide(attr, nextStatus, message) {
    view.querySelectorAll("[" + attr + "]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        actAndRefresh(async function () {
          await api("/api/admin/instructor-feedback/" +
            encodeURIComponent(btn.getAttribute(attr)),
            { method: "PATCH", body: { status: nextStatus } });
          refreshApprovalBadge();
        }, message);
      });
    });
  }
  decide("data-feedback-approve", "approved",
    "Feedback approved — it now shows on the public instructors page.");
  decide("data-feedback-hide", "hidden",
    "Feedback hidden — it no longer shows publicly.");
  view.querySelectorAll("[data-feedback-delete]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!confirmAction("Delete this feedback permanently?")) return;
      actAndRefresh(async function () {
        await api("/api/admin/instructor-feedback/" +
          encodeURIComponent(btn.dataset.feedbackDelete),
          { method: "DELETE" });
        refreshApprovalBadge();
      }, "Feedback deleted.");
    });
  });
}

/* ------------------- Admin: certificate approvals ---------------------- */

async function viewAdminCertificateApprovals(params, query, seq) {
  setLoading();
  const status = query.get("status") || "pending";
  const results = await Promise.all([
    api("/api/admin/certificate-approvals?status=" + encodeURIComponent(status)),
    api("/api/admin/settings"),
  ]);
  if (!stillCurrent(seq)) return;
  const certs = results[0].items || [];
  const settings = results[1] || {};

  const tabs = ["pending", "approved", "rejected", "all"].map(function (s) {
    return {
      href: "#/admin/certificate-approvals?status=" + s,
      label: s.charAt(0).toUpperCase() + s.slice(1),
      active: status === s,
    };
  });

  const rows = certs.map(function (c) {
    const actions = [];
    if (c.status === "pending_approval") {
      actions.push('<button type="button" class="btn small" data-cert-approve="' +
        esc(c.id) + '">Approve</button>');
      actions.push('<button type="button" class="btn small danger-ghost" ' +
        'data-cert-reject="' + esc(c.id) + '">Reject</button>');
    } else if (c.status !== "rejected") {
      actions.push('<a class="btn small ghost" href="#/certificate/' +
        esc(c.id) + '">Print</a>');
    }
    return "<tr>" +
      "<td><strong>" + esc(c.student_name) + "</strong>" +
        (c.student_email ? '<br><span class="muted small">' +
          esc(c.student_email) + "</span>" : "") + "</td>" +
      "<td>" + esc(c.type_name) +
        (c.organization ? '<br><span class="muted small">' +
          esc(c.organization) + "</span>" : "") + "</td>" +
      "<td>" + esc(c.instructor_name || "—") + "</td>" +
      "<td>" + esc(fmtDate(c.issue_date)) + "</td>" +
      "<td>" + esc(fmtDate(c.expiry_date)) + "</td>" +
      "<td>" + certBadge(c) +
        (c.approval_reason ? '<br><span class="muted small">' +
          esc(c.approval_reason) + "</span>" : "") + "</td>" +
      '<td class="small muted">' + esc(c.serial || "") + "</td>" +
      '<td><div class="btn-row">' + actions.join("") + "</div></td></tr>";
  }).join("");

  setView(pageHead("Certificate approvals") + tabsHtml(tabs) +
    listSectionHtml("Certificates", certs.length,
      certs.length
        ? '<div class="table-wrap"><table><thead><tr><th>Student</th>' +
          "<th>Certificate</th><th>Instructor</th><th>Issued</th>" +
          "<th>Expires</th><th>Status</th><th>Serial</th><th>Actions</th>" +
          "</tr></thead><tbody>" + rows + "</tbody></table></div>"
        : '<p class="muted">No certificates in this list. ' +
          (status === "pending"
            ? "Nothing is waiting for your approval."
            : "") + "</p>",
      { searchPlaceholder: "Search student, instructor, certificate or serial…" }) +
    '<section class="card"><h2>Approval setting</h2>' +
      '<label class="checkbox-row"><input type="checkbox" id="global-cert-approval"' +
        (settings.certificates_need_admin_approval ? " checked" : "") +
        "> Certificates issued by instructors need admin approval</label>" +
      '<p class="hint muted small">Pending certificates are not valid and ' +
      "students cannot download them until you approve. Rejecting refunds " +
      "the instructor's token. Override per instructor in " +
      '<a href="#/admin/instructors">Instructors &amp; tokens</a> ' +
      "(always / never). Your own certificates never need approval. " +
      "Default is off.</p></section>");

  const view = document.getElementById("view");
  document.getElementById("global-cert-approval")
    .addEventListener("change", function (ev) {
      actAndRefresh(async function () {
        await api("/api/admin/settings", {
          method: "PATCH",
          body: { certificates_need_admin_approval: ev.target.checked },
        });
      }, ev.target.checked
        ? "Instructor certificates now need your approval."
        : "Instructor certificates no longer need approval.");
    });
  view.querySelectorAll("[data-cert-approve]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      actAndRefresh(async function () {
        await api("/api/admin/certificate-approvals/" +
          encodeURIComponent(btn.dataset.certApprove) + "/approve",
          { method: "POST", body: {} });
        refreshApprovalBadge();
      }, "Certificate approved — it is now valid and the student was emailed.");
    });
  });
  view.querySelectorAll("[data-cert-reject]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const reason = window.prompt(
        "Reason for rejecting (shown to the instructor):", "");
      if (reason === null) return;
      actAndRefresh(async function () {
        await api("/api/admin/certificate-approvals/" +
          encodeURIComponent(btn.dataset.certReject) + "/reject",
          { method: "POST", body: reason ? { reason: reason } : {} });
        refreshApprovalBadge();
      }, "Certificate rejected. The instructor was notified and any token refunded.");
    });
  });
}

/* --------------------------------- Classes ------------------------------- */
/* Instructor: own created/owned classes. Admin: all classes, can assign an
   owner instructor; a class the admin creates himself shows his own name as
   owner on the public page (owner_name from the API). */

function classFormHtml(cls, types, instructors, isAdmin) {
  cls = cls || {};
  return '<form id="class-form" novalidate><div class="alert" role="alert"></div>' +
    '<div class="form-grid">' +
      fieldHtml("Title *", inputHtml("title", "text", cls.title, " required"),
        "e.g. CPR/AED Certification — Evening") +
      fieldHtml("Certificate type",
        '<select name="certificate_type_id">' + optionsHtml(
          types.map(function (t) { return { value: t.id, label: t.name }; }),
          cls.certificate_type_id, "No specific type") + "</select>") +
      fieldHtml("Starts *",
        inputHtml("starts_at", "datetime-local", toLocalInputValue(cls.starts_at), " required")) +
      fieldHtml("Ends", inputHtml("ends_at", "datetime-local", toLocalInputValue(cls.ends_at))) +
      fieldHtml("Location", inputHtml("location", "text", cls.location)) +
      fieldHtml("Capacity", inputHtml("capacity", "number", cls.capacity, ' min="1"')) +
      fieldHtml("Price note", inputHtml("price_note", "text", cls.price_note,
        ' placeholder="e.g. $85, pay at door"')) +
      fieldHtml("Visibility",
        '<select name="visibility">' + optionsHtml([
          { value: "public", label: "Public (listed on classes page)" },
          { value: "private", label: "Private (not listed)" },
        ], cls.visibility || "public") + "</select>") +
      (isAdmin
        ? fieldHtml("Owner instructor",
            '<select name="owner_instructor_id">' + optionsHtml(
              instructors.map(function (i) { return { value: i.id, label: i.name }; }),
              cls.owner_instructor_id, "Me (admin)") + "</select>",
            "Joins and roster go to the owner. “Me” shows your name publicly.")
        : "") +
      '<div class="field full"><label>Description</label>' +
        '<textarea name="description">' + esc(cls.description || "") + "</textarea></div>" +
    "</div>" +
    '<div class="btn-row"><button type="submit" class="btn">' +
      (cls.id ? "Save class" : "Create class") + "</button>" +
      (cls.id ? '<a class="btn ghost" href="#/classes">Cancel edit</a>' : "") +
    "</div></form>";
}

function classFormBody(form) {
  const data = collect(form, true);
  const body = {};
  ["title", "location", "price_note", "description", "visibility"].forEach(function (k) {
    if (data[k] !== undefined && data[k] !== "") body[k] = data[k];
  });
  if (data.certificate_type_id) body.certificate_type_id = idValue(data.certificate_type_id);
  if (data.capacity) body.capacity = Number(data.capacity);
  if (data.owner_instructor_id) body.owner_instructor_id = idValue(data.owner_instructor_id);
  if (data.starts_at) body.starts_at = new Date(data.starts_at).toISOString();
  if (data.ends_at) body.ends_at = new Date(data.ends_at).toISOString();
  return body;
}

async function viewClasses(params, query, seq) {
  setLoading();
  const isAdmin = state.user.role === "admin";
  const requests = [api("/api/classes"), api("/api/certificate-types")];
  if (isAdmin) requests.push(api("/api/admin/instructors?status=active"));
  const results = await Promise.all(requests);
  if (!stillCurrent(seq)) return;
  const classes = results[0].items || [];
  const types = results[1].items || [];
  const instructors = isAdmin ? (results[2].items || []) : [];
  const editId = query.get("edit") || "";
  const editing = classes.find(function (c) { return String(c.id) === editId; }) || null;

  const rows = classes.map(function (cl) {
    const seats = cl.capacity
      ? esc(cl.seats_taken == null ? "?" : cl.seats_taken) + " / " + esc(cl.capacity) +
        (cl.seats_left != null ? " (" + esc(cl.seats_left) + " left)" : "")
      : esc(cl.seats_taken == null ? "—" : cl.seats_taken);
    const actions = [
      '<a class="btn small" href="#/classes/' + esc(cl.id) + '">Roster</a>',
      '<a class="btn small ghost" href="#/classes?edit=' + esc(cl.id) + '">Edit</a>',
    ];
    if (cl.status === "scheduled") {
      actions.push('<button type="button" class="btn small secondary" data-class-status="completed" data-class-id="' + esc(cl.id) + '">Complete</button>');
      actions.push('<button type="button" class="btn small danger-ghost" data-class-status="cancelled" data-class-id="' + esc(cl.id) + '">Cancel</button>');
    } else {
      actions.push('<button type="button" class="btn small ghost" data-class-status="scheduled" data-class-id="' + esc(cl.id) + '">Reopen</button>');
    }
    return "<tr><td><strong>" + esc(cl.title) + "</strong>" +
        (cl.type_name ? '<br><span class="muted small">' + esc(cl.type_name) + "</span>" : "") + "</td>" +
      "<td>" + esc(fmtDateTime(cl.starts_at)) +
        (cl.location ? '<br><span class="muted small">' + esc(cl.location) + "</span>" : "") + "</td>" +
      "<td>" + esc(cl.owner_name || cl.creator_name || "—") + "</td>" +
      "<td>" + seats + "</td>" +
      "<td>" + statusBadge(cl.status) + " " +
        (cl.visibility === "public"
          ? '<span class="badge navy">Public</span>'
          : '<span class="badge gray">Private</span>') + "</td>" +
      '<td><div class="btn-row">' + actions.join("") + "</div></td></tr>";
  }).join("");

  setView(pageHead(isAdmin ? "Classes (all)" : "My classes",
      '<a class="btn secondary" href="classes.html">Public classes page</a>') +
        listSectionHtml(isAdmin ? "Classes" : "My classes", classes.length,
      classes.length
        ? '<div class="table-wrap"><table><thead><tr><th>Class</th><th>When / where</th>' +
          "<th>Owner</th><th>Seats</th><th>Status</th><th>Actions</th></tr></thead><tbody>" +
          rows + "</tbody></table></div>"
        : '<p class="muted">No classes yet. Create your first one below.</p>',
      { addLabel: "Create a class",
        searchPlaceholder: "Search title, location, owner or status…" }) +
    addSectionHtml(editing ? "Edit class" : "Create a class",
      classFormHtml(editing, types, instructors, isAdmin), !!editing || !classes.length));
  bindForm(document.getElementById("class-form"), async function (form) {
    const body = classFormBody(form);
    if (editing) {
      await api("/api/classes/" + encodeURIComponent(editing.id),
        { method: "PATCH", body: body });
      flash("Class saved.");
      location.hash = "#/classes";
    } else {
      await api("/api/classes", { method: "POST", body: body });
      flash("Class created.");
    }
    route();
  });
  document.getElementById("view").querySelectorAll("[data-class-status]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const status = btn.dataset.classStatus;
      if (status === "cancelled" &&
          !confirmAction("Cancel this class? It will disappear from the public page.")) return;
      actAndRefresh(async function () {
        await api("/api/classes/" + encodeURIComponent(btn.dataset.classId),
          { method: "PATCH", body: { status: status } });
      }, "Class marked " + status + ".");
    });
  });
}

async function viewClassDetail(params, query, seq) {
  setLoading();
  const id = params[0];
  const isAdmin = state.user.role === "admin";
  const requests = [
    api("/api/classes"),
    api("/api/classes/" + encodeURIComponent(id) + "/enrollments"),
  ];
  if (isAdmin) requests.push(api("/api/certificate-types"));
  else requests.push(api("/api/my/qualifications"));
  const results = await Promise.all(requests);
  if (!stillCurrent(seq)) return;
  const cls = (results[0].items || []).find(function (c) {
    return String(c.id) === String(id);
  }) || {};
  const enrollments = results[1].items || [];

  let typeOptions;
  if (isAdmin) {
    typeOptions = (results[2].items || []).map(function (t) {
      return { value: t.id, label: t.name };
    });
  } else {
    const seen = {};
    typeOptions = [];
    (results[2].items || []).forEach(function (q) {
      const days = daysUntil(q.expiry_date);
      if (q.status === "approved" && (days === null || days >= 0) &&
          !seen[q.certificate_type_id]) {
        seen[q.certificate_type_id] = true;
        typeOptions.push({ value: q.certificate_type_id, label: q.type_name });
      }
    });
  }

  const rows = enrollments.map(function (e) {
    return "<tr><td><strong>" + esc(e.name) + "</strong>" +
        (e.note ? '<br><span class="muted small">' + esc(e.note) + "</span>" : "") + "</td>" +
      "<td>" + esc(e.email || "—") + "</td>" +
      "<td>" + esc(e.phone || "—") + "</td>" +
      "<td>" + statusBadge(e.status) + "</td>" +
      "<td>" + esc(fmtDateTime(e.created_at)) + "</td>" +
      "<td>" + (e.student_id
        ? '<a href="#/students/' + esc(e.student_id) + '">Student record</a>'
        : '<span class="muted small">No record yet</span>') + "</td></tr>";
  }).join("");

  setView(pageHead(cls.title || "Class roster",
      '<a class="btn ghost" href="#/classes">&larr; Classes</a>') +
    '<section class="card"><dl class="kv">' +
      "<dt>When</dt><dd>" + esc(fmtDateTime(cls.starts_at)) +
        (cls.ends_at ? " – " + esc(fmtDateTime(cls.ends_at)) : "") + "</dd>" +
      (cls.location ? "<dt>Location</dt><dd>" + esc(cls.location) + "</dd>" : "") +
      (cls.type_name ? "<dt>Type</dt><dd>" + esc(cls.type_name) + "</dd>" : "") +
      "<dt>Owner</dt><dd>" + esc(cls.owner_name || cls.creator_name || "—") + "</dd>" +
      "<dt>Seats</dt><dd>" + esc(cls.seats_taken == null ? enrollments.length : cls.seats_taken) +
        (cls.capacity ? " / " + esc(cls.capacity) : "") +
        (cls.seats_left != null ? " (" + esc(cls.seats_left) + " left)" : "") + "</dd>" +
      "<dt>Status</dt><dd>" + statusBadge(cls.status) + " " +
        esc(cls.visibility || "") + "</dd>" +
    "</dl></section>" +
        listSectionHtml("Roster", enrollments.length,
      enrollments.length
        ? '<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th>' +
          "<th>Status</th><th>Joined</th><th></th></tr></thead><tbody>" + rows + "</tbody></table></div>"
        : '<p class="muted">Nobody has joined yet. Add a student below.</p>',
      { addLabel: "Add student",
        searchPlaceholder: "Search name, email or phone…" }) +
        '<div class="grid cols-2">' +
    addSectionHtml("Add student manually",
      '<form id="add-enrollment-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Full name *", inputHtml("name", "text", "", " required")) +
      fieldHtml("Email", inputHtml("email", "email")) +
      fieldHtml("Phone", inputHtml("phone", "tel")) +
      '<button type="submit" class="btn">Add to roster</button></form>', !enrollments.length) +
    '<section class="card"><h2>Issue certificates from roster</h2>' +
      '<p class="muted small">Issues to every confirmed enrollment with a student ' +
      "record." + (isAdmin ? " No tokens are used for admin issuing." :
        " Token rules apply per certificate.") + "</p>" +
      '<form id="issue-roster-form" novalidate><div class="alert" role="alert"></div>' +
      fieldHtml("Certificate type *",
        '<select name="certificate_type_id" required>' +
          optionsHtml(typeOptions, cls.certificate_type_id, "Choose type…") + "</select>") +
      fieldHtml("Issue date", inputHtml("issue_date", "date", todayISO())) +
      '<button type="submit" class="btn">Issue to confirmed roster</button></form>' +
      '<div id="issue-roster-result" style="margin-top:1rem"></div></section>' +
    "</div>");
  bindForm(document.getElementById("add-enrollment-form"), async function (form) {
    await api("/api/classes/" + encodeURIComponent(id) + "/enrollments",
      { method: "POST", body: collect(form) });
    flash("Student added to the roster.");
    route();
  });
  bindForm(document.getElementById("issue-roster-form"), async function (form) {
    const data = collect(form);
    const res = await api("/api/classes/" + encodeURIComponent(id) + "/issue-certificates", {
      method: "POST",
      body: {
        certificate_type_id: idValue(data.certificate_type_id),
        issue_date: data.issue_date || undefined,
      },
    });
    const issued = res.issued || [];
    const skipped = res.skipped || [];
    const resultBox = document.getElementById("issue-roster-result");
    resultBox.innerHTML =
      '<div class="alert ' + (skipped.length ? "info" : "success") + '">' +
      esc(issued.length) + " certificate(s) " +
        (issued.some(function (c) { return c.status === "pending_approval"; })
          ? "submitted (pending admin approval)"
          : "issued") +
      (skipped.length ? ", " + esc(skipped.length) + " skipped." : ".") + "</div>" +
      (skipped.length
        ? "<ul>" + skipped.map(function (s) {
            return "<li>Enrollment " + esc(s.enrollment_id) + ": " + esc(s.reason) + "</li>";
          }).join("") + "</ul>"
        : "") +
      '<p><a href="#/certificates">View certificates</a></p>';
  });
}

/* ---------------------------------- Jobs --------------------------------- */

async function viewJobs(params, query, seq) {
  setLoading();
  const isAdmin = state.user.role === "admin";
  const requests = [api("/api/jobs")];
  if (isAdmin) requests.push(api("/api/certificate-types?all=1"));
  const results = await Promise.all(requests);
  if (!stillCurrent(seq)) return;
  const jobs = results[0].items || [];
  const types = isAdmin ? (results[1].items || []) : [];
  const editId = query.get("edit") || "";
  const editing = jobs.find(function (j) { return String(j.id) === editId; }) || null;

  const jobCards = jobs.map(function (job) {
    const mine = String(job.assigned_instructor_id || "") === String(state.user.id);
    const actions = [];
    if (!isAdmin && job.status === "open" && !mine) {
      actions.push('<button type="button" class="btn small" data-job-apply="' + esc(job.id) + '">Apply</button>');
    }
    if (isAdmin) {
      actions.push('<button type="button" class="btn small secondary" data-job-applications="' + esc(job.id) + '">Applications</button>');
      actions.push('<a class="btn small ghost" href="#/jobs?edit=' + esc(job.id) + '">Edit</a>');
      if (job.status !== "closed") {
        actions.push('<button type="button" class="btn small danger-ghost" data-job-status="closed" data-job-id="' + esc(job.id) + '">Close</button>');
      } else {
        actions.push('<button type="button" class="btn small ghost" data-job-status="open" data-job-id="' + esc(job.id) + '">Reopen</button>');
      }
    }
    return '<article class="card" data-search-item><div class="page-head" style="margin-bottom:.4rem">' +
      "<h2>" + esc(job.title) + "</h2>" +
      "<span>" + statusBadge(job.status) +
        (mine ? ' <span class="badge green">Assigned to you</span>' : "") + "</span></div>" +
      '<p class="muted">' +
        (job.type_name ? esc(job.type_name) + " · " : "") +
        esc(fmtDateTime(job.starts_at)) +
        (job.location ? "<br>Location: " + esc(job.location) : "") +
        (job.pay_note ? "<br>" + esc(job.pay_note) : "") +
        (job.assigned_name ? "<br>Assigned to: <strong>" + esc(job.assigned_name) + "</strong>" : "") +
      "</p>" +
      (job.description ? "<p>" + esc(job.description) + "</p>" : "") +
      '<div class="btn-row">' + actions.join("") + "</div>" +
      '<div data-job-applications-slot="' + esc(job.id) + '"></div></article>';
  }).join("");

  const adminForm = isAdmin
    ? addSectionHtml(editing ? "Edit job" : "Post a job",
      '<form id="job-form" novalidate><div class="alert" role="alert"></div>' +
      '<div class="form-grid">' +
        fieldHtml("Title *", inputHtml("title", "text", editing ? editing.title : "", " required")) +
        fieldHtml("Certificate type required",
          '<select name="certificate_type_id">' + optionsHtml(
            types.map(function (t) { return { value: t.id, label: t.name }; }),
            editing ? editing.certificate_type_id : "", "Any instructor") + "</select>",
          "Applicants must hold an approved qualification for this type.") +
        fieldHtml("Starts", inputHtml("starts_at", "datetime-local",
          toLocalInputValue(editing ? editing.starts_at : ""))) +
        fieldHtml("Location", inputHtml("location", "text", editing ? editing.location : "")) +
        fieldHtml("Pay note", inputHtml("pay_note", "text", editing ? editing.pay_note : "",
          ' placeholder="e.g. $150 flat"')) +
        '<div class="field full"><label>Description</label><textarea name="description">' +
          esc(editing ? editing.description || "" : "") + "</textarea></div>" +
      "</div>" +
      '<div class="btn-row"><button type="submit" class="btn">' +
        (editing ? "Save job" : "Post job") + "</button>" +
        (editing ? '<a class="btn ghost" href="#/jobs">Cancel edit</a>' : "") +
      "</div></form>", !!editing || !jobs.length)
    : "";

  setView(pageHead(isAdmin ? "Jobs" : "Open jobs") +
    listScopeHtml(isAdmin ? "Jobs" : "Open jobs", jobs.length,
      jobs.length ? jobCards
        : emptyHtml("No jobs", isAdmin ? "Post the first job below."
            : "No open jobs right now. Check back soon."),
      { addLabel: isAdmin ? "Post a job" : "",
        searchPlaceholder: "Search title, location, certificate or status…" }) +
    adminForm);

  if (isAdmin) {
    bindForm(document.getElementById("job-form"), async function (form) {
      const data = collect(form, true);
      const body = {};
      ["title", "location", "pay_note", "description"].forEach(function (k) {
        if (data[k]) body[k] = data[k];
      });
      if (data.certificate_type_id) body.certificate_type_id = idValue(data.certificate_type_id);
      if (data.starts_at) body.starts_at = new Date(data.starts_at).toISOString();
      if (editing) {
        await api("/api/admin/jobs/" + encodeURIComponent(editing.id),
          { method: "PATCH", body: body });
        flash("Job saved.");
        location.hash = "#/jobs";
      } else {
        await api("/api/admin/jobs", { method: "POST", body: body });
        flash("Job posted.");
      }
      route();
    });
  }

  const view = document.getElementById("view");
  view.querySelectorAll("[data-job-apply]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const note = window.prompt("Note to the admin (optional):", "");
      if (note === null) return;
      actAndRefresh(async function () {
        await api("/api/jobs/" + encodeURIComponent(btn.dataset.jobApply) + "/apply",
          { method: "POST", body: note ? { note: note } : {} });
      }, "Application sent.");
    });
  });
  view.querySelectorAll("[data-job-status]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      actAndRefresh(async function () {
        await api("/api/admin/jobs/" + encodeURIComponent(btn.dataset.jobId),
          { method: "PATCH", body: { status: btn.dataset.jobStatus } });
      }, "Job updated.");
    });
  });
  view.querySelectorAll("[data-job-applications]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      const jobId = btn.dataset.jobApplications;
      const slot = view.querySelector('[data-job-applications-slot="' + jobId + '"]');
      slot.innerHTML = loadingHtml();
      try {
        const data = await api("/api/admin/jobs/" + encodeURIComponent(jobId) + "/applications");
        const apps = Array.isArray(data) ? data : (data.items || data.applications || []);
        slot.innerHTML = '<div style="margin-top:1rem"><h3>Applications</h3>' +
          (apps.length
            ? apps.map(function (a) {
                return '<div class="list-item"><div class="main"><strong>' +
                  esc(a.instructor_name) + "</strong>" +
                  (a.phone ? ' <span class="muted small">' + esc(a.phone) + "</span>" : "") +
                  (a.note ? "<p>" + esc(a.note) + "</p>" : "") +
                  '<p class="muted small">' + esc(fmtDateTime(a.created_at)) + " " +
                  statusBadge(a.status) + "</p></div>" +
                  '<button type="button" class="btn small" data-job-assign="' + esc(jobId) +
                  '" data-instructor-id="' + esc(a.instructor_id) + '">Assign</button></div>';
              }).join("")
            : '<p class="muted">No applications yet.</p>') +
          '<p style="margin-top:.6rem"><button type="button" class="btn small ghost" ' +
          'data-job-assign="' + esc(jobId) + '" data-instructor-id="' + esc(state.user.id) +
          '">Assign to me</button></p></div>';
        slot.querySelectorAll("[data-job-assign]").forEach(function (assignBtn) {
          assignBtn.addEventListener("click", function () {
            if (!confirmAction("Assign this job? The instructor will be emailed.")) return;
            actAndRefresh(async function () {
              await api("/api/admin/jobs/" +
                encodeURIComponent(assignBtn.dataset.jobAssign) + "/assign",
                { method: "POST",
                  body: { instructor_id: idValue(assignBtn.dataset.instructorId) } });
            }, "Job assigned.");
          });
        });
      } catch (err) {
        slot.innerHTML = '<div class="alert error" role="alert">' + esc(err.message) + "</div>";
      }
    });
  });
}

/* --------------------------- Instructor chat ----------------------------- */
/* Slack-like channel: replies, reactions, @mentions/@all, links, edit own,
   admin deletes any + announcements, in-app notifications with badge. */

const CHAT_EMOJIS = ["👍", "❤️", "😂", "🎉", "👏", "🙏", "🔥", "✅"];
let chatPollTimer = null;
let chatState = null;

function stopChatPolling() {
  if (chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
  chatState = null;
}

function chatTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return sameDay ? time
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + time;
}

const chatImageCache = new Map();
function hydrateChatImages(root) {
  (root || document).querySelectorAll("[data-chat-image]:not([data-loaded])")
    .forEach(function (el) {
      el.dataset.loaded = "1";
      const id = el.getAttribute("data-chat-image");
      if (!chatImageCache.has(id)) {
        chatImageCache.set(id, fetch(
          window.API_BASE + "/api/chat/messages/" +
            encodeURIComponent(id) + "/image",
          { headers: state.token
              ? { Authorization: "Bearer " + state.token } : {} })
          .then(function (res) {
            if (!res.ok) throw new Error("image " + res.status);
            return res.blob();
          })
          .then(function (blob) { return URL.createObjectURL(blob); }));
      }
      chatImageCache.get(id).then(function (url) {
        el.innerHTML = '<img class="chat-image-img" src="' + url +
          '" alt="Chat image">';
        el.addEventListener("click", function () {
          const overlay = document.createElement("div");
          overlay.className = "chat-image-overlay";
          overlay.innerHTML = '<img src="' + url + '" alt="Chat image">';
          overlay.addEventListener("click", function () { overlay.remove(); });
          document.body.appendChild(overlay);
        });
      }).catch(function () {
        el.innerHTML = '<span class="muted small">Image unavailable</span>';
      });
    });
}

function chatMessageHtml(msg) {
  const meHandle = chatState ? chatState.meHandle : null;
  const announcement = msg.is_announcement && !msg.deleted;
  let html = '<article class="chat-msg' + (announcement ? " chat-announcement" : "") +
    (msg.mine ? " mine" : "") + '" id="chat-msg-' + msg.id + '" data-msg-id="' + msg.id + '">';
  html += avatarHtml(msg.author, "chat-avatar");
  html += '<div class="chat-msg-main">';
  html += '<div class="chat-msg-head"><strong>' + esc(msg.author.name) + "</strong>";
  if (msg.author.handle) {
    html += ' <span class="chat-handle">@' + esc(msg.author.handle) + "</span>";
  }
  if (msg.author.role === "admin") html += ' <span class="badge navy">Admin</span>';
  if (announcement) {
    html += ' <span class="badge red">' + icon("megaphone") + " Announcement</span>";
  }
  html += ' <time class="chat-time">' + esc(chatTime(msg.created_at)) + "</time>";
  if (msg.edited_at && !msg.deleted) html += ' <span class="chat-edited">(edited)</span>';
  html += "</div>";

  if (msg.parent) {
    html += '<button type="button" class="chat-quote" data-jump="' + msg.parent.id + '">' +
      "<strong>" + esc(msg.parent.author_name || "Instructor") + "</strong> " +
      esc(msg.parent.deleted ? "Message deleted"
        : String(msg.parent.body || "").slice(0, 120)) + "</button>";
  }

  if (msg.deleted) {
    html += '<p class="chat-body chat-deleted">This message was deleted.</p>';
  } else {
    if (msg.image) {
      html += '<button type="button" class="chat-image" data-chat-image="' +
        msg.id + '" aria-label="View image larger">' +
        '<span class="muted small">Loading image…</span></button>';
    }
    if (msg.body) {
      html += '<div class="chat-body">' +
        window.renderChatBody(msg.body, msg.mentions, meHandle) + "</div>";
    }
    if (msg.reactions && msg.reactions.length) {
      html += '<div class="chat-reactions">' + msg.reactions.map(function (r) {
        return '<button type="button" class="reaction-chip' + (r.mine ? " mine" : "") +
          '" data-react="' + esc(r.emoji) + '" data-msg="' + msg.id +
          '" title="' + esc(r.names.join(", ")) + '">' +
          esc(r.emoji) + " " + r.count + "</button>";
      }).join("") + "</div>";
    }
    html += '<div class="chat-actions">' +
      '<button type="button" data-act="react" data-msg="' + msg.id + '">' +
        icon("smile") + "React</button>" +
      '<button type="button" data-act="reply" data-msg="' + msg.id + '">' +
        icon("reply") + "Reply</button>" +
      (msg.mine
        ? '<button type="button" data-act="edit" data-msg="' + msg.id + '">' +
            icon("edit") + "Edit</button>"
        : "") +
      (msg.mine || (state.user && state.user.role === "admin")
        ? '<button type="button" data-act="delete" data-msg="' + msg.id + '">' +
            icon("trash") + "Delete</button>"
        : "") +
      "</div>";
    html += '<div class="emoji-picker" id="emoji-' + msg.id + '" hidden>' +
      CHAT_EMOJIS.map(function (e) {
        return '<button type="button" data-react="' + esc(e) + '" data-msg="' +
          msg.id + '" aria-label="React ' + esc(e) + '">' + esc(e) + "</button>";
      }).join("") + "</div>";
  }
  html += "</div></article>";
  return html;
}

function chatScrollEl() { return document.getElementById("chat-scroll"); }
function chatNearBottom() {
  const el = chatScrollEl();
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}
function chatScrollToBottom() {
  const el = chatScrollEl();
  if (el) el.scrollTop = el.scrollHeight;
}
function chatFlashMessage(id) {
  const el = document.getElementById("chat-msg-" + id);
  if (!el) return false;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("chat-flash");
  setTimeout(function () { el.classList.remove("chat-flash"); }, 2200);
  return true;
}

/* Slack-style mention highlighting inside a chat textarea: wrap it with
   a backdrop that renders the same text with valid @mentions colored
   (@all amber). The textarea stays the real input (typing, paste,
   mobile keyboard, selection all native); its text is transparent and
   the backdrop shows through. Returns an update() to call after
   programmatic value changes. */
function enhanceChatMentionInput(input) {
  if (!input) return function () {};
  let wrap = input.parentElement;
  let backdrop = wrap && wrap.classList.contains("chat-input-wrap")
    ? wrap.querySelector(".chat-input-backdrop") : null;
  if (!backdrop) {
    wrap = document.createElement("div");
    wrap.className = "chat-input-wrap";
    input.parentNode.insertBefore(wrap, input);
    backdrop = document.createElement("div");
    backdrop.className = "chat-input-backdrop";
    backdrop.setAttribute("aria-hidden", "true");
    wrap.appendChild(backdrop);
    wrap.appendChild(input);
  }
  function update() {
    backdrop.innerHTML = window.renderComposerHighlights(
      input.value, chatState ? chatState.members : []);
    backdrop.scrollTop = input.scrollTop;
    backdrop.scrollLeft = input.scrollLeft;
  }
  if (!input.dataset.mentionHighlight) {
    input.dataset.mentionHighlight = "1";
    input.addEventListener("input", update);
    input.addEventListener("scroll", update);
  }
  update();
  return update;
}

/* Confirmation before sending a message that mentions @all. Resolves
   true for Continue, false for Edit / Esc / backdrop tap. */
function confirmAllMention() {
  return new Promise(function (resolve) {
    const backdrop = document.getElementById("chat-all-confirm");
    if (!backdrop) { resolve(true); return; }
    const continueBtn = document.getElementById("chat-all-continue");
    const editBtn = document.getElementById("chat-all-edit");
    function done(result) {
      backdrop.hidden = true;
      continueBtn.removeEventListener("click", onContinue);
      editBtn.removeEventListener("click", onEdit);
      backdrop.removeEventListener("mousedown", onBackdrop);
      document.removeEventListener("keydown", onKey, true);
      resolve(result);
    }
    function onContinue() { done(true); }
    function onEdit() { done(false); }
    function onBackdrop(ev) { if (ev.target === backdrop) done(false); }
    function onKey(ev) {
      if (ev.key === "Escape") { ev.preventDefault(); done(false); }
      if (ev.key === "Tab") {
        // Keep focus inside the dialog.
        ev.preventDefault();
        (document.activeElement === continueBtn ? editBtn : continueBtn).focus();
      }
    }
    continueBtn.addEventListener("click", onContinue);
    editBtn.addEventListener("click", onEdit);
    backdrop.addEventListener("mousedown", onBackdrop);
    document.addEventListener("keydown", onKey, true);
    backdrop.hidden = false;
    editBtn.focus();
  });
}

function renderChatMessages(keepScroll) {
  const list = document.getElementById("chat-list");
  if (!list || !chatState) return;
  const el = chatScrollEl();
  const prevTop = el ? el.scrollTop : 0;
  const prevHeight = el ? el.scrollHeight : 0;
  const msgs = [...chatState.messages.values()].sort(function (a, b) { return a.id - b.id; });
  list.innerHTML = msgs.length
    ? msgs.map(chatMessageHtml).join("")
    : '<div class="empty"><h2>No messages yet</h2><p>Say hello to your fellow instructors below. Use @name to mention someone, or @all for everyone.</p></div>';
  const olderBtn = document.getElementById("chat-older");
  if (olderBtn) olderBtn.hidden = !chatState.hasMoreOlder;
  if (keepScroll === "bottom") chatScrollToBottom();
  else if (keepScroll === "preserve" && el) {
    el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
  }
  hydrateAvatars(list);
  hydrateChatImages(list);
  wireChatActions();
}

function mergeChatMessages(items) {
  let added = 0;
  (items || []).forEach(function (msg) {
    if (!chatState.messages.has(msg.id)) added++;
    chatState.messages.set(msg.id, msg);
    if (msg.id > chatState.lastId) chatState.lastId = msg.id;
  });
  return added;
}

async function refreshChatBadge() {
  if (!state.user || state.user.role === "student") return;
  try {
    const data = await api("/api/chat/unread-count");
    setChatBadge(data.unread_count || 0);
  } catch (e) { /* badge is best-effort */ }
}
/* Admin badge: certificates waiting for approval. */
async function refreshApprovalBadge() {
  if (!state.user || state.user.role !== "admin") return;
  try {
    const data = await api("/api/notifications/unread-count");
    const count = data.pending_certificate_approvals || 0;
    document.querySelectorAll("[data-approval-badge]").forEach(function (el) {
      el.textContent = count > 99 ? "99+" : String(count);
      el.hidden = !count;
    });
    const feedbackCount = data.pending_instructor_feedback || 0;
    document.querySelectorAll("[data-feedback-badge]").forEach(function (el) {
      el.textContent = feedbackCount > 99 ? "99+" : String(feedbackCount);
      el.hidden = !feedbackCount;
    });
  } catch (e) { /* badge is best-effort */ }
}
function setChatBadge(count) {
  state.chatUnread = count;
  document.querySelectorAll("[data-chat-badge]").forEach(function (el) {
    el.textContent = count > 99 ? "99+" : String(count);
    el.hidden = !count;
  });
  document.querySelectorAll("[data-chat-badge-dot]").forEach(function (el) {
    el.hidden = !count;
  });
}

function wireChatActions() {
  const list = document.getElementById("chat-list");
  if (!list) return;
  list.querySelectorAll("[data-jump]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      jumpToChatMessage(Number(btn.dataset.jump));
    });
  });
  list.querySelectorAll("[data-react]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      try {
        const data = await api(
          "/api/chat/messages/" + btn.dataset.msg + "/reactions",
          { method: "POST", body: { emoji: btn.dataset.react } });
        mergeChatMessages([data.item]);
        renderChatMessages("preserve-pos");
      } catch (err) { window.alert(err.message); }
    });
  });
  list.querySelectorAll("[data-act]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const id = Number(btn.dataset.msg);
      const msg = chatState.messages.get(id);
      if (!msg) return;
      if (btn.dataset.act === "react") {
        const picker = document.getElementById("emoji-" + id);
        const wasHidden = picker.hidden;
        document.querySelectorAll(".emoji-picker").forEach(function (p) { p.hidden = true; });
        picker.hidden = !wasHidden;
      } else if (btn.dataset.act === "reply") {
        chatState.replyTo = msg;
        renderReplyBar();
        document.getElementById("chat-input").focus();
      } else if (btn.dataset.act === "edit") {
        startEditMessage(msg);
      } else if (btn.dataset.act === "delete") {
        if (!confirmAction(msg.mine
          ? "Delete your message?"
          : "Delete this instructor's message? (Admin)")) return;
        actAndRefreshChat(async function () {
          const data = await api("/api/chat/messages/" + id, { method: "DELETE" });
          mergeChatMessages([data.item]);
        });
      }
    });
  });
}

async function actAndRefreshChat(fn) {
  try {
    await fn();
    renderChatMessages("preserve-pos");
  } catch (err) { window.alert(err.message || "Something went wrong."); }
}

function startEditMessage(msg) {
  const article = document.getElementById("chat-msg-" + msg.id);
  if (!article) return;
  const bodyEl = article.querySelector(".chat-body");
  const original = bodyEl.innerHTML;
  bodyEl.innerHTML =
    '<textarea class="chat-edit-input" rows="3" maxlength="2000">' +
    esc(msg.body) + "</textarea>" +
    '<div class="btn-row" style="margin-top:.45rem">' +
    '<button type="button" class="btn small" data-edit-save>Save</button>' +
    '<button type="button" class="btn small ghost" data-edit-cancel>Cancel</button></div>';
  const input = bodyEl.querySelector(".chat-edit-input");
  enhanceChatMentionInput(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  bodyEl.querySelector("[data-edit-cancel]").addEventListener("click", function () {
    bodyEl.innerHTML = original;
  });
  bodyEl.querySelector("[data-edit-save]").addEventListener("click", async function () {
    const text = input.value.trim();
    if (!text) { window.alert("Message cannot be empty."); return; }
    await actAndRefreshChat(async function () {
      const data = await api("/api/chat/messages/" + msg.id,
        { method: "PATCH", body: { body: text } });
      mergeChatMessages([data.item]);
    });
  });
}

function renderReplyBar() {
  const bar = document.getElementById("chat-reply-bar");
  if (!bar) return;
  if (!chatState.replyTo) { bar.hidden = true; bar.innerHTML = ""; return; }
  const msg = chatState.replyTo;
  bar.hidden = false;
  bar.innerHTML = "<span>Replying to <strong>" + esc(msg.author.name) + "</strong>: " +
    esc(String(msg.body || "").slice(0, 90)) + "</span>" +
    '<button type="button" class="icon-btn" id="chat-reply-cancel" aria-label="Cancel reply">' +
    icon("x") + "</button>";
  document.getElementById("chat-reply-cancel").addEventListener("click", function () {
    chatState.replyTo = null;
    renderReplyBar();
  });
}

async function jumpToChatMessage(id) {
  if (chatFlashMessage(id)) return;
  try {
    const data = await api("/api/chat/messages?around_id=" + id + "&limit=50");
    mergeChatMessages(data.items);
    chatState.hasMoreOlder = true;
    renderChatMessages("preserve-pos");
    chatFlashMessage(id);
  } catch (err) { window.alert(err.message); }
}

async function pollChat() {
  if (!chatState || !document.getElementById("chat-list")) return;
  try {
    const wasNearBottom = chatNearBottom();
    const data = await api("/api/chat/messages?limit=50");
    const added = mergeChatMessages(data.items);
    chatState.meHandle = data.me_handle || chatState.meHandle;
    renderPinnedAnnouncement(data.pinned_announcement);
    setChatBadge(data.unread_notifications || 0);
    if (added > 0 && !wasNearBottom) {
      const pill = document.getElementById("chat-new-pill");
      if (pill) pill.hidden = false;
      renderChatMessages("preserve-pos");
    } else {
      renderChatMessages(wasNearBottom ? "bottom" : "preserve-pos");
    }
  } catch (e) { /* keep polling; transient network errors are fine */ }
}

function renderPinnedAnnouncement(pinned) {
  const slot = document.getElementById("chat-pinned");
  if (!slot) return;
  if (!pinned) { slot.innerHTML = ""; slot.hidden = true; return; }
  slot.hidden = false;
  slot.innerHTML = '<div class="chat-pinned-inner">' + icon("megaphone") +
    "<div><strong>Announcement</strong> <span class=\"muted small\">" +
    esc(pinned.author.name) + " · " + esc(chatTime(pinned.created_at)) + "</span>" +
    (pinned.image
      ? '<button type="button" class="chat-image" data-chat-image="' +
        pinned.id + '" aria-label="View image larger">' +
        '<span class="muted small">Loading image…</span></button>'
      : "") +
    (pinned.body
      ? '<div class="chat-body">' +
        window.renderChatBody(pinned.body, pinned.mentions,
          chatState ? chatState.meHandle : null) + "</div>"
      : "") +
    "</div>" +
    '<button type="button" class="btn small ghost" data-pinned-jump="' + pinned.id +
    '">View</button></div>';
  hydrateChatImages(slot);
  const btn = slot.querySelector("[data-pinned-jump]");
  if (btn) btn.addEventListener("click", function () {
    jumpToChatMessage(pinned.id);
  });
}

async function openNotifications() {
  const panel = document.getElementById("chat-notifications");
  if (!panel) return;
  panel.hidden = false;
  const listEl = document.getElementById("chat-notifications-list");
  listEl.innerHTML = loadingHtml();
  try {
    const data = await api("/api/chat/notifications?limit=50");
    setChatBadge(data.unread_count || 0);
    if (!data.items.length) {
      listEl.innerHTML = '<p class="muted" style="padding:1rem">No notifications yet. ' +
        "You'll see @mentions, @all messages and announcements here.</p>";
      return;
    }
    listEl.innerHTML = data.items.map(function (n) {
      const label = n.type === "announcement" ? "Announcement"
        : n.type === "all" ? "@all mention" : "Mentioned you";
      return '<button type="button" class="chat-notification' + (n.read ? "" : " unread") +
        '" data-notification="' + n.id + '" data-message="' + n.message_id + '">' +
        '<span class="chat-notification-top"><strong>' + esc(label) + "</strong>" +
        '<span class="muted small">' + esc(chatTime(n.created_at)) + "</span></span>" +
        "<span>" + esc(n.actor_name || "Instructor") + ": " +
        esc(n.snippet || "Message deleted") + "</span></button>";
    }).join("");
    listEl.querySelectorAll("[data-notification]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        panel.hidden = true;
        try {
          const res = await api("/api/chat/notifications/read",
            { method: "POST", body: { ids: [Number(btn.dataset.notification)] } });
          setChatBadge(res.unread_count || 0);
        } catch (e) { /* still jump */ }
        jumpToChatMessage(Number(btn.dataset.message));
      });
    });
  } catch (err) {
    listEl.innerHTML = '<div class="alert error">' + esc(err.message) + "</div>";
  }
}

async function viewChat(params, query, seq) {
  stopChatPolling();
  setLoading();
  const [membersData, data] = await Promise.all([
    api("/api/chat/members"),
    api("/api/chat/messages?limit=50"),
  ]);
  if (!stillCurrent(seq)) return;
  chatState = {
    messages: new Map(),
    members: membersData.items || [],
    meHandle: data.me_handle || membersData.me_handle || null,
    hasMoreOlder: !!data.has_more_older,
    lastId: 0,
    replyTo: null,
    announce: false,
  };
  mergeChatMessages(data.items);
  setChatBadge(data.unread_notifications || 0);
  const isAdmin = state.user.role === "admin";

  setView(
    '<section class="chat-shell card">' +
      '<div class="chat-head">' +
        "<div><h1>Instructor chat</h1>" +
        '<p class="muted small">All instructors + admin · you are @' +
          esc(chatState.meHandle || "") + "</p></div>" +
        '<button type="button" class="icon-btn chat-bell" id="chat-bell" ' +
          'aria-label="Notifications" title="Notifications">' + icon("bell") +
          '<span class="nav-badge" data-chat-badge hidden></span></button>' +
      "</div>" +
      '<div id="chat-pinned" class="chat-pinned" hidden></div>' +
      '<div class="chat-scroll" id="chat-scroll">' +
        '<button type="button" class="btn small ghost chat-older" id="chat-older">' +
          "Load older messages</button>" +
        '<div id="chat-list" aria-live="polite"></div>' +
      "</div>" +
      '<button type="button" id="chat-new-pill" class="chat-new-pill" hidden>' +
        "New messages ↓</button>" +
      '<div id="chat-reply-bar" class="chat-reply-bar" hidden></div>' +
      '<form id="chat-form" class="chat-composer">' +
        '<div class="chat-mention-box" id="chat-mention-box" hidden></div>' +
        '<div id="chat-attach-preview" class="chat-attach-preview" hidden></div>' +
        '<div class="chat-input-wrap">' +
          '<div class="chat-input-backdrop" aria-hidden="true"></div>' +
          '<textarea id="chat-input" rows="2" maxlength="2000" ' +
            'placeholder="Message instructors… @name or @all to mention" ' +
            'aria-label="Message instructors"></textarea>' +
        "</div>" +
        '<div class="chat-composer-row">' +
          (isAdmin
            ? '<label class="checkbox-row chat-announce-toggle" ' +
              'title="Announcement (admin only)">' +
              '<input type="checkbox" id="chat-announce" ' +
              'aria-label="Send as announcement"> ' + icon("megaphone") +
              '<span class="chat-announce-label">Announcement</span></label>'
            : '<span class="muted small chat-composer-hint">' +
              "Enter to send · Shift+Enter for new line</span>") +
          '<label class="btn secondary chat-attach" for="chat-image-file" ' +
            'title="Attach an image" aria-label="Attach an image">' +
            icon("image") + '<span class="chat-image-label">Image</span></label>' +
          '<input type="file" id="chat-image-file" class="visually-hidden" ' +
            'accept=".jpg,.jpeg,.png,.webp,.gif,image/jpeg,image/png,' +
            'image/webp,image/gif">' +
          '<button type="submit" class="btn chat-send" id="chat-send">' +
            icon("send") + '<span class="chat-send-label">Send</span></button>' +
        "</div>" +
        '<div class="alert" role="alert"></div>' +
      "</form>" +
      '<div id="chat-all-confirm" class="chat-confirm-backdrop" hidden>' +
        '<div class="chat-confirm" role="alertdialog" aria-modal="true" ' +
          'aria-labelledby="chat-all-confirm-title" ' +
          'aria-describedby="chat-all-confirm-text">' +
          '<h2 id="chat-all-confirm-title">Notify all instructors?</h2>' +
          '<p id="chat-all-confirm-text">This message includes ' +
            '<span class="mention mention-all">@all</span> and will notify ' +
            "all instructors. Continue or edit?</p>" +
          '<div class="chat-confirm-actions">' +
            '<button type="button" class="btn ghost" id="chat-all-edit">' +
              "Edit</button>" +
            '<button type="button" class="btn" id="chat-all-continue">' +
              "Continue</button>" +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div id="chat-notifications" class="chat-notifications" hidden>' +
        '<div class="chat-notifications-head"><h2>Notifications</h2>' +
        '<span class="btn-row">' +
        '<button type="button" class="btn small ghost" id="chat-notifications-read-all">' +
          "Mark all read</button>" +
        '<button type="button" class="icon-btn" id="chat-notifications-close" ' +
          'aria-label="Close notifications">' + icon("x") + "</button></span></div>" +
        '<div id="chat-notifications-list"></div>' +
      "</div>" +
    "</section>");

  renderPinnedAnnouncement(data.pinned_announcement);
  renderChatMessages("bottom");
  setChatBadge(data.unread_notifications || 0);

  document.getElementById("chat-bell").addEventListener("click", openNotifications);
  document.getElementById("chat-notifications-close")
    .addEventListener("click", function () {
      document.getElementById("chat-notifications").hidden = true;
    });
  document.getElementById("chat-notifications-read-all")
    .addEventListener("click", async function () {
      try {
        const res = await api("/api/chat/notifications/read",
          { method: "POST", body: { all: true } });
        setChatBadge(res.unread_count || 0);
        openNotifications();
      } catch (err) { window.alert(err.message); }
    });
  document.getElementById("chat-new-pill").addEventListener("click", function () {
    this.hidden = true;
    chatScrollToBottom();
  });
  document.getElementById("chat-older").addEventListener("click", async function () {
    const msgs = [...chatState.messages.values()].sort(function (a, b) { return a.id - b.id; });
    if (!msgs.length) return;
    this.disabled = true;
    try {
      const older = await api(
        "/api/chat/messages?before_id=" + msgs[0].id + "&limit=50");
      mergeChatMessages(older.items);
      chatState.hasMoreOlder = !!older.has_more_older;
      renderChatMessages("preserve");
    } catch (err) { window.alert(err.message); }
    this.disabled = false;
  });

  const input = document.getElementById("chat-input");
  const updateComposerHighlight = enhanceChatMentionInput(input);
  const mentionBox = document.getElementById("chat-mention-box");
  let mentionChoices = [];
  let mentionIndex = 0;

  function closeMentions() { mentionBox.hidden = true; mentionChoices = []; }
  function currentMentionQuery() {
    const upto = input.value.slice(0, input.selectionStart);
    const m = upto.match(/(^|[^\w@])@([a-zA-Z0-9_-]*)$/);
    return m ? m[2].toLowerCase() : null;
  }
  function showMentions() {
    const q = currentMentionQuery();
    if (q === null) { closeMentions(); return; }
    const all = [{ handle: "all", name: "Everyone", role: "" }]
      .concat(chatState.members);
    mentionChoices = all.filter(function (m) {
      return m.handle.toLowerCase().startsWith(q) ||
        m.name.toLowerCase().includes(q);
    }).slice(0, 8);
    if (!mentionChoices.length) { closeMentions(); return; }
    mentionIndex = 0;
    mentionBox.innerHTML = mentionChoices.map(function (m, i) {
      const isAll = m.handle === "all";
      return '<button type="button" class="chat-mention-choice' +
        (isAll ? " chat-mention-choice-all" : "") +
        (i === mentionIndex ? " active" : "") + '" data-handle="' + esc(m.handle) + '">' +
        (isAll
          ? '<span class="chat-mention-all-icon">' + icon("megaphone") + "</span>"
          : avatarHtml(m, "avatar-sm")) +
        "<strong>@" + esc(m.handle) + "</strong><span>" +
        (isAll ? "Notify everyone"
          : esc(m.name) + (m.role ? " · " + esc(m.role) : "")) +
        "</span></button>";
    }).join("");
    mentionBox.hidden = false;
    hydrateAvatars(mentionBox);
    mentionBox.querySelectorAll("[data-handle]").forEach(function (btn) {
      btn.addEventListener("mousedown", function (ev) {
        ev.preventDefault();
        pickMention(btn.dataset.handle);
      });
    });
  }
  function pickMention(handle) {
    const start = input.selectionStart;
    const upto = input.value.slice(0, start);
    const replaced = upto.replace(/@([a-zA-Z0-9_-]*)$/, "@" + handle + " ");
    input.value = replaced + input.value.slice(start);
    const pos = replaced.length;
    input.focus();
    input.setSelectionRange(pos, pos);
    updateComposerHighlight();
    closeMentions();
  }
  input.addEventListener("input", showMentions);
  input.addEventListener("keydown", function (ev) {
    if (!mentionBox.hidden && mentionChoices.length) {
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        mentionIndex = (mentionIndex +
          (ev.key === "ArrowDown" ? 1 : -1) + mentionChoices.length) %
          mentionChoices.length;
        mentionBox.querySelectorAll(".chat-mention-choice").forEach(function (el, i) {
          el.classList.toggle("active", i === mentionIndex);
        });
        return;
      }
      if (ev.key === "Enter" || ev.key === "Tab") {
        ev.preventDefault();
        pickMention(mentionChoices[mentionIndex].handle);
        return;
      }
      if (ev.key === "Escape") { closeMentions(); return; }
    }
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      document.getElementById("chat-form").requestSubmit();
    }
  });
  input.addEventListener("blur", function () {
    setTimeout(closeMentions, 150);
  });

  let attachedImage = null;
  const imageInput = document.getElementById("chat-image-file");
  const attachPreview = document.getElementById("chat-attach-preview");
  function clearAttachment() {
    attachedImage = null;
    imageInput.value = "";
    attachPreview.hidden = true;
    attachPreview.innerHTML = "";
  }
  imageInput.addEventListener("change", function () {
    const file = imageInput.files && imageInput.files[0];
    if (!file) return;
    attachedImage = file;
    const url = URL.createObjectURL(file);
    attachPreview.hidden = false;
    attachPreview.innerHTML = '<img src="' + url + '" alt="Attached image">' +
      '<span class="muted small">Image attached — add a caption if you ' +
      "like, then Send.</span>" +
      '<button type="button" class="btn small ghost" ' +
      'id="chat-attach-remove">Remove</button>';
    document.getElementById("chat-attach-remove")
      .addEventListener("click", clearAttachment);
    input.focus();
  });

  async function resizeChatImage(file) {
    if (file.type === "image/gif") return file; // keep animation
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= 1500000) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(function (resolve) {
      canvas.toBlob(resolve, "image/jpeg", 0.85);
    });
    if (!blob) return file;
    return new File([blob], "chat-image.jpg", { type: "image/jpeg" });
  }

  bindForm(document.getElementById("chat-form"), async function () {
    const text = input.value.trim();
    if (!text && !attachedImage) return;
    // @all notifies every instructor — confirm once before sending
    // (also covers announcement + @all; announcement alone is unchanged).
    if (window.containsAllMention(text) && !(await confirmAllMention())) {
      input.focus();
      return;
    }
    const announceBox = document.getElementById("chat-announce");
    let data2;
    if (attachedImage) {
      let upload = attachedImage;
      try { upload = await resizeChatImage(attachedImage); } catch (e) { /* server validates */ }
      const form = new FormData();
      form.append("body", text);
      if (chatState.replyTo) form.append("parent_id", chatState.replyTo.id);
      form.append("announcement", announceBox && announceBox.checked ? "1" : "0");
      form.append("image", upload);
      data2 = await api("/api/chat/messages", { method: "POST", form: form });
    } else {
      data2 = await api("/api/chat/messages", {
        method: "POST",
        body: {
          body: text,
          parent_id: chatState.replyTo ? chatState.replyTo.id : undefined,
          announcement: announceBox ? announceBox.checked : false,
        },
      });
    }
    mergeChatMessages([data2.item]);
    input.value = "";
    updateComposerHighlight();
    clearAttachment();
    if (announceBox) announceBox.checked = false;
    chatState.replyTo = null;
    renderReplyBar();
    closeMentions();
    renderChatMessages("bottom");
    if (data2.item.is_announcement) renderPinnedAnnouncement(data2.item);
    input.focus();
  });

  chatPollTimer = setInterval(pollChat, 5000);
  if (query.get("notifications") === "1") openNotifications();
  const jumpId = Number(query.get("message"));
  if (jumpId) jumpToChatMessage(jumpId);
}

/* ---------------------------------- Boot --------------------------------- */

route();
setInterval(refreshChatBadge, 30000);
