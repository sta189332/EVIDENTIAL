const sentenceWithParagraph = /\bparagraphs?\b/i;
const wordRange = /\b(\d{1,4})\s*(?:[–—-]|to|and)\s*(\d{1,4})\s+words?\b/i;
const exactWordCount = /\b(\d{1,4})\s+words?\s*(?:(?:per|in each|in every|for each)\s+paragraph\b|(?:for|long)\b)/i;

export function paragraphRangeFromNotes(notes){
  for(const clause of String(notes||'').split(/[\n.!?;]/)){
    if(!sentenceWithParagraph.test(clause))continue;
    const range=clause.match(wordRange);
    if(range)return {min:Number(range[1]),max:Number(range[2])};
    const exact=clause.match(exactWordCount)||clause.match(/\b(?:each|every)\s+paragraph\b[^\d]{0,35}\b(\d{1,4})\s+words?\b/i);
    if(exact)return {min:Number(exact[1]),max:Number(exact[1])};
  }
  return null;
}

export function isValidParagraphRange(range){
  return Number.isInteger(range.min)&&Number.isInteger(range.max)&&range.min>=20&&range.max<=500&&range.min<=range.max;
}

export function countWords(text){
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:[’'\-\u2010\u2011][\p{L}\p{N}][\p{L}\p{N}\p{M}]*|[.,](?<=\d[.,])\d+)*/gu)?.length||0;
}

export function proseParagraphs(text){
  return text.trim().split(/\r?\n\s*\r?\n/u).map(block=>block.trim()).filter(block=>block&&!/^## [^\n]+$/u.test(block));
}
