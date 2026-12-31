/* First LifeSavers — certificate downloads (letter + business card,
   PDF + PNG image), generated entirely in the browser. No libraries,
   no server, no cost.
   Letter: 11 x 8.5 in landscape (the certificate design), 3300x2550 px.
   Business card: 3.5 x 2 in, 1050x600 px, compact design.
   PDF: the rendered image embedded in a one-page PDF at exact size. */
(function (global) {
  "use strict";

  var NAVY = "#182945";
  var RED = "#D3213A";
  var INK = "#1c2430";
  var MUTED = "#5b6779";
  var FONT = "Montserrat, Arial, Helvetica, sans-serif";

  var SPECS = {
    letter: {
      label: "Letter 8.5 × 11 in",
      widthIn: 11, heightIn: 8.5,
      pxW: 3300, pxH: 2550, ptW: 792, ptH: 612,
    },
    card: {
      label: "Business card 3.5 × 2 in",
      widthIn: 3.5, heightIn: 2,
      pxW: 1050, pxH: 600, ptW: 252, ptH: 144,
    },
  };

  function slug(text) {
    return String(text || "certificate").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60)
      || "certificate";
  }

  function filenameFor(data, size, format) {
    var base = slug(data.filenameBase ||
      ((data.name || "certificate") + "-" + (data.serial || "")));
    return base + "-" + (size === "card" ? "business-card" : "letter") +
      "." + (format === "pdf" ? "pdf" : "png");
  }

  /* ------------------------------ drawing ------------------------------ */

  function heart(ctx, cx, cy, size, color) {
    // size = width; heart drawn centered at cx,cy.
    var w = size, h = size * 0.92;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(w / 100, h / 100);
    ctx.beginPath();
    ctx.moveTo(0, 38);
    ctx.bezierCurveTo(-52, 2, -50, -42, -24, -42);
    ctx.bezierCurveTo(-10, -42, -2, -34, 0, -26);
    ctx.bezierCurveTo(2, -34, 10, -42, 24, -42);
    ctx.bezierCurveTo(50, -42, 52, 2, 0, 38);
    ctx.closePath();
    ctx.fillStyle = color || RED;
    ctx.fill();
    // ECG pulse line across the heart, like the logo.
    ctx.beginPath();
    ctx.moveTo(-34, -4); ctx.lineTo(-14, -4); ctx.lineTo(-8, 8);
    ctx.lineTo(0, -20); ctx.lineTo(8, 12); ctx.lineTo(14, -4);
    ctx.lineTo(34, -4);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 6;
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.stroke();
    ctx.restore();
  }

  /* Real logo from Abe's logo pack, drawn into the certificate.
     Falls back to the drawn heart + text if the image can't load
     (e.g. offline), so downloads never break. */
  var logoImages = { horizontal: null, stackedWhite: null };
  function loadLogo(src) {
    return new Promise(function (resolve) {
      if (typeof Image === "undefined") { resolve(null); return; }
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
  }
  function loadLogos() {
    if (logoImages.horizontal && logoImages.stackedWhite) {
      return Promise.resolve(logoImages);
    }
    return Promise.all([
      loadLogo("assets/logo-horizontal.svg"),
      loadLogo("assets/logo-stacked-white.svg"),
    ]).then(function (imgs) {
      logoImages.horizontal = imgs[0];
      logoImages.stackedWhite = imgs[1];
      return logoImages;
    });
  }

  function fitFont(ctx, text, weight, startSize, maxWidth, family) {
    var size = startSize;
    while (size > 10) {
      ctx.font = weight + " " + size + "px " + (family || FONT);
      if (ctx.measureText(text).width <= maxWidth) break;
      size -= 2;
    }
    return size;
  }

  function centered(ctx, text, x, y) {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x, y);
  }

  function wrapLines(ctx, text, maxWidth) {
    var words = String(text || "").split(/\s+/).filter(Boolean);
    var lines = [], line = "";
    words.forEach(function (word) {
      var trial = line ? line + " " + word : word;
      if (ctx.measureText(trial).width > maxWidth && line) {
        lines.push(line); line = word;
      } else line = trial;
    });
    if (line) lines.push(line);
    return lines;
  }

  function seal(ctx, cx, cy, r) {
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = NAVY; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, r * 0.88, 0, Math.PI * 2);
    ctx.strokeStyle = RED; ctx.lineWidth = r * 0.045; ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, r * 0.58, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff"; ctx.fill();
    // Circular text.
    var text = "FIRST LIFESAVERS • CERTIFIED • ";
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 " + (r * 0.19) + "px " + FONT;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    var radius = r * 0.74;
    var total = 0, widths = [];
    for (var i = 0; i < text.length; i++) {
      var w = ctx.measureText(text[i]).width;
      widths.push(w); total += w;
    }
    var angle = -Math.PI / 2 - (total / radius) / 2;
    for (var j = 0; j < text.length; j++) {
      var a = angle + (widths[j] / 2) / radius;
      ctx.save();
      ctx.translate(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
      ctx.rotate(a + Math.PI / 2);
      ctx.fillText(text[j], 0, 0);
      ctx.restore();
      angle += widths[j] / radius;
    }
    heart(ctx, cx, cy + r * 0.02, r * 0.72, RED);
    ctx.restore();
  }

  function stamp(ctx, text, cx, cy, size) {
    if (!text) return;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-0.21);
    ctx.font = "800 " + size + "px " + FONT;
    var w = ctx.measureText(text.toUpperCase()).width + size * 1.1;
    var h = size * 1.55;
    ctx.strokeStyle = RED; ctx.lineWidth = size * 0.09;
    ctx.globalAlpha = 0.85;
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.fillStyle = RED;
    centered(ctx, text.toUpperCase(), 0, 2);
    ctx.restore();
  }

  /* Letter design, drawn in an 1100x850 coordinate space. */
  function drawLetter(ctx, data) {
    var W = 1100, H = 850, cx = W / 2;
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, W, H);
    // Double border with corner diamonds.
    ctx.strokeStyle = NAVY; ctx.lineWidth = 5;
    ctx.strokeRect(26, 26, W - 52, H - 52);
    ctx.strokeStyle = RED; ctx.lineWidth = 2;
    ctx.strokeRect(40, 40, W - 80, H - 80);
    [[26, 26], [W - 26, 26], [26, H - 26], [W - 26, H - 26]].forEach(function (pt) {
      ctx.save(); ctx.translate(pt[0], pt[1]); ctx.rotate(Math.PI / 4);
      ctx.fillStyle = RED; ctx.fillRect(-7, -7, 14, 14); ctx.restore();
    });

    if (logoImages.horizontal) {
      var logoW = 470, logoH = logoW * 555 / 3200;
      ctx.drawImage(logoImages.horizontal, cx - logoW / 2, 104 - logoH / 2,
        logoW, logoH);
    } else {
      heart(ctx, cx - 252, 104, 54, RED);
      ctx.fillStyle = NAVY;
      ctx.font = "800 40px " + FONT;
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText("First ", cx - 212, 104);
      var firstW = ctx.measureText("First ").width;
      ctx.fillStyle = RED;
      ctx.fillText("LifeSavers", cx - 212 + firstW, 104);
    }

    // Rule with center diamond.
    ctx.strokeStyle = "#d9dee7"; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(300, 152); ctx.lineTo(528, 152);
    ctx.moveTo(572, 152); ctx.lineTo(800, 152); ctx.stroke();
    ctx.save(); ctx.translate(cx, 152); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = RED; ctx.fillRect(-6, -6, 12, 12); ctx.restore();

    ctx.fillStyle = NAVY;
    fitFont(ctx, String(data.title || "Certificate").toUpperCase(),
      "800", 46, 940);
    centered(ctx, String(data.title || "Certificate").toUpperCase(), cx, 202);

    ctx.fillStyle = MUTED;
    ctx.font = "500 21px " + FONT;
    centered(ctx, data.presented || "This is to certify that", cx, 252);

    ctx.fillStyle = INK;
    fitFont(ctx, data.name || "", "800", 56, 880);
    centered(ctx, data.name || "", cx, 306);
    ctx.strokeStyle = "#d9dee7"; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(230, 344); ctx.lineTo(870, 344); ctx.stroke();

    var y = 382;
    ctx.fillStyle = MUTED;
    ctx.font = "500 21px " + FONT;
    (data.actionLines || []).forEach(function (line) {
      centered(ctx, line, cx, y); y += 30;
    });

    var typeLines = data.typeLines || [];
    var typeSize = typeLines.length > 3 ? 27 : typeLines.length > 1 ? 31 : 38;
    typeLines.forEach(function (line) {
      ctx.fillStyle = RED;
      fitFont(ctx, line, "800", typeSize, 920);
      centered(ctx, line, cx, y + 8);
      y += typeSize + 12;
    });

    if (data.orgLine) {
      ctx.fillStyle = NAVY;
      ctx.font = "600 22px " + FONT;
      centered(ctx, data.orgLine, cx, y + 6);
      y += 38;
    }
    if (data.noteLine) {
      ctx.fillStyle = MUTED;
      ctx.font = "500 17px " + FONT;
      wrapLines(ctx, data.noteLine, 880).forEach(function (line) {
        centered(ctx, line, cx, y + 4); y += 24;
      });
    }

    // Details row.
    var details = data.details || [];
    var dy = Math.max(y + 34, 618);
    if (details.length) {
      var slot = Math.min(230, 920 / details.length);
      var startX = cx - (slot * (details.length - 1)) / 2;
      details.forEach(function (pair, i) {
        var x = startX + slot * i;
        ctx.fillStyle = MUTED;
        ctx.font = "700 14px " + FONT;
        centered(ctx, String(pair[0]).toUpperCase(), x, dy);
        ctx.fillStyle = INK;
        fitFont(ctx, String(pair[1]), "700", 21, slot - 14);
        centered(ctx, String(pair[1]), x, dy + 30);
      });
    }

    // Bottom: signature, seal, verify box.
    var by = 742;
    ctx.fillStyle = INK;
    ctx.font = "italic 600 24px Georgia, serif";
    centered(ctx, data.signatureName || "", 238, by - 18);
    ctx.strokeStyle = NAVY; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(128, by + 8); ctx.lineTo(348, by + 8); ctx.stroke();
    ctx.fillStyle = MUTED;
    ctx.font = "600 14px " + FONT;
    centered(ctx, (data.signatureLabel || "Signature").toUpperCase(), 238, by + 30);

    seal(ctx, cx, by - 4, 58);

    ctx.strokeStyle = "#d9dee7"; ctx.lineWidth = 2;
    ctx.strokeRect(748, by - 52, 238, 104);
    ctx.fillStyle = NAVY;
    ctx.font = "800 15px " + FONT;
    centered(ctx, "VERIFY THIS CERTIFICATE", 867, by - 30);
    ctx.fillStyle = MUTED;
    ctx.font = "500 16px " + FONT;
    centered(ctx, "Serial " + (data.serial || "—"), 867, by - 4);
    centered(ctx, "app.firstlifesavers.com", 867, by + 20);
    centered(ctx, "(Verify a certificate)", 867, by + 42);

    stamp(ctx, data.stamp, cx, 430, 54);
  }

  /* Business-card design, drawn in a 1050x600 coordinate space. */
  function drawCard(ctx, data) {
    var W = 1050, H = 600;
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, W, H);
    // Navy left band with heart + seal.
    ctx.fillStyle = NAVY; ctx.fillRect(0, 0, 300, H);
    ctx.fillStyle = RED; ctx.fillRect(300, 0, 8, H);
    if (logoImages.stackedWhite) {
      var sw = 252, sh = sw * 947 / 2048;
      ctx.drawImage(logoImages.stackedWhite, 150 - sw / 2, 196 - sh / 2,
        sw, sh);
    } else {
      heart(ctx, 150, 128, 104, RED);
      ctx.fillStyle = "#ffffff";
      ctx.font = "800 34px " + FONT;
      centered(ctx, "First", 150, 228);
      ctx.fillStyle = "#ff8fa0";
      centered(ctx, "LifeSavers", 150, 270);
    }
    seal(ctx, 150, 438, 82);

    var x = 356, maxW = W - x - 44;
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillStyle = RED;
    ctx.font = "800 25px " + FONT;
    ctx.fillText(String(data.cardTitle || data.title || "Certificate")
      .toUpperCase(), x, 74);

    ctx.fillStyle = INK;
    fitFont(ctx, data.name || "", "800", 52, maxW);
    ctx.textAlign = "left";
    ctx.fillText(data.name || "", x, 138);

    var y = 196;
    (data.typeLines || []).slice(0, 4).forEach(function (line) {
      ctx.fillStyle = NAVY;
      fitFont(ctx, line, "700", 31, maxW);
      ctx.textAlign = "left";
      ctx.fillText(line, x, y);
      y += 42;
    });
    if (data.orgLine) {
      ctx.fillStyle = MUTED;
      fitFont(ctx, data.orgLine, "600", 26, maxW);
      ctx.textAlign = "left";
      ctx.fillText(data.orgLine, x, y + 2);
      y += 44;
    }

    // Details stacked.
    var dy = Math.max(y + 16, 392);
    (data.details || []).slice(0, 4).forEach(function (pair) {
      ctx.fillStyle = MUTED;
      ctx.font = "700 19px " + FONT;
      ctx.textAlign = "left";
      ctx.fillText(String(pair[0]).toUpperCase(), x, dy);
      ctx.fillStyle = INK;
      fitFont(ctx, String(pair[1]), "700", 25, maxW - 240);
      ctx.textAlign = "left";
      ctx.fillText(String(pair[1]), x + 238, dy);
      dy += 40;
    });

    ctx.fillStyle = MUTED;
    ctx.font = "500 21px " + FONT;
    ctx.textAlign = "left";
    ctx.fillText("Verify serial " + (data.serial || "—") +
      " at app.firstlifesavers.com", x, H - 40);

    stamp(ctx, data.stamp, 680, 300, 44);
  }

  function drawCertificate(canvas, data, size) {
    var spec = SPECS[size] || SPECS.letter;
    canvas.width = spec.pxW;
    canvas.height = spec.pxH;
    var ctx = canvas.getContext("2d");
    if (size === "card") {
      drawCard(ctx, data);
    } else {
      ctx.scale(spec.pxW / 1100, spec.pxH / 850);
      drawLetter(ctx, data);
    }
    return canvas;
  }

  /* ------------------------------- PDF --------------------------------- */
  /* Minimal one-page PDF embedding a JPEG at exact page size. */

  function buildPdfFromJpeg(jpegBytes, imgW, imgH, ptW, ptH) {
    var enc = new TextEncoder();
    var chunks = [];
    var offsets = [];
    var length = 0;
    function push(bytes) {
      chunks.push(bytes);
      length += bytes.length;
    }
    function pushText(text) { push(enc.encode(text)); }
    function obj(n, body) {
      offsets[n] = length;
      pushText(n + " 0 obj\n");
      if (typeof body === "string") pushText(body);
      else push(body);
      pushText("\nendobj\n");
    }

    pushText("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + ptW + " " +
      ptH + "] /Resources << /XObject << /Im1 4 0 R >> >> " +
      "/Contents 5 0 R >>");
    offsets[4] = length;
    pushText("4 0 obj\n<< /Type /XObject /Subtype /Image /Width " + imgW +
      " /Height " + imgH + " /ColorSpace /DeviceRGB /BitsPerComponent 8 " +
      "/Filter /DCTDecode /Length " + jpegBytes.length + " >>\nstream\n");
    push(jpegBytes);
    pushText("\nendstream\nendobj\n");
    var content = "q " + ptW + " 0 0 " + ptH + " 0 0 cm /Im1 Do Q";
    obj(5, "<< /Length " + content.length + " >>\nstream\n" + content +
      "\nendstream");

    var xrefAt = length;
    var xref = "xref\n0 6\n0000000000 65535 f \n";
    for (var i = 1; i <= 5; i++) {
      xref += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
    }
    pushText(xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
      xrefAt + "\n%%EOF\n");

    var out = new Uint8Array(length);
    var at = 0;
    chunks.forEach(function (chunk) { out.set(chunk, at); at += chunk.length; });
    return out;
  }

  /* ---------------------------- generation ----------------------------- */

  function canvasBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error("Could not generate the file."));
      }, type, quality);
    });
  }

  /* Returns { blob, filename, width, height, ptW, ptH }.
     size: "letter" | "card"; format: "pdf" | "png". */
  function generateCertificateFile(data, size, format) {
    var spec = SPECS[size] || SPECS.letter;
    var canvas = document.createElement("canvas");
    var ready = Promise.all([
      (document.fonts && document.fonts.ready)
        ? document.fonts.ready : Promise.resolve(),
      loadLogos(),
    ]);
    return ready.then(function () {
      drawCertificate(canvas, data, size);
      if (format === "png") {
        return canvasBlob(canvas, "image/png");
      }
      return canvasBlob(canvas, "image/jpeg", 0.94).then(function (jpg) {
        return jpg.arrayBuffer();
      }).then(function (buf) {
        var pdf = buildPdfFromJpeg(new Uint8Array(buf),
          spec.pxW, spec.pxH, spec.ptW, spec.ptH);
        return new Blob([pdf], { type: "application/pdf" });
      });
    }).then(function (blob) {
      return {
        blob: blob,
        filename: filenameFor(data, size, format),
        width: spec.pxW, height: spec.pxH,
        ptW: spec.ptW, ptH: spec.ptH,
      };
    });
  }

  function downloadCertificate(data, size, format) {
    return generateCertificateFile(data, size, format).then(function (file) {
      var url = URL.createObjectURL(file.blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = file.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      return file;
    });
  }

  var api = {
    SPECS: SPECS,
    slug: slug,
    filenameFor: filenameFor,
    drawCertificate: drawCertificate,
    buildPdfFromJpeg: buildPdfFromJpeg,
    generateCertificateFile: generateCertificateFile,
    downloadCertificate: downloadCertificate,
  };
  global.CertDownload = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
