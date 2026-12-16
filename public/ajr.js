const ajrPage = document.getElementById('ajrPage');
const ajrHomeLink = document.getElementById('ajrHomeLink');

if (ajrHomeLink) {
  fetch('/api/me', { credentials: 'same-origin' })
    .then(response => response.ok ? response.json() : null)
    .then(account => { ajrHomeLink.hidden = account?.ajr_enabled !== true; })
    .catch(() => {});
}

if (ajrPage) startAjrPage();

function startAjrPage() {
  const byId = id => document.getElementById(id);
  const base = '/api/v1/ajr/reviews';
  const answerPath = '/api/v1/ajr/answer';
  const answerSessions = answerPath + '/sessions';
  const modeLabels = { answer: 'Article question and answer', single: 'Single-article review',
    comparative: 'Comparative review', guided: 'Guided appraisal' };
  const activeStates = new Set(['processing_sources', 'building_evidence', 'drafting', 'exporting']);
  const stateLabels = {
    draft_intake: 'Editing intake',
    processing_sources: 'Checking sources',
    awaiting_ajr1: 'Sources need approval',
    building_evidence: 'Building evidence',
    awaiting_ajr2: 'Evidence needs approval',
    drafting: 'Preparing the review',
    awaiting_ajr3: 'Draft needs approval',
    exporting: 'Checking exports',
    completed: 'Complete',
    blocked: 'Needs attention',
    failed: 'Processing failed',
    cancelled: 'Halted'
  };
  const roleNames = {
    target_article: 'Article under review',
    supporting_article: 'Supporting article',
    module_material: 'Module material',
    assignment_brief: 'Assignment brief',
    context_material: 'Context material'
  };
  const claimTypes = {
    reported_fact: 'Reported fact',
    reported_interpretation: 'Reported interpretation',
    reviewer_inference: 'Reviewer inference',
    cross_source_comparison: 'Comparison across articles',
    practical_application: 'Proposed application',
    module_mapping: 'Module connection'
  };
  const designs = {
    unspecified: 'Not confirmed',
    cross_sectional: 'Cross-sectional observational',
    longitudinal: 'Longitudinal or cohort',
    experimental: 'Experimental or quasi-experimental',
    qualitative: 'Qualitative',
    mixed: 'Mixed methods',
    systematic_review: 'Systematic review',
    theoretical: 'Theoretical or conceptual',
    computational: 'Computational or statistical',
    other: 'Other'
  };
  const criteriaByDesign = {
    cross_sectional: ['Participant selection', 'Measurement validity', 'Confounding and temporal order', 'Clustering and analysis', 'Generalisability'],
    longitudinal: ['Follow-up and attrition', 'Temporal order', 'Confounding', 'Changes in measurement', 'Model assumptions'],
    experimental: ['Assignment and comparison group', 'Baseline imbalance', 'Adherence', 'Measurement validity', 'Identification and uncertainty'],
    qualitative: ['Sampling rationale', 'Reflexivity', 'Data collection', 'Analytical transparency', 'Credibility and transferability'],
    mixed: ['Rationale for combining methods', 'Quality of each component', 'Integration of evidence', 'Treatment of divergent findings'],
    systematic_review: ['Search coverage and selection', 'Risk of bias', 'Heterogeneity', 'Synthesis method', 'Publication bias'],
    theoretical: ['Definitions and assumptions', 'Logical coherence', 'Explanatory scope', 'Alternative explanations', 'Boundary conditions'],
    computational: ['Model assumptions and identification', 'Validation and data leakage', 'Choice of benchmarks', 'Sensitivity and uncertainty', 'Reproducibility']
  };
  const coverageStates = {
    supported: 'Supported',
    partially_supported: 'Partially supported',
    unsupported: 'Unsupported',
    not_applicable: 'Not applicable'
  };
  const promptCoverage = {
    full_text: 'Full text available',
    partial_text: 'Some text available',
    abstract_only: 'Abstract only',
    publisher_summary: 'Publisher summary only',
    publisher_summary_supported: 'Publisher summary only',
    metadata_only: 'Publication details only',
    unavailable: 'No usable text',
    duplicate: 'Duplicate article'
  };
  const promptIdentity = {
    verified: 'Publication details verified',
    unconfirmed: 'Publication details unconfirmed',
    blocked: 'Publication notice requires review'
  };
  const exportNames = { docx: 'Word', latex: 'LaTeX', markdown: 'Markdown' };
  const options = entries => Object.entries(entries);
  let account;
  let review;
  let currentView;
  let styles = [];
  let inFlight = false;
  let poll;
  let promptSettings;
  let promptFiles = [];
  let promptTextCount = 0;
  let promptSession;
  let structuredId;
  const dirtyForms = new Set();

  function permitNavigation() {
    return !inFlight && (!dirtyForms.size || confirm('Leave this review and discard unsaved changes?'));
  }

  function resetPrompt() {
    byId('ajrPromptForm').reset();
    byId('ajrPromptFields').disabled = false;
    promptFiles = [];
    promptSession = null;
    renderPromptFiles();
    byId('ajrPromptTexts').replaceChildren();
    promptTextCount = 0;
    addPromptText();
    byId('ajrSavedPrompt').hidden = true;
    byId('ajrPromptResult').hidden = true;
    byId('ajrPromptResultContent').replaceChildren();
    byId('ajrPromptProgress').hidden = true;
  }

  function openPrompt(record, retry = false) {
    resetPrompt();
    review = null;
    selectView('prompt');
    promptSession = retry ? null : record;
    const input = record?.input;
    if (input) {
      byId('ajrPromptQuestion').value = input.prompt;
      const texts = input.sources.flatMap(source => source.text ? [source.text] : []);
      texts.forEach((text, index) => {
        if (index) addPromptText();
        byId('ajrPromptTexts').lastElementChild.querySelector('textarea').value = text;
      });
      const names = input.sources.flatMap(source => source.uploadName ? [source.uploadName] : []);
      if (retry || (!record.result && record.state !== 'processing')) {
        const messages = [];
        if (names.length) messages.push('Select these files again to retry: ' + names.join(', ') + '.');
        if (input.sources.some(source => source.value)) messages.push('This earlier request used a link or DOI. Upload the article or paste its full text to ask again.');
        byId('ajrSavedPrompt').textContent = messages.join(' ');
        byId('ajrSavedPrompt').hidden = !messages.length;
      }
    }
    if (record?.result && !retry) {
      byId('ajrSavedPrompt').textContent = 'Recorded response · ' + stamp(record.updatedAt);
      byId('ajrSavedPrompt').hidden = false;
      byId('ajrPromptFields').disabled = true;
      renderPromptResult(record.result, record.id);
    } else if (record?.state === 'processing') {
      byId('ajrPromptFields').disabled = true;
      displayError('This question is in progress. Reopen it later for the response.');
    } else {
      if (retry) displayStatus('Review the inputs and select the search permission before submitting a new attempt.');
      if (record?.state === 'failed' && !retry) displayError('This question did not finish. Submit it again to retry.');
      byId('ajrPromptTitle').focus();
    }
  }

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  }

  function button(text, action, { primary = false, type = 'button' } = {}) {
    const result = node('button', text, primary ? 'button primary' : 'button');
    result.type = type;
    if (action) result.addEventListener('click', action);
    return result;
  }

  function explicitText(value) {
    if (typeof value === 'string') return value;
    if (value && typeof value.message === 'string') return value.message;
    return '';
  }

  function stamp(value) {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'medium', timeStyle: 'short'
    }).format(date);
  }

  function displayError(message = '') {
    const target = byId('ajrError');
    target.textContent = message;
    target.hidden = !message;
  }

  function displayStatus(message = '') {
    const target = byId('ajrStatus');
    target.textContent = message;
    target.hidden = !message;
  }

  async function api(path, { method = 'GET', payload } = {}) {
    const headers = {};
    if (method !== 'GET') headers['X-CSRF-Token'] = account?.csrf ?? '';
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(explicitText(data.error) || 'The request could not be completed.');
      error.status = response.status;
      error.code = data.error?.code;
      throw error;
    }
    return data;
  }

  function endpoint(suffix = '') {
    return base + '/' + encodeURIComponent(review.id) + suffix;
  }

  function showAuth(message = '') {
    account = null;
    clearTimeout(poll);
    byId('ajrSession').hidden = true;
    byId('ajrWorkspace').hidden = true;
    byId('account').hidden = true;
    byId('ajrAuth').hidden = false;
    byId('ajrAuthError').textContent = message;
    byId('ajrAuthError').hidden = !message;
  }

  function showUnavailable(message) {
    byId('ajrSession').hidden = false;
    byId('ajrSessionMessage').textContent = message;
    byId('ajrAuth').hidden = true;
    byId('ajrWorkspace').hidden = true;
    byId('account').hidden = true;
  }

  async function checkSession() {
    byId('ajrSessionRetry').hidden = true;
    try {
      const result = await api('/api/me');
      if (result?.ajr_enabled !== true) {
        showUnavailable('Academic journal review is unavailable in this Studio.');
        return;
      }
      if (!result.user) {
        const authError = new URLSearchParams(location.search).get('auth');
        byId('ajrGoogleLogin').hidden = result.google_configured === false;
        showAuth(result.google_configured === false
          ? 'Google sign-in needs to be configured on this server.'
          : authError === 'google_cancelled' ? 'Google sign-in was cancelled.'
            : authError ? 'Google sign-in could not be completed.' : '');
        return;
      }
      account = result;
      byId('ajrSession').hidden = true;
      byId('ajrAuth').hidden = true;
      byId('ajrWorkspace').hidden = false;
      byId('account').hidden = false;
      selectView('prompt');
      await Promise.allSettled([
        loadPromptSettings(),
        api('/api/citation-styles').then(citation => {
          styles = Array.isArray(citation?.styles) ? citation.styles : [];
        })
      ]);
    } catch (error) {
      showUnavailable(error.message || 'Sign-in status could not be checked.');
      byId('ajrSessionRetry').hidden = false;
    }
  }

  async function work(label, action) {
    if (inFlight) return;
    inFlight = true;
    byId('ajrMain').setAttribute('aria-busy', 'true');
    displayError();
    displayStatus(label);
    try {
      await action();
      displayStatus();
    } catch (error) {
      if (error.status === 401) showAuth('Your sign-in has expired. Sign in to reopen your review.');
      else {
        displayError(error.message);
        displayStatus();
        if (error.code === 'AJR_STALE_SNAPSHOT' && currentView === 'review') {
          byId('ajrError').append(document.createTextNode(' '), button('Refresh review', () => void work('Refreshing the review…', async () =>
            accept(await api(endpoint()), true))));
        }
      }
    } finally {
      inFlight = false;
      byId('ajrMain').removeAttribute('aria-busy');
      schedulePoll();
    }
  }

  function selectView(name) {
    currentView = name;
    clearTimeout(poll);
    displayError();
    byId('ajrHistory').hidden = name !== 'history';
    byId('ajrPromptView').hidden = name !== 'prompt';
    byId('ajrReview').hidden = name !== 'new' && name !== 'review';
    byId('ajrWorkflow').hidden = name !== 'review';
    byId('ajrMode').hidden = name !== 'mode';
    for (const [id, selected] of [['ajrNewSession', name !== 'history'], ['ajrMyReviews', name === 'history']]) {
      const control = byId(id);
      control.classList.toggle('active', selected);
      if (selected) control.setAttribute('aria-current', 'page');
      else control.removeAttribute('aria-current');
    }
  }

  async function loadPromptSettings() {
    const notice = byId('ajrPromptProviderNotice');
    const submit = byId('ajrPromptSubmit');
    notice.textContent = 'Checking availability…';
    submit.disabled = true;
    try {
      const settings = await api('/api/v1/ajr/answer');
      const { limits, provider } = settings;
      if (!limits || !['sources', 'fileBytes', 'textCharacters', 'promptCharacters'].every(key =>
        Number.isSafeInteger(limits[key]) && limits[key] > 0)) {
        throw new Error('The article request limits could not be read.');
      }
      promptSettings = settings;
      const fileSize = limits.fileBytes / (1024 * 1024);
      byId('ajrPromptSourcesHint').textContent =
        'Combine up to ' + limits.sources + ' articles in one request. Each uploaded file or pasted article counts as one.';
      byId('ajrPromptFilesHint').textContent = 'PDF or Word (.docx). Up to ' + fileSize + ' MB total.';
      byId('ajrPromptQuestion').maxLength = limits.promptCharacters;
      for (const input of byId('ajrPromptTexts').querySelectorAll('textarea')) input.maxLength = limits.textCharacters;
      notice.textContent = provider
        ? 'By submitting, you confirm you have permission to share your prompt and selected article passages with ' + provider + ' for this response.'
        : 'No writing provider is configured. Submit to inspect relevant passages and source coverage.';
      submit.disabled = false;
    } catch (error) {
      promptSettings = null;
      if (error.status === 401) return showAuth('Your sign-in has expired.');
      notice.textContent = 'Article responses are unavailable right now. ';
      notice.append(button('Try again', () => void loadPromptSettings()));
    }
  }

  function addPromptText(focus = false) {
    const articles = byId('ajrPromptTexts');
    const limit = promptSettings?.limits.sources ?? 5;
    if (articles.children.length >= limit) {
      displayError('You can paste up to ' + limit + ' articles. Remove an entry to add another.');
      byId('ajrError').focus();
      return;
    }
    if (focus) displayError();
    const row = node('div', undefined, 'ajr-prompt-text ajr-form');
    const title = node('div', undefined, 'ajr-prompt-text-title');
    const input = textbox('', { rows: 4, max: promptSettings?.limits.textCharacters ?? 220000 });
    input.id = 'ajrPastedArticle' + (++promptTextCount);
    input.placeholder = 'Paste the article text, including its title and DOI if available.';
    const label = node('label', articles.children.length ? 'Pasted article ' + (articles.children.length + 1) : 'Paste full article text');
    label.htmlFor = input.id;
    title.append(label);
    if (articles.children.length) {
      const remove = button('Remove', () => {
        if (input.value) dirtyForms.add(byId('ajrPromptForm'));
        row.remove();
        [...articles.children].slice(1).forEach((entry, index) => {
          entry.querySelector('label').textContent = 'Pasted article ' + (index + 2);
          entry.querySelector('button').setAttribute('aria-label', 'Remove pasted article ' + (index + 2));
        });
        byId('ajrAddPromptText').focus();
      });
      remove.setAttribute('aria-label', 'Remove pasted article ' + (articles.children.length + 1));
      title.append(remove);
    }
    row.append(title, input);
    articles.append(row);
    if (focus) input.focus();
  }

  function renderPromptFiles() {
    const target = byId('ajrPromptFileList');
    target.hidden = !promptFiles.length;
    target.replaceChildren(...promptFiles.map((file, index) => {
      const row = node('li');
      const remove = button('Remove', () => {
        promptFiles.splice(index, 1);
        renderPromptFiles();
        byId('ajrPromptFiles').focus();
      });
      remove.setAttribute('aria-label', 'Remove ' + file.name);
      row.append(node('span', file.name), remove);
      return row;
    }));
  }

  function choosePromptFiles(event) {
    const chosen = [...event.target.files];
    event.target.value = '';
    const invalid = chosen.find(file => !file.size || !/\.(pdf|docx)$/i.test(file.name));
    if (invalid) {
      displayError('Choose a PDF or DOCX with content. Studio could not add “' + invalid.name + '”.');
      byId('ajrError').focus();
      return;
    }
    for (const file of chosen) {
      if (!promptFiles.some(saved => saved.name === file.name && saved.size === file.size && saved.lastModified === file.lastModified)) {
        promptFiles.push(file);
      }
    }
    displayError();
    renderPromptFiles();
  }

  async function submitPrompt() {
    const { provider, limits } = promptSettings;
    const prompt = byId('ajrPromptQuestion').value.trim();
    const texts = [...byId('ajrPromptTexts').querySelectorAll('textarea')].map(input => input.value.trim()).filter(Boolean);
    const count = promptFiles.length + texts.length;
    if (!prompt || prompt.length > limits.promptCharacters) {
      throw new Error('Enter a prompt of up to ' + limits.promptCharacters.toLocaleString() + ' characters.');
    }
    if (!count || count > limits.sources) throw new Error('Add between one and ' + limits.sources + ' articles.');
    if (promptFiles.reduce((bytes, file) => bytes + file.size, 0) > limits.fileBytes) {
      throw new Error('The selected files exceed the total upload limit of ' + limits.fileBytes / (1024 * 1024) + ' MB.');
    }
    if (texts.reduce((characters, value) => characters + value.length, 0) > limits.textCharacters) {
      throw new Error('Keep all pasted text within ' + limits.textCharacters.toLocaleString() + ' characters total.');
    }
    byId('ajrPromptProgressText').textContent = 'Preparing your request…';
    byId('ajrPromptProgress').hidden = false;
    const sources = await Promise.all(promptFiles.map(async file => ({
      kind: 'file', name: file.name, content: await fileData(file)
    })));
    sources.push(...texts.map(text => ({ kind: 'text', text })));
    byId('ajrPromptProgressText').textContent = 'Checking your articles and preparing a response. Scanned PDFs may take several minutes…';
    promptSession ||= { id: crypto.randomUUID().replaceAll('-', '') };
    const result = await api(answerPath, { method: 'POST', payload: { prompt, provider, sources, sessionId: promptSession.id,
      searchAccessible: false } });
    dirtyForms.delete(byId('ajrPromptForm'));
    promptSession.state = 'completed';
    byId('ajrSavedPrompt').hidden = true;
    byId('ajrPromptProgress').hidden = true;
    renderPromptResult(result, result.sessionId);
  }

  function renderPromptResult(result, recordedId) {
    const statuses = {
      answered: 'Response',
      limited: 'Response with limitations',
      insufficient_evidence: 'More evidence needed',
      extractive_fallback: 'Inspected passages'
    };
    if (!Object.hasOwn(statuses, result.status)) throw new Error('The article response could not be read.');
    const content = byId('ajrPromptResultContent');
    const title = byId('ajrPromptResultTitle');
    const sourceNumbers = new Map((result.sources ?? []).map((source, index) => [source.id, index + 1]));
    title.textContent = statuses[result.status];
    content.replaceChildren();
    for (const section of result.sections ?? []) {
      const panel = node('section', undefined, 'ajr-prompt-response');
      if (section.heading) panel.append(node('h3', section.heading));
      for (const claim of section.claims ?? []) {
        const entry = node('div', undefined, 'ajr-prompt-claim');
        const paragraph = node('p');
        if (claim.type === 'analysis') paragraph.append(node('strong', 'Analysis. '));
        paragraph.append(document.createTextNode(claim.text));
        entry.append(paragraph);
        if (claim.evidence?.length) {
          const details = node('details');
          const list = node('ul', undefined, 'ajr-prompt-evidence');
          const supportingArticles = new Set();
          for (const item of claim.evidence) {
            const evidence = node('li');
            const number = sourceNumbers.get(item.sourceId);
            if (number) supportingArticles.add(number);
            const label = [number && 'Article ' + number, item.label, item.locator].filter(Boolean).join(' · ');
            evidence.append(node('strong', label));
            if (item.excerpt) evidence.append(node('blockquote', item.excerpt));
            list.append(evidence);
          }
          const references = [...supportingArticles].sort((first, second) => first - second);
          const summary = references.length
            ? 'Supporting passages · ' + (references.length === 1 ? 'Article ' : 'Articles ') + references.join(', ')
            : 'Supporting passages';
          details.append(node('summary', summary), list);
          entry.append(details);
        }
        panel.append(entry);
      }
      content.append(panel);
    }
    if (result.passages?.length) {
      const panel = node('section', undefined, 'ajr-prompt-response');
      panel.append(node('p', 'These passages are excerpts from the inspected evidence. An analytical answer is unavailable.'));
      for (const passage of result.passages) {
        const label = [passage.label, passage.locator, passage.section].filter(Boolean).join(' · ');
        panel.append(node('strong', label), node('blockquote', passage.excerpt));
      }
      content.append(panel);
    }
    if (result.diagnostics) {
      const diagnostics = result.diagnostics;
      const details = node('details');
      details.append(node('summary', 'Evidence selection and response checks'));
      const selection = diagnostics.selection;
      if (selection) {
        details.append(facts([
          ['Eligible passages', diagnostics.indexing.eligiblePassages],
          ['Passages selected', selection.count],
          ['Requested components', selection.components.join(', ')],
          ['Alternative scholarly search', diagnostics.searchAccessible ? 'Authorised' : 'Off']
        ]));
        if (selection.passages.length) {
          const list = node('ul');
          for (const item of selection.passages) {
            list.append(node('li', [item.id, 'Article ' + sourceNumbers.get(item.sourceId), item.locator, item.section].filter(Boolean).join(' · ')));
          }
          details.append(list);
        }
      }
      for (const attempt of diagnostics.attempts ?? []) {
        const rejected = attempt.validation?.rejected ?? [];
        details.append(node('p', (attempt.phase === 'repair' ? 'Repair' : 'Generation') + ' · ' +
          badgeText(attempt.provider) + ' · ' + (attempt.validation?.acceptedClaims ?? 0) + ' claims passed'));
        details.append(facts([
          ['Elapsed milliseconds', attempt.elapsedMs],
          ['Input characters', attempt.inputCharacters],
          ['Output token limit', attempt.outputTokenLimit]
        ]));
        if (attempt.transport) details.append(facts([
          ['Provider HTTP status', attempt.transport.httpStatus?.toString()],
          ['Finish reason', attempt.transport.finish],
          ['Input tokens', attempt.transport.inputTokens?.toString()],
          ['Output tokens', attempt.transport.outputTokens?.toString()]
        ]));
        if (rejected.length) {
          const list = node('ul');
          for (const item of rejected) {
            const label = [item.section && 'Section ' + item.section, item.claim && 'Claim ' + item.claim, badgeText(item.reason)].filter(Boolean).join(' · ');
            list.append(node('li', label));
          }
          details.append(list);
        }
      }
      content.append(details);
    }
    if (result.limitations?.length) {
      const limits = node('div', undefined, 'ajr-warning');
      const list = node('ul');
      for (const note of result.limitations) list.append(node('li', note));
      limits.append(node('strong', 'Evidence limitations'), list);
      content.append(limits);
    }
    if (result.sources?.length) {
      const details = node('details');
      const list = node('ul', undefined, 'ajr-prompt-source-list');
      for (const source of result.sources) {
        const item = node('li', undefined, 'ajr-subpanel');
        item.append(node('strong', 'Article ' + sourceNumbers.get(source.id) + ' · ' + source.label));
        const statuses = [
          ['Uploaded file', source.uploadName !== source.label ? source.uploadName : ''],
          ['Text coverage', source.extractionFailed ? 'Extraction failed' : promptCoverage[source.coverage]],
          ['Physical pages', source.pages || ''],
          ['Pages without flagged omissions', source.pageStatus ? source.pageStatus.filter(page => page.status === 'readable').length + ' of ' + source.pages : ''],
          ['Extraction methods', source.pageStatus ? [...new Set(source.pageStatus.map(page => page.method === 'ocr' ? 'Optical character recognition' : 'Native text'))].join(', ') : ''],
          ['Pages with flagged omissions or unreadable text', source.pageStatus ? source.pageStatus.filter(page => page.status !== 'readable').map(page => page.page).join(', ') || '0' : ''],
          ['Available sections', source.sections?.join(', ')],
          ['Identity check', promptIdentity[source.verification]],
          ['Extracted blocks', source.inspection?.extractedBlocks?.toString()],
          ['Source processing issue', source.inspection?.failure && badgeText(source.inspection.failure)],
          ['Publication status', badgeText(source.publicationStatus)],
          ['DOI', source.front_page_lookup ? '' : source.doi]
        ].filter(([, value]) => value);
        if (statuses.length) item.append(facts(statuses));
        if (source.evidenceSource) {
          const { provider, url, licence } = source.evidenceSource;
          const provenance = node('p', provider + (licence ? ' · ' + licence : ''));
          if (typeof url === 'string' && url.startsWith('https://')) {
            const link = node('a', 'Open evidence source');
            link.href = url;
            provenance.append(document.createTextNode(' · '), link);
          }
          item.append(provenance);
        }
        if (source.pageStatus?.length) {
          const pages = node('details');
          pages.append(node('summary', 'Page extraction details'),
            node('p', 'A partial page can still contain readable paragraphs. The confidence score is the median OCR word score, not the percentage of the page captured. Uncertain numerical lines were omitted; check figures and tables against the page image.', 'ajr-note'),
            table(
            ['Physical page', 'Journal page', 'Method', 'Status', 'Median OCR word confidence', 'Uncertain numerical lines omitted'],
            source.pageStatus.map(page => [
              page.page, page.printedPage ?? '', page.method,
              page.status === 'partial' && page.uncertainNumericLines ? 'Partial: numerical lines omitted'
                : [page.status, page.reason].filter(Boolean).map(badgeText).join(' · '),
              page.confidence ?? '', page.uncertainNumericLines ?? ''
            ])
          ));
          item.append(pages);
        }
        appendFrontPageLookup(item, source.front_page_lookup);
        if (source.note) item.append(node('p', source.note));
        appendPromptWarnings(item, source);
        list.append(item);
      }
      details.open = result.status !== 'answered' || result.sources.some(source => source.front_page_lookup);
      details.append(node('summary', 'Source checks'), list);
      content.append(details);
    }
    if (recordedId && result.sources?.some(source => ['metadata_only', 'abstract_only', 'partial_text'].includes(source.coverage))) {
      content.append(button('Retry evidence retrieval', () => {
        if (!permitNavigation()) return;
        void work('Opening the saved inputs…', async () => {
          const { session } = await api(answerSessions + '/' + encodeURIComponent(recordedId));
          dirtyForms.clear();
          openPrompt(session, true);
          byId('ajrPromptFiles').focus();
        });
      }));
    }
    content.append(node('p', 'Use this response for reading and analysis. A structured review includes approval and file export.', 'ajr-note'),
      button('Open structured review', openStructuredReview));
    byId('ajrPromptResult').hidden = false;
    title.focus();
  }

  async function showHistory() {
    const result = await api(base);
    selectView('history');
    dirtyForms.clear();
    resetPrompt();
    review = null;
    const reviews = result.reviews ?? [];
    byId('ajrEmpty').hidden = reviews.length > 0;
    const list = byId('ajrReviewList');
    list.replaceChildren(...reviews.map(item => {
      const entry = node('li');
      const link = node('button');
      link.type = 'button';
      const details = node('span', undefined, 'ajr-history-meta');
      details.append(node('small', modeLabels[item.mode]),
        node('small', item.articleCount + (item.articleCount === 1 ? ' article' : ' articles')),
        node('small', stateLabels[item.state] ?? { incomplete: 'Incomplete', processing: 'Preparing response' }[item.state] ?? item.state));
      if (!['completed', 'failed', 'cancelled', 'incomplete'].includes(item.state)) details.append(node('small', 'Incomplete'));
      if (stamp(item.createdAt)) details.append(node('small', 'Created ' + stamp(item.createdAt)));
      if (stamp(item.updatedAt)) details.append(node('small', 'Updated ' + stamp(item.updatedAt)));
      link.append(node('strong', item.brief?.title ?? item.title ?? 'Untitled review'), details);
      link.addEventListener('click', () => void work('Opening review…', async () => {
        if (item.mode === 'answer') {
          openPrompt((await api(answerSessions + '/' + encodeURIComponent(item.id))).session);
          return;
        }
        accept(await api(base + '/' + encodeURIComponent(item.id)), true);
      }));
      entry.append(link);
      return entry;
    }));
    byId('ajrHistoryTitle').focus();
  }

  function accept(data, focus = false) {
    if (!data.review || typeof data.review !== 'object') throw new Error('The review reply could not be read.');
    for (const form of dirtyForms) {
      if (byId('ajrReview').contains(form)) dirtyForms.delete(form);
    }
    review = data.review;
    selectView('review');
    renderReview();
    if (focus) byId('ajrReviewTitle').focus();
  }

  function schedulePoll() {
    clearTimeout(poll);
    if (currentView !== 'review' || !review || !activeStates.has(review.state)) return;
    const id = review.id;
    poll = setTimeout(async () => {
      if (inFlight) return schedulePoll();
      try {
        const data = await api(base + '/' + encodeURIComponent(id));
        if (currentView !== 'review' || review.id !== id || inFlight) return;
        if (data.review?.hash !== review.hash || data.review?.state !== review.state) accept(data);
      } catch (error) {
        if (error.status === 401) return showAuth('Your sign-in has expired.');
        displayError(error.message);
      }
      schedulePoll();
    }, 1_500);
  }

  function textbox(value = '', { rows = 0, max = 4000, required = false, type = 'text' } = {}) {
    const control = node(rows ? 'textarea' : 'input');
    if (rows) control.rows = rows;
    else control.type = type;
    control.maxLength = max;
    control.required = required;
    control.value = value ?? '';
    return control;
  }

  function numberBox(value, min, max) {
    const field = node('input');
    field.type = 'number';
    field.min = min;
    field.max = max;
    field.value = value ?? '';
    return field;
  }

  function selectBox(entries, current, { multiple = false } = {}) {
    const field = node('select');
    field.multiple = multiple;
    if (multiple) field.size = Math.min(Math.max(entries.length, 2), 5);
    for (const [value, label] of entries) {
      const option = node('option', label);
      option.value = value;
      option.selected = multiple ? (current ?? []).includes(value) : value === current;
      field.append(option);
    }
    return field;
  }

  function field(label, control, wide = false) {
    const container = node('label', label, wide ? 'ajr-wide' : undefined);
    container.append(control);
    return container;
  }

  function check(label, checked = false) {
    const container = node('label', undefined, 'ajr-check');
    const input = node('input');
    input.type = 'checkbox';
    input.checked = checked;
    container.append(input, node('span', label));
    return { container, input };
  }

  function actions(...buttons) {
    const row = node('div', undefined, 'ajr-actions');
    row.append(...buttons);
    return row;
  }

  function disposeRow(container, heading, label = 'Remove') {
    const header = node('div', undefined, 'ajr-subpanel-title');
    const remove = node('button', label, 'ajr-delete');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      const parent = container.parentElement;
      container.remove();
      parent?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    header.append(node('h4', heading), remove);
    container.append(header);
    return container;
  }

  function listValues(control) {
    return [...control.selectedOptions].map(option => option.value);
  }

  function setVisible(id, value) {
    byId(id).hidden = !value;
    const link = byId('ajrWorkflow').querySelector('[data-section="' + id + '"]');
    if (link) link.closest('li').hidden = !value;
  }

  function setStageAnchor(section) {
    for (const item of byId('ajrWorkflow').querySelectorAll('[data-section]')) {
      if (item.dataset.section === section) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    }
  }

  function renderBrief(editable) {
    const target = byId('ajrBriefBody');
    const brief = review?.brief ?? {};
    if (!editable) {
      target.replaceChildren(
        facts([
          ['Mode', { single: 'Single article', comparative: 'Comparative review', guided: 'Guided appraisal' }[brief.mode]],
          ['Audience', brief.audience],
          ['Citation style', citationLabel(brief.styleId, brief.editionId)],
          ['Writing language', brief.language === 'en-US' ? 'English (US)' : 'English (UK)'],
          ['Word plan', brief.wordRule?.target],
          ['Version', review.revision],
          ['Output', exportNames[brief.output]]
        ]),
        node('p', brief.text),
        node('ul', undefined, 'ajr-card-list')
      );
      const list = target.lastElementChild;
      for (const item of brief.requirements ?? []) {
        list.append(node('li', item.text + (item.mandatory ? ' (required)' : ''), 'ajr-subpanel'));
      }
      return;
    }
    const form = node('form', undefined, 'ajr-form');
    const grid = node('div', undefined, 'ajr-grid');
    const title = textbox(brief.title, { max: 240, required: true });
    const audience = textbox(brief.audience, { max: 240, required: true });
    const mode = selectBox([['single', 'Single-article critical review'], ['comparative', 'Comparative review'], ['guided', 'Guided appraisal']], brief.mode ?? 'single');
    const text = textbox(brief.text, { rows: 5, max: 10000 });
    const citationStyles = styles.length ? styles : [{ id: 'apa', label: 'APA', defaultEdition: '7', editions: [{ id: '7', label: '7th edition' }] }];
    const styleId = selectBox(citationStyles.map(style => [style.id, style.label]), brief.styleId ?? 'apa');
    const editionId = node('select');
    function renderEditions(wanted) {
      const style = citationStyles.find(value => value.id === styleId.value) ?? citationStyles[0];
      const select = selectBox(style.editions.map(edition => [edition.id, edition.label]), wanted ?? style.defaultEdition);
      editionId.replaceChildren(...select.children);
    }
    renderEditions(brief.editionId);
    styleId.addEventListener('change', () => renderEditions());
    const language = selectBox([['en-GB', 'English (UK)'], ['en-US', 'English (US)']], brief.language ?? 'en-GB');
    const output = selectBox(options(exportNames), brief.output ?? 'docx');
    grid.append(field('Review title or question', title, true), field('Discipline and audience', audience), field('Review mode', mode),
      field('Review or assignment brief', text, true), field('Citation style', styleId), field('Edition or variant', editionId),
      field('Language', language), field('Preferred export', output));
    form.append(grid);

    const requirements = node('div', undefined, 'ajr-stack');
    let requirementIndex = brief.requirements?.length ?? 0;
    function addRequirement(item = {}) {
      const row = disposeRow(node('div', undefined, 'ajr-subpanel ajr-form'), 'Requirement');
      row.dataset.requirementId = item.id ?? 'r-' + (++requirementIndex) + '-' + crypto.randomUUID().slice(0, 8);
      const value = textbox(item.text, { rows: 2, max: 1000 });
      value.dataset.requirementText = 'true';
      const mandatory = check('Required for this review', item.mandatory ?? true);
      mandatory.input.dataset.mandatory = 'true';
      row.append(field('Requirement text', value), mandatory.container);
      requirements.append(row);
    }
    for (const item of brief.requirements ?? []) addRequirement(item);
    const suggest = button('Suggest from brief', () => {
      const lines = text.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
      const explicitTitle = lines.find(value => /^(?:review )?(?:title|question)\s*:/i.test(value));
      const explicitAudience = lines.find(value => /^(?:discipline|audience)\s*:/i.test(value));
      if (!title.value.trim() && explicitTitle) title.value = explicitTitle.slice(explicitTitle.indexOf(':') + 1).trim().slice(0, 240);
      if (!audience.value.trim() && explicitAudience) audience.value = explicitAudience.slice(explicitAudience.indexOf(':') + 1).trim().slice(0, 240);
      const existing = new Set([...requirements.querySelectorAll('[data-requirement-text]')].map(control => control.value.trim()));
      for (const line of lines) {
        const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)/u.exec(line);
        const proposal = (bullet?.[1]?.trim() || (line !== explicitTitle && line !== explicitAudience ? line : '')).slice(0, 1000);
        if (proposal && !existing.has(proposal) && requirements.children.length < 30) {
          addRequirement({ text: proposal });
          existing.add(proposal);
        }
      }
      displayStatus('Review the proposed title, audience and requirements before saving.');
    });
    form.append(node('h3', 'Requirements'), node('p', 'Add requirements directly or turn lines from the brief into editable suggestions.', 'ajr-note'),
      requirements, actions(button('Add requirement', () => addRequirement()), suggest));

    const settings = node('details');
    settings.append(node('summary', 'Word count, materials and scope'));
    const extra = node('div', undefined, 'ajr-grid');
    const rule = brief.wordRule ?? {};
    const wordKind = selectBox([['target', 'Target'], ['exact', 'Exact'], ['minimum', 'Minimum'], ['maximum', 'Maximum'], ['range', 'Range']], rule.kind ?? 'target');
    const targetWords = numberBox(rule.target ?? 1000, 300, 5000);
    const minWords = numberBox(rule.min, 300, 5000);
    const maxWords = numberBox(rule.max, 300, 5000);
    const targetWordsLabel = field('Words', targetWords);
    const minWordsLabel = field('Minimum words', minWords);
    const maxWordsLabel = field('Maximum words', maxWords);
    function showWordFields() {
      const range = wordKind.value === 'range';
      minWordsLabel.hidden = maxWordsLabel.hidden = !range;
      targetWordsLabel.hidden = range;
      targetWords.required = !range;
      minWords.required = maxWords.required = range;
    }
    wordKind.addEventListener('change', showWordFields);
    showWordFields();
    const support = selectBox([['selected', 'Selected articles only'], ['supplied', 'Allow supplied supporting articles'], ['discovery', 'Allow bounded discovery']], brief.supportPolicy ?? 'selected');
    const fromYear = numberBox(brief.fromYear, 1500, 2100);
    const toYear = numberBox(brief.toYear, 1500, 2100);
    const waive = check('Allow discovery without a date window', brief.waiveWindow === true);
    const fromYearLabel = field('Supporting literature from year', fromYear);
    const toYearLabel = field('Supporting literature through year', toYear);
    function updateSearchWindow() {
      const search = support.value === 'discovery';
      waive.container.hidden = !search;
      fromYearLabel.hidden = toYearLabel.hidden = !search || waive.input.checked;
      fromYear.required = toYear.required = search && !waive.input.checked;
    }
    support.addEventListener('change', updateSearchWindow);
    waive.input.addEventListener('change', updateSearchWindow);
    updateSearchWindow();
    const outline = textbox((brief.structure ?? []).join('\n'), { rows: 3, max: 2000 });
    const outcomes = textbox(brief.outcomes, { rows: 3, max: 5000 });
    const rubric = textbox(brief.rubric, { rows: 3, max: 5000 });
    const academicPolicy = textbox(brief.academicPolicy, { rows: 3, max: 2000 });
    const disclosure = textbox(brief.disclosure, { rows: 2, max: 2000 });
    const guidedOnly = check('Academic rules permit guided appraisal only', brief.guidedOnly === true);
    const teaching = check('Include a journal club or teaching outline', brief.teaching === true);
    const abstractOnly = check('Agree to abstract-only appraisal where evidence permits', brief.abstractOnly === true);
    const includeAudit = check('Include an evidence appendix in the export', brief.includeAudit === true);
    extra.append(field('Word-count rule', wordKind), targetWordsLabel, minWordsLabel, maxWordsLabel,
      node('p', 'The main text, headings and citations count. References and separate appendices do not.', 'ajr-wide ajr-note'),
      field('Supporting literature', support, true), waive.container, fromYearLabel, toYearLabel,
      field('Required headings, one per line', outline, true), field('Learning outcomes', outcomes, true), field('Assessment rubric', rubric, true),
      field('Academic rules or institution policy', academicPolicy, true), field('AI-use disclosure', disclosure, true),
      guidedOnly.container, abstractOnly.container, teaching.container, includeAudit.container);
    settings.append(extra);
    form.append(settings, actions(button(review ? 'Save brief' : 'Create review', undefined, { primary: true, type: 'submit' })));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void work('Saving your brief…', async () => {
        const wordRule = wordKind.value === 'range'
          ? { kind: 'range', min: Number(minWords.value), max: Number(maxWords.value) }
          : { kind: wordKind.value, target: Number(targetWords.value) };
        const document = {
          title: title.value.trim(), mode: mode.value, audience: audience.value.trim(), text: text.value.trim(),
          rubric: rubric.value.trim(), outcomes: outcomes.value.trim(), wordRule, styleId: styleId.value, editionId: editionId.value,
          language: language.value, structure: outline.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean),
          requirements: [...requirements.children].map(row => ({
            id: row.dataset.requirementId, text: row.querySelector('[data-requirement-text]').value.trim(),
            mandatory: row.querySelector('[data-mandatory]').checked
          })).filter(item => item.text),
          supportPolicy: support.value, ...(support.value === 'discovery' ? {
            waiveWindow: waive.input.checked,
            ...(waive.input.checked ? {} : { fromYear: Number(fromYear.value), toYear: Number(toYear.value) })
          } : {}),
          output: output.value, guidedOnly: guidedOnly.input.checked, abstractOnly: abstractOnly.input.checked,
          teaching: teaching.input.checked, includeAudit: includeAudit.input.checked,
          academicPolicy: academicPolicy.value.trim(), disclosure: disclosure.value.trim()
        };
        accept(review
          ? await api(endpoint('/brief'), { method: 'PATCH', payload: { hash: review.hash, brief: document } })
          : await api(base, { method: 'POST', payload: { ...document, sessionId: structuredId } }), !review);
      });
    });
    target.replaceChildren(form);
  }

  function citationLabel(styleId, editionId) {
    const style = styles.find(entry => entry.id === styleId);
    const edition = style?.editions.find(item => item.id === editionId);
    return style ? [style.label, edition?.label].filter(Boolean).join(' · ') : String(styleId ?? '').toUpperCase();
  }

  function facts(pairs) {
    const list = node('dl', undefined, 'ajr-facts');
    for (const [label, value] of pairs) {
      if (value == null || value === '') continue;
      const pair = node('div');
      pair.append(node('dt', label), node('dd', value));
      list.append(pair);
    }
    return list;
  }

  function appendFrontPageLookup(container, lookup) {
    if (!lookup) return;
    const outcomes = {
      matched: 'Publication details match the registry record.',
      ambiguous: 'More than one article could match this page. Check the title and DOI.',
      no_match: 'The registry search found no matching article.',
      insufficient_details: 'Studio could not identify the article from this page. If the page is a scan, supply the article DOI or a clearer copy.',
      unavailable: 'The registry lookup could not finish. Try again later.',
      conflict: 'The publication details disagree. Check the title, author, journal, year and DOI.'
    };
    const section = node('div', undefined, 'ajr-front-page');
    section.append(node('h4', 'Front-page lookup'), node('p', outcomes[lookup.status] ?? 'Article identity remains unconfirmed.'));
    const methods = { printed_doi: 'DOI on the first page', title_search: 'Article title on the first page' };
    const authors = Array.isArray(lookup.authors) ? lookup.authors.filter(name => typeof name === 'string' && name.trim()) : [];
    const fields = facts([
      ['Lookup used', methods[lookup.method]], ['Title on first page', lookup.title],
      authors.length ? ['Authors on first page', authors.join(', ')] : ['Lead author', lookup.author],
      ['Journal', lookup.journal], ['Publication year', lookup.year]
    ]);
    if (fields.hasChildNodes()) section.append(fields);
    if (lookup.status === 'matched' && typeof lookup.doi === 'string' && /^10\.\d{4,9}\/[^\s]+$/iu.test(lookup.doi)) {
      const link = node('a', lookup.doi);
      link.href = 'https://doi.org/' + lookup.doi.split('/').map(encodeURIComponent).join('/');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const record = node('p', 'Confirmed DOI · ');
      record.append(link);
      section.append(record);
    }
    container.append(section);
  }

  function appendPromptWarnings(container, source) {
    const messages = [...new Set((source.warnings ?? []).map(explicitText).filter(message => message && message !== source.note))];
    if (!messages.length) return;
    // Keep registry and cover findings first. Combine repeated extraction notes across pages.
    const findings = [];
    const other = [];
    const pageGroups = new Map();
    for (const message of messages) {
      const page = /^PDF page (\d+)(?: \(file label \d+\))? (has incomplete readable text|may have multiple columns)\./u.exec(message);
      if (page) {
        if (!pageGroups.has(page[2])) pageGroups.set(page[2], []);
        pageGroups.get(page[2]).push(page[1]);
      } else if (/first[- ]page|abstract|registry|crossref|publisher|\bDOI\b|publication/iu.test(message)) {
        findings.push(message);
      } else {
        other.push(message);
      }
    }
    for (const [issue, pages] of pageGroups) {
      const label = pages.length === 1 ? 'PDF page ' + pages[0] : pages.length + ' PDF pages';
      other.push(issue === 'has incomplete readable text'
        ? 'Studio could not read all the text on ' + label + '.'
        : 'Check the reading order on ' + label + ' with multiple columns.');
    }
    const details = node('details');
    const list = node('ul');
    list.append(...[...findings, ...other].map(message => node('li', message)));
    details.append(node('summary', 'Text and lookup notes'), list);
    container.append(details);
  }

  function fileData(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(String(reader.result).split(',')[1] ?? ''), { once: true });
      reader.addEventListener('error', () => reject(new Error('The selected file could not be read.')), { once: true });
      reader.readAsDataURL(file);
    });
  }

  function sourceForm() {
    const form = node('form', undefined, 'ajr-form ajr-subpanel');
    form.append(node('h3', 'Add a source'));
    const grid = node('div', undefined, 'ajr-grid');
    const roles = options(roleNames).filter(([key]) => key !== 'supporting_article' || review.brief.supportPolicy !== 'selected');
    const role = selectBox(roles, 'target_article');
    const kind = node('select');
    const input = textbox('', { rows: 3, max: 10000 });
    const inputLabel = field('', input, true);
    const inputCaption = node('span');
    inputLabel.prepend(inputCaption);
    const upload = node('input');
    upload.type = 'file';
    upload.accept = '.pdf,.docx';
    const uploadLabel = field('PDF or DOCX file', upload, true);
    const lookupHint = node('small', 'Studio uses publication details from a PDF’s first page to find the article in scholarly registries.', 'ajr-note');
    uploadLabel.append(lookupHint);
    const doi = textbox('', { max: 300 });
    const doiLabel = field('DOI for this file, if known', doi, true);
    const kinds = {
      doi: ['DOI', 'Enter a DOI', '10.1234/example'],
      citation: ['Full citation', 'Enter a citation', 'Author, A. A. (Year). Title. Journal. DOI'],
      url: ['Public article URL', 'Enter a public HTTPS URL', 'https://…'],
      document: ['PDF or DOCX', '', ''],
      text: ['Pasted text', 'Paste the material', '']
    };
    function controls() {
      const file = kind.value === 'document';
      const guide = kinds[kind.value];
      inputLabel.hidden = file;
      input.required = !file;
      inputCaption.textContent = guide[1];
      input.placeholder = guide[2];
      uploadLabel.hidden = !file;
      upload.required = file;
      lookupHint.hidden = !role.value.endsWith('_article');
      doiLabel.hidden = !file || !role.value.endsWith('_article');
    }
    function renderKinds() {
      const valid = role.value.endsWith('_article') ? ['doi', 'citation', 'url', 'document'] : ['text', 'document'];
      const select = selectBox(valid.map(value => [value, kinds[value][0]]), valid.includes(kind.value) ? kind.value : valid[0]);
      kind.replaceChildren(...select.children);
      controls();
    }
    role.addEventListener('change', renderKinds);
    kind.addEventListener('change', controls);
    renderKinds();
    grid.append(field('Source role', role), field('Input type', kind), inputLabel, uploadLabel, doiLabel);
    form.append(grid, actions(button('Add source', undefined, { type: 'submit' })));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void work(kind.value === 'document' ? 'Reading the document…' : 'Adding the source…', async () => {
        const payload = { hash: review.hash, kind: kind.value, role: role.value };
        if (kind.value === 'document') {
          const file = upload.files[0];
          if (!file || file.size > 25 * 1024 * 1024) throw new Error('Choose a PDF or DOCX file no larger than 25 MiB.');
          payload.name = file.name;
          payload.data = await fileData(file);
          if (doi.value.trim()) payload.doi = doi.value.trim();
        } else {
          payload.value = input.value.trim();
        }
        accept(await api(endpoint('/sources'), { method: 'POST', payload }));
      });
    });
    return form;
  }

  function sourceTitle(source) {
    return source.canonical?.title || source.metadata?.title || source.name || source.doi || source.value?.slice(0, 160) || 'Source';
  }

  function badgeText(value) {
    return typeof value === 'string' ? value.replaceAll('_', ' ') : '';
  }

  function sourceViewer(source) {
    const blocks = source.blocks ?? [];
    if (!blocks.length) return null;
    const details = node('details');
    details.append(node('summary', 'Read available passages'));
    const control = selectBox(blocks.map((block, index) => [String(index), block.locator]), '0');
    const excerpt = node('p', blocks[0]?.text, 'ajr-excerpt');
    excerpt.tabIndex = 0;
    control.addEventListener('change', () => { excerpt.textContent = blocks[Number(control.value)]?.text ?? ''; });
    details.append(field('Page or section', control), excerpt);
    return details;
  }

  function candidatePicker(source) {
    if (!['draft_intake', 'blocked'].includes(review.state) || !source.candidates?.length) return null;
    const candidates = source.candidates.filter(item => item.doi || item.DOI);
    if (!candidates.length) return null;
    const wrapper = node('div', undefined, 'ajr-subpanel ajr-form');
    const choose = selectBox([['', 'Choose the article you intended'], ...candidates.map(item =>
      [item.doi || item.DOI, item.title + (item.year ? ' (' + item.year + ')' : '')])], '');
    const confirm = button('Confirm DOI', () => {
      if (!choose.value) return choose.focus();
      void work('Saving your selection…', async () => accept(await api(endpoint('/sources/' + encodeURIComponent(source.id)), {
        method: 'PATCH', payload: { hash: review.hash, confirmedDoi: choose.value }
      })));
    });
    wrapper.append(field('Possible article matches', choose), actions(confirm));
    return wrapper;
  }

  function sourceCard(source, editable) {
    const card = node('article', undefined, 'ajr-subpanel');
    const top = node('div', undefined, 'ajr-subpanel-title');
    top.append(node('h3', sourceTitle(source), 'ajr-source-title'));
    if (editable) {
      const remove = node('button', 'Remove source', 'ajr-delete');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + sourceTitle(source));
      remove.addEventListener('click', () => void work('Removing source…', async () =>
        accept(await api(endpoint('/sources/' + encodeURIComponent(source.id) + '?hash=' + encodeURIComponent(review.hash)), { method: 'DELETE' }))));
      top.append(remove);
    }
    card.append(top, facts([
      ['Role', roleNames[source.role]],
      ['Uploaded file', source.kind === 'document' && source.name !== sourceTitle(source) ? source.name : ''],
      ['DOI', source.front_page_lookup ? '' : (source.doi || source.canonical?.doi)],
      ['Identity', badgeText(source.verification_level ?? source.verification?.verification_level)],
      ['Publication status', badgeText(source.publication_status ?? source.publication?.status)],
      ['Available content', badgeText(source.access_status ?? source.access?.status ?? source.access)],
      ['Content version', source.version ?? source.contentVersion?.id]
    ]));
    appendFrontPageLookup(card, source.front_page_lookup);
    const warnings = (source.warnings ?? []).map(explicitText).filter(Boolean);
    if (source.verification?.manual_confirmation_required && source.verification?.error_log) {
      warnings.push(source.verification.error_log);
    }
    if (warnings.length) {
      const list = node('ul', undefined, 'ajr-warning');
      list.append(...warnings.map(message => node('li', message)));
      card.append(list);
    }
    const viewer = sourceViewer(source);
    if (viewer) card.append(viewer);
    const choices = candidatePicker(source);
    if (choices) card.append(choices);
    return card;
  }

  function preflightView() {
    const data = review.preflight;
    if (!data) return null;
    const region = node('section', undefined, 'ajr-subpanel');
    region.append(node('h3', 'Preflight'));
    if (explicitText(data.message)) region.append(node('p', data.message));
    region.append(facts([
      ['Sources', data.sources ?? data.sourceCount],
      ['Target articles', data.targets ?? data.targetCount],
      ['Supporting articles', data.supporting ?? data.supportingCount],
      ['Pages', data.pages ?? data.pageCount],
      ['Registry request budget', data.requests ?? data.maxCalls]
    ].filter(([, value]) => ['string', 'number'].includes(typeof value))));
    const warnings = (data.warnings ?? []).map(explicitText).filter(Boolean);
    if (warnings.length) {
      const list = node('ul', undefined, 'ajr-warning');
      list.append(...warnings.map(message => node('li', message)));
      region.append(list);
    }
    if (review.state === 'draft_intake' && data.ok !== false && data.ready !== false) {
      const confirm = check('I approve this brief, source policy and processing plan.');
      const start = button('Check sources', () => {
        if (!confirm.input.checked) return confirm.input.focus();
        void work('Starting source checks…', async () =>
          accept(await api(endpoint('/jobs'), { method: 'POST', payload: { hash: review.hash, phase: 'sources', confirmed: true } })));
      }, { primary: true });
      start.disabled = true;
      confirm.input.addEventListener('change', () => { start.disabled = !confirm.input.checked; });
      region.append(confirm.container, actions(start));
    }
    return region;
  }

  function discoveryForm() {
    const box = node('details', undefined, 'ajr-subpanel');
    const query = textbox('', { max: 300, required: true });
    const form = node('form', undefined, 'ajr-form');
    box.append(node('summary', 'Find supporting articles'));
    form.append(field('Search terms', query), actions(button('Search Crossref', undefined, { type: 'submit' })));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void work('Searching for supporting articles…', async () => {
        const data = await api(endpoint('/discover'), { method: 'POST', payload: { hash: review.hash, query: query.value.trim() } });
        if (data.review) accept(data);
        const target = byId('ajrSourcesBody');
        const list = node('section', undefined, 'ajr-subpanel');
        const candidates = (data.candidates ?? []).filter(item => item.doi || item.DOI);
        list.append(node('h3', 'Supporting article candidates'));
        if (!candidates.length) list.append(node('p', 'No matching candidates were returned.'));
        for (const item of candidates) {
          const candidate = node('div', undefined, 'ajr-subpanel');
          const value = item.doi || item.DOI;
          candidate.append(node('h4', item.title || value));
          candidate.append(actions(button('Add this article', () => void work('Adding supporting article…', async () =>
            accept(await api(endpoint('/sources'), {
              method: 'POST', payload: { hash: review.hash, kind: 'doi', value, role: 'supporting_article' }
            }))))));
          list.append(candidate);
        }
        target.append(list);
      });
    });
    box.append(form);
    return box;
  }

  function approval(stage, { claims = [], ready = () => true } = {}) {
    const box = node('section', undefined, 'ajr-approval');
    const consent = check('I reviewed the evidence and acknowledge the limitations shown.');
    const provider = review.draft_assistance?.provider;
    const assistance = stage === 2 && provider
      ? check('Use ' + provider + ' to prepare a draft. I have permission to share and authorise sending the review brief, outline, selected article and module excerpts, appraisal details and requirement coverage to this provider.')
      : null;
    const confirmations = claims.map(({ id, text }) => ({ id, ...check(text) }));
    const approve = button('Approve AJR ' + stage, () => void work('Recording AJR ' + stage + ' approval…', async () => {
      const payload = { hash: review.hash, stage, acknowledge: consent.input.checked };
      if (assistance?.input.checked) {
        payload.generateDraft = true;
        payload.draftProvider = provider;
      }
      if (stage === 3) payload.confirmedClaims = confirmations.filter(({ input }) => input.checked).map(({ id }) => id);
      accept(await api(endpoint('/approvals'), { method: 'POST', payload }));
    }), { primary: true });
    approve.dataset.approve = 'true';
    if (confirmations.length) {
      const group = node('fieldset', undefined, 'ajr-subpanel ajr-form');
      group.append(node('legend', 'Confirm claims in the saved draft'),
        node('p', 'Check each claim against its approved passages.', 'ajr-note'),
        ...confirmations.map(({ container }) => container));
      box.append(group);
    }
    if (stage === 3) {
      const update = () => {
        approve.disabled = !ready() || !consent.input.checked || confirmations.some(({ input }) => !input.checked);
      };
      for (const { input } of [consent, ...confirmations]) input.addEventListener('change', update);
      update();
    }
    box.append(consent.container);
    if (assistance) {
      box.append(assistance.container,
        node('p', 'Optional. Studio makes up to ' + review.draft_assistance.maximumAttempts + ' drafting attempts. You can check and edit the draft before approval.', 'ajr-note'));
    }
    box.append(actions(approve, reviseButton(stage)));
    return box;
  }

  function reviseButton(stage) {
    return button('Revise AJR ' + stage, () => void work('Opening a revision…', async () =>
      accept(await api(endpoint('/revisions'), { method: 'POST', payload: { hash: review.hash, stage } }))));
  }

  function renderSources(editable) {
    const target = byId('ajrSourcesBody');
    target.replaceChildren();
    const sources = review.sources ?? [];
    const cards = node('div', undefined, 'ajr-stack');
    cards.append(...sources.map(source => sourceCard(source, editable)));
    if (!sources.length) cards.append(node('p', 'Add at least one article under review.', 'ajr-note'));
    target.append(cards);
    if (editable) {
      if (review.brief.supportPolicy === 'discovery') target.append(discoveryForm());
      target.append(sourceForm());
      const test = button('Check preflight', () => void work('Checking the processing plan…', async () =>
        accept(await api(endpoint('/preflight'), { method: 'POST', payload: { hash: review.hash } }))), { primary: !review.preflight });
      target.append(actions(test));
    }
    const preflight = preflightView();
    if (preflight) target.append(preflight);
    if (review.unverifiedWorksheet) {
      const { title, notice, prompts, articles } = review.unverifiedWorksheet;
      const worksheet = node('section', undefined, 'ajr-subpanel');
      const list = node('ul');
      list.append(...prompts.map(prompt => node('li', prompt)));
      worksheet.append(node('h3', title), node('p', notice, 'ajr-note'), list);
      for (const article of articles) {
        const passages = node('details');
        if (!article.excerpts.length) {
          worksheet.append(node('p', article.label + ' · No uploaded passages available.', 'ajr-note'));
          continue;
        }
        passages.append(node('summary', article.label + ' · Uploaded passages'));
        for (const { locator, text } of article.excerpts) {
          passages.append(node('p', locator, 'ajr-note'), node('blockquote', text, 'ajr-excerpt'));
        }
        worksheet.append(passages);
      }
      target.append(worksheet);
    }
    if (review.state === 'awaiting_ajr1') target.append(approval(1));
  }

  function dirtyProtection(form) {
    const notify = () => {
      dirtyForms.add(form);
      form.dataset.dirty = 'true';
      const approve = form.closest('section')?.querySelector('[data-approve]');
      if (approve) approve.disabled = true;
      displayStatus('Save your changes before approving the review.');
    };
    form.addEventListener('input', notify);
    form.addEventListener('change', notify);
    return notify;
  }

  function evidenceNames() {
    return (review.evidence ?? []).map(item => {
      const source = review.sources.find(candidate => candidate.id === item.sourceId);
      const title = source ? sourceTitle(source) : 'Source';
      const excerpt = (item.text ?? '').trim().slice(0, 65);
      return [item.id, [title, item.locator, excerpt].filter(Boolean).join(' · ')];
    });
  }

  function sourceLevel(source, block) {
    if (source?.role === 'module_material') return 'module_material';
    if (!source) return 'substantive_evidence_unavailable';
    const access = source.access_status ?? source.access?.status ?? source.access;
    return block?.level || source.evidence_level || source.evidenceLevel || ({
      abstract_only: 'abstract_supported',
      publisher_summary: 'publisher_summary_supported',
      full_text: 'full_text_supported',
      partial_text: 'full_text_supported'
    })[access] || 'substantive_evidence_unavailable';
  }

  function evidencePassageEditor(item, entries) {
    const card = disposeRow(node('div', undefined, 'ajr-subpanel ajr-form'), 'Evidence passage');
    card.dataset.evidenceId = item.id ?? 'e-' + crypto.randomUUID();
    const sourceId = selectBox(entries.map(source => [source.id, sourceTitle(source)]), item.sourceId);
    const locator = node('select');
    const passage = textbox(item.text, { rows: 3, max: 1200 });
    passage.readOnly = true;
    passage.dataset.passage = 'true';
    function updatePassage() {
      const source = entries.find(entry => entry.id === sourceId.value);
      const block = source?.blocks?.find(entry => entry.locator === locator.value);
      passage.value = (block?.text ?? '').trim().slice(0, 600);
      card.dataset.evidenceLevel = source && block ? sourceLevel(source, block) : 'substantive_evidence_unavailable';
    }
    function updateLocators(selected, retainText = false) {
      const source = entries.find(entry => entry.id === sourceId.value);
      const blocks = source?.blocks ?? [];
      const available = selectBox(blocks.map(block => [block.locator, block.locator]), selected);
      locator.replaceChildren(...available.children);
      if (!retainText) updatePassage();
      else card.dataset.evidenceLevel = item.level ?? sourceLevel(source, blocks.find(block => block.locator === locator.value));
    }
    sourceId.addEventListener('change', () => updateLocators());
    locator.addEventListener('change', updatePassage);
    sourceId.dataset.evidenceSource = 'true';
    locator.dataset.evidenceLocator = 'true';
    updateLocators(item.locator, Boolean(item.text && item.locator));
    const grid = node('div', undefined, 'ajr-grid');
    grid.append(field('Source', sourceId), field('Page or section', locator), field('Passage for the evidence matrix', passage, true));
    card.append(grid);
    return card;
  }

  function editEvidence() {
    const target = byId('ajrEvidenceBody');
    target.replaceChildren();
    const form = node('form', undefined, 'ajr-form');
    const passages = node('div', undefined, 'ajr-stack');
    const coverage = node('div', undefined, 'ajr-stack');
    const outline = node('div', undefined, 'ajr-stack');
    const appraisals = node('div', undefined, 'ajr-stack');
    const sourceChoices = (review.sources ?? []).filter(source => source.blocks?.length);
    const labels = evidenceNames();
    const makeEvidencePicker = (selected = []) => {
      const control = selectBox(labels, selected, { multiple: true });
      control.dataset.evidenceIds = 'true';
      return control;
    };
    const markDirty = dirtyProtection(form);
    for (const item of review.evidence ?? []) passages.append(evidencePassageEditor(item, sourceChoices));
    const addPassage = button('Add evidence passage', () => {
      passages.append(evidencePassageEditor({}, sourceChoices));
      markDirty();
    });
    addPassage.disabled = !sourceChoices.length;
    form.append(node('h3', 'Evidence matrix'), node('p', 'Choose a passage by its source and location. Save new passages before linking them to requirements and sections.', 'ajr-note'),
      passages, actions(addPassage));

    for (const requirement of review.brief.requirements ?? []) {
      const entry = (review.coverage ?? []).find(item => item.requirementId === requirement.id) ?? {};
      const row = node('div', undefined, 'ajr-subpanel ajr-form');
      row.dataset.requirement = requirement.id;
      const mark = selectBox(options(coverageStates), entry.status ?? 'unsupported');
      mark.dataset.coverage = 'true';
      const note = textbox(entry.note, { rows: 2, max: 1200 });
      note.dataset.note = 'true';
      row.append(node('h4', requirement.text + (requirement.mandatory ? ' (required)' : '')),
        field('Coverage', mark), field('Evidence', makeEvidencePicker(entry.evidenceIds)), field('Explanation', note));
      coverage.append(row);
    }
    if (coverage.children.length) form.append(node('h3', 'Requirement coverage'), coverage);

    function updateWords() {
      const planned = [...outline.querySelectorAll('[data-words]')].reduce((sum, box) => sum + Number(box.value), 0);
      planTotal.textContent = 'Planned words: ' + planned + (review.brief.wordRule?.target ? ' of ' + review.brief.wordRule.target : '');
    }
    const planTotal = node('p', '', 'ajr-note');
    function addSection(item = {}) {
      const row = disposeRow(node('div', undefined, 'ajr-subpanel ajr-form'), 'Outline section');
      const heading = textbox(item.heading, { max: 240 });
      heading.dataset.heading = 'true';
      const words = numberBox(item.words ?? 0, 0, 5000);
      words.dataset.words = 'true';
      row.append(field('Heading', heading), field('Planned words', words), field('Evidence', makeEvidencePicker(item.evidenceIds)));
      outline.append(row);
      updateWords();
    }
    outline.addEventListener('input', updateWords);
    outline.addEventListener('change', updateWords);
    for (const item of review.outline ?? []) addSection(item);
    updateWords();
    form.append(node('h3', 'Outline and word allocation'), outline, planTotal, actions(button('Add outline section', () => {
      addSection();
      markDirty();
    })));

    function addAppraisal(item = {}) {
      const row = disposeRow(node('div', undefined, 'ajr-subpanel ajr-form'), 'Appraisal criterion');
      const designEntries = options(designs);
      if (item.studyDesign && !designEntries.some(([key]) => key === item.studyDesign)) designEntries.push([item.studyDesign, item.studyDesign]);
      const sourceId = selectBox((review.sources ?? []).filter(source => source.role?.endsWith('_article')).map(source => [source.id, sourceTitle(source)]), item.sourceId);
      const design = selectBox(designEntries, item.studyDesign ?? 'unspecified');
      const criterion = textbox(item.criterion, { max: 160 });
      const judgment = selectBox([['supported', 'Supported'], ['concern', 'Concern'], ['unclear', 'Unclear'], ['not_applicable', 'Not applicable']], item.judgment ?? 'unclear');
      const note = textbox(item.note, { rows: 2, max: 800 });
      const suggestions = node('div', undefined, 'ajr-form');
      const suggestion = node('select');
      const useSuggestion = button('Use criterion', () => {
        if (!suggestion.value) return;
        criterion.value = suggestion.value;
        markDirty();
        criterion.focus();
      });
      function refreshSuggestions() {
        const choices = Object.hasOwn(criteriaByDesign, design.value) ? criteriaByDesign[design.value] : [];
        suggestions.hidden = choices.length === 0;
        const list = selectBox([['', 'Choose a criterion'], ...choices.map(value => [value, value])], '');
        suggestion.replaceChildren(...list.children);
        useSuggestion.disabled = true;
      }
      design.addEventListener('change', refreshSuggestions);
      suggestion.addEventListener('change', event => {
        useSuggestion.disabled = !suggestion.value;
        event.stopPropagation();
      });
      suggestions.append(field('Suggested criteria', suggestion), actions(useSuggestion));
      refreshSuggestions();
      for (const [key, input] of Object.entries({ sourceId, design, criterion, judgment, note })) input.dataset[key] = 'true';
      row.append(field('Article', sourceId), field('Study design', design), suggestions, field('Criterion', criterion), field('Judgment', judgment),
        field('Evidence', makeEvidencePicker(item.evidenceIds)), field('Reasoning and implications', note));
      appraisals.append(row);
    }
    for (const item of review.appraisals ?? []) addAppraisal(item);
    form.append(node('h3', 'Critical appraisal'),
      node('p', 'Confirm the study design from the article and link a source passage to support each judgement.', 'ajr-note'),
      appraisals, actions(button('Add appraisal criterion', () => {
        addAppraisal();
        markDirty();
      })));
    form.append(actions(button('Save evidence and outline', undefined, { primary: true, type: 'submit' })));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void work('Saving evidence and outline…', async () => {
        const evidence = [...passages.children].map(row => ({
          id: row.dataset.evidenceId, level: row.dataset.evidenceLevel,
          sourceId: row.querySelector('[data-evidence-source]').value,
          locator: row.querySelector('[data-evidence-locator]').value,
          text: row.querySelector('[data-passage]').value
        })).filter(item => item.sourceId && item.locator && item.text);
        const retained = new Set(evidence.map(item => item.id));
        const evidenceIds = row => listValues(row.querySelector('[data-evidence-ids]')).filter(id => retained.has(id));
        const payload = {
          hash: review.hash, evidence,
          coverage: [...coverage.children].map(row => ({
            requirementId: row.dataset.requirement, status: row.querySelector('[data-coverage]').value,
            note: row.querySelector('[data-note]').value.trim(), evidenceIds: evidenceIds(row)
          })),
          outline: [...outline.children].map(row => ({
            heading: row.querySelector('[data-heading]').value.trim(), words: Number(row.querySelector('[data-words]').value),
            evidenceIds: evidenceIds(row)
          })).filter(item => item.heading),
          appraisals: [...appraisals.children].map(row => ({
            sourceId: row.querySelector('[data-source-id]').value, studyDesign: row.querySelector('[data-design]').value,
            criterion: row.querySelector('[data-criterion]').value.trim(), judgment: row.querySelector('[data-judgment]').value,
            note: row.querySelector('[data-note]').value.trim(), evidenceIds: evidenceIds(row)
          })).filter(item => item.criterion)
        };
        accept(await api(endpoint('/evidence'), { method: 'PATCH', payload }));
      });
    });
    target.append(form, approval(2));
  }

  function reviewEvidence() {
    const target = byId('ajrEvidenceBody');
    target.replaceChildren();
    const sources = new Map((review.sources ?? []).map(source => [source.id, sourceTitle(source)]));
    const rows = (review.evidence ?? []).map(item => [sources.get(item.sourceId), item.locator, badgeText(item.level), item.text]);
    if (rows.length) target.append(table(['Source', 'Location', 'Evidence level', 'Passage'], rows));
    const outline = (review.outline ?? []).map(item => [item.heading, item.words]);
    if (outline.length) target.append(node('h3', 'Approved outline'), table(['Section', 'Planned words'], outline));
    const requirements = new Map((review.brief.requirements ?? []).map(requirement => [requirement.id, requirement.text]));
    const coverage = (review.coverage ?? []).map(item => [requirements.get(item.requirementId), coverageStates[item.status], item.note]);
    if (coverage.length) target.append(node('h3', 'Requirement coverage'), table(['Requirement', 'Status', 'Reason'], coverage));
    const appraisals = (review.appraisals ?? []).map(item => [
      sources.get(item.sourceId), designs[item.studyDesign] ?? item.studyDesign, item.criterion, badgeText(item.judgment), item.note
    ]);
    if (appraisals.length) target.append(node('h3', 'Critical appraisal'), table(['Article', 'Study design', 'Criterion', 'Judgement', 'Reason'], appraisals));
    if (!target.hasChildNodes()) target.append(node('p', 'Evidence will appear after source approval.', 'ajr-note'));
  }

  function table(headings, rows) {
    const scroll = node('div', undefined, 'ajr-table-wrap');
    const grid = node('table', undefined, 'ajr-table');
    const row = node('tr');
    for (const heading of headings) {
      const column = node('th', heading);
      column.scope = 'col';
      row.append(column);
    }
    const head = node('thead');
    head.append(row);
    const body = node('tbody');
    for (const values of rows) {
      const item = node('tr');
      for (const value of values) item.append(node('td', value ?? '—'));
      body.append(item);
    }
    grid.append(head, body);
    scroll.append(grid);
    return scroll;
  }

  function showDraftValidation(target, draft) {
    const result = draft.validation ?? review.validation;
    const count = typeof draft.wordCount === 'number' ? draft.wordCount.toLocaleString() + ' words' : '';
    if (count && review.brief.mode !== 'guided') {
      target.append(node('p', count + ' in the saved preview, including headings and citations.', 'ajr-note'));
    }
    const problems = (result?.problems ?? []).map(explicitText).filter(Boolean);
    if (problems.length) {
      const box = node('div', undefined, 'ajr-warning');
      const list = node('ul');
      list.append(...problems.map(message => node('li', message)));
      box.append(node('strong', 'Resolve these issues before approval'), list);
      target.append(box);
    } else if (result?.passed) {
      target.append(node('p', 'The saved version passed the automated checks. Read each claim and its supporting passages before approving.', 'ajr-note'));
    }
  }

  function draftEditor(sections) {
    const form = node('form', undefined, 'ajr-form');
    form.append(node('p', 'Add claims under the approved headings. Choose evidence for each claim so Studio can build its citations.', 'ajr-note'));
    const markDirty = dirtyProtection(form);
    const sectionEditors = sections.map((section, index) => {
      const area = node('section', undefined, 'ajr-subpanel');
      const claims = node('div', undefined, 'ajr-stack');
      const eligibleIds = new Set(review.outline[index]?.evidenceIds ?? []);
      const choices = evidenceNames().filter(([id]) => eligibleIds.has(id));
      function addClaim(claim = {}) {
        const row = disposeRow(node('div', undefined, 'ajr-subpanel ajr-form'), 'Claim', 'Remove claim');
        const body = textbox(claim.text, { rows: 4, max: 1600, required: true });
        const type = selectBox(options(claimTypes), claim.type ?? 'reviewer_inference');
        const evidence = selectBox(choices, claim.evidenceIds, { multiple: true });
        body.dataset.claimText = 'true';
        type.dataset.claimType = 'true';
        evidence.dataset.claimEvidence = 'true';
        row.append(field('Claim text', body), field('Claim type', type), field('Evidence for this claim', evidence));
        claims.append(row);
        return body;
      }
      for (const claim of section.claims ?? []) addClaim(claim);
      area.append(node('h3', section.heading), claims, actions(button('Add a claim', () => {
        addClaim().focus();
        markDirty();
      })));
      form.append(area);
      return claims;
    });
    form.append(actions(button('Save draft and run checks', undefined, { primary: true, type: 'submit' })));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void work('Saving the draft and checking citations…', async () => {
        const edited = sections.map((section, index) => ({
          heading: section.heading,
          claims: [...sectionEditors[index].children].map(row => ({
            text: row.querySelector('[data-claim-text]').value.trim(),
            type: row.querySelector('[data-claim-type]').value,
            evidenceIds: listValues(row.querySelector('[data-claim-evidence]'))
          }))
        }));
        accept(await api(endpoint('/draft'), { method: 'PATCH', payload: { hash: review.hash, sections: edited } }));
      });
    });
    return form;
  }

  function renderDraft() {
    const target = byId('ajrDraftBody');
    target.replaceChildren();
    const generation = review.generation;
    const generated = generation?.status === 'generated';
    const message = generated ? 'Check and edit the assisted draft before you approve it.' : explicitText(generation?.message);
    if (message) {
      const status = node('div', undefined, 'ajr-subpanel');
      status.append(node('h3', generated ? 'Assisted draft' : 'Draft assistance'), node('p', message));
      if (Number.isInteger(generation.attempts) && generation.attempts > 0) {
        const attempts = generation.attempts;
        status.append(node('p', attempts + (attempts === 1 ? ' drafting attempt' : ' drafting attempts'), 'ajr-note'));
      }
      target.append(status);
    }
    const draft = review.draft;
    if (!draft) {
      target.append(node('p', 'Studio is preparing the approved outline for the review.', 'ajr-note'));
      return;
    }
    const guided = review.brief.mode === 'guided';
    if (typeof draft.preview === 'string' && draft.preview.trim()) {
      const preview = node('div', undefined, 'ajr-preview');
      preview.append(node('h3', guided ? 'Discussion prompts' : 'Saved preview'));
      for (const part of draft.preview.split(/\n\n+/).filter(Boolean)) {
        preview.append(part.startsWith('## ') ? node('h4', part.slice(3)) : node('p', part));
      }
      target.append(preview);
    }
    showDraftValidation(target, draft);
    if (review.state === 'awaiting_ajr3') {
      const sections = draft.sections ?? [];
      const editor = guided ? null : draftEditor(sections);
      if (editor) target.append(editor);
      const claims = guided || !draft.validation?.passed ? [] : sections.flatMap((section, sectionIndex) =>
        (section.claims ?? []).flatMap((claim, claimIndex) => {
          if (['reported_fact', 'reported_interpretation'].includes(claim.type)) return [];
          return [{
            id: sectionIndex + ':' + claimIndex,
            text: section.heading + ' · ' + claimTypes[claim.type] + ' · ' + claim.text,
          }];
        })
      );
      target.append(approval(3, {
        claims,
        ready: () => Boolean(draft.validation?.passed) && editor?.dataset.dirty !== 'true',
      }));
    }
  }

  function renderExports() {
    const target = byId('ajrExportsBody');
    target.replaceChildren();
    const guided = review.brief.mode === 'guided';
    target.append(node('p', guided ? 'Download the approved guided appraisal materials.' : 'Download the approved academic journal review.', 'ajr-note'));
    const approval = review.approvals?.find(item => item.stage === 3);
    const approvedAt = stamp(approval?.approvedAt);
    if (approvedAt && approval.hash) {
      const receipt = node('div', undefined, 'ajr-subpanel');
      receipt.append(node('h3', 'Approval receipt'), facts([
        ['Approved on', approvedAt],
        ['Review revision', review.revision],
        ['Approved snapshot fingerprint', approval.hash],
      ]));
      target.append(receipt);
    }
    const first = review.brief.output;
    const formats = [...new Set([first, ...Object.keys(exportNames)])].filter(format => Object.hasOwn(exportNames, format));
    target.append(actions(...formats.map(format => {
      const link = node('a', 'Download ' + exportNames[format], format === first ? 'button primary' : 'button');
      link.href = endpoint('/exports/' + encodeURIComponent(format));
      link.download = '';
      return link;
    })));
  }

  function renderManagement() {
    const target = byId('ajrReviewManagement');
    target.replaceChildren();
    target.hidden = false;
    if (review.retry_export) {
      target.append(button('Retry export', () => void work('Preparing the approved files…', async () => {
        accept(await api(endpoint('/jobs'), { method: 'POST', payload: { hash: review.hash, phase: 'export' } }));
      }), { primary: true }));
    }
    const stopped = new Set(['blocked', 'failed', 'cancelled']);
    if (!activeStates.has(review.state) && review.state !== 'draft_intake') {
      const stages = new Set((review.approvals ?? []).map(item => Number(item.stage)));
      if (stopped.has(review.state)) {
        if (stages.has(2) && review.draft) target.append(reviseButton(3));
        if (stages.has(1) && review.evidence?.length) target.append(reviseButton(2));
      }
      if (stopped.has(review.state) || ['awaiting_ajr2', 'awaiting_ajr3', 'completed'].includes(review.state)) {
        target.append(reviseButton(1));
      }
    }
    if (!['completed', 'cancelled'].includes(review.state)) {
      target.append(button('Halt review', () => {
        if (!window.confirm('Halt this review? You can reopen it to revise later.')) return;
        void work('Halting the review…', async () => accept(await api(endpoint('/cancel'), {
          method: 'POST', payload: { hash: review.hash }
        })));
      }));
    }
    if (!activeStates.has(review.state)) {
      target.append(button('Delete review', () => {
        if (!window.confirm('Delete this review, its sources and its exports permanently?')) return;
        void work('Deleting the review…', async () => {
          await api(endpoint('?hash=' + encodeURIComponent(review.hash)), { method: 'DELETE' });
          review = null;
          await showHistory();
        });
      }));
    }
  }

  function renderReview() {
    const state = review.state;
    setVisible('ajrBrief', true);
    setVisible('ajrSources', true);
    setVisible('ajrEvidence', Boolean(review.evidence?.length || ['building_evidence', 'awaiting_ajr2', 'drafting', 'awaiting_ajr3', 'exporting', 'completed'].includes(state)));
    setVisible('ajrDraft', Boolean(review.draft || state === 'drafting'));
    setVisible('ajrExports', state === 'completed');
    byId('ajrReviewHeader').hidden = false;
    byId('ajrReviewTitle').textContent = review.brief.title;
    byId('ajrState').textContent = stateLabels[state] ?? badgeText(state);
    const notice = byId('ajrReviewNotice');
    const messages = [explicitText(review.error), ...(review.warnings ?? []).map(explicitText)].filter(Boolean);
    notice.hidden = !messages.length;
    notice.replaceChildren(...messages.map(message => node('p', message)));
    setStageAnchor(state === 'draft_intake' ? 'ajrBrief' : state === 'completed' ? 'ajrExports'
      : !byId('ajrDraft').hidden ? 'ajrDraft' : !byId('ajrEvidence').hidden ? 'ajrEvidence' : 'ajrSources');
    renderBrief(state === 'draft_intake');
    renderSources(state === 'draft_intake');
    if (!byId('ajrEvidence').hidden) {
      if (state === 'awaiting_ajr2') editEvidence();
      else reviewEvidence();
    }
    if (!byId('ajrDraft').hidden) renderDraft();
    if (state === 'completed') renderExports();
    renderManagement();
  }


  function openStructuredReview() {
    if (inFlight) return;
    review = null;
    structuredId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    selectView('new');
    byId('ajrReviewHeader').hidden = true;
    byId('ajrReviewManagement').hidden = true;
    byId('ajrReviewNotice').hidden = true;
    for (const id of ['ajrSources', 'ajrEvidence', 'ajrDraft', 'ajrExports']) setVisible(id, false);
    renderBrief(true);
    byId('ajrBriefTitle').focus();
  }

  byId('ajrSessionRetry').addEventListener('click', () => void checkSession());
  byId('ajrMyReviews').addEventListener('click', () => {
    if (permitNavigation()) void work('Opening your reviews…', showHistory);
  });
  byId('ajrNewSession').addEventListener('click', () => {
    if (!permitNavigation()) return;
    dirtyForms.clear();
    resetPrompt();
    review = null;
    selectView('mode');
    byId('ajrModeTitle').focus();
  });
  byId('ajrNewReview').addEventListener('click', openStructuredReview);
  byId('ajrAsk').addEventListener('click', () => openPrompt());
  byId('ajrPromptFiles').addEventListener('change', choosePromptFiles);
  byId('ajrAddPromptText').addEventListener('click', () => addPromptText(true));
  for (const name of ['input', 'change']) {
    byId('ajrMain').addEventListener(name, event => {
      const form = event.target.closest('form');
      if (form) dirtyForms.add(form);
    });
  }
  window.addEventListener('beforeunload', event => {
    if (!dirtyForms.size && !inFlight) return;
    event.preventDefault();
    event.returnValue = '';
  });
  byId('ajrPromptForm').addEventListener('submit', event => {
    event.preventDefault();
    if (inFlight || !promptSettings || ['completed', 'processing'].includes(promptSession?.state)) return;
    void work('', async () => {
      byId('ajrPromptFields').disabled = true;
      byId('ajrPromptSubmit').textContent = 'Submitting…';
      try {
        await submitPrompt();
      } catch (error) {
        if (error.code === 'AJR_ASSISTANCE_PROVIDER_CHANGED') await loadPromptSettings();
        throw error;
      } finally {
        byId('ajrPromptProgress').hidden = true;
        byId('ajrPromptSubmit').textContent = 'Submit prompt';
        byId('ajrPromptFields').disabled = promptSession?.state === 'completed';
      }
    }).then(() => {
      if (!byId('ajrError').hidden) byId('ajrError').focus();
    });
  });
  byId('ajrSignOut').addEventListener('click', () => {
    if (!permitNavigation()) return;
    void work('Signing out…', async () => {
      await api('/api/logout', { method: 'POST', payload: {} });
      dirtyForms.clear();
      inFlight = false;
      location.assign('/ajr');
    });
  });
  byId('ajrWorkflow').addEventListener('click', event => {
    const link = event.target.closest('[data-section]');
    if (!link || link.closest('li').hidden) return;
    event.preventDefault();
    const heading = byId(link.dataset.section + 'Title');
    heading.focus();
    heading.closest('section').scrollIntoView({ block: 'start' });
  });

  addPromptText();
  void checkSession();
}
