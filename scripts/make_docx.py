"""Write the review and styled reference runs as a DOCX."""
import io
import json
import re
import sys
import zipfile
from xml.sax.saxutils import escape

review = json.loads(sys.stdin.buffer.read().decode("utf-8"))


def word_run(run, heading_size=None, language=None):
    value = escape(re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]", "", run["text"]))
    props = []
    if run.get("bold") or heading_size:
        props.append("<w:b/>")
    if run.get("italic"):
        props.append("<w:i/>")
    if heading_size:
        props.append(f'<w:sz w:val="{heading_size}"/>')
    if run.get("sup") or run.get("sub"):
        alignment = "superscript" if run.get("sup") else "subscript"
        props.append(f'<w:vertAlign w:val="{alignment}"/>')
    if language in {'en-US', 'en-GB'}:
        props.append(f'<w:lang w:val="{language}"/>')
    properties = f'<w:rPr>{"".join(props)}</w:rPr>' if props else ""
    return f'<w:r>{properties}<w:t xml:space="preserve">{value}</w:t></w:r>'


def paragraph(runs, heading_size=None, hanging=False, language=None):
    indent = '<w:ind w:left="360" w:hanging="360"/>' if hanging else ""
    properties = f'<w:pPr><w:spacing w:after="120"/>{indent}</w:pPr>'
    return f'<w:p>{properties}{"".join(word_run(run, heading_size, language) for run in runs)}</w:p>'


paragraphs = [paragraph([{"text": review["title"]}], heading_size=36)]
for block in review["paragraphs"]:
    paragraphs.append(paragraph([{"text": block["text"]}], heading_size=26 if block["heading"] else None,
                                language=review.get("writingLanguage")))
paragraphs.append(paragraph([{"text": review["referenceHeading"]}], heading_size=28))
paragraphs.extend(paragraph(entry, hanging=True) for entry in review["referenceEntries"])
document = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    '<w:body>' + "".join(paragraphs) + '<w:sectPr/></w:body></w:document>'
)
types = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    '</Types>'
)
relations = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    '</Relationships>'
)
output = io.BytesIO()
with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("[Content_Types].xml", types)
    archive.writestr("_rels/.rels", relations)
    archive.writestr("word/document.xml", document)
sys.stdout.buffer.write(output.getvalue())
