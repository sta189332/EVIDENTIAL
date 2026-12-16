import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { extractDocument, maxDocumentBytes } from '../ajr-documents.mjs';

const documentType = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const body = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Appraisal evidence.</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Sample</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>305</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
const internalFiles = { '[Content_Types].xml': documentType, 'word/document.xml': body };
const python = process.env.PYTHON_BIN || 'python';

function wordArchive(files) {
  const invocation = spawnSync(python, ['-I', '-c', [
    'import io, json, sys, zipfile',
    'contents = json.load(sys.stdin)',
    'out = io.BytesIO()',
    'with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as archive:',
    '    for name, data in contents.items(): archive.writestr(name, data.encode("utf-8"))',
    'sys.stdout.buffer.write(out.getvalue())',
  ].join('\n')], { input: JSON.stringify(files), windowsHide: true });
  assert.equal(invocation.status, 0, invocation.stderr?.toString());
  return invocation.stdout;
}

test('extracts Word paragraphs and table rows with stable block locators', async () => {
  const bytes = wordArchive(internalFiles);
  const result = await extractDocument({ name: 'article.docx', bytes });
  assert.equal(result.format, 'docx');
  assert.equal(result.pages, 0);
  assert.deepEqual(result.blocks, [
    { locator: 'DOCX section 1, paragraph 1', text: 'Appraisal evidence.' },
    { locator: 'DOCX section 1, table 1, row 1', text: 'Sample | 305' },
  ]);
  assert.match(result.warnings[0], /table/i);
});

test('rejects renamed, legacy, oversized and active Word inputs', async () => {
  await assert.rejects(extractDocument({ name: 'wrong.docx', bytes: Buffer.from('plain text') }), { code: 'DOCUMENT_TYPE' });
  await assert.rejects(extractDocument({ name: 'legacy.doc', bytes: Buffer.from('dummy') }), { code: 'DOCUMENT_TYPE' });
  await assert.rejects(extractDocument({ name: 'large.docx', bytes: Buffer.alloc(maxDocumentBytes + 1) }), { code: 'DOCUMENT_SIZE' });
  const macro = wordArchive({ ...internalFiles, 'word/vbaProject.bin': 'macro fixture' });
  await assert.rejects(extractDocument({ name: 'renamed.docx', bytes: macro }), { code: 'DOCUMENT_ACTIVE_CONTENT' });
});

test('rejects unsafe archive paths, external templates and XML definitions', async () => {
  const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="template" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://example.test/" TargetMode="External"/></Relationships>';
  for (const [file, content, code] of [
    ['../private.xml', '<x/>', 'DOCUMENT_UNSAFE_ARCHIVE'],
    ['word/_rels/document.xml.rels', rels, 'DOCUMENT_ACTIVE_CONTENT'],
    ['word/document.xml', '<!DOCTYPE document [<!ENTITY external SYSTEM "https://example.test/">]>' + body, 'DOCUMENT_UNSAFE_MARKUP'],
  ]) {
    const bytes = wordArchive({ ...internalFiles, [file]: content });
    await assert.rejects(extractDocument({ name: 'fixture.docx', bytes }), { code });
  }
});

test('preserves hyperlink text without opening external URLs', async () => {
  const related = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="source" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/" TargetMode="External"/></Relationships>';
  const bytes = wordArchive({
    ...internalFiles, 'word/_rels/document.xml.rels': related,
    'word/document.xml': body.replace('<w:r><w:t>Appraisal evidence.</w:t></w:r>', '<w:hyperlink><w:r><w:t>Source label</w:t></w:r></w:hyperlink>'),
  });
  const result = await extractDocument({ name: 'fixture.docx', bytes });
  assert.equal(result.blocks[0].text, 'Source label');
  assert.match(result.warnings[0], /hyperlinks were ignored/i);
});

test('stops processing on cancellation or excessive archive entries', async () => {
  const cancellation = new AbortController();
  const pending = extractDocument({
    name: 'cancelled.docx',
    bytes: wordArchive(internalFiles),
    signal: cancellation.signal,
  });
  cancellation.abort();
  await assert.rejects(pending, { name: 'AbortError' });

  const files = { ...internalFiles };
  for (let index = 0; index < 512; index += 1) files['word/media/fixture' + index + '.png'] = 'fixture';
  await assert.rejects(extractDocument({ name: 'too-many-entries.docx', bytes: wordArchive(files) }), { code: 'DOCUMENT_EXPANSION' });
});

function makePdf({ text = true, active = false } = {}) {
  const stream = text ? 'BT /F1 14 Tf 30 150 Td (Study evidence from page one.) Tj ET' : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R' + (active ? ' /OpenAction << /S /JavaScript /JS (blocked) >>' : '') + ' >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = file.length;
  file += 'xref\n0 6\n0000000000 65535 f \n';
  for (const offset of offsets) file += String(offset).padStart(10, '0') + ' 00000 n \n';
  file += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(file);
}

const qpdfAvailable = spawnSync('qpdf', ['--version'], { windowsHide: true }).status === 0;
const popplerAvailable = spawnSync('pdftotext', ['-v'], { windowsHide: true }).status === 0;
test('extracts PDF text by physical page and flags empty pages', { skip: !qpdfAvailable || !popplerAvailable }, async () => {
  const result = await extractDocument({ name: 'article.pdf', bytes: makePdf() });
  assert.equal(result.pages, 1);
  assert.deepEqual(result.blocks, [{
    locator: 'PDF page 1',
    text: 'Study evidence from page one.',
    page: 1,
    paragraph: 1,
    section: '',
    printedPage: null,
    method: 'native'
  }]);
  const empty = await extractDocument({ name: 'scan.pdf', bytes: makePdf({ text: false }) });
  assert.equal(empty.pages, 1);
  assert.deepEqual(empty.blocks, []);
  assert.ok(empty.warnings.some(warning => warning.includes('page 1 has incomplete readable text')));
});

test('validates PDF signatures and fails closed on missing tools or active actions', async () => {
  await assert.rejects(extractDocument({ name: 'wrong.pdf', bytes: Buffer.from('plain text') }), { code: 'DOCUMENT_TYPE' });
  const expected = qpdfAvailable ? 'DOCUMENT_ACTIVE_CONTENT' : 'DOCUMENT_TOOL_UNAVAILABLE';
  await assert.rejects(extractDocument({ name: 'active.pdf', bytes: makePdf({ active: true }) }), { code: expected });
});
