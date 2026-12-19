const API_BASE = "http://localhost:8000";

const modeSingleBtn = document.getElementById("mode-single");
const modeBatchBtn = document.getElementById("mode-batch");
const singleSection = document.getElementById("single-mode");
const batchSection = document.getElementById("batch-mode");

modeSingleBtn.onclick = () => {
  modeSingleBtn.classList.add("active");
  modeBatchBtn.classList.remove("active");
  singleSection.classList.remove("hidden");
  batchSection.classList.add("hidden");
};

modeBatchBtn.onclick = () => {
  modeBatchBtn.classList.add("active");
  modeSingleBtn.classList.remove("active");
  batchSection.classList.remove("hidden");
  singleSection.classList.add("hidden");
};

async function runSingleExtraction(file) {
  const resultsDiv = document.getElementById("single-results");
  resultsDiv.innerHTML = `
    <div class="field-card">
      <span class="field-label">Extracting fields...</span>
      <span class="spinner"></span>
    </div>
  `;

  const formData = new FormData();
  formData.append("file", file);

  const res = await fetch(`${API_BASE}/extract-single`, { method: "POST", body: formData });
  if (!res.ok) {
    resultsDiv.innerHTML = `<p style="color:var(--danger)">Extraction failed (HTTP ${res.status}) — check the server logs.</p>`;
    return;
  }
  const data = await res.json();

  renderSingleResult(data);
}

document.getElementById("single-input").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) runSingleExtraction(file);
});

function statusBadge(status) {
  const map = {
    correct_first_try: `<span class="badge badge-first-try">Correct first try</span>`,
    corrected: `<span class="badge badge-corrected">Self-corrected</span>`,
    flagged_for_review: `<span class="badge badge-flagged">Flagged for review</span>`,
    needs_review: `<span class="badge badge-review">Needs human review</span>`,
  };
  return map[status] || `<span class="badge">${status}</span>`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// Render a value as escaped text, or a fallback when missing.
function escOr(v, fallback = "—") {
  return v == null || v === "" ? fallback : esc(v);
}

function money(v) {
  return "$" + Number(v).toFixed(2);
}

const SCALAR_FIELDS = [
  "vendor_name", "invoice_date", "subtotal", "tax_amount",
  "shipping_amount", "discount_amount", "total_amount",
];
const AMOUNT_FIELDS = new Set([
  "subtotal", "tax_amount", "shipping_amount", "discount_amount",
  "total_amount", "unit_price", "line_total",
]);
const LINE_ITEM_FIELDS = ["description", "quantity", "unit_price", "line_total"];

// Which changed fields were actually flagged by validation (the root-cause
// fixes), as opposed to values that were merely recomputed for consistency?
// We can tell because the backend reports the exact field in its error text.
function isFixedChange(errors, path) {
  const msgs = (errors || []).map(String);
  const itemMatch = path.match(/^line_items\[(\d+)\]\.(.+)$/);
  if (itemMatch) {
    const [, i, key] = itemMatch;
    return msgs.some(e => e.includes(`line_items[${i}]`) && e.includes(key));
  }
  return msgs.some(e => e.includes(path));
}

const FIELD_LABELS = {
  vendor_name: "Vendor",
  invoice_date: "Invoice date",
  subtotal: "Subtotal",
  tax_amount: "Tax",
  shipping_amount: "Shipping",
  discount_amount: "Discount",
  total_amount: "Total",
};
const LINE_ITEM_KEY_LABELS = {
  description: "description",
  quantity: "quantity",
  unit_price: "unit price",
  line_total: "line total",
};

// Turn a schema path into something a human reading the invoice understands:
// "line_items[0].line_total" -> '"Managed support hours" · line total'.
// The quotes make clear the name is quoted from the document itself.
function humanizePath(path, finalData, baseline) {
  const m = path.match(/^line_items\[(\d+)\]\.(.+)$/);
  if (m) {
    const i = Number(m[1]);
    const key = m[2];
    const item = ((finalData.line_items || [])[i])
      || ((baseline.line_items || [])[i]);
    // Quote the name only when it's actually quoted from the document.
    const name = (item && item.description) ? `"${item.description}"` : `Item ${i + 1}`;
    return `${name} · ${LINE_ITEM_KEY_LABELS[key] || key}`;
  }
  return FIELD_LABELS[path] || path;
}

function changeCardHtml(data, fields) {
  if (data.status !== "corrected" || !data.attempts || !data.attempts.length) return "";
  const baseline = data.attempts[0].raw_output;
  const errors = data.attempts[0].errors;
  const changes = diffExtraction(baseline, fields)
    .map(([path, from, to]) => ({ path, from, to, fixed: isFixedChange(errors, path) }))
    .sort((a, b) => (b.fixed ? 1 : 0) - (a.fixed ? 1 : 0)); // root-cause fixes first
  if (!changes.length) return "";
  return `
    <div class="field-card change-card" style="flex-direction:column; align-items:flex-start;">
      <div class="field-label">Self-correction changes</div>
      ${changes.map(c => {
        const label = humanizePath(c.path, fields, baseline);
        return c.fixed ? `
        <div class="change-item">
          <span class="mono">${esc(label)}</span>:
          <span class="change-from mono">${esc(c.from)}</span>
          → <span class="change-to mono">${esc(c.to)}</span>
        </div>
      ` : `
        <div class="change-item">
          <span class="mono">${esc(label)}</span>:
          <span class="change-old mono">${esc(c.from)}</span>
          → <span class="change-to mono">${esc(c.to)}</span>
          <span class="change-note">recomputed</span>
        </div>
      `;
      }).join("")}
    </div>
  `;
}

function fmtFieldValue(field, v) {
  if (v == null) return "—";
  if (AMOUNT_FIELDS.has(field)) return money(v);
  return String(v);
}

function sameNumber(a, b) {
  return typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-9;
}

// Compare the first attempt's raw output with the final validated data.
// Returns [path, from, to] triples for every field that changed.
function diffExtraction(baseline, finalData) {
  if (!baseline || typeof baseline !== "object") return [];
  const changes = [];

  for (const f of SCALAR_FIELDS) {
    const a = baseline[f], b = finalData[f];
    if (a === b || sameNumber(a, b)) continue;
    changes.push([f, fmtFieldValue(f, a), fmtFieldValue(f, b)]);
  }

  const li0 = Array.isArray(baseline.line_items) ? baseline.line_items : [];
  const li1 = Array.isArray(finalData.line_items) ? finalData.line_items : [];
  if (li0.length !== li1.length) {
    changes.push(["line_items", `${li0.length} items`, `${li1.length} items`]);
  } else {
    li0.forEach((a, i) => {
      const b = li1[i];
      if (!b) return;
      for (const k of LINE_ITEM_FIELDS) {
        if (a[k] === b[k] || sameNumber(a[k], b[k])) continue;
        changes.push([`line_items[${i}].${k}`, fmtFieldValue(k, a[k]), fmtFieldValue(k, b[k])]);
      }
    });
  }
  return changes;
}

async function renderSingleResult(data) {
  const resultsDiv = document.getElementById("single-results");
  const fields = data.final_data;
  const flags = data.flags || [];

  resultsDiv.innerHTML = "";

  // Step 1: show extraction happening
  resultsDiv.innerHTML = `<div class="field-card"><span class="field-label">Extracting fields...</span></div>`;
  await sleep(600);

  // Step 2: replay each attempt in sequence
  for (const attempt of data.attempts) {
    const stepDiv = document.createElement("div");
    stepDiv.className = "field-card";
    if (attempt.errors.length) {
      stepDiv.innerHTML = `
        <div>
          <div class="field-label">Attempt ${attempt.attempt} — validation failed</div>
          <div style="font-size:13px; color:var(--warning); margin-top:4px;">
            ${attempt.errors.join("; ")}
          </div>
        </div>
      `;
    } else {
      stepDiv.innerHTML = `
        <div>
          <div class="field-label">Attempt ${attempt.attempt} — passed validation</div>
        </div>
      `;
    }
    resultsDiv.appendChild(stepDiv);
    await sleep(700);

    if (attempt.errors.length && attempt !== data.attempts[data.attempts.length - 1]) {
      const retryDiv = document.createElement("div");
      retryDiv.className = "field-card";
      retryDiv.innerHTML = `<span class="field-label">Retrying with correction...</span>`;
      resultsDiv.appendChild(retryDiv);
      await sleep(600);
    }
  }

  await sleep(300);
  resultsDiv.innerHTML = "";

  // Step 3: show final status + fields
  const rows = [
    ["Vendor", escOr(fields.vendor_name)],
    ["Date", fields.invoice_date != null ? `<span class="mono">${esc(fields.invoice_date)}</span>` : "—"],
    ["Total", fields.total_amount != null ? `<span class="mono">${money(fields.total_amount)}</span>` : "—"],
  ];

  const totalsRows = [
    ["Subtotal", fields.subtotal],
    ["Tax", fields.tax_amount],
    ["Shipping", fields.shipping_amount],
    ["Discount", fields.discount_amount],
    ["Total", fields.total_amount],
  ].filter(([, v]) => v != null);

  const items = fields.line_items ?? [];

  const lineItemsCard = items.length ? `
    <div class="field-card" style="flex-direction:column; align-items:stretch;">
      <div class="field-label" style="margin-bottom:8px;">Line Items</div>
      <table class="line-items">
        <thead>
          <tr>
            <th>Description</th>
            <th class="num">Qty</th>
            <th class="num">Unit Price</th>
            <th class="num">Line Total</th>
          </tr>
        </thead>
        <tbody>
          ${items.map(it => `
            <tr>
              <td>${escOr(it.description)}</td>
              <td class="num mono">${it.quantity != null ? it.quantity : "—"}</td>
              <td class="num mono">${it.unit_price != null ? money(it.unit_price) : "—"}</td>
              <td class="num mono">${it.line_total != null ? money(it.line_total) : "—"}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>
      ${totalsRows.length ? `
        <div class="totals mono">
          ${totalsRows.map(([label, v]) => `
            <div class="total-row${label === "Total" ? " grand" : ""}">
              <span>${label}</span><span>${money(v)}</span>
            </div>
          `).join("")}
        </div>
      ` : ""}
    </div>
  ` : "";

  const errorsFromAttempts = (data.attempts && data.attempts.length)
    ? data.attempts[data.attempts.length - 1].errors : [];
  const errorCard = (data.status === "needs_review" && errorsFromAttempts.length) ? `
    <div class="field-card error-card" style="flex-direction:column; align-items:flex-start;">
      <div class="field-label">Why it needs review</div>
      ${errorsFromAttempts.map(e => `<div class="error-item">${esc(e)}</div>`).join("")}
    </div>
  ` : "";

  const changeCard = changeCardHtml(data, fields);

  resultsDiv.innerHTML = `
    <div class="field-card">
      <span class="field-label">Status</span>
      ${statusBadge(data.status)}
    </div>
    ${errorCard}
    ${changeCard}
    ${rows.map(([label, value]) => `
      <div class="field-card">
        <div>
          <div class="field-label">${label}</div>
          <div class="field-value">${value}</div>
        </div>
      </div>
    `).join("")}
    ${lineItemsCard}
    ${flags.length ? `
      <div class="field-card flag-card" style="flex-direction:column; align-items:flex-start;">
        <div class="field-label">Flagged for human review</div>
        ${flags.map(f => `<div class="flag-item">${esc(f)}</div>`).join("")}
      </div>
    ` : ""}
    <div class="field-card">
      <span class="field-label">Raw JSON</span>
      <button id="json-toggle" class="json-btn">Show</button>
    </div>
    <div id="json-wrap" class="json-wrap hidden">
      <pre class="json-view mono"></pre>
    </div>
  `;

  const jsonPre = document.querySelector("#json-wrap pre");
  jsonPre.textContent = JSON.stringify(fields, null, 2);
  document.getElementById("json-toggle").onclick = () => {
    const wrap = document.getElementById("json-wrap");
    const btn = document.getElementById("json-toggle");
    wrap.classList.toggle("hidden");
    btn.textContent = wrap.classList.contains("hidden") ? "Show" : "Hide";
  };
}

async function runBatchExtraction(files) {
  if (!files || !files.length) return;

  const resultsDiv = document.getElementById("batch-results");
  resultsDiv.innerHTML = `
    <div class="field-card">
      <span class="field-label">Running batch of ${files.length} invoices...</span>
      <span class="spinner"></span>
    </div>
  `;

  const formData = new FormData();
  for (const file of files) formData.append("files", file);

  const res = await fetch(`${API_BASE}/extract-batch`, { method: "POST", body: formData });
  if (!res.ok) {
    resultsDiv.innerHTML = `<p style="color:var(--danger)">Batch extraction failed (HTTP ${res.status}) — check the server logs.</p>`;
    return;
  }
  const data = await res.json();

  renderBatchResult(data);
}

document.getElementById("batch-input").addEventListener("change", (e) => {
  runBatchExtraction(e.target.files);
});

function batchDetail(r) {
  if (r.status === "flagged_for_review" && r.flags && r.flags.length) {
    return r.flags.map(f => `<div class="row-detail warn">${esc(f)}</div>`).join("");
  }
  if (r.status === "needs_review") {
    const errs = (r.attempts && r.attempts.length) ? r.attempts[r.attempts.length - 1].errors : [];
    const lines = errs.length ? errs : ["Extraction could not be validated."];
    return lines.map(e => `<div class="row-detail danger">${esc(e)}</div>`).join("");
  }
  return "";
}

function animateAccuracy(el, target, duration = 1000) {
  const start = performance.now();
  const tick = (now) => {
    const p = Math.min((now - start) / duration, 1);
    const eased = 1 - Math.pow(1 - p, 3); // ease-out
    el.textContent = Math.round(eased * target) + "%";
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function renderBatchResult(data) {
  const resultsDiv = document.getElementById("batch-results");
  const s = data.summary;

  resultsDiv.innerHTML = `
    <div class="summary-card">
      <div class="summary-number">0%</div>
      <div class="field-label">Overall Accuracy</div>
      <div class="summary-breakdown">
        <span><span class="dot dot-ok"></span>${s.correct_first_try} first try</span>
        <span><span class="dot dot-fixed"></span>${s.corrected} self-corrected</span>
        <span><span class="dot dot-flag"></span>${s.flagged_for_review} flagged</span>
        <span><span class="dot dot-review"></span>${s.needs_review} need review</span>
      </div>
    </div>
    ${data.results.map(r => {
      const detail = batchDetail(r);
      const head = `
        <div class="card-head">
          <span>${escOr(r.filename)}</span>
          ${statusBadge(r.status)}
        </div>
      `;
      return `
        <div class="field-card" ${detail ? 'style="flex-direction:column; align-items:stretch;"' : ""}>
          ${head}${detail}
        </div>
      `;
    }).join("")}
  `;

  const accEl = document.querySelector("#batch-results .summary-number");
  if (accEl) animateAccuracy(accEl, s.accuracy_pct ?? 0);
}

function setupDropzone(sectionId, onFiles) {
  const zone = document.querySelector(`#${sectionId} .dropzone`);
  ["dragenter", "dragover"].forEach(ev =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.add("dragover");
    })
  );
  ["dragleave", "drop"].forEach(ev =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.remove("dragover");
    })
  );
  zone.addEventListener("drop", (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    onFiles(files);
  });
}

setupDropzone("single-mode", (files) => runSingleExtraction(files[0]));
setupDropzone("batch-mode", (files) => runBatchExtraction(files));