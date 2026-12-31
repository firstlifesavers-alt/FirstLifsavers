/* First LifeSavers — public classes page (no login).
   GET  /api/public/classes
   POST /api/public/classes/:id/join  {name,email,phone,note?}
   All user data is escaped with esc() before it reaches innerHTML. */
(function () {
  "use strict";

  var API_BASE = ((window.PORTAL_CONFIG || {}).API_BASE || "").replace(/\/+$/, "");
  var root = document.getElementById("classes-root");

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function fmtDateTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d)) return String(iso);
    return d.toLocaleString(undefined, {
      weekday: "short", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit",
    });
  }

  function seatsBadge(cls) {
    if (cls.seats_left == null) return "";
    if (cls.seats_left <= 0) return '<span class="badge red">Class full — waitlist open</span>';
    if (cls.seats_left <= 3) return '<span class="badge amber">Only ' + esc(cls.seats_left) + " seat(s) left</span>";
    return '<span class="badge green">' + esc(cls.seats_left) + " seats left</span>";
  }

  function classCard(cls) {
    var full = cls.seats_left != null && cls.seats_left <= 0;
    var when = fmtDateTime(cls.starts_at);
    if (cls.ends_at) when += " – " + fmtDateTime(cls.ends_at);
    return (
      '<article class="card class-card" data-class-id="' + esc(cls.id) + '">' +
        '<div class="page-head" style="margin-bottom:.4rem">' +
          "<h2>" + esc(cls.title) + "</h2>" + seatsBadge(cls) +
        "</div>" +
        '<p class="when">' + esc(when) + "</p>" +
        '<p class="meta">' +
          (cls.type_name ? esc(cls.type_name) + " · " : "") +
          "Hosted by <strong>" + esc(cls.owner_name || "First LifeSavers") + "</strong>" +
          (cls.location ? "<br>Location: " + esc(cls.location) : "") +
          (cls.price_note ? "<br>" + esc(cls.price_note) : "") +
        "</p>" +
        (cls.description ? "<p>" + esc(cls.description) + "</p>" : "") +
        '<div class="join-slot"></div>' +
        '<button type="button" class="btn join-toggle">' +
          (full ? "Join the waitlist" : "Reserve my seat") +
        "</button>" +
      "</article>"
    );
  }

  function joinFormHtml(full) {
    return (
      '<form class="join-form" novalidate>' +
        "<h3>" + (full ? "Join the waitlist" : "Reserve your seat") + "</h3>" +
        '<div class="alert" role="alert"></div>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Full name *<input type="text" name="name" required autocomplete="name"></label></div>' +
          '<div class="field"><label>Email *<input type="email" name="email" required autocomplete="email"></label></div>' +
          '<div class="field"><label>Phone<input type="tel" name="phone" autocomplete="tel"></label></div>' +
          '<div class="field"><label>Note (optional)<input type="text" name="note"></label></div>' +
        "</div>" +
        '<div class="btn-row">' +
          '<button type="submit" class="btn">' + (full ? "Join waitlist" : "Confirm reservation") + "</button>" +
          '<button type="button" class="btn ghost join-cancel">Cancel</button>' +
        "</div>" +
      "</form>"
    );
  }

  function wireCard(card, cls) {
    var toggle = card.querySelector(".join-toggle");
    var slot = card.querySelector(".join-slot");
    toggle.addEventListener("click", function () {
      toggle.hidden = true;
      slot.innerHTML = joinFormHtml(cls.seats_left != null && cls.seats_left <= 0);
      var form = slot.querySelector("form");
      form.querySelector(".join-cancel").addEventListener("click", function () {
        slot.innerHTML = "";
        toggle.hidden = false;
      });
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        submitJoin(form, cls, slot);
      });
      var first = form.querySelector("input[name=name]");
      if (first) first.focus();
    });
  }

  function submitJoin(form, cls, slot) {
    var alertBox = form.querySelector(".alert");
    var btn = form.querySelector('button[type="submit"]');
    var data = {
      name: form.name.value.trim(),
      email: form.email.value.trim(),
      phone: form.phone.value.trim(),
      note: form.note.value.trim(),
    };
    if (!data.name || !data.email) {
      alertBox.className = "alert error";
      alertBox.textContent = "Please enter your name and email.";
      return;
    }
    btn.disabled = true;
    btn.textContent = "Sending…";
    fetch(API_BASE + "/api/public/classes/" + encodeURIComponent(cls.id) + "/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (!res.ok) throw new Error(body.error || "Could not join this class. Please try again.");
          return body;
        });
      })
      .then(function (body) {
        var enrollment = body.item || body.enrollment || body;
        var waitlisted = enrollment && enrollment.status === "waitlisted";
        slot.innerHTML =
          '<div class="alert success" role="status">' +
          (waitlisted
            ? "You're on the waitlist for <strong>" + esc(cls.title) + "</strong>. " +
              "We'll email you if a seat opens up."
            : "You're in! Your seat in <strong>" + esc(cls.title) + "</strong> is reserved. " +
              "A confirmation email is on its way to " + esc(data.email) + ".") +
          "</div>";
      })
      .catch(function (err) {
        btn.disabled = false;
        btn.textContent = "Try again";
        alertBox.className = "alert error";
        alertBox.textContent = err.message || "Something went wrong. Please try again.";
      });
  }


  // Live search over the loaded class cards (same pattern as portal).
  function wireSearch(cards, total) {
    var input = root.querySelector("[data-list-search]");
    var clearBtn = root.querySelector("[data-list-clear]");
    var countPill = root.querySelector("[data-list-count]");
    var noMatches = root.querySelector("[data-list-no-matches]");
    if (!input) return;
    function apply() {
      var query = input.value.trim().toLowerCase();
      var terms = query.split(/\s+/).filter(Boolean);
      var visible = 0;
      cards.forEach(function (card) {
        var haystack = card.textContent.toLowerCase();
        var show = terms.every(function (t) {
          return haystack.indexOf(t) !== -1;
        });
        card.hidden = !show;
        if (show) visible += 1;
      });
      countPill.textContent = query ? visible + " of " + total : String(total);
      clearBtn.hidden = !query;
      noMatches.hidden = !(query && visible === 0);
      noMatches.querySelector("[data-list-query]").textContent =
        input.value.trim();
    }
    input.addEventListener("input", apply);
    clearBtn.addEventListener("click", function () {
      input.value = ""; apply(); input.focus();
    });
  }

  function load() {
    fetch(API_BASE + "/api/public/classes")
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (!res.ok) throw new Error(body.error || "Could not load classes.");
          return body;
        });
      })
      .then(function (body) {
        var items = body.items || [];
        if (!items.length) {
          root.innerHTML =
            '<div class="card empty"><h2>No upcoming classes right now</h2>' +
            "<p>Please check back soon, or contact First LifeSavers to schedule training.</p></div>";
          return;
        }
        root.innerHTML =
          '<div data-list-card><div class="list-head"><h2>Upcoming classes ' +
          '<span class="count-pill" data-list-count>' + items.length +
          '</span></h2></div>' +
          '<div class="list-tools"><div class="list-search">' +
          '<input type="search" data-list-search autocomplete="off" ' +
          'placeholder="Search title, location or instructor…" ' +
          'aria-label="Search classes">' +
          '<button type="button" class="list-search-clear" data-list-clear ' +
          'aria-label="Clear search" hidden>&times;</button></div></div>' +
          items.map(classCard).join("") +
          '<p class="muted list-no-matches" data-list-no-matches hidden>' +
          'No matches for “<span data-list-query></span>”. ' +
          'Try a different search.</p></div>';
        var cards = root.querySelectorAll(".class-card");
        items.forEach(function (cls, i) { wireCard(cards[i], cls); });
        wireSearch(cards, items.length);
      })
      .catch(function (err) {
        root.innerHTML =
          '<div class="alert error" role="alert">' + esc(err.message) + "</div>" +
          '<p><button type="button" class="btn ghost" id="retry">Try again</button></p>';
        document.getElementById("retry").addEventListener("click", load);
      });
  }

  // Link to the public instructors page only when the admin published it.
  fetch(API_BASE + "/api/public/instructors")
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (data && data.published) {
        document.getElementById("instructors-link").innerHTML =
          ' · <a href="instructors.html">Our instructors</a>';
      }
    })
    .catch(function () { /* footer link is optional */ });

  load();
})();
