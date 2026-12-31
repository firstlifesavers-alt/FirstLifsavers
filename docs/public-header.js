/* First LifeSavers — public page header session state.
   The public pages (classes, instructors, certificate sample) always
   show a clear way in:
   - Logged out: "See my certificates" + "Instructor login" (in the HTML).
   - Logged in: who you are + "Open portal" (or "My certificates" for
     students) + "Log out", so there is never a header with no login /
     switch-account option. */
(function () {
  "use strict";

  var API_BASE = ((window.PORTAL_CONFIG || {}).API_BASE || "")
    .replace(/\/+$/, "");
  var TOKEN_KEY = "fls_portal_token";
  var USER_KEY = "fls_portal_user";

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function initials(name) {
    return String(name || "?").trim().split(/\s+/).slice(0, 2)
      .map(function (part) { return part.charAt(0).toUpperCase(); }).join("");
  }

  function renderLoggedIn(nav, user) {
    var firstName = String(user.name || "").trim().split(/\s+/)[0] || "";
    var isStudent = user.role === "student";
    nav.innerHTML =
      '<span class="header-user" title="Logged in as ' + esc(user.name) +
        " (" + esc(user.role) + ')">' +
        '<span class="avatar header-avatar" aria-hidden="true">' +
          esc(initials(user.name)) + "</span>" +
        '<span class="header-user-name">' + esc(firstName) + "</span>" +
      "</span>" +
      '<a class="btn btn-login btn-open-portal" href="index.html#/dashboard">' +
        (isStudent ? "My certificates" : "Open portal") + "</a>" +
      '<button type="button" class="btn btn-header-ghost btn-header-logout" ' +
        'id="public-logout">Log out</button>';
    var btn = document.getElementById("public-logout");
    if (btn) {
      btn.addEventListener("click", function () {
        var token = localStorage.getItem(TOKEN_KEY);
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
        if (token && API_BASE) {
          fetch(API_BASE + "/api/auth/logout", {
            method: "POST",
            headers: { Authorization: "Bearer " + token },
          }).catch(function () { /* already logged out locally */ })
            .then(function () { location.reload(); });
        } else {
          location.reload();
        }
      });
    }
  }

  function init() {
    var nav = document.querySelector(".site-header .header-actions");
    if (!nav) return;
    var token = null, user = null;
    try {
      token = localStorage.getItem(TOKEN_KEY);
      user = JSON.parse(localStorage.getItem(USER_KEY) || "null");
    } catch (e) { /* storage unavailable: stay logged-out header */ }
    if (!token) return; // logged out: HTML already shows both logins
    if (user && user.name) {
      renderLoggedIn(nav, user);
      return;
    }
    // Token but no cached user: ask the API who this is.
    if (!API_BASE) return;
    fetch(API_BASE + "/api/auth/me", {
      headers: { Authorization: "Bearer " + token },
    }).then(function (res) {
      if (!res.ok) throw new Error("session expired");
      return res.json();
    }).then(function (data) {
      if (data && data.user) {
        try {
          localStorage.setItem(USER_KEY, JSON.stringify(data.user));
        } catch (e) { /* ignore */ }
        renderLoggedIn(nav, data.user);
      }
    }).catch(function () {
      // Expired/invalid session: clear it so the login buttons work.
      try {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
      } catch (e) { /* ignore */ }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
