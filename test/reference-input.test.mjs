import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_REFERENCES, MAX_REFERENCE_TEXT, parseReferences } from '../reference-input.mjs';

const supplied = [
  ['Bakar, K. S., Baffour, B., Khan, J. R., & Ayebeng, C. (2026). A Bayesian model adjusted for location perturbations in sample surveys: with application to the analysis of demographic health survey data. Journal of the Royal Statistical Society Series A: Statistics in Society. https://doi.org/10.1093/jrsssa/qnag068', 'Bakar', 2026, 'Journal of the Royal Statistical Society Series A: Statistics in Society'],
  ['Erciulescu, A. L., Cruze, N. B., & Nandram, B. (2020). Statistical Challenges in Combining Survey and Auxiliary Data to Produce Official Statistics. Journal of Official Statistics, 36(1), 63–88. https://doi.org/10.2478/jos-2020-0004', 'Erciulescu', 2020, 'Journal of Official Statistics'],
  ['Ferreira, J. P. (2026). Weightflow: Reproducible, recipe-aware survey weighting for official statistics in R. Statistical Journal of the IAOS. https://doi.org/10.1177/18747655261484262', 'Ferreira', 2026, 'Statistical Journal of the IAOS'],
  ['Imbrogno, A. (2024). Including non-binary gender in the calibration strategy for the Canadian long-form sample survey weights. Statistical Journal of the IAOS: Journal of the International Association for Official Statistics, 40(4), 932–940. https://doi.org/10.1177/18747655241298575', 'Imbrogno', 2024, 'Statistical Journal of the IAOS: Journal of the International Association for Official Statistics'],
  ['Piovani, A., & Faricelli, C. (2026). Models for tourism flash statistics integrating MNO and survey data. Statistical Journal of the IAOS. https://doi.org/10.1177/18747655261470223', 'Piovani', 2026, 'Statistical Journal of the IAOS'],
  ['Pranesh Kumar. (2026). Applications of Neutrosophic Statistics in Analysing Systematic Random Sample Survey Data. Journal of the Indian Society of Agricultural Statistics, 80(01), 43–48. https://doi.org/10.56093/jisas.v80i1.5', 'Pranesh Kumar', 2026, 'Journal of the Indian Society of Agricultural Statistics'],
  ['Seidenberg, A. B., Moser, R. P., & West, B. T. (2023). Preferred Reporting Items for Complex Sample Survey Analysis (PRICSSA). Journal of Survey Statistics and Methodology, 11(4), 743–757. https://doi.org/10.1093/jssam/smac040', 'Seidenberg', 2023, 'Journal of Survey Statistics and Methodology'],
  ['Toth, D., Holan, S. H., & Bhaduri, D. (2025). Bayesian Tree Models for Survey Sample Data. Journal of Survey Statistics and Methodology, 13(4), 445–464. https://doi.org/10.1093/jssam/smae050', 'Toth', 2025, 'Journal of Survey Statistics and Methodology']
];

test('parses all supplied APA-like references without discarding submitted text', () => {
  for (const separator of ['\n\n', '\r\n', '\r\n \r\n']) {
    const parsed = parseReferences(supplied.map(([reference]) => reference).join(separator));
    assert.equal(parsed.length, 8, JSON.stringify(separator));
    assert.equal(parsed[5].authorHint, 'Kumar');
    for (const [index, [reference, author, year, journal]] of supplied.entries()) {
      assert.equal(parsed[index].parseMessage, undefined, reference);
      assert.deepEqual(
        [parsed[index].reference, parsed[index].author, parsed[index].year, parsed[index].journal],
        [reference, author, year, journal],
      );
      assert.equal(parsed[index].doi, reference.split('https://doi.org/')[1]);
    }
  }
});

test('handles wrapping and a DOI on a separate paragraph', () => {
  for (const lineEnding of ['\n', '\r\n']) {
    const text = supplied[0][0]
      .replace('application to', 'application' + lineEnding + 'to')
      .replace(' https://doi.org/', lineEnding.repeat(2) + 'https://doi.org/');
    const [record] = parseReferences(text);
    assert.equal(record.reference, text);
    assert.match(record.title, /with application to the analysis/);
    assert.equal(record.doi, '10.1093/jrsssa/qnag068');
  }
});

test('preserves DOI literals and declines an entry with ambiguous boundaries', () => {
  const [record] = parseReferences('Ng, A. (2024). Study of e.g. clinical data. J. S. Stat., 6(2), 15–16. <https://doi.org/10.3333/(foo).8>');
  assert.equal(record.doi, '10.3333/(foo).8');
  assert.equal(record.title, 'Study of e.g. clinical data');
  assert.equal(record.journal, 'J. S. Stat.');
  const [ambiguous] = parseReferences('Ng, A. (2024). Which policy? Evidence from surveys. Example Journal. https://doi.org/10.3333/example');
  assert.ok(ambiguous.parseMessage);
  assert.equal(ambiguous.title, '');
  const [multiple] = parseReferences('Ng, A. (2024). A study. Example Journal. https://doi.org/10.3333/a and https://doi.org/10.3333/b');
  assert.match(multiple.parseMessage, /more than one DOI/);
  assert.equal(multiple.doi, '');
});

test('keeps missing DOI and unstructured inputs separate from validated metadata', () => {
  const [[absent], [only], [invalid]] = [
    'World Health Organization. (2025). A study. Official records.',
    'https://doi.org/10.3333/literal.',
    'An external link https://example.org/10.3333/untrusted',
  ].map(value => parseReferences(value));
  assert.equal(absent.author, 'World Health Organization');
  assert.equal(absent.doi, '');
  assert.equal(only.doi, '10.3333/literal.');
  assert.ok(only.parseMessage);
  assert.equal(invalid.doi, '');
  assert.ok(invalid.parseMessage);
  assert.throws(() => parseReferences(' '), { status: 400 });
  assert.throws(() => parseReferences(Array(MAX_REFERENCES + 1).fill(supplied[0][0]).join('\n\n')), { status: 413 });
  assert.throws(() => parseReferences('A'.repeat(MAX_REFERENCE_TEXT + 1)), { status: 413 });
});
