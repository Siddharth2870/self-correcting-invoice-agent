import json
import os
import re
from openai import OpenAI
from .schema import InvoiceData
from dotenv import load_dotenv

load_dotenv()

client = OpenAI(
    api_key=os.environ.get("GROQ_API_KEY"),
    base_url="https://api.groq.com/openai/v1",
)

MODEL = "openai/gpt-oss-120b"


class LLMOutputError(ValueError):
    """Raised when the model's output cannot be parsed into a JSON object.

    Treated as a fixable error so the self-correction loop can retry
    instead of crashing the request.
    """

EXTRACTION_PROMPT = """Extract invoice data from the raw text below into strict JSON matching this schema:


{{
  "vendor_name": string or null,
  "invoice_date": string in YYYY-MM-DD format or null,
  "subtotal": number or null,
  "tax_amount": number or null,
  "shipping_amount": number or null,
  "discount_amount": number or null,
  "total_amount": number or null,
  "line_items": [
    {{
      "description": string,
      "quantity": number,
      "unit_price": number,
      "line_total": number
    }}
  ]
}}

Rules:
- Normalize all dates to YYYY-MM-DD, regardless of input format (e.g. "03/04/25" -> reason about locale, default to DD/MM/YY if ambiguous and note nothing, just pick the most likely reading).
- If a field truly cannot be found, use null.
- Return ONLY the JSON object, no markdown, no explanation.

Additional rule:
- Extract subtotal, tax, shipping, discount and final total
  as separate values when present. Do not treat the final
  total as the subtotal. If a value is not explicitly present,
  use null.

RAW INVOICE TEXT:
{text}
"""

CORRECTION_PROMPT = """Your previous extraction had a problem:
{errors}

Previous JSON output:
{previous_json}

Original raw invoice text:
{text}

Fix the problems listed above and return the corrected, complete JSON object matching the same schema. No markdown, no explanation, JSON only.

Guidance:
- Formatting/parsing problems (e.g. wrong date format, wrong types,
  malformed fields): fix them by re-reading the source text more carefully.
- Line-item math errors (quantity x unit_price does not equal
  line_total): the printed numbers conflict with each other, so re-reading
  the source alone will not help. For the affected line(s), recompute
  line_total as quantity x unit_price.
"""


def _call_llm(prompt: str) -> dict:
    response = client.chat.completions.create(
        model=MODEL,
        messages=[{"role": "user", "content": prompt}],
        temperature=0,
    )
    raw = response.choices[0].message.content
    if raw is None or not raw.strip():
        raise LLMOutputError("model returned an empty response")
    raw = raw.strip()
    if raw.startswith("```"):
        # Drop the surrounding fence (``` / ```json / ```JSON, any case)
        # and the optional language tag on the first line.
        raw = raw.strip("`").strip()
        first_line, newline, rest = raw.partition("\n")
        if newline and re.fullmatch(r"[A-Za-z]+", first_line.strip()):
            raw = rest.strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError as e:
        raise LLMOutputError(
            f"model output was not valid JSON ({e}); "
            f"raw output began with: {raw[:400]!r}"
        ) from e


def _rederive_derived_amounts(data: InvoiceData, baseline: dict) -> InvoiceData:
    """Re-derive tax and total after a correction, deterministically.

    The tax RATE is the stable property of a document (here implied by the
    printed pair tax/subtotal, e.g. 35.60/445.00 = 8%). The printed tax
    AMOUNT and total were computed from the erroneous subtotal, so once the
    subtotal is corrected they are stale and must be recomputed from the
    document's own implied rate. Doing this in code (not in the prompt)
    makes the result identical on every run.
    """
    updated = data.model_dump()
    baseline_subtotal = baseline.get("subtotal")
    baseline_tax = baseline.get("tax_amount")

    if (
        updated.get("subtotal") is not None
        and isinstance(baseline_subtotal, (int, float)) and baseline_subtotal > 0
        and isinstance(baseline_tax, (int, float)) and baseline_tax >= 0
    ):
        rate = baseline_tax / baseline_subtotal
        updated["tax_amount"] = round(updated["subtotal"] * rate, 2)

    # Recompute the total from its parts (the printed total suffered from
    # the same staleness as the tax amount).
    if updated.get("total_amount") is not None:
        total = updated.get("subtotal") or 0.0
        total += updated.get("tax_amount") or 0.0
        total += updated.get("shipping_amount") or 0.0
        total -= updated.get("discount_amount") or 0.0
        updated["total_amount"] = round(total, 2)

    return InvoiceData(**updated)


def extract_with_self_correction(text: str, max_retries: int = 2) -> dict:
    """
    Returns a dict with:
      - final_data: the extracted InvoiceData (as dict)
      - status: "correct_first_try" | "corrected" | "flagged_for_review" | "needs_review"
      - attempts: list of what happened at each step (for UI display)
      - flags: list of document-level inconsistencies a human should check (never auto-fixed)
    """
    attempts = []

    # An unparseable model response (prose, truncated JSON, odd fences) is
    # treated like any other fixable error: record it and let the correction
    # loop retry, instead of crashing the request.
    pending_error = None
    try:
        raw_json = _call_llm(EXTRACTION_PROMPT.format(text=text))
    except LLMOutputError as e:
        raw_json = None
        pending_error = str(e)

    last_data = None   # last attempt that parsed into a valid InvoiceData
    last_flags = []

    for attempt_num in range(1, max_retries + 2):
        if pending_error is not None:
            data = None
            fixable_errors = [pending_error]
            flags = []
            pending_error = None
        else:
            try:
                data = InvoiceData(**raw_json)
                fixable_errors = data.fixable_errors()   # e.g. bad date format, malformed types
                flags = data.ambiguity_flags()             # e.g. total != sum(line_items), missing vendor
                last_data = data
                last_flags = flags
            except Exception as e:
                data = None
                fixable_errors = [str(e)]
                flags = []

        attempts.append({
            "attempt": attempt_num,
            "raw_output": raw_json,
            "errors": fixable_errors,
        })

        if not fixable_errors:
            status = "correct_first_try" if attempt_num == 1 else "corrected"
            if flags:
                status = "flagged_for_review"
            final_data = data.model_dump()
            if attempt_num > 1 and isinstance(attempts[0].get("raw_output"), dict):
                # Only for corrected outputs: re-derive the amounts that were
                # computed from the erroneous values in the first attempt.
                final_data = _rederive_derived_amounts(
                    data, attempts[0]["raw_output"]
                ).model_dump()
            return {
                "final_data": final_data,
                "status": status,
                "attempts": attempts,
                "flags": flags,
            }

        if attempt_num > max_retries:
            break

        correction_prompt = CORRECTION_PROMPT.format(
            errors="\n".join(f"- {e}" for e in fixable_errors),
            previous_json=(
                json.dumps(raw_json, indent=2)
                if raw_json is not None
                else "(none — the previous output could not be parsed as JSON)"
            ),
            text=text,
        )
        try:
            raw_json = _call_llm(correction_prompt)
        except LLMOutputError as e:
            # Keep the previous raw output as the last known attempt and let
            # the next loop iteration (or the needs_review fallback) handle it.
            pending_error = str(e)

    if last_data is not None:
        # Retries are exhausted: report the last output that actually parsed,
        # including its ambiguity flags (these used to be dropped here).
        return {
            "final_data": last_data.model_dump(),
            "status": "needs_review",
            "attempts": attempts,
            "flags": last_flags,
        }

    return {
        "final_data": raw_json if raw_json is not None else {},
        "status": "needs_review",
        "attempts": attempts,
        "flags": [],
    }
