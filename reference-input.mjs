import { isDoi } from './metadata-verifier/policy.ts';

export const MAX_REFERENCES = 20;
export const MAX_REFERENCE_TEXT = 32_000;
const MAX_REFERENCE_LENGTH = 8_192;
const doiPattern = /(?:https?:\/\/(?:dx\.)?doi\.org\/|(?<![\p{L}\p{N}./])(?:doi:\s*)?)(10\.\d{4,}(?:\.\d+)*\/[^\s\p{Cc}]+)/giu;
const leadingNumber = /^(?:\[\d{1,3}\]|\d{1,3}[.)])\s+/u;
const initialAuthor = /^([^,]{1,200}),\s*(?=\p{Lu}\.)/u;
const yearMarker = /\s+\(([12]\d{3})(?:[a-z])?\)\.\s*/iu;
const abbreviations = /(?:^|\s)(?:al|approx|cf|dr|ed|eds|eg|fig|i\.e|e\.g|inc|jr|mr|mrs|ms|no|p|pp|prof|sr|st|vol|vs)$/iu;
const volumeIssue = /,\s*\d{1,4}\s*\([^()]{1,30}\)(?:\s*,\s*(?:Article\s+)?[\p{L}\p{N}]+(?:\s*[-–—]\s*[\p{L}\p{N}]+)?)?\s*\.?$/iu;
const volumePages = /,\s*\d{1,4}\s*,\s*(?:[\p{L}]*\d+\s*[-–—]\s*[\p{L}]*\d+|Article\s+[\p{L}\p{N}]+)\s*\.?$/iu;
const journalVolume = /,\s*\d{1,3}\s*\.?$/u;
const journalCue = /^(?:[\p{L}\p{N}'’&-]+\s+){0,3}journal\b/iu;

function inputError(status, message) {
  return Object.assign(new Error(message), { status, code: 'INVALID_REFERENCE_INPUT' });
}

function doiMatches(text) {
  return [...text.matchAll(doiPattern)];
}

function onlyDoi(text) {
  const matches = doiMatches(text.trim());
  return matches.length === 1 && matches[0][0] === text.trim();
}

function startsCitation(line) {
  const content = line.trim().replace(leadingNumber, '');
  return initialAuthor.test(content) || yearMarker.test(content);
}

function splitReferences(text) {
  const paragraphs = text.trim().split(/((?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n))*)/u);
  const references = [];
  for (let index = 0; index < paragraphs.length; index += 2) {
    const paragraph = paragraphs[index];
    if (!paragraph.trim()) continue;
    const previous = references.at(-1);
    if (previous && onlyDoi(paragraph) && doiMatches(previous).length === 0) {
      references[references.length - 1] = previous + paragraphs[index - 1] + paragraph.trim();
      continue;
    }
    let start = 0;
    let currentHasDoi = false;
    for (const line of paragraph.matchAll(/[^\r\n]+/gu)) {
      if (currentHasDoi && startsCitation(line[0])) {
        references.push(paragraph.slice(start, line.index).trim());
        start = line.index;
        currentHasDoi = false;
      }
      currentHasDoi ||= doiMatches(line[0]).length > 0;
    }
    references.push(paragraph.slice(start).trim());
  }
  return references;
}

function unwrapDoi(match, text) {
  const leading = text[match.index - 1];
  let doi = match[1];
  if (leading === '<' && doi.endsWith('>')) doi = doi.slice(0, -1);
  if (leading === '(' && doi.endsWith(')')) {
    const opens = doi.match(/\(/gu)?.length ?? 0;
    const closes = doi.match(/\)/gu)?.length ?? 0;
    if (closes > opens) doi = doi.slice(0, -1);
  }
  return doi;
}

function citationFields(text) {
  const date = yearMarker.exec(text);
  if (!date) return { parseMessage: 'Use an author and a year in parentheses, followed by the title and journal.' };
  const authorText = text.slice(0, date.index).trim();
  const primary = initialAuthor.exec(authorText);
  const author = (primary?.[1] ?? authorText).trim().replace(/\.$/u, '');
  const year = Number(date[1]);
  if (author.length > 1_024) return { year, parseMessage: 'The author field is too long to verify.' };
  const authorFields = { author, authorText, year };
  const plainName = primary ? null : /^\p{Lu}[\p{Ll}\p{M}'’-]+\s+(\p{Lu}[\p{Ll}\p{M}'’-]+)$/u.exec(author);
  if (plainName) authorFields.authorHint = plainName[1];
  if (!/\p{L}/u.test(author)) return { year, authorText, parseMessage: 'The primary author could not be read.' };
  const tail = text.slice(date.index + date[0].length).trim();
  const numericTail = volumeIssue.exec(tail) ?? volumePages.exec(tail);
  const body = (numericTail ? tail.slice(0, numericTail.index) : tail.replace(/\.$/u, '')).trim();
  const boundaries = [...body.matchAll(/[.!?](?=\s+)/gu)].filter(match => {
    const before = body.slice(0, match.index);
    if (match[0] !== '.') return true;
    if (abbreviations.test(before)) return false;
    const singleLetter = /(?:^|[^\p{L}\p{N}])\p{L}$/u.test(before);
    return !singleLetter || journalCue.test(body.slice(match.index + 1).trimStart());
  });
  if (boundaries.length !== 1) {
    return { ...authorFields, parseMessage: 'Separate the title and journal with a period so both fields can be checked.' };
  }
  const boundary = boundaries[0];
  const titleEnd = boundary.index + (boundary[0] === '.' ? 0 : 1);
  const title = body.slice(0, titleEnd).trim();
  let journal = body.slice(boundary.index + 1).trim();
  const bareVolume = /\bjournal\b/iu.test(journal) ? journalVolume.exec(journal) : null;
  if (bareVolume) journal = journal.slice(0, bareVolume.index).trim();
  if (!/\p{L}/u.test(title) || !/\p{L}/u.test(journal) || /https?:\/\//iu.test(title + journal)) {
    return { ...authorFields, parseMessage: 'The title or journal could not be read from this reference.' };
  }
  if (title.length > 4_096 || journal.length > 1_024) {
    return { ...authorFields, parseMessage: 'The title or journal is too long to verify.' };
  }
  return {
    ...authorFields, title, journal,
    publicationDetails: (numericTail?.[0] ?? bareVolume?.[0] ?? '').replace(/^,\s*|\.$/gu, ''),
  };
}

function parseReference(reference) {
  const record = { reference, doi: '', author: '', authorText: '', year: null, title: '', journal: '' };
  const text = reference.replace(/\s+/gu, ' ').trim().replace(leadingNumber, '');
  const matches = doiMatches(text);
  if (matches.length > 1) return { ...record, parseMessage: 'This entry contains more than one DOI. Put each reference in a separate paragraph.' };
  const match = matches[0];
  if (!match) return { ...record, ...citationFields(text) };
  const doi = unwrapDoi(match, text);
  if (!isDoi(doi)) return { ...record, parseMessage: 'The DOI could not be read.' };
  const before = text.slice(0, match.index).replace(/\s*[<(]$/u, '').trim();
  const after = text.slice(match.index + match[0].length).trim();
  const fields = citationFields(before);
  if (after) fields.parseMessage = 'Put the DOI at the end of its reference so all fields can be checked.';
  return { ...record, doi, ...fields };
}

export function parseReferences(text) {
  if (typeof text !== 'string' || !text.trim()) throw inputError(400, 'Paste at least one reference.');
  if (text.length > MAX_REFERENCE_TEXT) {
    throw inputError(413, 'Paste at most 32,000 characters at a time.');
  }
  const references = splitReferences(text);
  if (references.length > MAX_REFERENCES) throw inputError(413, `Paste at most ${MAX_REFERENCES} references at a time.`);
  if (references.some(reference => reference.length > MAX_REFERENCE_LENGTH)) {
    throw inputError(413, 'A reference is too long. Put each reference in a separate paragraph.');
  }
  return references.map(parseReference);
}
