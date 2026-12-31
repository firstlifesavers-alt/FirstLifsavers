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
      root.innerHTML = items.length
        ? '<div class="grid cols-3">' + items.map(instructorCard).join("") + "</div>"
        : '<section class="card"><p class="muted">No instructors listed yet.</p></section>';
    })
    .catch(function () {
      root.innerHTML =
        '<section class="card"><p class="muted">Could not load the instructor ' +
        "list right now. Please try again later.</p></section>";
    });
})();
