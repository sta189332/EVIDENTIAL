import { randomUUID } from 'node:crypto';
import { formatCitedReview, resolveCitationStyle } from './citations.mjs';

export const AJR_LIMITS = Object.freeze({ targets: 5, supporting: 5, fileBytes: 25 * 1024 * 1024, pages: 200, requirements: 30, evidence: 80, sections: 20 });
export const phases = { 1: 'awaiting_ajr1', 2: 'awaiting_ajr2', 3: 'awaiting_ajr3' };
const claimTypes = ['reported_fact', 'reported_interpretation', 'reviewer_inference', 'cross_source_comparison', 'practical_application', 'module_mapping'];
const scholarlyRoles = ['target_article', 'supporting_article'];
export const isScholarly = source => scholarlyRoles.includes(source.role);
export const ajrError = (status, code, message) => Object.assign(new Error(message), { status, code });
const invalid = message => ajrError(422, 'AJR_INVALID_INPUT', message);
const blocked = message => ajrError(409, 'AJR_GATE_BLOCKED', message);
const internalMarker = /\[[AS]\d+\]|https?:\/\/|\b10\.\d{4,}\//i;
const headingMarkup = /<(?:\/?[a-z][^<>]*>|!--)|`|\*\*|__|(?:^|\s)(?:\*[^*]+\*|_[^_]+_)|\[[^\]]+\]\s*[\[(:]|^(?:#{1,6}\s|>\s|[-+*]\s|\d+[.)]\s)/i;
const list = (value, maximum, label) => {
  if (!Array.isArray(value) || value.length > maximum) throw invalid(`Provide at most ${maximum} ${label}.`);
  return value;
};
export function ajrText(value, limit, label, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) throw invalid(`Enter ${label} (up to ${limit.toLocaleString()} characters).`);
  return value.replace(/\r\n?/g, '\n').trim();
}

function sectionHeading(value) {
  const heading = ajrText(value, 170, 'a section heading', true);
  if (/[\n\u2028\u2029]/.test(heading)) throw invalid('Use a single line for each heading.');
  if (internalMarker.test(heading) || headingMarkup.test(heading)) throw invalid('Use plain text without citations or markup in each heading.');
  return heading;
}

function choice(value, options, label) {
  if (!options.includes(value)) throw invalid(`Choose a supported ${label}.`);
  return value;
}

function words(value) {
  if (!Number.isInteger(value) || value < 300 || value > 5_000) throw invalid('Choose a narrative word count from 300 to 5,000.');
  return value;
}

export function normalizeBrief(raw) {
  const value = raw?.brief ?? raw ?? {};
  const wordRule = value.wordRule || { kind: 'target', target: 1_000 };
  const kind = choice(wordRule.kind, ['target', 'exact', 'minimum', 'maximum', 'range'], 'word limit');
  const min = kind === 'range' ? words(wordRule.min) : null;
  const max = kind === 'range' ? words(wordRule.max) : null;
  if (min > max) throw invalid('The minimum cannot exceed the maximum.');
  const target = words(wordRule.target ?? (kind === 'range' ? Math.round((min + max) / 2) : 1_000));
  if (kind === 'range' && (target < min || target > max)) throw invalid('The planning target must be inside the word range.');
  const selectedStyle = resolveCitationStyle(value.styleId || 'apa', value.editionId);
  if (!selectedStyle) throw invalid('Choose a supported citation style and edition.');
  const supportPolicy = choice(value.supportPolicy ?? 'selected', ['selected', 'supplied', 'discovery'], 'supporting literature policy');
  const requirements = list(value.requirements ?? [], AJR_LIMITS.requirements, 'requirements').map(item => ({
    id: typeof item?.id === 'string' && /^[A-Za-z\d_-]{1,60}$/.test(item.id) ? item.id : randomUUID(),
    text: ajrText(item?.text, 1_000, 'requirement text', true),
    mandatory: item?.mandatory !== false
  }));
  if (new Set(requirements.map(item => item.id)).size !== requirements.length) throw invalid('Each requirement needs a unique identifier.');
  const briefText = ajrText(value.text, 20_000, 'review brief');
  const fromYear = value.fromYear == null || value.fromYear === '' ? null : Number(value.fromYear);
  const toYear = value.toYear == null || value.toYear === '' ? null : Number(value.toYear);
  if (supportPolicy === 'discovery' && value.waiveWindow !== true &&
      (!Number.isInteger(fromYear) || !Number.isInteger(toYear) || fromYear < 1000 || toYear < fromYear || toYear > 3000)) {
    throw invalid('Set the supporting search year range or explicitly waive it.');
  }
  const academicPolicy = ajrText(value.academicPolicy, 2_000, 'academic rules');
  return {
    title: ajrText(value.title, 300, 'a title or review question', true),
    audience: ajrText(value.audience, 300, 'discipline or audience', true),
    mode: value.guidedOnly ? 'guided' : choice(value.mode ?? 'single', ['single', 'comparative', 'guided'], 'review mode'),
    text: briefText, requirements, rubric: ajrText(value.rubric, 10_000, 'assessment rubric'),
    outcomes: ajrText(value.outcomes, 8_000, 'learning outcomes'),
    academicPolicy, guidedOnly: value.guidedOnly === true,
    language: choice(value.language || 'en-GB', ['en-GB', 'en-US'], 'writing language'),
    styleId: selectedStyle.style.id, editionId: selectedStyle.edition.id,
    wordRule: { kind, target, min, max },
    structure: list(value.structure ?? [], AJR_LIMITS.sections, 'headings').map(sectionHeading),
    supportPolicy, fromYear, toYear, waiveWindow: value.waiveWindow === true,
    output: choice(value.output || 'docx', ['docx', 'latex', 'markdown'], 'export format'),
    teaching: value.teaching === true, abstractOnly: value.abstractOnly === true,
    includeAudit: value.includeAudit === true,
    disclosure: ajrText(value.disclosure, 2_000, 'AI-use disclosure')
  };
}

export function preflight(review) {
  const targetCount = review.sources.filter(source => source.role === 'target_article').length;
  const supportingCount = review.sources.filter(source => source.role === 'supporting_article').length;
  if (!targetCount) throw invalid('Add at least one target article.');
  if (review.brief.mode === 'single' && targetCount !== 1) throw invalid('Choose comparative or guided mode for multiple articles.');
  if (review.brief.mode === 'comparative' && targetCount < 2) throw invalid('Comparative review requires two or more articles.');
  if (supportingCount && review.brief.supportPolicy === 'selected') throw invalid('Remove supporting sources or permit them in the brief.');
  const files = review.sources.filter(source => source.kind === 'document').length;
  return { targets: targetCount, supporting: supportingCount, files, pageLimit: AJR_LIMITS.pages, modelTokens: 0,
    note: 'Studio checks scholarly records and extracts uploaded text locally. You review evidence before drafting.',
    suggestedRequirements: review.brief.requirements?.length ? [] : review.brief.text.split(/\n+/).filter(Boolean).slice(0, 12) };
}

const locationEvidence = source => {
  if (source.access_status === 'full_text' || source.access_status === 'partial_text') return 'full_text_supported';
  if (source.access_status === 'abstract_only') return 'abstract_supported';
  return source.evidence_level === 'publisher_summary_supported' ? 'publisher_summary_supported' : null;
};
const allowedPublication = source => ['unknown', 'no_known_notice'].includes(source.publication_status);

export function sourceBlocker(review) {
  const seen = new Set();
  for (const source of review.sources.filter(isScholarly)) {
    if (source.verification_level !== 'fully_metadata_verified' || source.verification?.step_b_eligible !== true || !source.doi || !source.canonical) {
      return source.role === 'target_article' ? 'A target article needs fully verified scholarly metadata. Resolve the identity before continuing.' : 'Remove or resolve the unverified supporting article.';
    }
    if (!allowedPublication(source)) return 'A publication notice needs documented human review before this article can support claims.';
    const doi = source.doi.toLowerCase();
    if (seen.has(doi)) return 'The same article appears more than once. Keep one source record for each DOI.';
    seen.add(doi);
    if (source.role === 'target_article' && (!locationEvidence(source) || !source.blocks?.length)) return 'A target article has no inspectable evidence. Upload an authorised copy.';
    if (source.role === 'target_article' && source.access_status !== 'full_text' && !review.brief.abstractOnly) {
      return 'Review the available article text. Confirm limited coverage in the brief or upload an authorised full copy.';
    }
  }
  return null;
}

const defaultHeadings = ['Rationale and scope', 'Critical appraisal', 'Implications and limitations'];
export function initialEvidence(review) {
  const evidence = review.sources.flatMap(source => {
    const level = isScholarly(source) ? locationEvidence(source) : source.role === 'module_material' ? 'module_material' : null;
    const blocks = source.blocks ?? [];
    const sections = new Map();
    for (const block of blocks) {
      if (block.section && !sections.has(block.section)) sections.set(block.section, block);
    }
    const sample = sections.size ? [...new Set([...sections.values(), ...blocks])].slice(0, 8) : blocks.slice(0, 8);
    return level ? sample.map(block => ({
      id: randomUUID(), sourceId: source.id, locator: block.locator, text: block.text.slice(0, 600),
      level, extractionMethod: 'source_text', sourceVersion: source.contentHash || source.checked_at || 'submitted-text',
      verifiedAt: source.checked_at ?? null
    })) : [];
  }).slice(0, AJR_LIMITS.evidence);
  const headings = review.brief.structure.length ? review.brief.structure : defaultHeadings;
  const count = review.brief.wordRule.target;
  const outline = headings.map((heading, index) => ({ heading, words: Math.floor(count / headings.length) + (index < count % headings.length ? 1 : 0), evidenceIds: [] }));
  return {
    evidence, outline,
    appraisals: review.sources.filter(isScholarly).map(source => ({ sourceId: source.id, studyDesign: 'Unclassified',
      criterion: 'Design and limitations', judgment: 'unclear', evidenceIds: [], note: 'Identify the study design from the inspected methods.' })),
    coverage: (review.brief.requirements ?? []).map(item => ({ requirementId: item.id, status: 'unsupported', evidenceIds: [], note: 'Review the source passages for this requirement.' }))
  };
}

export function normalizeEvidence(review, input) {
  const evidence = list(input.evidence, AJR_LIMITS.evidence, 'evidence items').map(item => {
    const source = review.sources.find(candidate => candidate.id === item?.sourceId);
    const block = source?.blocks?.find(candidate => candidate.locator === item?.locator);
    const level = source && (isScholarly(source) ? locationEvidence(source) : source.role === 'module_material' ? 'module_material' : null);
    const excerpt = ajrText(item?.text, 600, 'a short passage', true);
    if (!block || !level || !block.text.includes(excerpt)) throw invalid('Each evidence passage must match the selected source location.');
    return { id: ajrText(item?.id, 80, 'evidence identifier', true), sourceId: source.id, locator: block.locator, text: excerpt, level,
      extractionMethod: 'source_text', sourceVersion: source.contentHash || source.checked_at || 'submitted-text', verifiedAt: source.checked_at ?? null };
  });
  const ids = new Set(evidence.map(item => item.id));
  if (ids.size !== evidence.length) throw invalid('Evidence identifiers must be unique.');
  const evidenceIds = inputIds => {
    const selectedIds = list(inputIds ?? [], 12, 'evidence links');
    if (selectedIds.some(id => !ids.has(id))) throw invalid('Use evidence items in this review.');
    return [...new Set(selectedIds)];
  };
  const coverage = list(input.coverage, AJR_LIMITS.requirements, 'coverage entries').map(item => ({
    requirementId: ajrText(item?.requirementId, 80, 'requirement identifier', true),
    status: choice(item?.status, ['supported', 'partially_supported', 'unsupported', 'not_applicable'], 'coverage outcome'),
    evidenceIds: evidenceIds(item?.evidenceIds), note: ajrText(item?.note, 800, 'coverage explanation'),
  }));
  const expectedRequirements = new Set((review.brief.requirements ?? []).map(item => item.id));
  if (new Set(coverage.map(item => item.requirementId)).size !== expectedRequirements.size ||
      coverage.length !== expectedRequirements.size || coverage.some(item => !expectedRequirements.has(item.requirementId))) throw invalid('Record coverage once for every confirmed requirement.');
  const outline = list(input.outline, AJR_LIMITS.sections, 'sections').map(item => {
    const heading = sectionHeading(item?.heading);
    if (!Number.isInteger(item.words) || item.words < 0 || item.words > 5_000) throw invalid('Use a whole word allocation for each heading.');
    return { heading, words: item.words, evidenceIds: evidenceIds(item.evidenceIds) };
  });
  const appraisals = list(input.appraisals ?? [], 60, 'appraisal entries').map(item => {
    if (!review.sources.some(source => source.id === item?.sourceId && isScholarly(source))) throw invalid('Choose a scholarly source for the appraisal.');
    const linked = evidenceIds(item.evidenceIds);
    if (linked.some(id => evidence.find(record => record.id === id).sourceId !== item.sourceId)) throw invalid('Link appraisal evidence from the article being appraised.');
    return { sourceId: item.sourceId, studyDesign: ajrText(item.studyDesign, 120, 'study design', true), criterion: ajrText(item.criterion, 160, 'appraisal criterion', true),
      judgment: choice(item.judgment, ['supported', 'concern', 'unclear', 'not_applicable'], 'appraisal judgement'), evidenceIds: linked, note: ajrText(item.note, 800, 'appraisal reasoning') };
  });
  return { evidence, coverage, outline, appraisals };
}

export function assertEvidence(review) {
  const evidenceById = new Map(review.evidence.map(item => [item.id, item]));
  if (!review.outline.length || review.outline.reduce((total, item) => total + item.words, 0) !== review.brief.wordRule.target) throw blocked('The outline allocations must add up to the word target.');
  for (const section of review.outline) sectionHeading(section.heading);
  const scholarly = id => isScholarly(review.sources.find(source => source.id === evidenceById.get(id)?.sourceId) ?? {});
  if (review.outline.some(section => !section.evidenceIds.some(scholarly))) throw blocked('Link scholarly evidence to each outline section.');
  for (const requirement of (review.brief.requirements ?? []).filter(item => item.mandatory)) {
    const row = review.coverage.find(item => item.requirementId === requirement.id);
    if (row?.status !== 'supported' || !row.evidenceIds.length) throw blocked('Resolve each required evidence gap or revise the brief before approving AJR 2.');
    const courseAlignment = /\b(module|course|lecture|syllabus)\s+(alignment|content|coverage|concept|material)/i.test(requirement.text);
    if (courseAlignment && !row.evidenceIds.some(id => evidenceById.get(id)?.level === 'module_material')) throw blocked('Add module material before approving a claim about course content.');
  }
}

const numberTokens = value => new Set(value.match(/[-−]?(?:\d[\d,]*)(?:\.\d+)?\s?%?/g)?.map(number => number.trim().replace(/[−,]/g, symbol => symbol === '−' ? '-' : '')) ?? []);
const causal = /\b(caus(?:e[ds]?|ation|al)|leads? to|results? in|proves?)\b/gi;
const labels = { reviewer_inference: 'Reviewer interpretation', cross_source_comparison: 'Comparison', practical_application: 'Proposed application', module_mapping: 'Module connection' };
const flatten = value => value.replace(/\s+/g, ' ').trim();

export function prepareDraft(review) {
  if (review.brief.mode !== 'guided') return review.outline.map(section => ({ heading: section.heading, claims: [] }));
  return review.outline.map(section => ({
    heading: section.heading,
    claims: [{ type: 'reviewer_inference', text: 'Discuss what the selected evidence establishes and which limitations affect its interpretation.', evidenceIds: section.evidenceIds.filter(id => {
      const item = review.evidence.find(record => record.id === id);
      return item && item.level !== 'module_material';
    }).slice(0, 6) }]
  }));
}

export function buildDraft(review, sections) {
  const evidence = new Map(review.evidence.map(item => [item.id, item]));
  const sourceMap = new Map(review.sources.map(item => [item.id, item]));
  const sources = review.sources.filter(source => isScholarly(source) && source.verification_level === 'fully_metadata_verified');
  const problems = [];
  const normalized = list(sections, AJR_LIMITS.sections, 'sections').map(section => ({
    heading: sectionHeading(section?.heading),
    claims: list(section?.claims ?? [], 50, 'claims per section').map(claim => ({
      text: ajrText(claim?.text, 1_600, 'claim text', true),
      type: choice(claim?.type, claimTypes, 'claim type'),
      evidenceIds: [...new Set(list(claim?.evidenceIds ?? [], 12, 'evidence links'))]
    }))
  }));
  if (normalized.length !== review.outline.length || normalized.some((section, index) => section.heading !== review.outline[index]?.heading)) {
    problems.push('Use the approved headings in their approved order.');
  }
  let claimCount = 0;
  const paragraphs = normalized.flatMap((section, sectionIndex) => {
    if (!section.claims.length) problems.push(`Add evidence-linked content to “${section.heading}”.`);
    const lines = section.claims.map(claim => {
      claimCount++;
      const link = `Claim ${claimCount}`;
      const records = claim.evidenceIds.map(id => evidence.get(id));
      if (!records.length || records.some(item => !item)) problems.push(`${link} needs an approved evidence link.`);
      const found = records.filter(Boolean);
      const sourceIds = [...new Set(found.map(item => item.sourceId))];
      const scholarlyIds = sourceIds.filter(id => sources.some(item => item.id === id));
      if (!scholarlyIds.length) problems.push(`${link} needs scholarly evidence.`);
      if (claim.evidenceIds.some(id => !review.outline[sectionIndex]?.evidenceIds.includes(id))) problems.push(`${link} uses evidence outside its approved section.`);
      if (claim.type === 'cross_source_comparison' && scholarlyIds.length < 2) problems.push(`${link} needs evidence from two articles.`);
      if (claim.type === 'module_mapping' && !found.some(item => sourceMap.get(item.sourceId)?.role === 'module_material')) problems.push(`${link} needs module material.`);
      if (internalMarker.test(claim.text)) problems.push(`${link} must use the evidence selector for citations.`);
      if (review.brief.mode === 'guided' && claim.text !== 'Discuss what the selected evidence establishes and which limitations affect its interpretation.') problems.push('Guided appraisal accepts the evidence worksheet and discussion prompts. Use a separate narrative review for prose.');
      const evidenceText = found.map(item => item.text).join(' ');
      const supportedNumbers = numberTokens(evidenceText);
      if ([...numberTokens(claim.text)].some(value => !supportedNumbers.has(value))) problems.push(`${link} contains a number absent from its evidence.`);
      if ([...claim.text.matchAll(causal)].some(match => !evidenceText.toLowerCase().includes(match[0].toLowerCase()))) problems.push(`${link} uses causal language beyond the cited evidence.`);
      if (['reported_fact', 'reported_interpretation'].includes(claim.type) && !found.some(item => flatten(item.text).includes(flatten(claim.text)))) {
        problems.push(`${link} is not a direct reported statement. Use a verified passage or label and review the interpretation.`);
      }
      const text = flatten(claim.text);
      const presented = labels[claim.type] ? `${labels[claim.type]} — ${text}` : `“${text}”`;
      return [presented, ...scholarlyIds.map(id => `[S${sources.findIndex(source => source.id === id) + 1}]`)].join(' ');
    });
    return [`## ${flatten(section.heading)}`, ...lines];
  });
  if (claimCount > 100) throw invalid('Use at most 100 claims in a draft.');
  if (!claimCount) problems.push('Enter a claim and link it to approved evidence.');
  if (review.brief.mode === 'comparative' && !normalized.some(section => section.claims.some(claim => claim.type === 'cross_source_comparison'))) {
    problems.push('Include a comparison linked to evidence from two articles.');
  }
  let rendered = null;
  if (!problems.length) {
    try {
      rendered = formatCitedReview({ draft: paragraphs.join('\n\n'), sources: sources.map(source => ({
        id: source.id, ...source.canonical, raw_metadata: {
          author: source.canonical?.authors, volume: source.canonical?.volume, issue: source.canonical?.issue,
          page: source.canonical?.page, 'article-number': source.canonical?.articleNumber, type: 'journal-article'
        }
      })), styleId: review.brief.styleId, editionId: review.brief.editionId, focus: 'subject' });
      if (rendered.citedIds.some(id => !sourceMap.get(id)?.canonical?.authors?.length) || rendered.referenceEntries.length !== rendered.citedIds.length) problems.push('A cited source needs authoritative ordered author metadata and a complete reference.');
    } catch {
      problems.push('The approved evidence could not be formatted into citations.');
    }
  }
  const preview = rendered?.body ?? paragraphs.join('\n\n').replace(/\s+\[S\d+\]/g, '');
  const wordCount = preview.replace(/^##\s+/gm, '').trim().split(/\s+/).filter(Boolean).length;
  const { kind, target, min, max } = review.brief.wordRule;
  const withinLimit = kind === 'target' ? wordCount >= Math.ceil(target * 0.95) && wordCount <= Math.floor(target * 1.05)
    : kind === 'exact' ? wordCount === target : kind === 'minimum' ? wordCount >= target : kind === 'maximum' ? wordCount <= target : wordCount >= min && wordCount <= max;
  if (review.brief.mode !== 'guided' && !withinLimit) problems.push('The main body, including headings and citations, is outside the approved word limit.');
  return { sections: normalized, preview, wordCount, validation: { passed: problems.length === 0, problems,
    humanReviewRequired: true, wordCounter: 'ajr-whitespace-v1' }, rendered };
}
