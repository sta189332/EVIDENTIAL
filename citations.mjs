import {readFileSync} from 'node:fs';
import CSL from 'citeproc';

const guides = [
  {id:'apa', label:'APA', editions:[
    {id:'7', label:'7th edition', file:'apa'},
    {id:'6', label:'6th edition', file:'apa-6th-edition'}
  ]},
  {id:'chicago', label:'Chicago', editions:[
    {id:'18', label:'18th edition (author–date)', file:'chicago-author-date'},
    {id:'17', label:'17th edition (author–date)', file:'chicago-author-date-17th-edition'}
  ]},
  {id:'mla', label:'MLA', heading:'Works Cited', editions:[
    {id:'9', label:'9th edition', file:'modern-language-association'},
    {id:'8', label:'8th edition', file:'modern-language-association-8th-edition'}
  ]},
  {id:'ieee', label:'IEEE', numbered:true, editions:[
    {id:'2023', label:'Reference Guide (November 2023)', file:'ieee'}
  ]},
  {id:'vancouver', label:'Vancouver', numbered:true, editions:[
    {id:'2', label:'Citing Medicine, 2nd edition', file:'nlm-citation-sequence'}
  ]},
  {id:'harvard', label:'Harvard', locale:'en-GB', editions:[
    {id:'12', label:'Cite Them Right, 12th edition', file:'harvard-cite-them-right'},
    {id:'11', label:'Cite Them Right, 11th edition', file:'harvard-cite-them-right-11th-edition'}
  ]},
  {id:'cse', label:'CSE', editions:[
    {id:'9', label:'9th edition (name–year)', file:'cse-name-year'},
    {id:'8', label:'8th edition (name–year)', file:'cse-name-year-8th-edition'}
  ]}
];

export const citationStyles = guides.map(({id,label,editions}) => ({
  id, label, defaultEdition:editions[0].id,
  editions:editions.map(({id,label}) => ({id,label}))
}));

export function resolveCitationStyle(styleId, editionId) {
  const name = String(styleId ?? '').toLowerCase().trim();
  const legacy = /^apa\s+([67])$/.exec(name);
  const id = legacy || !name ? 'apa' : name;
  const style = guides.find(guide => guide.id === id);
  if (!style) return null;
  const version = String(editionId ?? legacy?.[1] ?? style.editions[0].id).trim();
  const edition = style.editions.find(option => option.id === version);
  return edition ? {style, edition} : null;
}

const fileCache = new Map();
function asset(filename) {
  if (!fileCache.has(filename)) {
    fileCache.set(filename, readFileSync(new URL(`./citation-assets/${filename}`, import.meta.url), 'utf8'));
  }
  return fileCache.get(filename);
}

const entities = {amp:'&', apos:"'", quot:'"', lt:'<', gt:'>', nbsp:'\u00a0'};
function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (!entity.startsWith('#')) return Object.hasOwn(entities,entity) ? entities[entity] : match;
    const point = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2),16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : match;
  });
}

function metadataText(value) {
  return decodeEntities(String(value ?? '').replace(/<\/?[a-z][^<>]*>/gi, '')).replace(/\s+/g, ' ').trim();
}

const workTypes = {
  'journal-article':'article-journal', 'proceedings-article':'paper-conference', 'book':'book',
  'book-chapter':'chapter', 'book-section':'chapter', 'book-part':'chapter', 'report':'report',
  'dissertation':'thesis', 'dataset':'dataset', 'posted-content':'article'
};

const people = names => (Array.isArray(names) ? names : []).flatMap(person => {
  const family = metadataText(person?.family);
  const given = metadataText(person?.given);
  const literal = metadataText(person?.name || person?.literal || given);
  return family ? [{family, ...(given && {given})}] : literal ? [{literal}] : [];
});

function sourceItem(source) {
  let raw = source.raw_metadata || {};
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) || {}; } catch { raw = {}; }
  }
  const authors = people(raw.author);
  const editors = people(raw.editor);
  const year = Number(source.year);
  const date = [raw.published,raw.issued,raw['published-online'],raw['published-print']]
    .map(value => value?.['date-parts']?.[0])
    .find(parts => parts?.[0] === year);
  const item = {
    id:source.id,
    type:Object.hasOwn(workTypes,raw.type) ? workTypes[raw.type] : 'article-journal',
    title:metadataText(source.title),
    'container-title':metadataText(source.journal),
    'container-title-short':metadataText(raw['short-container-title']?.[0]),
    volume:metadataText(raw.volume),
    issue:metadataText(raw.issue),
    page:metadataText(raw.page),
    'article-number':metadataText(raw['article-number']),
    publisher:metadataText(raw.publisher),
    'publisher-place':metadataText(raw['publisher-location'] || raw['publisher-place']),
    'event-title':metadataText(raw.event?.name),
    'event-place':metadataText(raw.event?.location),
    edition:metadataText(raw.edition),
    DOI:metadataText(source.doi),
    URL:metadataText(raw.URL)
  };
  if (authors.length) item.author = authors;
  else if (source.author) item.author = [{literal:metadataText(source.author)}];
  if (editors.length) item.editor = editors;
  if (Number.isInteger(year) && year > 0) item.issued = {'date-parts':[date || [year]]};
  return Object.fromEntries(Object.entries(item).filter(([, value]) => value !== ''));
}

function renderRuns(html) {
  const runs = [];
  const stack = [];
  for (const token of html.match(/<[^<>]+>|[^<]+|</g) || []) {
    if (token.startsWith('<') && token.endsWith('>')) {
      const [, closing, name] = /^<(\/?)([a-z][a-z0-9]*)\b/i.exec(token) || [];
      if (!name) continue;
      if (closing) {
        const index = stack.findLastIndex(item => item.name === name);
        if (index !== -1) {
          if (stack[index].separate && runs.length && !/\s$/.test(runs.at(-1).text)) runs.push({text:' '});
          stack.splice(index);
        }
      } else if (name === 'br') {
        runs.push({text:' '});
      } else {
        stack.push({name,
          italic:name === 'i' || name === 'em' || /font-style:\s*italic/i.test(token),
          bold:name === 'b' || name === 'strong' || /font-weight:\s*bold/i.test(token),
          sup:name === 'sup', sub:name === 'sub', separate:/csl-left-margin/.test(token)
        });
      }
      continue;
    }
    const text = decodeEntities(token).replace(/\s+/gu,' ');
    if (!text.trim() && (!runs.length || /\s$/.test(runs.at(-1).text))) continue;
    const attributes = ['italic','bold','sup','sub'].filter(property => stack.some(item => item[property]));
    const last = runs.at(-1);
    if (last && ['italic','bold','sup','sub'].every(property => !!last[property] === attributes.includes(property))) {
      last.text += text;
    } else runs.push({text,...Object.fromEntries(attributes.map(property => [property,true]))});
  }
  while (runs.length && !runs[0].text.trim()) runs.shift();
  while (runs.length && !runs.at(-1).text.trim()) runs.pop();
  if (runs.length) {
    runs[0].text = runs[0].text.trimStart();
    runs.at(-1).text = runs.at(-1).text.trimEnd();
  }
  return runs;
}

const plainText = runs => runs.map(run => run.text).join('');

function narrativeName(item) {
  const names = (item.author || []).map(author => author.family || author.literal);
  if (!names.length) return item.title;
  if (names.length === 1) return names[0];
  if (names.length === 2) return names.join(' and ');
  return `${names[0]} et al.`;
}

function narrativeCitation(style,item,formatted) {
  if (style.numbered) return `${narrativeName(item)} ${formatted}`;
  if (style.id === 'mla') {
    // MLA omits the parenthetical citation when the author is in the prose
    // and there is no locator. Retain any short title needed to distinguish works.
    const citation = formatted.replace(/^\((.*)\)$/,'$1');
    const separator = citation.indexOf(', “');
    return separator === -1 ? citation : `${citation.slice(0,separator)} (${citation.slice(separator+2)})`;
  }
  const withoutFallback = formatted.replace('[NO_PRINTED_FORM]',narrativeName(item));
  if (style.id !== 'apa' || (item.author?.length ?? 0) < 2) return withoutFallback;
  // Citeproc uses the parenthetical ampersand. Narrative APA uses “and”.
  const dateStart = withoutFallback.lastIndexOf(' (');
  const ampersand = withoutFallback.lastIndexOf(' & ',dateStart);
  if (dateStart === -1 || ampersand === -1) return withoutFallback;
  return `${withoutFallback.slice(0,ampersand)} and ${withoutFallback.slice(ampersand+3)}`;
}

export function formatCitedReview({draft,sources,styleId,editionId,focus}) {
  const selected = resolveCitationStyle(styleId,editionId);
  if (!selected) throw new Error('Choose a supported citation style and edition.');
  const {style,edition} = selected;
  const citations = Array.from(draft.matchAll(/\[A\d+\]|\[S\d+\](?:[^\S\r\n]*\[S\d+\])*/g), match => ({
    start:match.index, end:match.index+match[0].length,
    narrative:match[0].startsWith('[A'),
    ids:[...new Set(Array.from(match[0].matchAll(/\[[AS](\d+)\]/g), tag => sources[Number(tag[1])-1]?.id))]
  }));
  if (!citations.length || citations.some(citation => citation.ids.includes(undefined))) {
    throw new Error('Draft citations do not match approved evidence.');
  }
  if (focus === 'subject' && citations.some(citation => citation.narrative)) {
    throw new Error('Subject focus requires citations after the claims.');
  }
  const citedIds = [...new Set(citations.flatMap(citation => citation.ids))];
  const items = new Map(sources.filter(source => citedIds.includes(source.id)).map(source => [source.id,sourceItem(source)]));
  const locale = style.locale || 'en-US';
  const processor = new CSL.Engine({
    retrieveItem: itemId => items.get(itemId),
    retrieveLocale: language => asset(language === 'en-GB' ? 'locales-en-GB.xml' : 'locales-en-US.xml')
  }, asset(`${edition.file}.csl`), locale);
  processor.setOutputFormat('html');
  const previous = [];
  const rendered = [];
  for (const [index,citation] of citations.entries()) {
    const citationID = `cite-${index}`;
    const properties = {noteIndex:0};
    if (citation.narrative && !style.numbered && style.id !== 'mla') properties.mode='composite';
    const [,changes] = processor.processCitationCluster({citationID,properties,citationItems:citation.ids.map(id => ({id}))},previous,[]);
    for (const [position,formattedCitation] of changes) rendered[position] = formattedCitation;
    previous.push([citationID,0]);
  }
  let body = '', offset = 0;
  for (const [index,citation] of citations.entries()) {
    const formatted = plainText(renderRuns(rendered[index] || ''));
    const replacement = citation.narrative ? narrativeCitation(style,items.get(citation.ids[0]),formatted) : formatted;
    if (!replacement) throw new Error('A draft citation could not be formatted.');
    body += draft.slice(offset,citation.start) + replacement;
    offset = citation.end;
  }
  body += draft.slice(offset);
  const bibliography = processor.makeBibliography();
  const referenceEntries = bibliography ? bibliography[1].map(renderRuns) : [];
  const references = referenceEntries.map(plainText).join('\n\n');
  return {body:body.trim(), citedIds, references, referenceEntries, referenceHeading:style.heading || 'References'};
}
