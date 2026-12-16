import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ajrError } from './ajr-domain.mjs';

const wordScript = fileURLToPath(new URL('./scripts/make_docx.py', import.meta.url));
const latexMap = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '$': '\\$', '&': '\\&', '#': '\\#', '_': '\\_', '%': '\\%', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const tex = text => text.replace(/[\\{}$&#_%~^]/g, character => latexMap[character]);
const md = text => text.replace(/[&<>]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[character])).replace(/[\\`*_{}\[\]()!#|]/g, '\\$&');

export const ajrFormats = {
  docx: { extension: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  latex: { extension: 'tex', mime: 'application/x-tex' },
  markdown: { extension: 'md', mime: 'text/markdown; charset=utf-8' }
};

function textBlocks(rendered) {
  return rendered.body.split(/\n\n+/).map(text => ({ heading: text.startsWith('## '), text: text.replace(/^## /, '') }));
}

export function makeAjrExport(review, format) {
  const accepted = review.draft.rendered;
  if (!accepted || !review.draft.validation.passed) throw ajrError(409, 'AJR_EXPORT_BLOCKED', 'The draft must pass validation before export.');
  const paragraphs = textBlocks(accepted);
  if (review.brief.disclosure) paragraphs.push({ heading: true, text: 'AI-use disclosure' }, { heading: false, text: review.brief.disclosure });
  if (review.brief.includeAudit || review.brief.mode === 'guided') {
    paragraphs.push({ heading: true, text: 'Evidence and appraisal' });
    for (const entry of review.appraisals) paragraphs.push({ heading: false,
      text: `${entry.studyDesign} · ${entry.criterion}: ${entry.judgment}. ${entry.note}`.trim() });
    for (const detail of review.coverage) {
      const requirement = review.brief.requirements.find(item => item.id === detail.requirementId);
      paragraphs.push({ heading: false, text: `${requirement.text} · ${detail.status.replaceAll('_', ' ')}. ${detail.note}`.trim() });
    }
    const citedEvidence = new Set(review.draft.sections.flatMap(section => section.claims.flatMap(claim => claim.evidenceIds)));
    for (const entry of review.evidence.filter(item => citedEvidence.has(item.id))) {
      const title = review.sources.find(source => source.id === entry.sourceId)?.canonical?.title || 'Module material';
      paragraphs.push({ heading: false, text: `${title} · ${entry.locator} · ${entry.level.replaceAll('_', ' ')}` });
    }
  }
  if (review.sources.some(source => source.publication_status === 'unknown' && accepted.citedIds.includes(source.id))) {
    paragraphs.push({ heading: true, text: 'Publication status limitation' }, { heading: false, text: 'Publication status could not be confirmed for one or more cited articles.' });
  }
  const { referenceHeading, referenceEntries } = accepted;
  if (format === 'markdown') {
    return Buffer.from([`# ${md(review.brief.title)}`, ...paragraphs.map(entry => (entry.heading ? '## ' : '') + md(entry.text)),
      '## ' + md(referenceHeading), ...referenceEntries.map(entry => entry.map(run => md(run.text)).join(''))].join('\n\n') + '\n');
  }
  if (format === 'latex') {
    const body = paragraphs.map(entry => entry.heading ? `\\subsection*{${tex(entry.text)}}` : tex(entry.text)).join('\n\n');
    const bibliography = referenceEntries.map(entry => entry.map(run => run.italic ? `\\textit{${tex(run.text)}}` : tex(run.text)).join('')).join('\\par\n');
    return Buffer.from(`\\documentclass{article}\n\\begin{document}\n\\section*{${tex(review.brief.title)}}\n${body}\n\\section*{${tex(referenceHeading)}}\n${bibliography}\n\\end{document}\n`);
  }
  const python = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, [wordScript], {
    input: JSON.stringify({ title: review.brief.title, paragraphs, referenceHeading, referenceEntries, writingLanguage: review.brief.language }),
    timeout: 10_000, maxBuffer: 8_000_000, windowsHide: true
  });
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout) || result.stdout.subarray(0, 4).toString('hex') !== '504b0304') {
    throw ajrError(503, 'AJR_EXPORT_FAILED', 'Word export failed. Retry from the approved review.');
  }
  return result.stdout;
}
