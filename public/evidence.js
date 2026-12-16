const byId = id => document.getElementById(id);
const form = byId('scope');
const fields = byId('fields');
const search = byId('search');
const status = byId('status');
const results = byId('results');
const year = new Date().getUTCFullYear();
let csrf;
let lock;
for (const name of ['from', 'to']) form.elements[name].max = year;
form.elements.from.value = year - 4;
form.elements.to.value = year;

function element(tag, text, parent) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function external(parent, text, url) {
  const link = element('a', text, parent);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

async function post(endpoint, input) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(input)
  });
  const payload = await response.json();
  if (!response.ok && !payload.indexes) {
    throw new Error(typeof payload.error === 'string' ? payload.error : payload.error?.message || payload.message || 'The request failed.');
  }
  return payload;
}

async function initialise() {
  try {
    const response = await fetch('/api/me');
    if (!response.ok) throw new Error();
    const session = await response.json();
    csrf = session.csrf;
    fields.disabled = !csrf;
    byId('signin').hidden = Boolean(csrf);
    if (!session.google_configured) byId('signin').href = '/';
    status.textContent = csrf ? 'Lock the scope to start searching.' :
      session.google_configured ? 'Sign in to lock your scope.' : 'Open the Studio home page to sign in.';
  } catch {
    status.textContent = 'Studio session unavailable. Reload the page to retry.';
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(form));
  fields.disabled = true;
  try {
    const { scope, lock: signedScope } = await post('/api/evidence/scope', input);
    lock = signedScope;
    const summary = byId('summary');
    summary.replaceChildren();
    const rows = [
      ['Field', scope.field], ['Sub-field', scope.subfield], ['Target Problem', scope.problem],
      ['First concept', scope.factor], ['Second concept', scope.outcome], ['Publication years', `${scope.from}–${scope.to}`]
    ];
    for (const [label, value] of rows) {
      element('dt', label, summary);
      element('dd', value, summary);
    }
    form.hidden = true;
    byId('locked').hidden = false;
    search.disabled = false;
    status.textContent = 'Scope locked. Start Source Retrieval.';
    search.focus();
  } catch (error) {
    status.textContent = error.message;
    fields.disabled = false;
  }
});

byId('edit').addEventListener('click', () => {
  resetBlueprint();
  lock = undefined;
  search.disabled = true;
  byId('locked').hidden = true;
  results.hidden = true;
  form.hidden = false;
  fields.disabled = false;
  status.textContent = 'Lock the revised scope before searching.';
  form.elements.field.focus();
});

const extractedDocuments = new Map();

function downloadSourceText(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function render(result) {
  const queries = byId('queries');
  const groups = byId('groups');
  queries.replaceChildren();
  groups.replaceChildren();
  for (const query of result.queries) {
    const index = result.indexes.find(item => item.index === query.index);
    const row = element('li', '', queries);
    external(row, query.index, query.url);
    element('span', index.status === 'available' ? ` · ${index.count} records retrieved` : ' · unavailable', row);
    const details = element('details', '', row);
    element('summary', 'View query', details);
    const parameters = [...new URL(query.url).searchParams].map(([key, value]) => `${key} = ${value}`);
    element('p', parameters.join(' · '), details).className = 'query';
  }
  const abstracts = result.outcomes.filter(item => item.abstract && item.status !== 'excluded');
  if (abstracts.length) {
    const download = element('button', 'Download available abstracts', groups);
    download.type = 'button';
    download.addEventListener('click', () => downloadSourceText('evidential-abstracts.txt',
      abstracts.map(item => [item.title, item.doi && 'DOI: ' + item.doi, item.abstractLocator || item.index,
        item.abstract].filter(Boolean).join('\n')).join('\n\n')));
  }
  for (const [key, title] of [['retained', 'Retained studies'], ['review', 'Manual screening'], ['excluded', 'Excluded records']]) {
    const items = result.outcomes.filter(item => item.status === key);
    const group = element('div', '', groups);
    element('h3', `${title} (${items.length})`, group);
    if (items.length === 0) continue;
    const list = key === 'excluded' ? element('details', '', group) : group;
    if (key === 'excluded') element('summary', 'Show exclusion reasons', list);
    for (const item of items) {
      const article = element('article', '', list);
      const heading = element('h4', '', article);
      if (item.url) external(heading, item.title, item.url);
      else heading.textContent = item.title || 'Untitled record';
      element('p', [item.journal || 'Journal unavailable', item.year || 'Year unavailable', item.index || 'Index unavailable'].join(' · '), article);
      if (key !== 'excluded') {
        element('p', item.authors?.join(', ') || item.author || 'Authors unavailable', article);
        const doiLine = element('p', '', article);
        if (item.doi) external(doiLine, 'DOI: ' + item.doi, item.url);
        else doiLine.textContent = 'DOI unavailable';
      }
      element('p', item.reason, article);
      if (item.metadataVerification) {
        const state = item.metadataVerification.replaceAll('_', ' ');
        element('p', 'Studio metadata: ' + state + (item.metadataSource ? ' · ' + item.metadataSource : ''), article);
      }
      if (item.peerReview) element('p', item.peerReview, article);
      if (item.abstract && key !== 'excluded') {
        const details = element('details', '', article);
        element('summary', item.abstractLocator || 'Read indexed abstract', details);
        element('p', item.abstract, details);
      }
      if (result.workflow && key !== 'excluded') renderUpload(article, item, result.workflow, key === 'review' || Boolean(item.fullText));
    }
  }
  results.hidden = false;
}

function renderUpload(article, item, run, showScreening) {
  const panel = element('details', '', article);
  element('summary', item.fullText ? 'Full-text screening evidence' : 'Extract text from a copy', panel);
  const picker = element('label', 'Choose a PDF, Word DOCX or Markdown copy', panel);
  const file = element('input', '', picker);
  file.type = 'file';
  file.accept = '.pdf,.docx,.md';
  const consent = element('label', '', panel);
  const authorised = element('input', '', consent);
  authorised.type = 'checkbox';
  consent.append(' I am authorised to use this copy and send selected passages to the configured writing provider.');
  const submit = element('button', 'Inspect uploaded evidence', panel);
  submit.type = 'button';
  const message = element('p', '', panel);
  message.setAttribute('role', 'status');
  consent.hidden = submit.hidden = !showScreening;
  const extract = element('button', 'Extract and preview text', panel);
  extract.type = 'button';
  const preview = element('div', '', panel);
  const assessment = element('div', '', panel);
  function showExtracted(document) {
    preview.replaceChildren();
    const details = element('details', '', preview);
    details.open = true;
    element('summary', 'Extracted text from ' + document.name, details);
    for (const warning of document.warnings) element('p', warning, details);
    const download = element('button', 'Download extracted text', details);
    download.type = 'button';
    download.addEventListener('click', () => downloadSourceText(
      document.name.replace(/\.[^.]+$/, '') + '-extracted.txt',
      [document.name, ...document.blocks.map(({ locator, text }) => '[' + locator + ']\n' + text)].join('\n\n')));
    for (const { locator, text } of document.blocks) {
      element('h4', locator, details);
      const body = element('p', text, details);
      body.className = 'extracted-text';
    }
  }
  const previous = extractedDocuments.get(item.candidateId);
  if (previous) showExtracted(previous);
  extract.addEventListener('click', () => {
    if (!file.files[0]) {
      message.textContent = 'Choose a copy you are authorised to use.';
      return;
    }
    void call('extract', file.files[0]);
  });
  const call = async (action, document, revision) => {
    const controls = [...results.querySelectorAll('button, input'), ...byId('workflow-content').querySelectorAll('button, textarea'), search, byId('edit')];
    const enabled = controls.filter(control => !control.disabled);
    enabled.forEach(control => { control.disabled = true; });
    message.textContent = action === 'extract' ? 'Extracting text from the selected copy.' : action === 'inspect' ? 'Checking the document identity and evidence.' :
      action === 'abstract' ? 'Checking the registry and publisher for a public abstract.' : 'Updating the screening decision.';
    const query = new URLSearchParams({ id: run.id, candidate: item.candidateId, action, authorised: authorised.checked ? 'yes' : 'no' });
    try {
      const response = await fetch('/api/evidence/upload?' + query, {
        method: 'POST', headers: {
          'X-CSRF-Token': csrf, 'Content-Type': document ? 'application/octet-stream' : 'application/json',
          ...(document ? { 'X-Document-Name': encodeURIComponent(document.name) } : {})
        }, body: document ?? JSON.stringify({ revision })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || payload.message || 'The screening request failed.');
      if (action === 'extract') {
        extractedDocuments.set(item.candidateId, payload);
        showExtracted(payload);
        message.textContent = 'Extraction complete.';
      } else if (action === 'inspect') {
        message.textContent = payload.eligible ? 'Review the passages before confirming retention.' : (payload.reason || 'Some criteria still need evidence.');
        showAssessment(payload, true);
      } else if (action === 'abstract' && !payload.recovery.updated) {
        message.textContent = payload.recovery.message;
      } else {
        render(payload);
        renderBlueprint({ ...payload.workflow, stage: 'retrieved' });
        status.textContent = payload.recovery?.message || 'Screening updated. Review the qualifying studies before comparing findings.';
      }
    } catch (error) {
      message.textContent = error.message;
    } finally {
      enabled.forEach(control => { control.disabled = false; });
    }
  };
  function control(label, action, revision) {
    const button = element('button', label, assessment);
    button.type = 'button';
    button.addEventListener('click', () => call(action, null, revision));
  }
  function showAssessment(evidence, pending) {
    assessment.replaceChildren();
    element('p', `Identity: ${evidence.metadataVerification} · Publication: ${evidence.publicationStatus} · Access: ${evidence.accessStatus} · Evidence: ${evidence.evidenceLevel}`.replaceAll('_', ' '), assessment);
    if (evidence.coverage) element('p', `Inspected passages: ${evidence.coverage.inspected} of ${evidence.coverage.available}.`, assessment);
    for (const warning of evidence.warnings || []) element('p', warning, assessment);
    for (const check of evidence.criteria || []) {
      element('h4', check.criterion, assessment);
      element('p', check.reason, assessment);
      for (const excerpt of check.excerpts) {
        element('p', excerpt.locator, assessment);
        element('blockquote', excerpt.quote, assessment);
      }
    }
    if (pending && evidence.eligible) control('Confirm evidence and retain study', 'confirm', evidence.revision);
    if (item.fullText) control('Withdraw confirmed full-text evidence', 'withdraw');
  }
  submit.addEventListener('click', () => {
    if (!file.files[0] || !authorised.checked) {
      message.textContent = 'Choose a file and confirm that you are authorised to use it.';
      return;
    }
    assessment.replaceChildren();
    void call('inspect', file.files[0]);
  });
  if (item.fullText) showAssessment(item.fullText, false);
  if (!item.abstract && item.doi) {
    const retry = element('button', 'Look up abstract by DOI', article);
    retry.type = 'button';
    retry.addEventListener('click', () => { panel.open = true; void call('abstract'); });
  }
}

search.addEventListener('click', async () => {
  extractedDocuments.clear();
  resetBlueprint();
  search.disabled = true;
  byId('edit').disabled = true;
  results.hidden = true;
  status.textContent = 'Searching and screening studies…';
  try {
    const result = await post('/api/evidence/search', { lock });
    render(result);
    if (result.workflow) renderBlueprint({ ...result.workflow, stage: 'retrieved' });
    const available = result.indexes.filter(index => index.status === 'available').length;
    status.textContent = available === 0 ? 'Both indexes are unavailable. Retry with the locked scope.' :
      available < result.indexes.length ? 'One index was unavailable. Results cover the responding index.' :
      result.outcomes.length ? 'Source Retrieval complete.' : 'The indexes returned no records for this scope.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    search.disabled = false;
    byId('edit').disabled = false;
  }
});

function resetBlueprint() {
  byId('research-workflow').hidden = true;
  byId('workflow-status').textContent = '';
  byId('workflow-content').replaceChildren();
}

function renderBlueprint(run) {
  const section = byId('research-workflow');
  const content = byId('workflow-content');
  const message = byId('workflow-status');
  content.replaceChildren();
  section.hidden = false;
  section.querySelector('h2').textContent = {
    retrieved: '3. Gap Identification', gaps: '3. Gap Identification',
    selected: '4. Problem Statement Formulation', statement: '4. Problem Statement Formulation',
    approved: '5. Framework and Aim Definition', complete: 'Research Blueprint'
  }[run.stage];
  const button = (label, action, values = () => ({}), parent = content) => {
    const control = element('button', label, parent);
    control.type = 'button';
    control.addEventListener('click', async () => {
      const controls = [...content.querySelectorAll('button, textarea'), search, byId('edit')];
      controls.forEach(item => { item.disabled = true; });
      message.textContent = 'Working on this step.';
      try {
        const next = await post('/api/evidence/workflow', { id: run.id, action, ...values() });
        message.textContent = '';
        renderBlueprint(next);
        section.querySelector('h2').tabIndex = -1;
        section.querySelector('h2').focus();
      } catch (error) {
        message.textContent = error.message;
      } finally {
        controls.forEach(item => { item.disabled = false; });
      }
    });
    return control;
  };
  if (run.stage === 'retrieved') {
    if (run.count < 2) {
      element('p', `${run.count} of 2 required studies have traceable findings. Resolve outstanding criteria under Manual screening.`, content);
      return;
    }
    element('p', `Compare ${run.count} retained studies. This sends the scope and qualifying passages to Studio’s configured writing provider.`, content);
    button('Identify gaps', 'identify');
    return;
  }
  if (run.stage === 'gaps') {
    for (const group of run.groups) {
      const detail = element('details', '', content);
      element('summary', group.theme, detail);
      element('p', 'Agreement: ' + group.agreement, detail);
      element('p', 'Conflict or missing evidence: ' + group.difference, detail);
      for (const item of group.findings) {
        const source = run.sources.find(source => source.id === item.source);
        const line = element('p', '', detail);
        if (source.url) external(line, `[S${source.id}] ${source.title}`, source.url);
        else line.textContent = `[S${source.id}] ${source.title}`;
        element('p', item.finding, detail);
        element('p', [item.locator, item.evidenceLevel, item.accessStatus].filter(Boolean).join(' · ').replaceAll('_', ' '), detail);
        element('blockquote', item.quote, detail);
      }
    }
    if (!run.gaps.length) element('p', 'The compared abstracts support no distinct gap within this scope.', content);
    const gaps = element('ol', '', content);
    for (const gap of run.gaps) {
      const item = element('li', '', gaps);
      element('p', gap.description + ' (' + run.groups[gap.group - 1].theme + ')', item);
      button('Lock gap ' + gap.id, 'select', () => ({ gapId: gap.id }), item);
    }
    return;
  }
  element('h3', 'Selected Gap', content);
  element('p', run.gap.description, content);
  if (run.stage === 'selected') {
    button('Draft problem statement', 'draft');
    return;
  }
  element('h3', 'Problem Statement', content);
  element('p', run.statement, content);
  if (run.stage === 'statement') {
    const label = element('label', 'Revision feedback (optional)', content);
    const feedback = element('textarea', '', label);
    feedback.maxLength = 1000;
    button('Reject and revise', 'revise', () => ({ feedback: feedback.value }));
    button('Approve and lock statement', 'approve');
    return;
  }
  const sourceList = element('details', '', content);
  element('summary', 'Selected gap sources', sourceList);
  const group = run.groups[run.gap.group - 1];
  for (const source of run.sources.filter(source => group.findings.some(item => item.source === source.id))) {
    const line = element('p', '', sourceList);
    if (source.url) external(line, `[S${source.id}] ${source.title}`, source.url);
    else line.textContent = `[S${source.id}] ${source.title}`;
  }
  if (run.stage === 'approved') {
    element('p', 'The problem statement is locked. The next step checks each question against its objective, the problem and the framework.', content);
    button('Develop and verify the research blueprint', 'blueprint');
    return;
  }
  const { framework, aim, objectives, checks } = run.blueprint;
  element('h3', '5. Framework and Aim Definition', content);
  element('h4', 'Theoretical Framework', content);
  element('p', framework.name, content);
  element('p', framework.rationale, content);
  element('h4', 'Aim', content);
  element('p', aim, content);
  element('h3', '6. Question Derivation and Verification', content);
  const items = element('ol', '', content);
  for (const [index, pair] of objectives.entries()) {
    const item = element('li', '', items);
    element('p', 'Objective: ' + pair.objective, item);
    element('p', 'Research Question: ' + pair.question, item);
    element('p', 'Alignment check: ' + checks[index].reason, item);
  }
}

initialise();
