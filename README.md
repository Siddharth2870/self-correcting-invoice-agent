# Self-Correcting Invoice Agent

A full-stack web app that extracts structured data from messy invoices (`.txt` or `.pdf`) using an LLM — then **validates its own output, fixes its own mistakes, and flags anything that still needs a human**.

The core idea: one-shot LLM extraction is brittle. Instead of trusting the first answer, the agent checks its extraction against the schema and invoice math whenever it runs. If something doesn't add up, it feeds the exact error back to the model and retries until the result is valid. What makes it interesting is how it separates *fixable mistakes* from *document-level ambiguities* that should never be silently "fixed".

In practice, the agent runs a closed loop on every invoice:

1. **Extract** structured JSON from the raw invoice text
2. **Validate** it against the schema and arithmetic rules
3. **Reflect & retry** with a targeted correction prompt if anything is fixable
4. **Escalate** to a human when the document itself is ambiguous or inconsistent

---

## How self-correction works

```
invoice text ──▶ LLM extraction ──▶ validate ──▶ passed? ──▶ done
                                      │
                                      └─ fixable errors ──▶ correction prompt ──▶ retry (up to 2x)
```

### 1. Strict extraction

The model (`temperature=0`, called through an OpenAI-compatible chat completions API) is asked to return strict JSON:

```json
{
  "vendor_name": "string or null",
  "invoice_date": "YYYY-MM-DD or null",
  "subtotal": "number or null",
  "tax_amount": "number or null",
  "shipping_amount": "number or null",
  "discount_amount": "number or null",
  "total_amount": "number or null",
  "line_items": [
    { "description": "", "quantity": 0, "unit_price": 0, "line_total": 0 }
  ]
}
```

Dates are normalized to `YYYY-MM-DD`, missing values become `null`, and totals are extracted separately from the subtotal (the final total is never confused with the subtotal).

### 2. Validation splits into two very different categories

**Fixable errors** (`InvoiceData.fixable_errors`) — things the model can correct:

- `total_amount <= 0`
- Line-item math mismatch: `quantity × unit_price ≠ line_total` (tolerance `$0.01`)
- Schema/parse failures, including non-JSON or empty model output

**Ambiguity flags** (`InvoiceData.ambiguity_flags`) — things a human must check, **never auto-fixed**:

- Missing vendor name, invoice date, or total
- Line items sum to a different value than the printed subtotal (the document itself is inconsistent)

Separating these prevents the agent from inventing data or silently "correcting" a legitimately inconsistent invoice.

### 3. Correction loop

If there are fixable errors, the backend sends a correction prompt containing:

- The exact validation errors
- The previous JSON output
- The original raw invoice text

The prompt gives targeted guidance: formatting/parsing errors should be fixed by re-reading the source, while line-item math errors mean the printed numbers conflict, so `line_total` is recomputed as `quantity × unit_price`.

The loop runs the initial extraction plus up to `max_retries=2` corrections. Unparseable model output is treated as a fixable error rather than crashing the request.

### 4. Deterministic re-derivation after correction

After any successful correction, values that were derived from the first attempt (such as tax computed from an erroneous subtotal) can be stale. Rather than trusting the model to redo arithmetic consistently, the backend recomputes them in code (`_rederive_derived_amounts`):

- Preserves the document's implied tax rate from the baseline attempt: `tax_rate = baseline_tax / baseline_subtotal` (when the baseline subtotal is positive and a tax amount is present)
- `tax_amount = round(subtotal × tax_rate, 2)`
- `total_amount = round(subtotal + tax + shipping − discount, 2)` (when a total was extracted)

This makes corrected results identical on every run.

### 5. Final statuses

Each extraction ends in one of four states:

| Status | Meaning |
| --- | --- |
| `correct_first_try` | Passed validation on the first attempt with no flags |
| `corrected` | Passed only after at least one self-correction retry |
| `flagged_for_review` | Structurally valid, but has ambiguity flags for a human |
| `needs_review` | Retries exhausted; returns the last parseable output and its flags/errors |

The response also includes a full `attempts` trace (`attempt`, `raw_output`, `errors`) so the UI can replay exactly what happened.

### 6. Visible self-correction in the UI

In single-invoice mode the frontend:

- Replays each attempt in sequence (failed validation → retrying → passed)
- Shows a **Self-correction changes** diff card comparing the first attempt to the final result
- Distinguishes **root-cause fixes** (fields named in the validation errors, shown struck through) from **recomputed** values (derived amounts, dimmed with a "recomputed" note)
- Highlights any flags that need human review

---

## Architecture

![Architecture diagram](docs/architecture.png)

---

## Features

- Upload a single invoice (`.txt` or `.pdf`) or a batch for a quick accuracy test
- PDF text extraction via `pdfplumber`
- Structured extraction into a Pydantic-validated schema
- Self-correction loop with validation and targeted retry prompts
- Deterministic tax/total re-derivation after corrections
- Human-review flags for ambiguity and document-level inconsistencies
- Batch summary with overall accuracy and per-status counts
- Clean dark-themed frontend with drag-and-drop upload, line-item table, diff view, and raw JSON toggle

## Tech stack

- **Backend:** Python 3.12, FastAPI, Pydantic, Uvicorn
- **LLM:** OpenAI Python SDK against an OpenAI-compatible API (this project uses Groq's API, configured in `backend/extractor.py`)
- **PDF parsing:** `pdfplumber`
- **Frontend:** Vanilla HTML / CSS / JavaScript (served as static files by FastAPI)

## Project structure

```
.
├── backend/
│   ├── extractor.py     # LLM calls, prompts, self-correction loop, re-derivation
│   ├── schema.py        # Pydantic models + fixable errors / ambiguity flags
│   ├── pdf_utils.py     # PDF → text via pdfplumber
│   └── server.py        # FastAPI routes and static file serving
├── frontend/
│   ├── index.html
│   ├── script.js
│   └── style.css
├── docs/
│   └── architecture.png # Architecture diagram
├── .env.example         # Environment variable template
├── .gitignore
├── .python-version
├── main.py
├── pyproject.toml
└── uv.lock
```

## Getting started

### Prerequisites

- Python 3.12+
- [`uv`](https://docs.astral.sh/uv/) (recommended) or `pip`
- An API key for an OpenAI-compatible LLM provider. This project is wired to Groq's API (free keys at [console.groq.com/keys](https://console.groq.com/keys)); to use a different provider, point the `OpenAI` client in `backend/extractor.py` at its base URL, model, and key.

### Setup

```bash
# 1. Install dependencies
uv sync

# 2. Configure the API key
cp .env.example .env
# then edit .env and fill in the API key for your provider
```

`.env.example` shows the variable name expected by the bundled Groq configuration; adjust it if you switch providers.

### Run

Run from the project root (the server serves `frontend/` relative to the working directory):

```bash
uv run uvicorn backend.server:app --reload --port 8000
```

Then open <http://localhost:8000>.

## API

### `POST /extract-single`

Multipart upload with a single `file` field (`.txt` or `.pdf`).

Returns:

```json
{
  "filename": "invoice.pdf",
  "final_data": { "...": "..." },
  "status": "corrected",
  "attempts": [
    { "attempt": 1, "raw_output": {}, "errors": ["..."] },
    { "attempt": 2, "raw_output": {}, "errors": [] }
  ],
  "flags": []
}
```

### `POST /extract-batch`

Multipart upload with one or more `files` fields. Processes invoices sequentially and returns:

```json
{
  "results": [ { "filename": "...", "...": "..." } ],
  "summary": {
    "total": 5,
    "correct_first_try": 3,
    "corrected": 1,
    "flagged_for_review": 1,
    "needs_review": 0,
    "accuracy_pct": 100.0
  }
}
```

`accuracy_pct` counts everything that did not end in `needs_review` (first-try, self-corrected, and flagged-for-review).

## Notes and limitations

- Batch extraction runs sequentially, not concurrently.
- Failure to parse the model's output is retried as a fixable error.
- Line-item math errors are corrected by the model during retry: the correction prompt instructs it to recompute `line_total` as `quantity × unit_price`.
- Document-level inconsistencies (e.g., line items vs. printed subtotal) are surfaced as flags rather than modified.
