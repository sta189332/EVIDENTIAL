import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const worker = fileURLToPath(new URL('../scripts/ajr_extract_document.py', import.meta.url));
const articleTitle = 'Measuring the seasonal distribution of survey responses';
const body = [
  'We compared survey returns across three districts during a single winter using the same recruitment strategy.',
  'The analysis describes survey completion and follow-up over the study period across all participating sites.',
  'We conclude that longer observation would help to distinguish seasonal trends from other changes.',
];

function recognise(functionName, ...args) {
  const call = spawnSync(process.env.PYTHON_BIN || 'python', [
    '-I', '-c', 'import json,runpy,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps(m[sys.argv[2]](*json.load(sys.stdin))))',
    worker, functionName,
  ], { input: JSON.stringify(args), encoding: 'utf8', windowsHide: true });
  assert.equal(call.status, 0, String(call.error || call.stderr));
  return JSON.parse(call.stdout);
}

const journal = 'Example Research Journal 12 (2020) 101–114';
const cover = [journal, 'Example Research Journal', 'journal homepage: www.example.org', articleTitle,
  'Alex Example a,*, Robin Green b', 'a School of Statistics', 'ARTICLE INFO     ABSTRACT'];

test('physical front matter yields the printed fields and ignores bibliography DOIs', () => {
  const first = recognise('recognised_cover', [...cover,
    'https://doi.org/10.1234/study.1', 'References', 'https://doi.org/10.9876/cited.2'], 'text');
  assert.deepEqual(first, { title: articleTitle, author: 'Example', authors: ['Alex Example', 'Robin Green'],
    journal: 'Example Research Journal', year: 2020, doi: '10.1234/study.1', ambiguousDoi: false, method: 'text' });
  const noDoi = recognise('recognised_cover', [...cover, 'References', 'https://doi.org/10.9876/cited.2'], 'text');
  assert.equal(noDoi.doi, '');
});

test('a reading list and an assessment brief naming a paper are not the paper', () => {
  for (const heading of ['Reading list', 'Module code BUS7020', 'Assessment brief']) {
    assert.equal(recognise('recognised_cover', [heading, ...cover, 'doi:10.1234/study.1'], 'text'), null);
  }
});

test('conflicting prominent identifiers stay ambiguous', () => {
  const found = recognise('recognised_cover', [...cover, 'doi:10.1234/first', 'doi:10.1234/second'], 'text');
  assert.equal(found.ambiguousDoi, true);
  assert.equal(found.doi, '');
});

// Synthetic Tesseract output. The article information occupies the left column.
// The abstract starts in the right column. The DOI comes from a low-confidence footer.
function scan({ duplicateHeading = false, uncertainNumber = false } = {}) {
  const lines = [
    [10, 10, journal], [10, 55, articleTitle], [10, 80, 'Alex Example, Robin Green'],
    [10, 120, 'ARTICLE INFO'], [320, 120, 'ABSTRACT'], [10, 150, 'Received 9 February 2019'],
    ...body.map((value, i) => [320, 150 + i * 22, value]),
    [320, 245, 'Introduction'], [10, 345, 'https://doi.org/10.1234/art;icle'],
  ];
  if (duplicateHeading) lines.push([845, 120, 'ABSTRACT']);
  if (uncertainNumber) lines[6][2] = lines[6][2].replace('three', '3');
  const rows = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext'];
  lines.forEach(([left, top, line], i) => {
    let x = left;
    line.split(' ').forEach((word, j) => {
      const confidence = word === '3' || word.includes('doi.org') ? 60 : 94;
      const width = word.length * 7;
      rows.push([5, 1, i + 1, 1, 1, j + 1, x, top, width, 12, confidence, word].join('\t'));
      x += width + 4;
    });
  });
  return rows.join('\n');
}

test('scan identifies the article without guessing an uncertain DOI, retaining only the isolated abstract', () => {
  const [fields, abstract] = recognise('identify_ocr_cover', scan());
  assert.equal(fields.title, articleTitle);
  assert.equal(fields.doi, '');
  assert.equal(fields.method, 'ocr');
  assert.equal(abstract, body.join(' '));
  assert.doesNotMatch(abstract, /Received|Introduction|1234/);
});

test('scan keeps ambiguous abstracts and unreliable numbers out of the evidence', () => {
  for (const options of [{ duplicateHeading: true }, { uncertainNumber: true }]) {
    assert.equal(recognise('identify_ocr_cover', scan(options))[1], '');
  }
});
