/* First LifeSavers — public instructors page (no login).
   GET /api/public/instructors
   Only published data is returned by the API; everything is escaped here. */
(function () {
  "use strict";

  var API_BASE = ((window.PORTAL_CONFIG || {}).API_BASE || "").replace(/\/+$/, "");
  var root = document.getElementById("instructors-root");

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function initials(name) {
    return String(name || "?").trim().split(/\s+/).slice(0, 2)
      .map(function (part) { return part.charAt(0).toUpperCase(); }).join("");
  }

  function genderLabel(gender) {
    return gender === "male" ? "Male" : gender === "female" ? "Female" : "";
  }

  function stars(rating) {
    if (!rating) return "";
    var out = "";
    for (var i = 1; i <= 5; i++) out += i <= rating ? "★" : "☆";
    return '<span class="feedback-stars" aria-label="' + esc(rating) +
      ' out of 5 stars">' + out + "</span> ";
  }

  function fmtDate(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleDateString(undefined, {
      month: "short", day: "numeric", year: "numeric",
    });
  }

  function feedbackHtml(person) {
    var items = person.feedback || [];
    var head = "";
    if (items.length) {
      head = '<p class="feedback-summary">' +
        (person.average_rating ? stars(Math.round(person.average_rating)) +
          "<strong>" + esc(person.average_rating) + "</strong> · " : "") +
        esc(items.length) + (items.length === 1 ? " review" : " reviews") +
        "</p>";
    }
    var list = items.map(function (f) {
      return '<div class="feedback-item">' + stars(f.rating) +
        '<span class="feedback-text">' + esc(f.body) + "</span>" +
        '<div class="muted small">— ' + esc(f.author_name || "Anonymous") +
        (f.created_at ? " · " + esc(fmtDate(f.created_at)) : "") +
        "</div></div>";
    }).join("");
    return '<div class="instructor-feedback">' + head + list +
      '<button type="button" class="btn small secondary feedback-toggle" ' +
        'data-feedback-toggle="' + esc(person.id) + '">Send feedback</button>' +
      '<form class="feedback-form" data-feedback-form="' + esc(person.id) +
        '" hidden novalidate>' +
        '<div class="alert" role="alert" hidden></div>' +
        '<label>Your rating (optional)' +
          '<span class="feedback-star-input" role="radiogroup" ' +
            'aria-label="Rating">' +
            [5, 4, 3, 2, 1].map(function (n) {
              return '<label class="star-choice">' +
                '<input type="radio" name="rating" value="' + n + '">' +
                '<span aria-hidden="true">★</span>' +
                '<span class="sr-only">' + n + " stars</span></label>";
            }).join("") +
          "</span></label>" +
        '<label>Your name (optional)' +
          '<input type="text" name="author_name" maxlength="80" ' +
            'autocomplete="name" placeholder="Shown with your feedback">' +
        "</label>" +
        '<label>Your email (optional, never shown)' +
          '<input type="email" name="author_email" maxlength="120" ' +
            'autocomplete="email" placeholder="Only if we need to reply">' +
        "</label>" +
        '<label>Feedback *' +
          '<textarea name="body" rows="3" maxlength="1000" required ' +
            'placeholder="How was your class with ' + esc(person.name) +
            '?"></textarea></label>' +
        // Honeypot: hidden from people, catches simple bots.
        '<label class="hp-field" aria-hidden="true">Website' +
          '<input type="text" name="website" tabindex="-1" ' +
            'autocomplete="off"></label>' +
        '<p class="muted small">Feedback is reviewed by an admin ' +
          "before it appears on this page.</p>" +
        '<button type="submit" class="btn small">Send feedback</button>' +
      "</form></div>";
  }

  function wireFeedback() {
    root.querySelectorAll("[data-feedback-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var form = root.querySelector(
          '[data-feedback-form="' + btn.dataset.feedbackToggle + '"]');
        if (!form) return;
        form.hidden = !form.hidden;
        if (!form.hidden) {
          var area = form.querySelector("textarea");
          if (area) area.focus();
        }
      });
    });
    root.querySelectorAll("[data-feedback-form]").forEach(function (form) {
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var alertBox = form.querySelector(".alert");
        var submit = form.querySelector('[type="submit"]');
        var ratingEl = form.querySelector('[name="rating"]:checked');
        var payload = {
          author_name: form.author_name.value.trim(),
          author_email: form.author_email.value.trim(),
          rating: ratingEl ? Number(ratingEl.value) : null,
          body: form.body.value.trim(),
          website: form.website.value,
        };
        submit.disabled = true;
        fetch(API_BASE + "/api/public/instructors/" +
            encodeURIComponent(form.dataset.feedbackForm) + "/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }).then(function (res) {
          return res.json().catch(function () { return {}; })
            .then(function (data) {
              if (!res.ok) {
                throw new Error(data.error ||
                  "Could not send feedback. Please try again.");
              }
              return data;
            });
        }).then(function (data) {
          form.innerHTML = '<p class="feedback-thanks" role="status">' +
            esc(data.message ||
              "Thank you — your feedback was sent for admin review.") +
            "</p>";
        }).catch(function (err) {
          alertBox.hidden = false;
          alertBox.className = "alert error";
          alertBox.textContent = err.message;
          submit.disabled = false;
        });
      });
    });
  }

  function instructorCard(person) {
    var quals = (person.qualifications || []).map(function (q) {
      return '<span class="badge navy">' + esc(q.type_name) +
        (q.organization ? " · " + esc(q.organization) : "") +
        (q.implied ? " (included with " + esc(q.included_with) + ")" : "") +
        "</span>";
    }).join(" ");
    var meta = [genderLabel(person.gender), person.phone || ""]
      .filter(Boolean).join(" · ");
    return (
      '<article class="card instructor-card">' +
        '<div class="instructor-head">' +
          (person.avatar_url
            ? '<span class="avatar has-picture"><img class="avatar-img" src="' +
              esc(API_BASE + person.avatar_url) + '" alt=""></span>'
            : '<span class="avatar" aria-hidden="true">' +
              esc(initials(person.name)) + "</span>") +
          "<div><h2>" + esc(person.name) +
            (person.role === "admin" ? ' <span class="badge navy">Admin</span>' : "") +
          "</h2>" +
          (meta ? '<p class="muted small">' + esc(meta) + "</p>" : "") +
          "</div>" +
        "</div>" +
        "<p>" + (quals ||
          '<span class="muted small">Qualifications coming soon.</span>') + "</p>" +
        feedbackHtml(person) +
      "</article>"
    );
  }


  // Live search over the loaded instructor cards (same as portal).
  function wireSearch(total) {
    var input = root.querySelector("[data-list-search]");
    var clearBtn = root.querySelector("[data-list-clear]");
    var countPill = root.querySelector("[data-list-count]");
    var noMatches = root.querySelector("[data-list-no-matches]");
    var cards = root.querySelectorAll(".instructor-card");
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

  fetch(API_BASE + "/api/public/instructors")
    .then(function (res) {
      if (!res.ok) throw new Error("Could not load instructors.");
      return res.json();
    })
    .then(function (data) {
      if (!data.published) {
        root.innerHTML =
          '<section class="card"><h2>Coming soon</h2>' +
          '<p class="muted">Our instructor list is not published yet. ' +
          'See our <a href="classes.html">upcoming classes</a>.</p></section>';
        return;
      }
      var items = data.items || [];
      if (!items.length) {
        root.innerHTML =
          '<section class="card"><p class="muted">No instructors listed yet.</p></section>';
        return;
      }
      root.innerHTML =
        '<div data-list-card><div class="list-head"><h2>Instructors ' +
        '<span class="count-pill" data-list-count>' + items.length +
        '</span></h2></div>' +
        '<div class="list-tools"><div class="list-search">' +
        '<input type="search" data-list-search autocomplete="off" ' +
        'placeholder="Search name or qualification…" ' +
        'aria-label="Search instructors">' +
        '<button type="button" class="list-search-clear" data-list-clear ' +
        'aria-label="Clear search" hidden>&times;</button></div></div>' +
        '<div class="grid cols-3">' + items.map(instructorCard).join("") +
        "</div>" +
        '<p class="muted list-no-matches" data-list-no-matches hidden>' +
        'No matches for “<span data-list-query></span>”. ' +
        'Try a different search.</p></div>';
      wireSearch(items.length);
      wireFeedback();
    })
    .catch(function () {
      root.innerHTML =
        '<section class="card"><p class="muted">Could not load the instructor ' +
        "list right now. Please try again later.</p></section>";
    });
})();
