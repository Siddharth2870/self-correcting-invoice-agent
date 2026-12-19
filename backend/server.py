from fastapi import FastAPI, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from dotenv import load_dotenv
from .extractor import extract_with_self_correction
from .pdf_utils import extract_text_from_pdf

load_dotenv()

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


async def _read_text(file: UploadFile) -> str:
    content = await file.read()
    filename = file.filename or ""
    if filename.lower().endswith(".pdf"):
        return extract_text_from_pdf(content)
    return content.decode("utf-8", errors="ignore")


@app.post("/extract-single")
async def extract_single(file: UploadFile = File(...)):
    text = await _read_text(file)
    result = extract_with_self_correction(text)
    return {"filename": file.filename, **result}


@app.post("/extract-batch")
async def extract_batch(files: list[UploadFile] = File(...)):
    results = []
    for f in files:
        text = await _read_text(f)
        result = extract_with_self_correction(text)
        results.append({"filename": f.filename, **result})

    total = len(results)
    correct_first = sum(1 for r in results if r["status"] == "correct_first_try")
    corrected = sum(1 for r in results if r["status"] == "corrected")
    flagged = sum(1 for r in results if r["status"] == "flagged_for_review")
    needs_review = sum(1 for r in results if r["status"] == "needs_review")

    return {
        "results": results,
        "summary": {
            "total": total,
            "correct_first_try": correct_first,
            "corrected": corrected,
            "flagged_for_review": flagged,
            "needs_review": needs_review,
            "accuracy_pct": round(
                (correct_first + corrected + flagged) / total * 100, 1
            ) if total else 0,
        },
    }


app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")