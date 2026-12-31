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
    })
    .catch(function () {
      root.innerHTML =
        '<section class="card"><p class="muted">Could not load the instructor ' +
        "list right now. Please try again later.</p></section>";
    });
})();
