"""Extract private review documents without calling external services."""

import io
import csv
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
from statistics import median
import subprocess
import sys
import tempfile
import threading
import time
import signal
from xml.etree import ElementTree as ET
import zipfile

MAX_INPUT = 25 * 1024 * 1024
MAX_UNPACKED = 64 * 1024 * 1024
MAX_XML = 6 * 1024 * 1024
MAX_TEXT = 1_500_000
MAX_PAGES = 60
MAX_BLOCKS = 1_500
WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
MATH = "{http://schemas.openxmlformats.org/officeDocument/2006/math}"
STRICT_WORD = "{http://purl.oclc.org/ooxml/wordprocessingml/main}"
STRICT_MATH = "{http://purl.oclc.org/ooxml/officeDocument/math}"
PACKAGE = "{http://schemas.openxmlformats.org/package/2006/content-types}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
WORD_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
HYPERLINK_TYPES = {
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink",
}
LINKED_FIELD = re.compile(r"\b(?:DDE(?:AUTO)?|INCLUDETEXT|INCLUDEPICTURE|LINK|MACROBUTTON)\b", re.I)
PDF_ACTIONS = {
    "/JavaScript", "/JS", "/Launch", "/SubmitForm", "/ImportData", "/GoToR", "/GoToE",
    "/EmbeddedFiles", "/EmbeddedFile", "/FileAttachment", "/Filespec", "/RichMedia", "/Rendition",
    "/Movie", "/Sound", "/AcroForm", "/XFA", "/AA", "/3D", "/RichMediaContent",
}


class Refusal(Exception):
    def __init__(self, code, message, status=422):
        self.info = {"code": code, "message": message, "status": status}


def reject_active():
    raise Refusal("DOCUMENT_ACTIVE_CONTENT", "Remove forms, macros, programs and embedded or linked objects before uploading.")


def restrict_worker():
    if os.name != "posix":
        return
    import resource

    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (110, 110))
    if hasattr(resource, "RLIMIT_AS"):
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024,) * 2)


def run_tool(args, directory, maximum, timeout=10, allowed=(0,)):
    if not shutil.which(args[0]):
        raise Refusal("DOCUMENT_TOOL_UNAVAILABLE", "A required local document tool is unavailable. Ask the administrator to configure it.", 503)
    expired = threading.Event()
    with subprocess.Popen(
        args, cwd=directory, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    ) as process:
        def kill():
            try:
                process.kill()
            except ProcessLookupError:
                pass

        def expire():
            expired.set()
            kill()

        timer = threading.Timer(timeout, expire)
        timer.start()
        try:
            output = process.stdout.read(maximum + 1)
            if len(output) > maximum:
                kill()
                raise Refusal("DOCUMENT_TEXT_SIZE", "Document expansion exceeds the processing limit.", 413)
            code = process.wait()
        finally:
            timer.cancel()
            if process.poll() is None:
                kill()
    if expired.is_set():
        raise Refusal("DOCUMENT_TIMEOUT", "Document processing reached its time limit. Try a smaller copy.")
    if code not in allowed:
        raise Refusal("DOCUMENT_PROCESSING", "The document could not be opened safely. Save a clean copy and retry.")
    return code, output


def scan_if_required(data, suffix):
    if os.getenv("AJR_REQUIRE_MALWARE_SCAN") != "1":
        return
    with tempfile.TemporaryDirectory(prefix="ajr-scan-") as directory:
        filename = f"document.{suffix}"
        (Path(directory) / filename).write_bytes(data)
        code, _ = run_tool(("clamscan", "--no-summary", filename), directory, 4096, timeout=10, allowed=(0, 1, 2))
    if code == 1:
        raise Refusal("DOCUMENT_QUARANTINED", "The document failed the malware check. Upload a clean copy.")
    if code == 2:
        raise Refusal("DOCUMENT_SCAN_UNAVAILABLE", "The malware check could not finish. Retry when the scanner is available.", 503)


def ordinary_text(paragraph):
    out = []
    stack = [paragraph]
    while stack:
        node = stack.pop()
        if node.tag in (WORD + "del", WORD + "moveFrom", WORD + "pPr"):
            continue
        if node.tag in (WORD + "t", MATH + "t"):
            out.append(node.text or "")
        elif node.tag in (WORD + "tab", WORD + "br", WORD + "cr"):
            out.append(" ")
        elif node.tag == WORD + "noBreakHyphen":
            out.append("-")
        stack.extend(reversed(list(node)))
    return "".join(out).strip()


def read_office_xml(archive, entry):
    if entry.file_size > MAX_XML:
        raise Refusal("DOCUMENT_TEXT_SIZE", "Word document markup exceeds the processing limit.", 413)
    with archive.open(entry) as source:
        data = source.read(MAX_XML + 1)
    encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    content = data.decode(encoding)
    if "\x00" in content or re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", content, flags=re.I):
        raise Refusal("DOCUMENT_UNSAFE_MARKUP", "Save a plain DOCX copy without external XML definitions and retry.")
    root = ET.fromstring(content)
    for node in root.iter():
        for strict, standard in ((STRICT_WORD, WORD), (STRICT_MATH, MATH)):
            if node.tag.startswith(strict):
                node.tag = standard + node.tag[len(strict):]
            for key in list(node.attrib):
                if key.startswith(strict):
                    node.attrib[standard + key[len(strict):]] = node.attrib.pop(key)
    return root


def safe_office_contents(archive):
    entries = archive.infolist()
    if len(entries) > 512 or sum(entry.file_size for entry in entries) > MAX_UNPACKED:
        raise Refusal("DOCUMENT_EXPANSION", "The Word archive exceeds its safe expansion limits.", 413)
    seen = set()
    for entry in entries:
        name = entry.filename.casefold()
        parts = PurePosixPath(name).parts
        if (
            not name
            or "\\" in name
            or ":" in name
            or name.startswith("/")
            or ".." in parts
            or name in seen
            or stat.S_ISLNK(entry.external_attr >> 16)
            or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
        ):
            raise Refusal("DOCUMENT_UNSAFE_ARCHIVE", "Save a clean DOCX copy without unsafe archive entries and retry.")
        if entry.flag_bits & 1:
            raise Refusal("DOCUMENT_ENCRYPTED", "Unlock the Word document and upload a DOCX copy.")
        if (
            "embeddings" in parts
            or "activex" in parts
            or "altchunk" in name
            or name.endswith((".bin", ".exe", ".dll", ".js", ".vbs", ".html", ".htm"))
        ):
            reject_active()
        seen.add(name)
    return entries


def inspect_office_xml(archive, entries):
    collected = {}
    warnings = []
    external_links = False
    math = False
    revisions = False
    for entry in entries:
        if entry.is_dir() or not entry.filename.casefold().endswith((".xml", ".rels")):
            continue
        root = read_office_xml(archive, entry)
        if entry.filename in ("[Content_Types].xml", "word/document.xml", "word/footnotes.xml", "word/endnotes.xml"):
            collected[entry.filename] = root
        fields = []
        for node in root.iter():
            if node.tag == REL + "Relationship":
                relationship = node.get("Type", "")
                target = node.get("Target", "")
                external = node.get("TargetMode", "").lower() == "external" or bool(re.match(r"^(?:[a-z][\w+.-]*:|//|\\\\)", target, re.I))
                if external:
                    if relationship not in HYPERLINK_TYPES:
                        reject_active()
                    external_links = True
            if node.tag == PACKAGE + "Override" or node.tag == PACKAGE + "Default":
                content_type = node.get("ContentType", "").lower()
                if any(token in content_type for token in ("macroenabled", "vbaproject", "oleobject", "activex")):
                    reject_active()
            if node.tag in (WORD + "object", WORD + "altChunk", WORD + "control", WORD + "attachedTemplate"):
                reject_active()
            if node.tag == WORD + "instrText":
                fields.append(node.text or "")
            if node.tag == WORD + "fldSimple":
                fields.append(node.get(WORD + "instr", ""))
            math |= node.tag.startswith(MATH)
            revisions |= node.tag in (WORD + "ins", WORD + "del", WORD + "moveFrom", WORD + "moveTo")
        if LINKED_FIELD.search(" ".join(fields)) or LINKED_FIELD.search("".join(fields)):
            reject_active()
    if external_links:
        warnings.append("External hyperlinks were ignored during extraction.")
    if math:
        warnings.append("Check equations against the original Word document.")
    if revisions:
        warnings.append("The document contains revision markup. Check the extracted text against the intended version.")
    return collected, warnings


def read_docx(data):
    if data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        raise Refusal("DOCUMENT_ENCRYPTED", "Unlock the document or convert it to DOCX before uploading.")
    if not data.startswith(b"PK\x03\x04"):
        raise Refusal("DOCUMENT_TYPE", "The document contents are not a Word DOCX.")
    scan_if_required(data, "docx")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        collected, warnings = inspect_office_xml(archive, safe_office_contents(archive))
    content_types = collected.get("[Content_Types].xml")
    document = collected.get("word/document.xml")
    if (
        content_types is None
        or document is None
        or content_types.tag != PACKAGE + "Types"
        or not any(
            node.get("PartName") == "/word/document.xml" and node.get("ContentType") == WORD_TYPE
            for node in content_types.findall(PACKAGE + "Override")
        )
        or document.tag != WORD + "document"
    ):
        raise Refusal("DOCUMENT_TYPE", "The document contents are not a supported Word DOCX.")
    body = document.find(WORD + "body")
    if body is None:
        raise Refusal("DOCUMENT_EMPTY", "The Word document has no body content.")

    blocks = []
    text_size = 0

    def add(locator, value):
        nonlocal text_size
        if not value:
            return
        text_size += len(value)
        if len(blocks) >= MAX_BLOCKS or text_size > MAX_TEXT:
            raise Refusal("DOCUMENT_TEXT_SIZE", "The Word document exceeds its safe extraction limits.", 413)
        blocks.append({"locator": locator, "text": value})

    section = 1
    paragraph = 0
    table = 0
    for node in body:
        if node.tag == WORD + "p":
            paragraph += 1
            add(f"DOCX section {section}, paragraph {paragraph}", ordinary_text(node))
            if node.find(f"{WORD}pPr/{WORD}sectPr") is not None:
                section += 1
                paragraph = 0
                table = 0
        elif node.tag == WORD + "tbl":
            table += 1
            for row_number, row in enumerate(node.findall(WORD + "tr"), 1):
                cells = [
                    " ".join(filter(None, map(ordinary_text, cell.iter(WORD + "p"))))
                    for cell in row.findall(WORD + "tc")
                ]
                if any(cells):
                    add(f"DOCX section {section}, table {table}, row {row_number}", " | ".join(cells))
    if document.find(".//" + WORD + "tbl") is not None:
        warnings.append("Check table relationships and numbers against the original Word document.")
    for note_type in ("footnote", "endnote"):
        container = collected.get(f"word/{note_type}s.xml")
        if container is None:
            continue
        for note in container:
            identifier = note.get(WORD + "id", "")
            if not identifier.isdecimal() or note.get(WORD + "type", "normal") != "normal":
                continue
            for index, node in enumerate(note.findall(WORD + "p"), 1):
                add(f"DOCX {note_type} {identifier}, paragraph {index}", ordinary_text(node))
    if not blocks:
        warnings.append("The Word document contains no readable body text. Upload a text-based copy or provide page evidence manually.")
    return {"format": "docx", "blocks": blocks, "pages": 0, "warnings": warnings}


def inspect_pdf(payload):
    objects = payload.get("qpdf")
    pages = payload.get("pages")
    if not isinstance(objects, list) or not isinstance(pages, list) or not pages:
        raise Refusal("DOCUMENT_PROCESSING", "The PDF structure could not be validated.")
    if len(pages) > MAX_PAGES:
        raise Refusal("DOCUMENT_PAGE_LIMIT", "Split the PDF into files with no more than 60 pages.", 413)
    pending = list(objects)
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            if any(key in PDF_ACTIONS for key in item):
                reject_active()
            stream = item.get("stream")
            if isinstance(stream, dict) and "/F" in stream.get("dict", {}):
                reject_active()
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, str) and item in PDF_ACTIONS:
            reject_active()
    return pages


def pdf_locator(page, position):
    label = page.get("label")
    if isinstance(label, dict) and label.get("/S") == "/D" and isinstance(label.get("/St"), int):
        prefix = label.get("/P", "")
        if prefix in ("", "u:") and label["/St"] != position:
            return f"PDF page {position} (file label {label['/St']})"
    return f"PDF page {position}"


PUBLICATION = re.compile(r"^(.{3,130}?)\s*[,;]?\s+(?:vol(?:ume)?\.?\s*)?\d+(?:\s*\(\d+\))?\s*[,;]?\s*\(((?:19|20)\d{2})\)", re.I)
BODY = re.compile(r"^(?:a\s*b\s*s\s*t\s*r\s*a\s*c\s*t\b|article\s+info(?:rmation)?\b|key\s*words?\b|(?:1[.)]?\s+)?introduction\b)", re.I)
BRIEF = re.compile(r"\b(?:assignment brief|assessment brief|assessment criteria|module code|module handbook|marking criteria|learning outcomes|course syllabus|required reading|assignment instructions|submission deadline|module assessment)\b", re.I)
VENUE_WORD = re.compile(r"\b(?:journal|proceedings|transactions|annals|quarterly|letters|bulletin)\b", re.I)
MATERIAL = re.compile(r"homepage|https?://|www\.|contents lists|available at|copyright|all rights reserved|^(?:research article|original article|research paper|open access|article|elsevier|springer nature)$", re.I)
INSTITUTION = re.compile(r"\b(?:university|department|faculty|school|institute|laboratory|college|centre|center)\b", re.I)
IDENTIFIER = re.compile(r"^\s*(?:https?://(?:dx\.)?doi\.org/|doi\s*:\s*(?:https?://doi\.org/)?)(10\.\d{4,9}/[-._;()/:A-Z0-9]+)(?=\s|$)", re.I)


def parsed_authors(line):
    if len(line) > 450 or INSTITUTION.search(line) or VENUE_WORD.search(line):
        return []
    value = re.sub(r"(?<=\w)[¹²³⁴⁵⁶⁷⁸⁹⁰*†‡\d]+", "", line)
    # PDF superscripts commonly extract as detached letters or symbols.
    value = re.sub(r"\s+[a-z](?=\s*[,;*†‡]|$)", "", value)
    value = re.sub(r"[\d*∗†‡°¢€©]+", "", value).strip(" ,;")
    names = [part.strip() for part in re.split(r"\s*(?:[,;&]|\band\b)\s*", value) if part.strip()]
    if not 1 <= len(names) <= 30:
        return []
    for name in names:
        words = name.split()
        if not 2 <= len(words) <= 6:
            return []
        for word in words:
            if word in {"de", "del", "da", "dos", "van", "von", "der", "den", "la", "le", "al", "bin"}:
                continue
            if not (word[0].isupper() and re.fullmatch(r"[^\W\d_][^\W\d_.'’\-]*(?:[.'’\-][^\W\d_]+)*\.?", word, re.UNICODE)):
                return []
    return names


def recognised_cover(lines, method):
    """Identify a plausible title and byline on physical page one, before the article body."""
    lines = [line.strip() for line in lines if line.strip()]
    before_body = next((i for i, line in enumerate(lines) if BODY.match(line)), None)
    head = lines[:min(65, before_body if before_body is not None else len(lines))]
    if BRIEF.search(" ".join(head)) or any(re.match(r"^(?:references|bibliography|works cited|reading list)\b", s, re.I) for s in head):
        return None
    # Count DOI markers only when printed as a stand-alone publication identifier.
    # Stop before bibliographies, even when references begin on the cover page.
    dois = set()
    for line in lines:
        if re.match(r"^(?:references|bibliography|works cited)\s*$", line, re.I):
            break
        match = IDENTIFIER.match(line)
        if match:
            dois.add(match[1].lower().rstrip(".,"))
    venue = ""
    year = None
    for line in head[:25]:
        match = PUBLICATION.match(line)
        if match and not MATERIAL.search(match[1]) and len(match[1].split()) <= 14:
            venue = match[1].strip(" ,;")
            year = int(match[2])
            break
    if not (before_body is not None or (venue and year) or dois):
        return None
    for index, byline in enumerate(head):
        # A wrapped title may contain a name-like line ending in a conjunction.
        # Its final title line follows, so it cannot be an author byline.
        if re.search(r"\b(?:and|or|of|for|the|in|with)\s*$", byline, re.I):
            continue
        authors = parsed_authors(byline)
        if not authors:
            continue
        title_lines = []
        for previous in reversed(head[max(0, index - 6):index]):
            if (previous == venue or PUBLICATION.match(previous) or MATERIAL.search(previous)
                    or VENUE_WORD.search(previous) and len(previous.split()) < 10 and previous.istitle()
                    or INSTITUTION.search(previous) or previous.isupper() and len(previous.split()) < 4):
                break
            if not re.search(r"[^\W\d_]", previous) or len(previous) > 260:
                break
            title_lines.insert(0, previous)
        title = re.sub(r"\s+", " ", " ".join(title_lines)).strip()
        if not 4 <= len(title.split()) <= 65 or len(title) > 420 or not title[0].isalpha():
            continue
        # A byline may follow a stand-alone journal name on minimalist covers.
        if not venue:
            for line in head[:max(0, index - len(title_lines))]:
                if VENUE_WORD.search(line) and not MATERIAL.search(line) and len(line.split()) <= 14:
                    venue = line
        if not year:
            published = re.search(r"\b(?:published(?:\s+online)?|year)\s*:\s*(?:\d{1,2}\s+[a-z]+\s+)?((?:19|20)\d{2})\b",
                                  "\n".join(lines[:50]), re.I)
            if published:
                year = int(published[1])
        return {"title": title, "authors": authors, "author": authors[0].split()[-1], "journal": venue,
                "year": year, "doi": next(iter(dois)) if len(dois) == 1 else "", "ambiguousDoi": len(dois) > 1,
                "method": method}
    return None


def parse_ocr_rows(tsv):
    """Rebuild physical lines from Tesseract's bounded TSV output, without merging columns."""
    grouped = {}
    for row in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] != "5" or not (word := row["text"].strip()):
            continue
        ident = tuple(row[k] for k in ("block_num", "par_num", "line_num"))
        grouped.setdefault(ident, []).append((word, float(row["conf"]), int(row["left"]),
                                              int(row["top"]), int(row["width"]), int(row["height"])))
    lines = []
    for words in grouped.values():
        words.sort(key=lambda w: w[2])
        # A remote margin icon may share a baseline with the title.
        for index in range(1, len(words)):
            previous, current = words[index - 1:index + 1]
            gap = current[2] - previous[2] - previous[4]
            if gap > 2 * max(previous[5], current[5]) and current[1] < 60:
                words = words[:index]
                break
        value = " ".join(w[0] for w in words)
        lines.append({"value": value, "x": words[0][2], "y": min(w[3] for w in words),
                      "height": median(w[5] for w in words), "confidence": [w[1] for w in words]})
    return sorted(lines, key=lambda line: (line["y"], line["x"]))


def cover_abstract(lines):
    headings = [line for line in lines if "".join(line["value"].lower().split()) == "abstract"]
    if len(headings) != 1:
        return ""
    heading = headings[0]
    aligned = [line for line in lines if line["y"] > heading["y"] + heading["height"]
               and abs(line["x"] - heading["x"]) < max(27, heading["height"] * 2.8)]
    sentences = []
    confidence = []
    last_y = heading["y"]
    for line in aligned:
        value = line["value"]
        distance = line["y"] - last_y
        if not sentences and distance > 7 * heading["height"]:
            return ""
        if (sentences and distance > 3.6 * max(line["height"], heading["height"])) or re.match(
                r"^(?:©|copyright|key\s*words?\b|\d+[.)]?\s+[A-Z]|introduction\b)", value, re.I):
            break
        if not sentences and not value[0].isupper():
            return ""
        if (" | " in value or any(c < 30 for c in line["confidence"])
                or any(c < 85 and re.search(r"\d", word) for word, c in zip(value.split(), line["confidence"]))):
            return ""
        confidence.extend(line["confidence"])
        sentences.append(value)
        last_y = line["y"]
    result = " ".join(sentences)
    if (not 35 <= len(confidence) <= 500 or median(confidence) < 82
            or not re.search(r"[.!?][”’)]?$", result)):
        return ""
    return result


def identify_ocr_cover(tsv):
    lines = parse_ocr_rows(tsv)
    # Never autocorrect a low-confidence identifier. Search the title and byline instead.
    printed = [line["value"] for line in lines
               if not (IDENTIFIER.match(line["value"]) and min(line["confidence"]) < 85)]
    fields = recognised_cover(printed, "ocr")
    if not fields:
        return None, "", "The first-page image did not provide a reliable article title and author line."
    return fields, cover_abstract(lines), "The app read the first-page image for publication details. Check any recognised abstract against page 1."


OCR_PAGES = 24
OCR_SECONDS = 110
OCR_EDGE = 1800
HEADINGS = (
    ("Abstract", r"abstract"),
    ("Introduction", r"introduction|background"),
    ("Literature review", r"literature review|related work"),
    ("Theory and hypotheses", r"theor(?:y|etical (?:framework|background|development))|hypotheses|hypothesis development"),
    ("Methodology", r"methods?|methodology|materials and methods|research design"),
    ("Sampling and participants", r"participants(?: and (?:procedure|sampling))?|samples?(?: and procedure)?|sampling(?: and recruitment)?|data collection"),
    ("Measures", r"measures|measurements?|instruments|measurement instruments"),
    ("Statistical analysis", r"(?:statistical|data) analys[ie]s|analytic(?:al)? strategy|analysis strategy"),
    ("Results", r"results|findings"),
    ("Discussion", r"discussion|general discussion"),
    ("Implications", r"(?:practical|theoretical|managerial) implications|implications(?: for practice)?"),
    ("Limitations", r"limitations(?: and (?:directions for )?future research)?|strengths and limitations"),
    ("Future research", r"(?:directions for )?future research"),
    ("Conclusion", r"conclusions?|concluding remarks"),
    ("References", r"references|bibliography|works cited"),
)
HEADING_PATTERNS = [(label, re.compile(r"^(?:\d+(?:\.\d+)*[.)]?\s+)?(?:" + pattern + r")[.:]?$", re.I))
                    for label, pattern in HEADINGS]


def native_paragraphs(value):
    # A persistent whitespace gutter is stronger evidence of columns than a single wide gap.
    lines = value.splitlines()
    gutters = [gap for line in lines for gap in re.finditer(r"(?<=\S) {7,}(?=\S)", line)]
    if gutters:
        candidates = range(25, min(200, max(gap.end() for gap in gutters)))
        gutter = max(candidates, key=lambda x: sum(gap.start() <= x < gap.end() for gap in gutters), default=0)
        if gutter and sum(gap.start() <= gutter < gap.end() for gap in gutters) >= max(5, len(lines) * .35):
            ordered = []
            left, right = [], []
            for line in lines:
                if len(line) > gutter and line[gutter - 1:gutter + 2].strip():
                    ordered.extend(left + [""] + right + ["", line, ""])
                    left, right = [], []
                else:
                    left.append(line[:gutter])
                    right.append(line[gutter:])
            lines = ordered + left + [""] + right
    return lines


def ocr_paragraphs(tsv):
    groups = {}
    for row in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] != "5" or not row["text"].strip():
            continue
        key = (row["block_num"], row["par_num"], row["line_num"])
        groups.setdefault(key, []).append((row["text"].strip(), float(row["conf"]), int(row["left"]), int(row["width"]), int(row["height"])))
    lines, confidence, uncertain = [], [], 0
    previous = None
    # PSM 3 orders text blocks by layout. Do not globally sort lines by height across columns.
    for key, words in groups.items():
        if previous != key[:2]:
            lines.append("")
            previous = key[:2]
        words.sort(key=lambda item: item[2])
        confidence.extend(word[1] for word in words)
        line = " ".join(word[0] for word in words)
        separated = sum(current[2] - prior[2] - prior[3] > 1.8 * max(prior[4], current[4])
                        for prior, current in zip(words, words[1:]))
        if separated >= 2 and len(re.findall(r"\d+", line)) >= 3:
            lines.append("Table 0")
            uncertain += 1
            continue
        numeric_tokens = [index for index, word in enumerate(words) if re.search(r"\d|[%±≤≥]", word[0])]
        numeric = bool(numeric_tokens)
        uncertain_value = any(words[index][1] < 85 or
                              any(neighbor[1] < 85 and re.fullmatch(r"[+−–-]|[eE]|[%±≤≥]", neighbor[0])
                                  for neighbor in words[max(0, index - 1):index + 2])
                              for index in numeric_tokens)
        if uncertain_value or median(word[1] for word in words) < 65:
            uncertain += int(numeric)
            lines.append("")
            continue
        lines.append(line)
    return lines, round(median(confidence)) if confidence else 0, uncertain


def read_page_ocr(directory, page, deadline):
    if not all(shutil.which(command) for command in ("pdftoppm", "tesseract")):
        return "", "tool_unavailable"
    try:
        image = Path(directory) / "page.pgm"
        for rotation in (0, 90, 180, 270):
            remaining = deadline - time.monotonic()
            if remaining < 1:
                return "", "budget_exhausted"
            prefix = "page"
            # Poppler honours PDF rotation. Swap axes through its raster only if OCR orientation fails.
            if rotation == 0:
                run_tool(("pdftoppm", "-f", str(page), "-l", str(page), "-scale-to", str(OCR_EDGE),
                          "-gray", "-singlefile", "document.pdf", prefix), directory, 2048, timeout=min(7, remaining))
            else:
                rotate_pgm(image, 90)
            remaining = deadline - time.monotonic()
            if remaining < 1:
                return "", "budget_exhausted"
            _, data = run_tool(("tesseract", "page.pgm", "stdout", "-l", "eng", "--psm", "3", "tsv"),
                               directory, 1_000_000, timeout=min(15, remaining))
            tsv = data.decode("utf-8", errors="replace")
            lines, score, _ = ocr_paragraphs(tsv)
            if score >= 70 and sum(len(line.split()) for line in lines) >= 5:
                return tsv, None
        return "", "unreadable"
    except Refusal as error:
        return "", "budget_exhausted" if time.monotonic() >= deadline else error.info["code"].lower()
    finally:
        (Path(directory) / "page.pgm").unlink(missing_ok=True)


def rotate_pgm(path, degrees):
    # Poppler writes raw P5 grayscale with a simple three-line header.
    with path.open("rb") as image:
        magic = image.readline()
        width, height = map(int, image.readline().split())
        maximum = image.readline()
        raw = image.read(OCR_EDGE * OCR_EDGE + 1)
    if magic.strip() != b"P5" or maximum.strip() != b"255" or len(raw) != width * height or max(width, height) > OCR_EDGE:
        raise Refusal("DOCUMENT_PROCESSING", "The page raster could not be rotated safely.")
    rows = [raw[start:start + width] for start in range(0, len(raw), width)]
    content = raw[::-1] if degrees == 180 else b"".join(bytes(column) for column in zip(*reversed(rows)))
    if degrees == 90:
        width, height = height, width
    path.write_bytes(f"P5\n{width} {height}\n255\n".encode() + content)


def page_passages(lines, section):
    paragraphs, current = [], []
    table = False

    def flush():
        if current:
            paragraphs.append((section, " ".join(current)))
            current.clear()

    for raw in lines:
        if section == "References":
            break
        line = raw.strip()
        heading = next((label for label, pattern in HEADING_PATTERNS if pattern.fullmatch(line)), None)
        if heading:
            flush()
            section = heading
            table = False
        elif not line:
            flush()
            table = False
        elif re.match(r"^table\s+\d+\b", line, re.I) or (re.search(r"[ \t]{5,}", line) and len(re.findall(r"\d+", line)) >= 3):
            flush()
            table = True
        elif not table and section != "References" and not line.isdigit():
            current.append(re.sub(r"\s+", " ", line))
    flush()
    return paragraphs, section


def printed_range(lines, count):
    # Require a journal-style year followed by an exact physical-length page range.
    for line in lines:
        match = re.search(r"\((?:19|20)\d{2}\)\s+(\d{2,5})\s*[-–—]\s*(\d{2,5})(?!\d)", line)
        if match and int(match[2]) - int(match[1]) + 1 == count:
            return int(match[1])
    return None


def read_pdf(data):
    if not re.match(rb"%PDF-[12]\.\d(?:\r\n|\r|\n)", data[:16]):
        raise Refusal("DOCUMENT_TYPE", "The document contents are not a supported PDF.")
    scan_if_required(data, "pdf")
    with tempfile.TemporaryDirectory(prefix="ajr-pdf-") as directory:
        (Path(directory) / "document.pdf").write_bytes(data)
        encrypted, _ = run_tool(("qpdf", "--is-encrypted", "document.pdf"), directory, 4096, allowed=(0, 2))
        if encrypted == 0:
            raise Refusal("DOCUMENT_ENCRYPTED", "Unlock the PDF and upload an authorised copy.")
        _, description = run_tool(
            ("qpdf", "--json=2", "--json-key=qpdf", "--json-key=pages", "--json-stream-data=none", "document.pdf"),
            directory, 12 * 1024 * 1024,
        )
        pages = inspect_pdf(json.loads(description))
        _, extracted = run_tool(
            ("pdftotext", "-layout", "-enc", "UTF-8", "-eol", "unix", "document.pdf", "-"),
            directory, 5 * 1024 * 1024,
        )
        text_pages = extracted.decode("utf-8", errors="replace").split("\f")
        if text_pages[-1] == "":
            text_pages.pop()
        if len(text_pages) != len(pages):
            raise Refusal("DOCUMENT_PAGE_LOCATORS", "The PDF text could not be mapped reliably to its pages. Upload a different copy.")
        os.environ["OMP_THREAD_LIMIT"] = "1"
        deadline = time.monotonic() + OCR_SECONDS
        front, abstract, journal_start = None, "", None
        blocks, page_status, sections = [], [], []
        warnings = ["Tables and figures are not reconstructed. Check numerical passages against the original pages."]
        section, ocr_count, text_size = "", 0, 0
        for index, (page, value) in enumerate(zip(pages, text_pages), 1):
            locator = pdf_locator(page, index)
            method, quality, uncertain, reason = "native", None, 0, None
            # A real short caption can still be useful, while running heads alone are insufficient.
            if len(re.findall(r"[A-Za-z]{2,}", value)) < 8 or "\ufffd" in value:
                if len(re.findall(r"[A-Za-z]{2,}", value)) >= 5 and len(pages) == 1 and "\ufffd" not in value:
                    lines = native_paragraphs(value)
                else:
                    method = "ocr"
                    tsv = ""
                    if ocr_count >= OCR_PAGES or time.monotonic() >= deadline:
                        reason = "budget_exhausted"
                    else:
                        ocr_count += 1
                        tsv, reason = read_page_ocr(directory, index, deadline)
                    lines, quality, uncertain = ocr_paragraphs(tsv) if tsv else ([], None, 0)
                    if not lines and len(re.findall(r"[A-Za-z]{2,}", value)) >= 5 and "\ufffd" not in value:
                        lines, method = native_paragraphs(value), "native"
                    if index == 1 and tsv:
                        front, abstract, _ = identify_ocr_cover(tsv)
                        journal_start = printed_range([line["value"] for line in parse_ocr_rows(tsv)
                                                       if min(line["confidence"]) >= 85], len(pages))
            else:
                lines = native_paragraphs(value)
            if index == 1 and method == "native":
                front = recognised_cover(value.splitlines(), "text")
                journal_start = printed_range(value.splitlines(), len(pages))
            printed = journal_start + index - 1 if journal_start is not None else None
            if printed is not None:
                locator += f" (journal page {printed})"
            paragraphs, section = page_passages(lines, section)
            paragraphs = [(topic, body) for topic, body in paragraphs if len(re.sub(r"\s+", "", body)) >= 20]
            status = "readable" if paragraphs or (section == "References" and lines) else "unreadable"
            if status == "readable" and (uncertain or reason):
                status = "partial"
            for ordinal, (topic, body) in enumerate(paragraphs, 1):
                text_size += len(body)
                if text_size > MAX_TEXT or len(blocks) >= MAX_BLOCKS:
                    status, reason = "partial", "text_budget_exhausted"
                    break
                if topic and topic not in sections:
                    sections.append(topic)
                anchor = locator if len(paragraphs) == 1 else f"{locator}, paragraph {ordinal}"
                blocks.append({"locator": anchor, "text": body, "page": index, "paragraph": ordinal,
                               "section": topic, "printedPage": printed, "method": method})
            if status != "readable":
                warnings.append(f"{locator} has incomplete readable text. Inspect the page image or upload a text-based copy.")
            page_status.append({"page": index, "printedPage": printed, "method": method, "status": status,
                                "confidence": quality, "uncertainNumericLines": uncertain, "reason": reason})
        return {"format": "pdf", "blocks": blocks, "pages": len(pages), "warnings": warnings,
                "frontPage": front, "coverAbstract": abstract, "pageStatus": page_status, "sections": sections}


def main():
    def cancel(_signum, _frame):
        raise Refusal("DOCUMENT_CANCELLED", "Document extraction was cancelled.")
    signal.signal(signal.SIGTERM, cancel)
    restrict_worker()
    data = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(data) > MAX_INPUT:
        raise Refusal("DOCUMENT_SIZE", "The document exceeds the 25 MiB file limit.", 413)
    if sys.argv[1] == "pdf":
        return read_pdf(data)
    return read_docx(data)


if __name__ == "__main__":
    try:
        result = main()
    except Refusal as error:
        result = {"error": error.info}
    except (ET.ParseError, zipfile.BadZipFile, UnicodeError, ValueError, KeyError, TypeError, RecursionError, RuntimeError, OSError):
        result = {"error": {"code": "DOCUMENT_PROCESSING", "status": 422, "message": "The document could not be opened safely. Save a clean copy and retry."}}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
