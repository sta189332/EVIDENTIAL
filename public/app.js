let me=null,currentJob=null,poll=null,sourceRenderKey='',selectionKey='',selectedSourceIds=new Set();
let viewVersion=0,refreshVersion=0,jobStage=null,pendingStage=null;
let citationStyles=[],loadingCitationStyles=false,forkReview=null,referenceRenderKey='';
let accessTimer=null,checkoutPending=false,adminRefundRequestVersion=0;
let billingRefreshVersion=0,referralPending=false;
const subscriptionHash='#subscription';
const referralHash='#referrals';
const initialReferralCode=new URL(location.href).searchParams.get('ref')?.trim()||'';
const referralCodeFormat=/^(?:[A-Z0-9]{6}|[A-F0-9]{16})$/i;
const dollars=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:0});
const creditDollars=new Intl.NumberFormat('en-GB',{style:'currency',currency:'USD'});
const focusLabels={subject:'Subject-focused',authors:'Author-focused'};
const reviewDates=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
const reviewStatuses={
  created:'Awaiting sources',discovering:'Finding sources',verifying:'Verifying sources',
  step_a_ready:'Sources ready',generating_review:'Writing review',review_ready:'Draft ready',
  completed:'Completed',failed:'Needs attention',evidence_insufficient:'More evidence needed',
  verifier_unavailable:'Verification unavailable',reference_blocked:'References need attention'
};
const processingLabels={
  creating:'Creating the research job…',
  forking_review:'Starting a new draft with the approved sources…',
  loading_job:'Opening the research job…',
  loading_jobs:'Loading recent reviews…',
  discovering:'Searching for sources…',
  verifying:'Verifying publication records…',
  preparing_review:'Checking abstracts for the selected sources…',
  generating_review:'Writing the literature review…',
  generating_demo:'Writing the local demo draft…',
  building_references:'Building the reference list…',
  reconnecting:'Waiting for a job status update…'
};
const runningJobStates=new Set(['discovering','verifying','generating_review']);
const $=id=>document.getElementById(id);
const show=(id,value=true)=>$(id).hidden=!value;
const text=(id,value)=>{$(id).textContent=value??'';};
const notify=(message)=>{text('notice',message);show('notice',!!message);if(message)window.scrollTo({top:0,behavior:'smooth'});};
async function api(path,options={}){const headers={'Content-Type':'application/json',...(options.method&&options.method!=='GET'?{'X-CSRF-Token':me?.csrf||''}:{})};const response=await fetch(path,{credentials:'same-origin',...options,headers:{...headers,...options.headers}});const data=await response.json();if(!response.ok)throw new Error(data.error?.message||'Request failed.');return data;}
function renderProcessing(){
  const stage=pendingStage??jobStage;
  const label=stage?processingLabels[stage]:'';
  show('processingBanner',!!label);
  if($('processingLabel').textContent!==label){
    text('processingLabel',label);
    text('processingStatus',label);
  }
}
function setTab(tab,{jobId=null,stage=null}={}){
  viewVersion++;
  clearTimeout(poll);
  currentJob=jobId;
  pendingStage=null;
  jobStage=stage;
  const onReferrals=tab==='referrals';
  show('workspaceHero',!onReferrals);
  show('workspaceView',!onReferrals);
  show('referralAccount',onReferrals);
  show('newView',tab==='new');
  show('jobsView',tab==='jobs');
  show('detailView',false);
  show('subscriptionView',tab==='subscription');
  if(tab!=='subscription'&&!onReferrals&&[subscriptionHash,referralHash].includes(location.hash)){
    const url=new URL(location.href);
    url.hash='';
    history.replaceState(history.state,'',url);
  }
  for(const [id,active] of [['newTab',tab==='new'],['jobsTab',tab==='jobs'],['subscriptionTab',tab==='subscription']]){
    $(id).classList.toggle('active',active);
    if(active)$(id).setAttribute('aria-current','page');
    else $(id).removeAttribute('aria-current');
  }
  const referralTab=$('referralTab');
  if(onReferrals)referralTab?.setAttribute('aria-current','page');
  else referralTab?.removeAttribute('aria-current');
  renderProcessing();
}
function billingAccess(){
  return me?.billing?.access;
}
function expiryTime(access){
  return access?.expires_at?new Date(access.expires_at).getTime():Infinity;
}
function canStartReview(){
  const access=billingAccess();
  return !access||access.can_start&&expiryTime(access)>Date.now();
}
function canExportReview(){
  const access=billingAccess();
  return !access||access.can_export&&expiryTime(access)>Date.now();
}
function canRegenerateReview(){
  const access=billingAccess();
  return !access||['paid','admin'].includes(access.kind)&&canExportReview();
}
function accessCopy(){
  const billing=me.billing;
  const access=billing.access;
  const pack=billing.packs.find(item=>item.id===access.pack_id);
  const expires=expiryTime(access);
  const allowance=Number.isInteger(access.reviews_remaining)
    ? `${access.reviews_remaining} of ${access.review_limit||2} reviews remaining.`
    : '';
  if(billing.admin){
    return pack
      ? ['Administrator access',`${pack.label} selected. Access has no time limit.`]
      : ['Administrator access','Choose a pack to start reviewing.'];
  }
  if(access.kind==='paid'&&expires>Date.now()){
    const ends=Number.isFinite(expires)?` Current access period ends ${reviewDates.format(expires)}.`:'';
    return [pack?.label||'Subscription active',(allowance||'Your subscription is active.')+ends];
  }
  if(access.kind==='trial'&&expires>Date.now()){
    const ends=Number.isFinite(expires)?` Ends ${reviewDates.format(expires)}.`:'';
    return ['Free trial',(allowance||'Your trial is active.')+ends];
  }
  return ['Subscription required','Choose a pack to start another review or download a completed review.'];
}
function renderDownloadAccess(){
  const canExport=canExportReview();
  show('reviewDownloadActions',canExport);
  show('reviewSubscribeActions',!canExport);
  if(!canExport){
    $('downloadDocx').removeAttribute('href');
    $('downloadTex').removeAttribute('href');
  }
}
function renderBilling(){
  clearTimeout(accessTimer);
  const billing=me?.billing;
  show('subscriptionTab',!!billing);
  show('accessBanner',!!billing);
  const canStart=canStartReview();
  show('jobForm',canStart);
  show('newReviewAccess',!canStart);
  renderDownloadAccess();
  if(!billing)return;

  const [label,detail]=accessCopy();
  text('accessLabel',label);
  text('accessDetail',detail);
  text('newReviewAccessMessage',billing.access.kind==='paid'&&!billing.access.can_start
    ? 'You have used the reviews available in your current access period.'
    : detail);
  text('accessSubscription',billing.admin?'Manage access':'View subscription');
  text('newReviewSubscription',billing.admin?'Choose a pack':'View subscription packs');
  text('subscriptionTitle',billing.admin?'Access packs':'Subscription');
  text('subscriptionIntro',billing.admin?'Choose a pack. Your administrator access has no charge or time limit.':`${label}. ${detail}`);
  show('checkoutAvailability',!billing.admin&&!billing.checkout_available);
  show('checkoutTestMode',billing.checkout_mode==='test');
  show('referralLinked',!billing.admin&&billing.packs.some(pack=>pack.first_purchase_discount>0));
  show('refundActions',!billing.admin&&(!!billing.refund_eligible||!!billing.refund_requested));
  show('requestRefund',!!billing.refund_eligible&&!billing.refund_requested);
  text('refundStatus',billing.refund_requested
    ? 'Your refund request is pending.'
    : 'Your current monthly pack is within its seven-day money-back period.');
  renderRenewal(billing);
  show('adminRefunds',billing.admin);
  renderPacks(billing);
  renderReferral(billing.referral);

  const remaining=expiryTime(billing.access)-Date.now();
  if(Number.isFinite(remaining)&&remaining>0){
    accessTimer=setTimeout(renderBilling,Math.min(remaining+100,2_147_483_647));
  }
}
function renderRenewal(billing){
  const state=billing.renewal_state;
  const due=billing.renewal_due_at?Date.parse(billing.renewal_due_at):NaN;
  const dueLabel=Number.isFinite(due)?` Next charge: ${reviewDates.format(due)}.`:'';
  const active=billing.access.kind==='paid'&&expiryTime(billing.access)>Date.now();
  const status={
    active:`Your card will be charged every 30 days until you cancel.${dueLabel}`,
    cancelled:`Automatic renewal is cancelled.${active?' You can use your pack until the current access period ends.':''}`,
    failed:'The last renewal payment failed. You can choose a pack to restore access.'
  };
  const message=state&&Object.hasOwn(status,state)?status[state]
    :active&&billing.access.pack_id==='monthly'?'Automatic renewal is unavailable for this payment.':'';
  show('renewalActions',!billing.admin&&!!message);
  show('cancelRenewal',state==='active');
  text('renewalStatus',message);
}
function renderPacks(billing){
  const hasCurrentPack=billing.access.kind==='paid'&&expiryTime(billing.access)>Date.now();
  const cards=(billing.packs||[]).map(pack=>{
    const article=document.createElement('article');
    article.className='subscription-pack';
    const title=document.createElement('h3');
    title.textContent=pack.label;
    const price=document.createElement('p');
    price.className='pack-price';
    price.textContent=dollars.format(pack.price_usd_cents/100);
    const description=document.createElement('p');
    description.className='pack-duration';
    description.textContent=`${pack.duration_days} days of access · ${pack.recurring?'Card charged every 30 days until cancelled':'One payment'}`;
    const details=document.createElement('ul');
    const benefits=[
      'Two literature reviews',
      pack.guarantee_days?`${pack.guarantee_days}-day money-back guarantee`:'No money-back guarantee',
      `${dollars.format(pack.reward_usd_cents/100)} referral reward per person`
    ];
    if(!billing.admin&&Number.isFinite(pack.checkout_amount_minor)&&pack.checkout_amount_minor<pack.price_usd_cents){
      benefits.push(`${dollars.format(pack.checkout_amount_minor/100)} due today after discounts`);
    }
    for(const line of benefits){
      const item=document.createElement('li');
      item.textContent=line;
      details.append(item);
    }
    const selected=billing.admin&&pack.id===billing.access.pack_id;
    const actionLabel=billing.admin?(selected?'Selected':'Select pack')
      :hasCurrentPack?'Available after this period'
      :billing.renewal_state==='active'?'Automatic renewal scheduled'
      :billing.checkout_mode==='test'?'Open Paystack test checkout':'Continue to Paystack';
    const action=button(actionLabel,()=>selectPack(pack));
    action.disabled=checkoutPending||selected||(!billing.admin&&(!billing.checkout_available||hasCurrentPack||billing.renewal_state==='active'));
    action.classList.add('primary');
    action.setAttribute('aria-label',`${action.textContent} for ${pack.label}`);
    article.classList.toggle('pack-selected',selected);
    article.append(title,price,description,details,action);
    return article;
  });
  $('subscriptionPacks').replaceChildren(...cards);
}
function renderReferral(referral){
  if(!referral?.code)return;
  $('myReferralCode').value=referral.code;
  const link=new URL('/',location.origin);
  link.searchParams.set('ref',referral.code);
  $('myReferralLink').value=link.href;
  text('referralPendingCredit',creditDollars.format((referral.pending_usd_cents??0)/100));
  text('referralBalance',creditDollars.format((referral.available_usd_cents??0)/100));
  text('referralUsedCredit',creditDollars.format((referral.used_usd_cents??0)/100));

  const field=$('referrerCode');
  const locked=!!referral.referred_by||!referral.can_record;
  field.disabled=locked||referralPending;
  $('recordReferralButton').disabled=field.disabled;
  if(referral.referred_by){
    field.value=referral.referred_by;
    referralFeedback('referralRecordState','Your permanent referral is recorded.');
  }else if(locked){
    referralFeedback('referralRecordState','Referral recording closes after your first subscription.');
  }
}
function referralFeedback(id,message=''){
  text(id,message);
  show(id,!!message);
}
async function copyReferral(fieldId,kind){
  const field=$(fieldId);
  if(!field.value)return;
  try{
    await navigator.clipboard.writeText(field.value);
    referralFeedback('referralFeedback',`Referral ${kind} copied.`);
  }catch{
    field.select();
    referralFeedback('referralFeedback',`Copy the selected ${kind} to share it.`);
  }
}
async function recordReferral(event){
  event.preventDefault();
  const field=$('referrerCode');
  const referral=me?.billing?.referral;
  if(!referral?.can_record||referralPending||field.disabled)return;
  const code=field.value.trim().toUpperCase();
  if(!referralCodeFormat.test(code)){
    referralFeedback('referralRecordState','Enter a valid referral code.');
    return;
  }
  referralPending=true;
  renderReferral(referral);
  referralFeedback('referralRecordState','Recording referral…');
  try{
    const {billing}=await api('/api/billing/referral',{method:'POST',body:JSON.stringify({code})});
    billingRefreshVersion++;
    me={...me,billing};
    renderBilling();
    const url=new URL(location.href);
    if(url.searchParams.has('ref')){
      url.searchParams.delete('ref');
      history.replaceState(history.state,'',url);
    }
  }catch(error){
    referralFeedback('referralRecordState',error.message);
    await refreshBilling().catch(()=>{});
  }finally{
    referralPending=false;
    renderReferral(me?.billing?.referral);
  }
}
function paymentFeedback(message=''){
  text('paymentFeedback',message);
  show('paymentFeedback',!!message);
}
async function refreshBilling(){
  const version=++billingRefreshVersion;
  const account=await api('/api/me');
  if(version!==billingRefreshVersion)return;
  if(!account.user||!account.billing)throw new Error('Sign in to see your subscription.');
  me={...me,billing:account.billing,csrf:account.csrf};
  renderBilling();
}
function openSubscription({refresh=true,focus=true}={}){
  if(!me?.billing)return;
  clearFork();
  setTab('subscription');
  const url=new URL(location.href);
  url.hash=subscriptionHash;
  history.replaceState(history.state,'',url);
  if(focus)$('subscriptionTitle').focus();
  if(refresh)void refreshBilling().catch(error=>paymentFeedback(error.message));
  if(me.billing.admin)void loadAdminRefunds();
}
function openReferrals({refresh=true}={}){
  if(!me?.billing?.referral?.code)return;
  clearFork();
  setTab('referrals');
  const url=new URL(location.href);
  url.hash=referralHash;
  history.replaceState(history.state,'',url);
  $('referralTitle').focus();
  if(refresh)void refreshBilling().catch(error=>referralFeedback('referralRecordState',error.message));
}
async function selectPack(pack){
  const billing=me?.billing;
  if(!billing||checkoutPending)return;
  if(!billing.admin&&pack.recurring){
    const price=dollars.format(pack.price_usd_cents/100);
    const timing=`After today's payment, Paystack will charge your card ${price} every 30 days until you cancel. Continue to checkout?`;
    if(!window.confirm(billing.checkout_mode==='test'?`Paystack test mode. ${timing}`:timing))return;
  }
  checkoutPending=true;
  paymentFeedback();
  renderPacks(billing);
  const pack_id=pack.id;
  try{
    if(billing.admin){
      await api('/api/billing/admin/pack',{method:'POST',body:JSON.stringify({pack_id})});
      await refreshBilling();
      paymentFeedback(`${pack.label} selected. You can start a review now.`);
      return;
    }
    const {authorization_url}=await api('/api/billing/checkout',{
      method:'POST',
      body:JSON.stringify({pack_id,...(pack.recurring?{accept_renewal:true}:{})})
    });
    const destination=new URL(authorization_url);
    if(destination.origin!=='https://checkout.paystack.com')throw new Error('Could not open Paystack checkout.');
    location.assign(destination);
  }catch(error){
    paymentFeedback(error.message);
  }finally{
    checkoutPending=false;
    renderPacks(me.billing);
  }
}
async function cancelRenewal(){
  const control=$('cancelRenewal');
  if(control.disabled||me?.billing?.renewal_state!=='active')return;
  if(!window.confirm('Cancel automatic renewal? Your current access period will continue.'))return;
  control.disabled=true;
  paymentFeedback();
  try{
    await api('/api/billing/cancel-renewal',{method:'POST',body:'{}'});
    await refreshBilling();
  }catch(error){
    paymentFeedback(error.message);
  }finally{
    control.disabled=false;
  }
}
async function requestRefund(){
  const control=$('requestRefund');
  if(control.disabled||!me?.billing?.refund_eligible)return;
  control.disabled=true;
  paymentFeedback();
  try{
    await api('/api/billing/refund-request',{method:'POST',body:'{}'});
    await refreshBilling();
    paymentFeedback('Your refund request was submitted. Automatic renewal is cancelled.');
  }catch(error){
    paymentFeedback(error.message);
  }finally{
    control.disabled=false;
  }
}
async function loadAdminRefunds(){
  if(!me?.billing?.admin)return;
  const version=++adminRefundRequestVersion;
  const list=$('adminRefundList');
  list.setAttribute('aria-busy','true');
  list.replaceChildren();
  text('adminRefundStatus','Loading refund requests…');
  show('reloadAdminRefunds',false);
  try{
    const {refunds}=await api('/api/billing/admin/refunds');
    if(version!==adminRefundRequestVersion)return;
    const states={requested:'Awaiting approval',sending:'Awaiting Paystack confirmation',submitted:'Submitted to Paystack',failed:'Refund failed',processed:'Refund completed'};
    const rows=refunds.map(refund=>{
      const row=document.createElement('li');
      row.className='job-card';
      const details=document.createElement('div');
      const title=document.createElement('h4');
      title.textContent=refund.email;
      const summary=document.createElement('p');
      const when=refund.refund_requested_ms?reviewDates.format(refund.refund_requested_ms):'';
      summary.textContent=[dollars.format(refund.amount/100),states[refund.refund_state]||'Check status',when].filter(Boolean).join(' · ');
      const reference=document.createElement('p');
      reference.textContent=`Payment reference ${refund.reference}`;
      details.append(title,summary,reference);
      row.append(details);
      if(['requested','failed'].includes(refund.refund_state)){
        const label=refund.refund_state==='failed'?'Retry refund':'Approve refund';
        const approve=button(label,control=>approveRefund(refund,control));
        approve.setAttribute('aria-label',`${label} for ${refund.email}`);
        row.append(approve);
      }
      return row;
    });
    list.replaceChildren(...rows);
    text('adminRefundStatus',rows.length?'':'No refund requests.');
  }catch(error){
    if(version!==adminRefundRequestVersion)return;
    text('adminRefundStatus',error.message);
    show('reloadAdminRefunds');
  }finally{
    if(version===adminRefundRequestVersion)list.setAttribute('aria-busy','false');
  }
}
async function approveRefund(refund,control){
  if(control.disabled||!me?.billing?.admin)return;
  const amount=dollars.format(refund.amount/100);
  const mode=me.billing.checkout_mode==='test'?'This is a test refund. ':'';
  if(!window.confirm(`${mode}Send a ${amount} refund for ${refund.email} to Paystack?`))return;
  control.disabled=true;
  paymentFeedback();
  try{
    await api('/api/billing/admin/refund',{method:'POST',body:JSON.stringify({reference:refund.reference})});
    paymentFeedback('Refund sent to Paystack.');
  }catch(error){
    paymentFeedback(error.message);
  }finally{
    await loadAdminRefunds();
  }
}
function showPaymentReturn(){
  if(!me?.billing)return;
  const url=new URL(location.href);
  const outcome=url.searchParams.get('billing');
  const prefill=!outcome&&me.billing.referral?.can_record&&referralCodeFormat.test(initialReferralCode);
  if(prefill)$('referrerCode').value=initialReferralCode.toUpperCase();
  if(!outcome&&(url.hash===referralHash||!url.hash&&prefill)){
    openReferrals({refresh:false});
    return;
  }
  if(!outcome&&url.hash!==subscriptionHash&&!(me.billing.admin&&!me.billing.access.pack_id))return;
  const messages={
    success:me.billing.access.kind==='paid'
      ? 'Payment confirmed. Your subscription is active.'
      : 'Checking your payment. Refresh this page if your access does not update.',
    pending:'Paystack has not confirmed the payment yet. Refresh this page to check again.',
    failed:'Paystack could not confirm the payment. You can try again.'
  };
  if(outcome){
    if(Object.hasOwn(messages,outcome))paymentFeedback(messages[outcome]);
    url.searchParams.delete('billing');
    history.replaceState(history.state,'',url);
  }
  openSubscription({refresh:false,focus:false});
}
function accountAvatar(user){
  const name=(user.name||user.email||'Google account').trim()||'Google account';
  const avatar=document.createElement('span');
  avatar.className='account-avatar';
  avatar.setAttribute('role','img');
  avatar.setAttribute('aria-label',name);
  avatar.title=name;

  const initials=document.createElement('span');
  initials.textContent=name.split(/\s+/,2).map(word=>[...word][0]).join('').toUpperCase();
  initials.setAttribute('aria-hidden','true');
  avatar.append(initials);
  if(user.picture){
    const photo=document.createElement('img');
    photo.alt='';
    photo.referrerPolicy='no-referrer';
    photo.decoding='async';
    photo.hidden=true;
    photo.addEventListener('load',()=>{
      initials.hidden=true;
      photo.hidden=false;
    },{once:true});
    photo.addEventListener('error',()=>photo.remove(),{once:true});
    avatar.append(photo);
    photo.src=user.picture;
  }
  return avatar;
}
async function refreshMe(){
  me=await api('/api/me');
  show('sessionCheck',false);
  show('signedIn',!!me.user);
  show('signedOut',!me.user);
  $('googleLogin').disabled=!me.google_configured;
  show('googleUnavailable',!me.google_configured);
  $('account').replaceChildren();
  if(!me.user){
    showGoogleSignInFeedback();
    return;
  }

  if(me.billing?.referral?.code){
    const referral=button('Referral',()=>openReferrals());
    referral.id='referralTab';
    referral.className='button referral-button';
    referral.type='button';
    referral.setAttribute('aria-controls','referralAccount');
    $('account').append(referral);
  }
  const signOut=button('Sign out',async control=>{
    control.disabled=true;
    try{
      await api('/api/logout',{method:'POST'});
      show('signedIn',false);
      location.reload();
    }catch(error){
      control.disabled=false;
      notify(error.message);
    }
  });
  signOut.className='text-button';
  $('account').append(accountAvatar(me.user),signOut);
  renderBilling();
  showPaymentReturn();
  void loadCitationStyles();
}
async function checkSession(){
  text('sessionMessage','Checking your sign-in…');
  show('retrySession',false);
  try{await refreshMe();}
  catch{
    text('sessionMessage','The app could not check your sign-in.');
    show('retrySession');
  }
}
function showGoogleSignInFeedback(){
  const url=new URL(location.href);
  const status=url.searchParams.get('auth');
  const messages={
    google_cancelled:'Google sign-in was cancelled. Choose Continue with Google to try again.',
    google_failed:'Google sign-in could not finish. Choose Continue with Google to try again.',
    google_unavailable:'Google sign-in is unavailable right now.'
  };
  if(!Object.hasOwn(messages,status))return;
  text('authError',messages[status]);
  show('authError');
  url.searchParams.delete('auth');
  history.replaceState(history.state,'',url);
}
function fillSelect(select,entries){
  const options=entries.map(({id,label})=>{
    const option=document.createElement('option');
    option.value=id;
    option.textContent=label;
    return option;
  });
  select.replaceChildren(...options);
}
function citationSelection(params){
  const name=String(params.citation_style||'apa').trim().toLowerCase();
  const legacyApa=/^apa\s+([67])$/.exec(name);
  return {styleId:legacyApa?'apa':name,editionId:String(params.citation_version||legacyApa?.[1]||'')};
}
function setCitationEdition(editionId){
  const fields=$('jobForm').elements;
  const style=citationStyles.find(entry=>entry.id===fields.citation_style.value);
  if(!style)return;
  fillSelect(fields.citation_version,style.editions);
  fields.citation_version.value=style.editions.some(edition=>edition.id===editionId)?editionId:style.defaultEdition;
}
function setCitationSelection(params){
  if(!citationStyles.length)return;
  const {styleId,editionId}=citationSelection(params);
  const style=citationStyles.find(entry=>entry.id===styleId)||citationStyles[0];
  $('jobForm').elements.citation_style.value=style.id;
  setCitationEdition(editionId);
}
async function loadCitationStyles(){
  if(citationStyles.length||loadingCitationStyles)return;
  loadingCitationStyles=true;
  const fields=$('jobForm').elements;
  show('citationStylesError',false);
  fillSelect(fields.citation_style,[{id:'',label:'Loading citation styles…'}]);
  fillSelect(fields.citation_version,[{id:'',label:'Loading editions…'}]);
  try{
    const {styles}=await api('/api/citation-styles');
    if(!styles?.length)throw new Error('No citation styles are available.');
    citationStyles=styles;
    fillSelect(fields.citation_style,styles);
    setCitationSelection(forkReview?.source.params??{});
  }catch{
    citationStyles=[];
    fillSelect(fields.citation_style,[{id:'',label:'Citation styles unavailable'}]);
    fillSelect(fields.citation_version,[{id:'',label:'Editions unavailable'}]);
    show('citationStylesError');
  }finally{loadingCitationStyles=false;}
}
function readReviewSettings(f){
  return {
    citation_style:f.get('citation_style'),
    citation_version:f.get('citation_version'),
    review_focus:f.get('review_focus'),
    writing_language:f.get('writing_language'),
    output_format:f.get('output_format'),
    subsections:f.has('subsections'),
    additional_constraints:f.get('additional_constraints'),
    paragraph_min_words:f.get('paragraph_min_words')?Number(f.get('paragraph_min_words')):null,
    paragraph_max_words:f.get('paragraph_max_words')?Number(f.get('paragraph_max_words')):null
  };
}
function newJobParams(f){
  const {paragraph_min_words,paragraph_max_words,...settings}=readReviewSettings(f);
  const range=paragraph_min_words===null?{}:{paragraph_min_words,paragraph_max_words};
  return {
    ...settings,...range,
    topic:f.get('topic'),discipline:f.get('discipline'),study_type:f.get('study_type'),data_type:f.get('data_type'),context:f.get('context'),
    from_year:Number(f.get('from_year')),to_year:Number(f.get('to_year')),waive_window:f.has('waive_window'),waiver_reason:f.get('waiver_reason'),
    n_requested:Number(f.get('n_requested')),target_tier:f.get('target_tier'),step_a_table:f.has('step_a_table'),
    expanded_metadata_audit:f.has('expanded_metadata_audit'),expanded_substantive_audit:f.has('expanded_substantive_audit'),start_discovery:!f.has('start_from_json')
  };
}
function validateParagraphRange(){
  const {paragraph_min_words:min,paragraph_max_words:max}=$('jobForm').elements;
  const reversed=min.value&&max.value&&min.valueAsNumber>max.valueAsNumber;
  min.setCustomValidity(!min.value&&max.value?'Enter a minimum word count.':'');
  max.setCustomValidity(min.value&&!max.value?'Enter a maximum word count.':'');
  if(reversed)max.setCustomValidity('The maximum word count must be at least the minimum.');
}
function setReviewSettings(params){
  const fields=$('jobForm').elements;
  setCitationSelection(params);
  fields.review_focus.value=params.review_focus||'subject';
  fields.writing_language.value=params.writing_language||'en-GB';
  fields.output_format.value=params.output_format||'docx';
  fields.subsections.checked=!!params.subsections;
  fields.additional_constraints.value=params.additional_constraints||'';
  fields.paragraph_min_words.value=params.paragraph_min_words??'';
  fields.paragraph_max_words.value=params.paragraph_max_words??'';
  validateParagraphRange();
}
function updateResearchControls(){
  const fields=$('jobForm').elements;
  const fork=!!forkReview;
  show('researchSettings',!fork);
  for(const input of $('researchSettings').querySelectorAll('input, select'))input.disabled=fork;
  show('waiverWrap',fields.waive_window.checked);
  fields.from_year.disabled=fork||fields.waive_window.checked;
  fields.to_year.disabled=fork||fields.waive_window.checked;
}
function renderForkForm(){
  const source=forkReview?.source;
  updateResearchControls();
  show('forkSummary',!!source);
  show('writingSettingsTitle',!source);
  show('newJobNote',!source);
  show('cancelFork',!!source);
  text('newViewTitle',source?'New draft with approved sources':'Research parameters');
  text('newViewStage',source?'Step B':'Step A');
  text('createJob',source?'Start new draft':'Create research job');
  if(source)text('forkSummary',`${source.params.topic} · Reusing ${source.approved_sources.length} approved sources`);
}
function startFork(source){
  if(pendingStage||jobStage||!canStartReview())return;
  const previousSettings=forkReview?.previousSettings??readReviewSettings(new FormData($('jobForm')));
  forkReview={source,previousSettings};
  setReviewSettings(source.params);
  setTab('new');
  renderForkForm();
  notify('');
  $('newViewTitle').focus();
}
function clearFork(){
  if(!forkReview)return;
  const {previousSettings}=forkReview;
  forkReview=null;
  setReviewSettings(previousSettings);
  renderForkForm();
}
function reviewSettingsSummary(params){
  const {styleId,editionId}=citationSelection(params);
  const style=citationStyles.find(entry=>entry.id===styleId);
  const edition=style?.editions.find(entry=>entry.id===(editionId||style.defaultEdition));
  const citation=[style?.label||styleId.toUpperCase(),edition?.label||editionId].filter(Boolean).join(' ');
  const settings=[citation,focusLabels[params.review_focus]||focusLabels.subject,params.output_format==='latex'?'LaTeX':'Microsoft Word'];
  if(params.writing_language)settings.push(params.writing_language==='en-GB'?'British English':'American English');
  if(params.paragraph_min_words&&params.paragraph_max_words)settings.push(`${params.paragraph_min_words}–${params.paragraph_max_words} words per paragraph`);
  return settings.join(' · ');
}
function reviewTime(value){
  const recorded=new Date(value);
  const date=document.createElement('time');
  if(!value||Number.isNaN(recorded.getTime())){
    date.textContent='Date unavailable';
    return date;
  }
  date.dateTime=recorded.toISOString();
  date.textContent=reviewDates.format(recorded);
  return date;
}
function reviewHistoryCard(review){
  const card=document.createElement('li');
  card.className='job-card';
  const summary=document.createElement('div');
  const title=document.createElement('h3');
  title.id=`history-${review.id}-title`;
  title.textContent=review.params.topic;
  const status=document.createElement('span');
  status.className='badge';
  status.textContent=reviewStatuses[review.state]||review.state.replaceAll('_',' ');
  const metadata=document.createElement('p');
  metadata.id=`history-${review.id}-date`;
  metadata.className='history-date';
  metadata.append('Created ',reviewTime(review.created_at));
  summary.append(title,metadata,status);
  const open=button('Open review',()=>openJob(review.id));
  open.setAttribute('aria-describedby',`${title.id} ${metadata.id}`);
  card.append(summary,open);
  return card;
}
async function loadHistory(){
  setTab('jobs',{stage:'loading_jobs'});
  const view=viewVersion;
  const list=$('jobsList');
  list.replaceChildren();
  list.setAttribute('aria-busy','true');
  show('historyEmpty',false);
  show('historyError',false);
  notify('');
  try{
    const {jobs}=await api('/api/jobs');
    if(view!==viewVersion)return;
    list.replaceChildren(...jobs.slice(0,5).map(reviewHistoryCard));
    show('historyEmpty',!jobs.length);
  }catch{
    if(view===viewVersion)show('historyError');
  }finally{
    if(view===viewVersion){
      list.setAttribute('aria-busy','false');
      jobStage=null;
      renderProcessing();
    }
  }
}
function button(label,click){const b=document.createElement('button');b.className='button';b.textContent=label;b.onclick=()=>click(b);return b;}
function renderSources(data){
  const scope=`source-selection:${data.job.id}:${data.job.source_revision}`;
  if(selectionKey!==scope){selectionKey=scope;try{selectedSourceIds=new Set(JSON.parse(sessionStorage.getItem(scope)||'[]'));}catch{selectedSourceIds=new Set();}}
  const eligible=new Set(data.sources.filter(s=>s.verification_level==='fully_metadata_verified').map(s=>s.id));
  selectedSourceIds=new Set([...selectedSourceIds].filter(id=>eligible.has(id)));
  const count=()=>text('selectionStatus',data.job.state==='step_a_ready'?`${selectedSourceIds.size} source${selectedSourceIds.size===1?'':'s'} selected. Your choices stay selected while this page updates.`:data.job.approved_sources?.length?`${data.job.approved_sources.length} source${data.job.approved_sources.length===1?'':'s'} approved.`:'');
  count();
  const signature=JSON.stringify([data.job.id,data.job.source_revision,data.job.state,data.job.params.step_a_table,data.sources.map(s=>[s.id,s.title,s.verification_level,s.evidence_level,s.approved])]);
  if(signature===sourceRenderKey)return;
  sourceRenderKey=signature;
  const box=$('sourcesList');box.replaceChildren();
  for(const s of data.sources){
    const card=document.createElement('label');card.className='source-card';
    const check=document.createElement('input');check.type='checkbox';check.value=s.id;
    check.disabled=s.verification_level!=='fully_metadata_verified'||data.job.state!=='step_a_ready';
    check.checked=data.job.state==='step_a_ready'?selectedSourceIds.has(s.id):s.approved;
    check.onchange=()=>{if(check.checked)selectedSourceIds.add(s.id);else selectedSourceIds.delete(s.id);sessionStorage.setItem(scope,JSON.stringify([...selectedSourceIds]));count();};
    const details=document.createElement('div');const title=document.createElement('strong');title.textContent=s.title;
    const meta=document.createElement('span');meta.textContent=`${s.author} · ${s.year||'Year unknown'} · ${s.journal||'Venue unknown'} · DOI ${s.doi}`;
    const status=document.createElement('small');status.textContent=`Publication check: ${s.verification_level.replaceAll('_',' ')} · Evidence: ${s.evidence_level.replaceAll('_',' ')}`;
    details.append(title,meta,status);card.append(check,details);box.append(card);
  }
  if(data.job.params.step_a_table){const table=document.createElement('table');table.className='step-a-table';const heading=document.createElement('tr');for(const name of ['Title','Author','Year','DOI','Check']){const th=document.createElement('th');th.textContent=name;heading.append(th);}table.append(heading);for(const s of data.sources){const row=document.createElement('tr');for(const value of [s.title,s.author,s.year,s.doi,s.verification_level.replaceAll('_',' ')]){const cell=document.createElement('td');cell.textContent=value;row.append(cell);}table.append(row);}box.append(table);}
  text('audit',JSON.stringify(data.sources,null,2));
}
function scheduleJobPoll(view){
  poll=setTimeout(async()=>{
    if(view!==viewVersion)return;
    try{if(!pendingStage)await refreshJob(false);}catch{/* Keep checking until the job view closes. */}
    if(view===viewVersion)scheduleJobPoll(view);
  },5000);
}
async function openJob(id,stage='loading_job'){
  setTab('detail',{jobId:id,stage});
  const view=viewVersion;
  try{
    await refreshJob();
    if(view===viewVersion&&!$('detailView').hidden)$('detailTitle').focus();
  }
  catch(error){if(view===viewVersion)notify(error.message);}
  finally{if(view===viewVersion)scheduleJobPoll(view);}
}
const postJob=(id,action,payload={})=>api(`/api/jobs/${id}/${action}`,{method:'POST',body:JSON.stringify(payload)});
async function runJobAction(control,stage,sendRequest){
  if(!currentJob||pendingStage||jobStage)return;
  const id=currentJob,view=viewVersion;
  refreshVersion++;
  pendingStage=stage;
  control.disabled=true;
  notify('');
  renderProcessing();

  let actionError;
  try{await sendRequest(id);}catch(error){actionError=error;}
  try{
    if(view===viewVersion)await refreshJob();
  }catch(error){
    actionError??=error;
    if(view===viewVersion&&!jobStage){jobStage='reconnecting';}
  }finally{
    control.disabled=false;
    if(view===viewVersion){
      pendingStage=null;
      renderProcessing();
      if(actionError)notify(actionError.message);
    }
  }
}
function jobActionButton(label,stage,action,payload){
  return button(label,control=>runJobAction(control,stage,id=>postJob(id,action,payload)));
}
function renderReferences(review){
  text('referenceHeading',`Step C · ${review.reference_heading||'References'}`);
  const key=JSON.stringify([review.references,review.reference_entries]);
  if(key===referenceRenderKey)return;
  referenceRenderKey=key;
  const entries=review.reference_entries;
  if(!entries?.length){
    text('referencesBody',review.references);
    return;
  }
  const marks={italic:'em',bold:'strong',sup:'sup',sub:'sub'};
  const paragraphs=entries.map(entry=>{
    const paragraph=document.createElement('p');
    paragraph.className='reference-entry';
    for(const run of entry){
      let node=document.createTextNode(run.text);
      for(const [attribute,tag] of Object.entries(marks)){
        if(!run[attribute])continue;
        const wrapper=document.createElement(tag);
        wrapper.append(node);
        node=wrapper;
      }
      paragraph.append(node);
    }
    return paragraph;
  });
  $('referencesBody').replaceChildren(...paragraphs);
}
async function refreshJob(loud=true){
  const requestedJob=currentJob,view=viewVersion,request=++refreshVersion;
  const isLatest=()=>view===viewVersion&&request===refreshVersion;
  let data;
  try{data=await api(`/api/jobs/${requestedJob}`);}
  catch(error){
    if(isLatest()&&jobStage){jobStage='reconnecting';renderProcessing();}
    throw error;
  }
  if(!isLatest())return;
  const j=data.job;
  jobStage=runningJobStates.has(j.state)?j.state:null;
  renderProcessing();
  show('detailView');
  text('detailTitle',j.params.topic);
  text('statusBadge',reviewStatuses[j.state]||j.state.replaceAll('_',' '));
  $('detailSummary').replaceChildren('Created ',reviewTime(j.created_at),` · ${data.sources.length} source records · Source revision ${j.source_revision}`);
  text('detailReviewSettings',reviewSettingsSummary(j.params));
  text('jobError',j.error||'');
  show('jobError',!!j.error);
  const actions=$('detailActions');
  actions.replaceChildren();
  if(j.state==='failed'&&j.approved_sources?.length){
    if(!j.review_revision||canRegenerateReview()){
      actions.append(jobActionButton('Retry review writing','generating_review','regenerate-review'));
    }
  }else if(['verifier_unavailable','failed'].includes(j.state)&&data.sources.length){
    actions.append(jobActionButton('Retry verification','verifying','retry-verification'));
  }
  if(j.state==='reference_blocked')actions.append(jobActionButton('Retry references','building_references','retry-references'));
  if(me?.demo_writer&&j.approved_sources?.length&&['failed','evidence_insufficient','review_ready'].includes(j.state)){
    actions.append(jobActionButton('Generate local demo draft','generating_demo','demo-review'));
  }
  if(['step_a_ready','evidence_insufficient'].includes(j.state)&&j.params.n_requested<30){
    const next=Math.min(30,Math.max(12,j.params.n_requested*2));
    actions.append(jobActionButton(`Find more sources (raise maximum to ${next})`,'discovering','expand-sources',{n_requested:next}));
  }
  if(j.state==='completed'&&j.approved_sources?.length&&canStartReview()){
    actions.append(button('Draft again with these sources',()=>startFork(j)));
  }
  const eligible=data.sources.filter(s=>s.verification_level==='fully_metadata_verified');const withAbstract=eligible.filter(s=>s.abstract?.length>=80);text('sourceGuidance',`This pilot needs at least two fully verified sources with accessible abstracts. This list has ${eligible.length} fully verified source${eligible.length===1?'':'s'}; ${withAbstract.length} already ${withAbstract.length===1?'has':'have'} an accessible abstract. Source maximum: ${j.params.n_requested}.`);
  show('sourceSection',data.sources.length>0);renderSources(data);show('approveSources',j.state==='step_a_ready');show('showAudit',data.sources.length>0);show('importSection',!j.approved_sources?.length&&['created','failed','verifier_unavailable','step_a_ready'].includes(j.state));
  const review=data.review;
  show('reviewSection',!!review);
  if(review){
    show('demoNotice',review.demo);
    $('approveReview').textContent=review.demo?'Approve demo and build references':'Approve review and build references';
    $('regenerateReview').textContent=review.demo?'Generate live review':'Generate another draft';
    $('reviewBody').lang=j.params.writing_language||'en';
    text('reviewBody',review.body);
    const counts=review.paragraph_word_counts;
    show('paragraphWordCounts',!!counts?.length);
    if(counts?.length){
      const labels=counts.map((count,index)=>`Paragraph ${index+1} (${count} words)`);
      text('paragraphWordCounts',`${labels.join(' · ')}. Counts include inline citations.`);
    }
    const evidence=$('evidenceList');
    evidence.replaceChildren();
    for(const s of data.sources.filter(source=>review.citations.includes(source.id))){
      const row=document.createElement('div');
      const strong=document.createElement('strong');
      strong.textContent=`${s.title} · ${s.evidence_level.replaceAll('_',' ')}`;
      const excerpt=document.createElement('p');
      excerpt.textContent=s.abstract||'No abstract is available.';
      row.append(strong,excerpt);
      evidence.append(row);
    }
    show('approveReview',j.state==='review_ready');
    show('regenerateReview',canRegenerateReview()&&(j.state==='review_ready'||review.demo&&j.state==='completed'));
  }
  const hasReferences=j.state==='completed'&&!!(review?.references||review?.reference_entries?.length);
  show('referencesSection',hasReferences);
  if(hasReferences){
    renderReferences(review);
    $('downloadDocx').href=`/api/jobs/${j.id}/export?format=docx`;
    $('downloadTex').href=`/api/jobs/${j.id}/export?format=latex`;
    renderDownloadAccess();
  }
  if(loud&&j.state==='verifier_unavailable')notify('The R verifier is unavailable. Start the R service, then retry verification.');}
$('newTab').onclick=()=>{
  clearFork();
  setTab('new');
};
$('jobsTab').onclick=loadHistory;
$('retryHistory').onclick=loadHistory;
$('historyNewReview').onclick=()=>{
  clearFork();
  setTab('new');
  $('newViewTitle').focus();
};
$('retrySession').onclick=checkSession;
$('subscriptionTab').onclick=()=>openSubscription();
$('accessSubscription').onclick=()=>openSubscription();
$('newReviewSubscription').onclick=()=>openSubscription();
$('reviewSubscribe').onclick=()=>openSubscription();
$('requestRefund').onclick=requestRefund;
$('cancelRenewal').onclick=cancelRenewal;
$('reloadAdminRefunds').onclick=loadAdminRefunds;
$('copyReferralCode').onclick=()=>copyReferral('myReferralCode','code');
$('copyReferralLink').onclick=()=>copyReferral('myReferralLink','link');
$('recordReferralForm').onsubmit=recordReferral;
$('backToWorkspace').onclick=()=>{
  setTab('new');
  $('newViewTitle').focus();
};
$('cancelFork').onclick=()=>{
  if(!forkReview)return;
  const sourceId=forkReview.source.id;
  clearFork();
  void openJob(sourceId);
};
$('retryCitationStyles').onclick=loadCitationStyles;
$('jobForm').onsubmit=async e=>{
  e.preventDefault();
  const control=e.submitter||$('createJob');
  if(control.disabled||!canStartReview())return;
  const form=$('jobForm');
  validateParagraphRange();
  if(!form.reportValidity())return;
  const view=viewVersion,sourceId=forkReview?.source.id;
  const fields=new FormData(form);
  const params=sourceId?readReviewSettings(fields):newJobParams(fields);
  control.disabled=true;
  pendingStage=sourceId?'forking_review':'creating';
  notify('');
  renderProcessing();
  try{
    const result=sourceId?await postJob(sourceId,'fork-review',params):await api('/api/jobs',{method:'POST',body:JSON.stringify(params)});
    if(me?.billing)void refreshBilling().catch(()=>{});
    if(view===viewVersion){
      clearFork();
      const stage=sourceId?'generating_review':params.start_discovery?'discovering':'loading_job';
      await openJob(result.job_id,stage);
    }
  }catch(error){
    if(me?.billing)void refreshBilling().catch(()=>{});
    if(view===viewVersion)notify(error.message);
  }
  finally{
    control.disabled=false;
    if(view===viewVersion){pendingStage=null;renderProcessing();}
  }
};
const jobFields=$('jobForm').elements;
jobFields.waive_window.onchange=updateResearchControls;
jobFields.citation_style.onchange=()=>setCitationEdition();
jobFields.paragraph_min_words.oninput=validateParagraphRange;
jobFields.paragraph_max_words.oninput=validateParagraphRange;
$('approveSources').onclick=e=>{
  const ids=[...selectedSourceIds];
  if(ids.length<2){notify('Select at least two verified sources with accessible abstracts.');return;}
  return runJobAction(e.currentTarget,'preparing_review',async id=>{
    const data=await api(`/api/jobs/${id}`);
    return postJob(id,'approve-sources',{revision:data.job.source_revision,source_ids:ids});
  });
};
$('showAudit').onclick=async()=>{try{if($('audit').hidden){const data=await api(`/api/jobs/${currentJob}/audit`);text('audit',JSON.stringify(data,null,2));}show('audit',$('audit').hidden);}catch(e){notify(e.message)}};
$('copyStepA').onclick=async()=>{try{const data=await api(`/api/jobs/${currentJob}/step-a`);await navigator.clipboard.writeText(JSON.stringify(data,null,2));notify('Source list copied for external use. These records are already in this job.')}catch(e){notify(e.message)}};
$('approveReview').onclick=e=>runJobAction(e.currentTarget,'building_references',async id=>{
  const data=await api(`/api/jobs/${id}`);
  return postJob(id,'approve-review',{revision:data.review.revision});
});
$('regenerateReview').onclick=e=>runJobAction(e.currentTarget,'generating_review',id=>postJob(id,'regenerate-review'));
$('importButton').onclick=e=>{
  let records;
  try{records=JSON.parse($('importJson').value);}
  catch{notify('Paste valid JSON source records before importing.');return;}
  return runJobAction(e.currentTarget,'verifying',id=>postJob(id,'import',records));
};
const googleReferral=$('googleReferral');
function uppercaseReferralInput(event){
  const field=event.currentTarget;
  const uppercase=field.value.toUpperCase();
  if(uppercase===field.value)return;
  const {selectionStart,selectionEnd}=field;
  field.value=uppercase;
  field.setSelectionRange(selectionStart,selectionEnd);
}
googleReferral.oninput=uppercaseReferralInput;
$('referrerCode').oninput=uppercaseReferralInput;
if(referralCodeFormat.test(initialReferralCode)){
  googleReferral.value=initialReferralCode.toUpperCase();
  $('signupReferral').open=true;
}
void checkSession();
