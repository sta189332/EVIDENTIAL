const element = id => document.getElementById(id);

const outcomes = {
  verified: { label: 'Verified', tone: 'green', group: 'verified' },
  mismatch: { label: 'Mismatch', tone: 'red', group: 'mismatch' },
  unconfirmed: { label: 'Unconfirmed', tone: 'amber', group: 'review' },
  missing_doi: { label: 'Missing DOI', tone: 'amber', group: 'review' },
  needs_review: { label: 'Needs review', tone: 'amber', group: 'review' }
};

const checks = {
  match: { label: 'Match', tone: 'green' },
  mismatch: { label: 'Mismatch', tone: 'red' },
  unconfirmed: { label: 'Unconfirmed', tone: 'amber' }
};

let account = null;
let busy = false;
let session;
let savedText = '';
const sessionPath = '/api/references/sessions';
const statusLabels = { incomplete: 'Incomplete', completed: 'Complete', failed: 'Failed', processing: 'Checking' };

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

async function api(path, body) {
  const options = { credentials: 'same-origin' };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': account?.csrf || '' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const suppliedMessage = typeof data?.error?.message === 'string' ? data.error.message : '';
    const error = new Error(suppliedMessage || 'The request could not be completed. Please try again.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showAuth(message) {
  account = null;
  element('referenceSession').hidden = true;
  element('referenceWorkspace').hidden = true;
  element('account').hidden = true;
  element('referenceAuth').hidden = false;
  element('referenceAuthError').textContent = message;
  element('referenceAuthError').hidden = !message;
}

async function checkSession() {
  element('referenceSessionMessage').textContent = 'Checking your sign-in…';
  element('referenceSessionRetry').hidden = true;
  try {
    const data = await api('/api/me');
    if (data?.user) {
      account = data;
      element('referenceSession').hidden = true;
      element('referenceAuth').hidden = true;
      element('referenceWorkspace').hidden = false;
      element('account').hidden = false;
      syncControls();
      return;
    }
    const authError = new URLSearchParams(location.search).get('auth');
    const message = data?.google_configured === false
      ? 'Google sign-in needs to be configured on this server.'
      : authError === 'google_cancelled'
        ? 'Google sign-in was cancelled. Try again when you are ready.'
        : authError ? 'Google sign-in could not be completed. Please try again.' : '';
    element('referenceGoogleLogin').hidden = data?.google_configured === false;
    showAuth(message);
  } catch {
    element('referenceSessionMessage').textContent = 'Sign-in status could not be checked.';
    element('referenceSessionRetry').hidden = false;
  }
}

function appendField(list, field) {
  const status = Object.hasOwn(checks, field.status) ? checks[field.status] : checks.unconfirmed;
  const row = node('li', undefined, 'reference-field reference-tone-' + status.tone);
  const label = node('div');
  label.append(node('strong', field.label), node('small', status.label, 'reference-field-status'));
  const pasted = node('div');
  pasted.append(node('small', 'Submitted'), node('p', field.submitted || 'Not identified'));
  const found = node('div');
  found.append(node('small', 'Scholarly record'), node('p', field.registry || 'Unavailable'));
  row.append(label, pasted, found);
  list.append(row);
}

function appendReference(list, reference, index, outcome) {
  const item = node('li', undefined, 'reference-result reference-tone-' + outcome.tone);
  const heading = node('div', undefined, 'reference-result-header');
  const headingLine = node('div', undefined, 'reference-result-heading');
  headingLine.append(node('h3', 'Reference ' + (index + 1)), node('span', outcome.label, 'reference-status-pill'));
  heading.append(headingLine, node('p', reference.reference, 'reference-citation'));
  item.append(heading);

  const detail = node('div', undefined, 'reference-result-detail');
  if (reference.message) detail.append(node('p', reference.message));
  if (reference.source) detail.append(node('p', 'Metadata source: ' + reference.source));
  if (Array.isArray(reference.fields) && reference.fields.length) {
    const disclosure = node('details', undefined, 'reference-fields-wrap');
    disclosure.open = reference.status !== 'verified';
    const fields = node('ul', undefined, 'reference-fields');
    for (const field of reference.fields) appendField(fields, field);
    disclosure.append(node('summary', 'Compare individual details'), fields);
    detail.append(disclosure);
  }
  if (detail.hasChildNodes()) item.append(detail);
  list.append(item);
}

function renderResults(references, verifier, recordedAt) {
  const counts = { verified: 0, mismatch: 0, review: 0 };
  const list = document.createDocumentFragment();
  for (const [index, reference] of references.entries()) {
    const outcome = Object.hasOwn(outcomes, reference.status) ? outcomes[reference.status] : outcomes.unconfirmed;
    counts[outcome.group] += 1;
    appendReference(list, reference, index, outcome);
  }
  element('referenceResultList').replaceChildren(list);

  element('referenceSummary').replaceChildren(
    node('li', counts.verified + ' verified', 'reference-tone-green'),
    node('li', counts.mismatch + (counts.mismatch === 1 ? ' mismatch' : ' mismatches'), 'reference-tone-red'),
    node('li', counts.review + ' to review', 'reference-tone-amber')
  );
  const count = references.length + (references.length === 1 ? ' reference checked' : ' references checked');
  const verifierLabel = verifier === 'typescript' ? 'TypeScript verifier' : verifier === 'r' ? 'R verifier' : '';
  element('referenceResultCount').textContent = [count, verifierLabel, recordedAt && 'Recorded ' + dateLabel(recordedAt)].filter(Boolean).join(' · ');
  element('referenceResults').hidden = false;
  element('referenceResultsTitle').focus();

}

function showError(message) {
  element('referenceError').textContent = message;
  element('referenceError').hidden = !message;
}

function dateLabel(value) {
  return new Date(value).toLocaleString();
}

function permitNavigation() {
  return element('referenceText').value === savedText || confirm('Leave this check and discard unsaved changes?');
}

function selectHistory(active) {
  element('referenceHistory').hidden = !active;
  element('referenceActive').hidden = active;
  for (const [id, selected] of [['referenceNew', !active], ['referenceRecent', active]]) {
    const button = element(id);
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function restore(record, historical = false) {
  session = record;
  savedText = record.input?.text ?? '';
  element('referenceForm').reset();
  element('referenceText').value = savedText;
  element('referenceResults').hidden = true;
  element('referenceResultList').replaceChildren();
  selectHistory(false);
  if (record.result) renderResults(record.result.references, record.result.verifier, historical && record.updatedAt);
  else element('referenceText').focus();
}

function syncControls() {
  const locked = ['completed', 'processing'].includes(session?.state);
  element('referenceText').readOnly = busy || locked;
  element('referenceFormTitle').textContent = locked ? 'Submitted references' : 'Paste your references';
  element('referenceForm').setAttribute('aria-busy', String(busy));
  for (const id of ['referenceSubmit', 'referenceSave', 'referenceClear']) element(id).disabled = busy || locked;
  if (!element('referenceText').value.trim()) element('referenceSave').disabled = true;
  for (const id of ['referenceNew', 'referenceRecent', 'referenceSignOut']) element(id).disabled = busy;
}

async function work(message, action) {
  if (busy || !account) return;
  busy = true;
  syncControls();
  showError('');
  const status = element('referenceStatus');
  status.textContent = message;
  status.hidden = !message;
  try {
    await action();
  } catch (error) {
    if (error.status === 401) showAuth('Your sign-in has expired. Sign in to reopen your checks.');
    else showError(error.message);
  } finally {
    status.hidden = true;
    busy = false;
    syncControls();
  }
}

function freshSession() {
  return { id: crypto.randomUUID().replaceAll('-', ''), state: 'incomplete' };
}

element('referenceNew').addEventListener('click', () => {
  if (!busy && permitNavigation()) {
    showError('');
    restore(freshSession());
    syncControls();
  }
});

element('referenceRecent').addEventListener('click', () => {
  if (!permitNavigation()) return;
  void work('Loading recent checks…', async () => {
    const { sessions } = await api(sessionPath);
    element('referenceText').value = savedText;
    selectHistory(true);
    element('referenceEmpty').hidden = sessions.length !== 0;
    element('referenceHistoryList').replaceChildren(...sessions.map(record => {
      const row = node('div', undefined, 'job-card');
      const details = node('div');
      details.append(node('h3', record.title), node('p',
        [statusLabels[record.state], record.itemCount + ' submitted', dateLabel(record.updatedAt)].join(' · ')));
      const open = node('button', 'Open', 'button');
      open.type = 'button';
      open.setAttribute('aria-label', 'Open ' + record.title);
      open.addEventListener('click', () => void work('Opening check…', async () => {
        restore((await api(sessionPath + '/' + record.id)).session, true);
        if (session.state === 'failed') showError('The check did not finish. Submit the saved references to try again.');
        if (session.state === 'processing') showError('This check is in progress. Reopen it later for the results.');
      }));
      row.append(details, open);
      return row;
    }));
    element('referenceHistoryTitle').focus();
  });
});

element('referenceText').addEventListener('input', syncControls);

element('referenceSave').addEventListener('click', () => void work('Saving draft…', async () => {
  session ||= freshSession();
  const { session: saved } = await api(sessionPath + '/' + session.id, { text: element('referenceText').value });
  restore(saved);
}));

element('referenceForm').addEventListener('submit', event => {
  event.preventDefault();
  if (['completed', 'processing'].includes(session?.state)) return;
  const text = element('referenceText').value.trim();
  if (!text) return showError('Paste at least one reference to check.');
  void work('', async () => {
    element('referenceProgress').hidden = false;
    try {
      session ||= freshSession();
      const result = await api('/api/references/validate', { text, sessionId: session.id });
      restore({ ...session, state: 'completed', input: { text }, result });
    } finally {
      element('referenceProgress').hidden = true;
    }
  });
});

element('referenceClear').addEventListener('click', () => {
  if (element('referenceText').value && !confirm('Clear the reference text from this form?')) return;
  element('referenceText').value = '';
  syncControls();
  showError('');
  element('referenceText').focus();
});

element('referenceSignOut').addEventListener('click', () => {
  if (!permitNavigation()) return;
  void work('Signing out…', async () => {
    await api('/api/logout', {});
    element('referenceText').value = savedText;
    busy = false;
    location.assign('/references');
  });
});

window.addEventListener('beforeunload', event => {
  if (!busy && element('referenceText').value === savedText) return;
  event.preventDefault();
  event.returnValue = '';
});

element('referenceSessionRetry').addEventListener('click', checkSession);
void checkSession();
