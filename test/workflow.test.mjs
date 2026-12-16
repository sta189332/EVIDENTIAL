import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {citationStyles,formatCitedReview} from '../citations.mjs';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const python=process.env.PYTHON_BIN||(process.platform==='win32'?'python':'python3');
const freePort=()=>new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port));});});
const waitFor=async(fn)=>{for(let i=0;i<100;i++){try{const value=await fn();if(value)return value;}catch{}await new Promise(r=>setTimeout(r,50));}throw new Error('Timed out waiting for app.');};

test('localhost job, verifier, and approval gates',async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'lit-review-test-'));
  let rangedDrafts=0;
  const mock=http.createServer(async(req,res)=>{let chunks=[];for await(const x of req)chunks.push(x);const input=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;let output;
    if(req.url.startsWith('/works'))output={message:{items:[
      {DOI:'10.1000/c',title:['Third article title'],author:[{family:'Brown',given:'Jane'}],published:{'date-parts':[[2024]]},'container-title':['Journal Three'],abstract:'This abstract describes a detailed study of AI literacy in higher education and reports clear evidence about teaching practices and learner outcomes across several settings.',volume:'2',page:'10-20'},
      {DOI:'10.1000/d',title:['Fourth article title'],author:[{family:'Kim',given:'John'},{family:'Lee',given:'Jane'},{family:'Yoon',given:'Wei'}],published:{'date-parts':[[2025]]},'container-title':['Journal Four'],abstract:'This abstract reviews evidence about AI literacy in higher education and describes how studies define the concept and compare approaches across several academic fields.',volume:'3',page:'21-30'}]}};
    else if(req.url==='/responses'){
      assert.match(input.instructions,input.input.includes('"writing_language":"en-US"')?/Use American English spelling/:/Use British English spelling/);
      await new Promise(resolve=>setTimeout(resolve,150));
      let draft='The available abstracts describe related approaches to AI literacy [S1] [S2].\n\nThe studies cover different settings, so the evidence does not establish a field-wide consensus [S1] [S2].';
      if(input.input.includes('"paragraph_min_words":220')){
        assert.match(input.instructions,/Use British English spelling/);
        rangedDrafts++;
        const fullParagraph='[A2] compared approaches to AI literacy across academic fields. '+Array(17).fill('The reported observations relate to the settings described in the approved abstracts [S1].').join(' ');
        const shortParagraph='[A1] reported relevant evidence in this exceptionally short paragraph.';
        draft=`${fullParagraph}\n\n${rangedDrafts===1?shortParagraph:fullParagraph}`;
      }
      output={output:[{content:[{type:'output_text',text:draft}]}]};
    }
    else {const data=input.map(s=>({...s,doi_exists_verified:true,title_verified:true,author_verified:true,journal_verified:s.doi!=='10.1000/b',year_verified:true,title_match_score:s.doi==='10.1000/e'?0.93:1,verification_level:s.doi==='10.1000/b'?'metadata_partially_verified':'fully_metadata_verified',step_b_eligible:s.doi!=='10.1000/b'}));output={status:'success',total_processed:data.length,fully_metadata_verified_count:data.filter(x=>x.step_b_eligible).length,data};}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(output));});
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const port=await freePort();const base=`http://127.0.0.1:${port}`;
  const app=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,NODE_ENV:'test',PYTHON_BIN:python,STUDIO_TEST_BILLING_BYPASS:'1',PORT:String(port),HOST:'127.0.0.1',BASE_URL:base,ALLOW_DEV_LOGIN:'1',ALLOW_DEMO_WRITER:'1',DATA_DIR:temp,VERIFIER_URL:`http://127.0.0.1:${mock.address().port}/api/v1/verify-metadata`,CROSSREF_WORKS_URL:`http://127.0.0.1:${mock.address().port}/works`,OPENAI_RESPONSES_URL:`http://127.0.0.1:${mock.address().port}/responses`,OPENAI_API_KEY:'test-key',GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:''},stdio:'ignore'});
  try{
    await waitFor(async()=>{const r=await fetch(`${base}/health`);return r.ok;});
    assert.equal((await (await fetch(`${base}/auth/google`)).json()).error.code,'GOOGLE_NOT_CONFIGURED');
    const login=await fetch(`${base}/api/dev-login`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const me=await (await fetch(`${base}/api/me`,{headers:{Cookie:cookie}})).json();assert.equal(me.user.email,'local@localhost');assert.equal(me.demo_writer,true);
    const call=(route,method='GET',value)=>fetch(`${base}${route}`,{method,headers:{Cookie:cookie,'X-CSRF-Token':me.csrf,'Content-Type':'application/json'},body:value===undefined?undefined:JSON.stringify(value)});
    const params={topic:'AI literacy in higher education',discipline:'Education',study_type:'review-based',from_year:2018,to_year:2025,output_format:'docx',n_requested:5,start_discovery:false};
    const created=await call('/api/jobs','POST',params);assert.equal(created.status,202);const jobId=(await created.json()).job_id;
    assert.equal((await fetch(`${base}/api/jobs/${jobId}`)).status,401);
    const auditOnly=await call(`/api/jobs/${jobId}/import`,'POST',{sources:[{doi:'10.1000/a',verification:{verification_level:'fully_metadata_verified'}}]});
    assert.equal(auditOnly.status,422);assert.equal((await auditOnly.json()).error.code,'INVALID_SOURCE_RECORD');
    const list=[{doi:'10.1000/a',author:'Smith',title:'First article title',year:2024,journal:'Journal One',methodology:'Other',relevance_note:'Relevant.'},{doi:'10.1000/b',author:'Jones',title:'Second article title',year:2023,journal:'Journal Two',methodology:'Other',relevance_note:'Relevant.'},{doi:'10.1000/e',author:'Evans',title:'Fifth article title',year:2022,journal:'Journal Five',methodology:'Other',relevance_note:'Relevant.'}];
    assert.equal((await call(`/api/jobs/${jobId}/import`,'POST',{status:'success',data:list})).status,202);
    const detail=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='step_a_ready'?d:null;});
    assert.equal(detail.sources.length,3);
    assert.equal(detail.job.params.writing_language,'en-GB');
    const full=detail.sources.find(s=>s.verification_level==='fully_metadata_verified');const partial=detail.sources.find(s=>s.verification_level==='metadata_partially_verified');
    assert.ok(full&&partial);assert.equal(detail.sources.find(s=>s.doi==='10.1000/e').verification_level,'metadata_partially_verified');
    assert.equal((await call(`/api/jobs/${jobId}/approve-sources`,'POST',{revision:detail.job.source_revision,source_ids:[partial.id]})).status,422);
    assert.equal((await call(`/api/jobs/${jobId}/approve-sources`,'POST',{revision:detail.job.source_revision-1,source_ids:[full.id]})).status,409);
    const oneSource=await call(`/api/jobs/${jobId}/approve-sources`,'POST',{revision:detail.job.source_revision,source_ids:[full.id]});
    assert.equal(oneSource.status,422);assert.equal((await oneSource.json()).error.code,'MORE_SOURCES_NEEDED');
    assert.equal((await call(`/api/jobs/${jobId}/expand-sources`,'POST',{n_requested:12})).status,202);
    const expanded=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='step_a_ready'&&d.job.source_revision>detail.job.source_revision?d:null;});
    assert.equal(expanded.job.params.n_requested,12);
    const abstractSources=expanded.sources.filter(s=>s.verification_level==='fully_metadata_verified'&&s.abstract.length>=80);
    assert.equal(abstractSources.length,2);
    assert.equal((await call(`/api/jobs/${jobId}/approve-sources`,'POST',{revision:expanded.job.source_revision,source_ids:abstractSources.map(s=>s.id)})).status,202);
    await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='review_ready'?d:null;});
    assert.equal((await call(`/api/jobs/${jobId}/regenerate-review`,'POST',{})).status,202);
    const repeatedRetry=await call(`/api/jobs/${jobId}/regenerate-review`,'POST',{});
    assert.equal(repeatedRetry.status,202);assert.equal((await repeatedRetry.json()).already_running,true);
    await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='review_ready'&&d.job.review_revision===2?d:null;});
    assert.equal((await call(`/api/jobs/${jobId}/demo-review`,'POST',{})).status,202);
    const demoReady=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='review_ready'&&d.job.review_revision===3?d:null;});
    assert.equal(demoReady.review.demo,true);assert.match(demoReady.review.body,/DEMO DRAFT/);
    assert.equal((await call(`/api/jobs/${jobId}/approve-review`,'POST',{revision:demoReady.review.revision})).status,200);
    const demoExport=await call(`/api/jobs/${jobId}/export?format=docx`);assert.equal(demoExport.status,200);
    assert.equal(Buffer.from(await demoExport.arrayBuffer()).subarray(0,2).toString(),'PK');
    assert.equal((await call(`/api/jobs/${jobId}/regenerate-review`,'POST',{})).status,202);
    const liveAfterDemo=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='review_ready'&&d.job.review_revision===4?d:null;});
    assert.equal(liveAfterDemo.review.demo,false);
    const afterApproval=await call(`/api/jobs/${jobId}/import`,'POST',list);
    assert.equal(afterApproval.status,409);assert.equal((await afterApproval.json()).error.code,'SOURCES_ALREADY_APPROVED');
    const next=await call('/api/jobs','POST',{...params,writing_language:'en-US',start_discovery:true});const secondId=(await next.json()).job_id;
    const ready=await waitFor(async()=>{const d=await (await call(`/api/jobs/${secondId}`)).json();return d.job.state==='step_a_ready'?d:null;});
    assert.equal(ready.sources.length,2);
    const stepA=await (await call(`/api/jobs/${secondId}/step-a`)).json();assert.equal(stepA.length,2);assert.deepEqual(Object.keys(stepA[0]).sort(),['doi','author','title','year','journal','methodology','relevance_note'].sort());
    assert.equal((await call(`/api/jobs/${secondId}/approve-sources`,'POST',{revision:ready.job.source_revision,source_ids:ready.sources.map(x=>x.id)})).status,202);
    const reviewReady=await waitFor(async()=>{const d=await (await call(`/api/jobs/${secondId}`)).json();return d.job.state==='review_ready'?d:null;});
    assert.match(reviewReady.review.body,/Brown, 2024/);
    assert.equal(reviewReady.job.params.writing_language,'en-US');
    assert.equal((await call(`/api/jobs/${secondId}/approve-review`,'POST',{revision:reviewReady.review.revision})).status,200);
    const completed=await (await call(`/api/jobs/${secondId}`)).json();assert.equal(completed.job.state,'completed');assert.match(completed.review.references,/doi.org\/10.1000\/c/);
    const word=await call(`/api/jobs/${secondId}/export?format=docx`);
    assert.equal(word.status,200);
    const wordBytes=Buffer.from(await word.arrayBuffer());
    assert.equal(wordBytes.subarray(0,2).toString(),'PK');
    const valid=spawnSync(python,['-c','import sys,io,zipfile,xml.etree.ElementTree as ET; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); ET.fromstring(z.read("word/document.xml"))'],{input:wordBytes});
    assert.equal(valid.status,0,valid.error?.message||valid.stderr?.toString());
    const tex=await call(`/api/jobs/${secondId}/export?format=latex`);assert.equal(tex.status,200);assert.match(await tex.text(),/\\documentclass/);
    const catalog=await (await call('/api/citation-styles')).json();
    assert.equal(catalog.styles.length,7);
    assert.deepEqual(catalog.styles.find(style=>style.id==='apa').editions.map(edition=>edition.id),['7','6']);
    const rejected=await call('/api/jobs','POST',{...params,citation_style:'ieee',citation_version:'7'});
    assert.equal(rejected.status,422);assert.equal((await rejected.json()).error.code,'INVALID_CITATION_STYLE');
    const invalidLanguage=await call('/api/jobs','POST',{...params,writing_language:'en-AU'});
    assert.equal(invalidLanguage.status,422);
    assert.equal((await invalidLanguage.json()).error.code,'INVALID_WRITING_LANGUAGE');
    const invalidRange=await call('/api/jobs','POST',{...params,paragraph_min_words:220});
    assert.equal(invalidRange.status,422);
    const lengthNotes='Each paragraph should be between 220 to 250 words.';
    const forked=await call(`/api/jobs/${secondId}/fork-review`,'POST',{review_focus:'authors',additional_constraints:lengthNotes,writing_language:'en-GB'});
    assert.equal(forked.status,202);
    const forkId=(await forked.json()).job_id;
    const fork=await waitFor(async()=>{const d=await (await call(`/api/jobs/${forkId}`)).json();return d.job.state==='review_ready'?d:null;});
    assert.equal(rangedDrafts,2);
    assert.equal(fork.job.params.writing_language,'en-GB');
    assert.equal(fork.job.params.paragraph_min_words,220);
    assert.equal(fork.job.params.paragraph_max_words,250);
    assert.equal(fork.review.paragraph_word_counts.length,2);
    assert.ok(fork.review.paragraph_word_counts.every(count=>count>=220&&count<=250));
    assert.match(fork.review.body,/^Kim et al\. \(2025\) compared/);
    assert.deepEqual(fork.sources.map(source=>source.doi),completed.sources.map(source=>source.doi));
    assert.equal((await (await call(`/api/jobs/${secondId}`)).json()).job.state,'completed');
    assert.equal((await call(`/api/jobs/${forkId}/approve-review`,'POST',{revision:fork.review.revision})).status,200);
    const forkComplete=await (await call(`/api/jobs/${forkId}`)).json();
    assert.ok(forkComplete.review.reference_entries.flat().some(run=>run.italic));
    const britishDocx=await call(`/api/jobs/${forkId}/export?format=docx`);
    assert.equal(britishDocx.status,200);
    const proofing=spawnSync(python,['-c','import sys,io,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); print(z.read("word/document.xml").decode("utf-8"))'],{input:Buffer.from(await britishDocx.arrayBuffer())});
    assert.equal(proofing.status,0,proofing.error?.message||proofing.stderr?.toString());
    assert.match(proofing.stdout.toString(),/<w:lang w:val="en-GB"\/>/);
    assert.match(await (await call(`/api/jobs/${forkId}/export?format=latex`)).text(),/\\textit\{/);
  }finally{app.kill();await new Promise(resolve=>{if(app.exitCode!==null)resolve();else app.once('exit',resolve)});await new Promise(resolve=>mock.close(resolve));try{fs.rmSync(temp,{recursive:true,force:true});}catch{/* The host can retain a short SQLite file lock after process exit. */}}
});

test('the citation catalog renders references for every listed edition',()=>{
  const article={id:'kim',author:'Kim',title:'Time series test-time adaptation',year:2025,journal:'Forecasting Journal',doi:'10.1000/kim',raw_metadata:{author:[{family:'Kim',given:'Hana'},{family:'Mok',given:'Jin'},{family:'Yoon',given:'Sun'}],volume:'2',issue:'1',page:'12-25'}};
  const other={...article,id:'lee',title:'Comparing benchmark settings',doi:'10.1000/lee',raw_metadata:{author:[{family:'Lee',given:'Ada'}]}};
  for(const style of citationStyles){
    for(const edition of style.editions){
      const settings={styleId:style.id,editionId:edition.id,sources:[article,other]};
      const subject=formatCitedReview({...settings,draft:'The framework addresses shifts [S1]. A comparison uses different benchmarks [S2]. A follow-up cites the first source [S1].',focus:'subject'});
      const authors=formatCitedReview({...settings,draft:'[A1] introduced the adaptation framework. [A2] compared benchmarks.',focus:'authors'});
      assert.equal(subject.referenceEntries.length,2,`${style.id} ${edition.id}`);
      assert.doesNotMatch(subject.body,/\[S\d+\]/);
      assert.match(authors.body,/^Kim/);
      if(style.id==='apa'&&edition.id==='7'){
        assert.match(subject.body,/\(Kim et al\., 2025\)/);
        assert.match(authors.body,/^Kim et al\. \(2025\)/);
      }
      if(style.id==='mla')assert.equal(subject.referenceHeading,'Works Cited');
      if(style.id==='ieee')assert.match(subject.body,/\[1\].*\[2\].*\[1\]/);
    }
  }
});

for(const provider of ['openrouter','deepseek','local','gemini'])test(`${provider} writer keeps citations tied to approved sources`,async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'lit-review-router-test-'));
  let writerCalls=0;
  const mock=http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const input=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
    let output;
    if(req.url.startsWith('/works'))output={message:{items:[
      {DOI:'10.1000/r1',title:['First research article'],author:[{family:'Brown'}],published:{'date-parts':[[2024]]},'container-title':['Research Journal'],abstract:'This abstract examines learning outcomes in higher education across several teaching settings and reports differences in how students use digital research tools.'},
      {DOI:'10.1000/r2',title:['Second research article'],author:[{family:'Lee'}],published:{'date-parts':[[2023]]},'container-title':['Studies Journal'],abstract:'This abstract compares digital research practices in several university departments and describes limits in the evidence available for broad conclusions.'}
    ]}};
    else if(req.url==='/v1beta/models/gemini-3.1-flash-lite:generateContent'){
      writerCalls++;
      assert.equal(req.headers['x-goog-api-key'],'test-gemini-key');
      assert.match(input.systemInstruction.parts[0].text,/cite its tag/);
      assert.match(input.contents[0].parts[0].text,/Approved abstract evidence:.*First research article/);
      if(writerCalls===1){
        output={candidates:[{finishReason:'STOP',content:{parts:[
          {thought:true,text:'This should never appear in the draft [S999].'},
          {text:'The approved abstracts describe different digital research practices in higher education [S1] [S2]. '},
          {text:'Neither abstract supports a broad conclusion across all university settings [S1] [S2].'}
        ]}}]};
      }else{
        res.statusCode=429;
        output={error:{status:'RESOURCE_EXHAUSTED',message:'Provider quota detail'}};
      }
    }else if(req.url==='/chat/completions'){
      writerCalls++;
      assert.equal(req.headers.authorization,provider==='local'?undefined:`Bearer test-${provider}-key`);
      assert.equal(input.model,provider==='openrouter'?'google/gemma-4-31b-it:free':provider==='deepseek'?'deepseek-chat':'qwen3-4b');
      if(provider==='openrouter')assert.equal(input.reasoning.enabled,false);
      else assert.equal(input.reasoning,undefined);
      if(provider==='local'){assert.equal(input.chat_template_kwargs.enable_thinking,false);assert.equal(input.reasoning_effort,'none');}
      assert.equal(input.messages[0].role,'system');
      const draft='The approved abstracts describe different digital research practices in higher education, but they provide limited support for broad conclusions [S1] [S2].';
      const structured={paragraphs:[{sentences:[{text:'The approved abstracts describe different digital research practices in higher education',source_tags:[1,2]},{text:'They provide limited support for broad conclusions about university teaching',source_tags:[1,2]}]},{sentences:[{text:'The research settings differ across the two approved publication records',source_tags:[1]},{text:'Both abstracts warrant caution before drawing general conclusions from these sources',source_tags:[2]}]}]};
      output={model:input.model,choices:[{finish_reason:writerCalls===1?'stop':'length',message:{content:writerCalls===1?(provider==='local'?JSON.stringify(structured):draft):''}}]};
    }else output={status:'success',total_processed:input.length,fully_metadata_verified_count:input.length,data:input.map(item=>({...item,doi_exists_verified:true,title_verified:true,author_verified:true,journal_verified:true,year_verified:true,title_match_score:1,verification_level:'fully_metadata_verified',step_b_eligible:true}))};
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(output));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const port=await freePort(),base=`http://127.0.0.1:${port}`,mockBase=`http://127.0.0.1:${mock.address().port}`;
  const app=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,NODE_ENV:'test',STUDIO_TEST_BILLING_BYPASS:'1',PORT:String(port),HOST:'127.0.0.1',BASE_URL:base,DATA_DIR:temp,ALLOW_DEV_LOGIN:'1',LLM_PROVIDER:provider,OPENROUTER_API_KEY:'test-openrouter-key',OPENROUTER_MODEL:'google/gemma-4-31b-it:free',OPENROUTER_CHAT_URL:`${mockBase}/chat/completions`,DEEPSEEK_API_KEY:'test-deepseek-key',DEEPSEEK_MODEL:'deepseek-chat',DEEPSEEK_CHAT_URL:`${mockBase}/chat/completions`,GEMINI_API_KEY:'test-gemini-key',GEMINI_MODEL:'gemini-3.1-flash-lite',GEMINI_API_URL:`${mockBase}/v1beta`,LOCAL_MODEL:'qwen3-4b',LOCAL_CHAT_URL:`${mockBase}/chat/completions`,CROSSREF_WORKS_URL:`${mockBase}/works`,VERIFIER_URL:`${mockBase}/verify`},stdio:'ignore'});
  try{
    await waitFor(async()=>{const r=await fetch(`${base}/health`);return r.ok;});
    const health=await (await fetch(`${base}/health`)).json();assert.equal(health.writer_provider,provider);assert.equal(health.writer_configured,true);
    const login=await fetch(`${base}/api/dev-login`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const cookie=login.headers.get('set-cookie').split(';')[0];
    const me=await (await fetch(`${base}/api/me`,{headers:{Cookie:cookie}})).json();
    const call=(route,method='GET',value)=>fetch(`${base}${route}`,{method,headers:{Cookie:cookie,'X-CSRF-Token':me.csrf,'Content-Type':'application/json'},body:value===undefined?undefined:JSON.stringify(value)});
    const created=await call('/api/jobs','POST',{topic:'Digital research in higher education',discipline:'Education',from_year:2018,to_year:2025,output_format:'docx',n_requested:2,start_discovery:true});
    assert.equal(created.status,202);const jobId=(await created.json()).job_id;
    const ready=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='step_a_ready'?d:null;});
    assert.equal(ready.sources.length,2);
    assert.equal((await call(`/api/jobs/${jobId}/approve-sources`,'POST',{revision:ready.job.source_revision,source_ids:ready.sources.map(s=>s.id)})).status,202);
    const drafted=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='review_ready'?d:null;});
    assert.equal(writerCalls,1);assert.equal(drafted.review.citations.length,2);assert.match(drafted.review.body,/Brown, 2024/);
    assert.equal((await call(`/api/jobs/${jobId}/regenerate-review`,'POST',{})).status,202);
    const short=await waitFor(async()=>{const d=await (await call(`/api/jobs/${jobId}`)).json();return d.job.state==='failed'?d:null;});
    assert.match(short.job.error,provider==='gemini'?/Gemini quota was exceeded/:/returned too little review text/);
    assert.equal(short.job.approved_sources.length,2);assert.equal(writerCalls,2);
  }finally{app.kill();await new Promise(resolve=>{if(app.exitCode!==null)resolve();else app.once('exit',resolve)});await new Promise(resolve=>mock.close(resolve));try{fs.rmSync(temp,{recursive:true,force:true});}catch{}}
});

test('Google sign-in validates identity and keeps each workspace private',async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'lit-review-google-test-'));
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),kid:'test-kid',alg:'RS256',use:'sig'};
  const loginCodes=new Map();
  const mock=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/jwks')return res.end(JSON.stringify({keys:[jwk]}));
    if(req.url==='/token'){
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const code=new URLSearchParams(Buffer.concat(chunks).toString()).get('code');
      const identity=loginCodes.get(code);
      if(!identity){res.writeHead(400);return res.end('{}');}
      loginCodes.delete(code);
      const {badSignature,...claims}=identity;
      const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
      const header=encode({alg:'RS256',kid:'test-kid',typ:'JWT'});
      const payload=encode({iss:'https://accounts.google.com',aud:'test-client',email_verified:true,
        exp:Math.floor(Date.now()/1000)+300,...claims});
      const message=`${header}.${payload}`;
      const signature=sign('RSA-SHA256',Buffer.from(message),privateKey);
      if(badSignature)signature[0]^=1;
      return res.end(JSON.stringify({id_token:`${message}.${signature.toString('base64url')}`}));
    }
    res.writeHead(404);res.end('{}');
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const port=await freePort();
  const base=`http://127.0.0.1:${port}`;
  const oauthBase=`http://127.0.0.1:${mock.address().port}`;
  const env={...process.env,NODE_ENV:'test',STUDIO_TEST_BILLING_BYPASS:'1',PORT:String(port),HOST:'127.0.0.1',BASE_URL:base,DATA_DIR:temp,
    ALLOW_DEV_LOGIN:'0',GOOGLE_CLIENT_ID:'test-client',GOOGLE_CLIENT_SECRET:'test-secret',
    GOOGLE_AUTH_URL:`${oauthBase}/authorize`,GOOGLE_TOKEN_URL:`${oauthBase}/token`,GOOGLE_JWKS_URL:`${oauthBase}/jwks`};
  let app;
  let nextCode=1;

  async function startApp(overrides={}){
    app=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...env,...overrides},stdio:'ignore'});
    await waitFor(async()=>(await fetch(`${base}/health`)).ok);
  }

  async function stopApp(){
    if(!app||app.exitCode!==null||app.signalCode!==null)return;
    await new Promise(resolve=>{
      app.once('exit',resolve);
      app.kill();
    });
  }

  function call(route,{method='GET',value,session}={}){
    const headers={};
    if(value!==undefined)headers['Content-Type']='application/json';
    if(session){
      headers.Cookie=session.cookie;
      headers['X-CSRF-Token']=session.csrf;
    }
    return fetch(`${base}${route}`,{method,headers,body:value===undefined?undefined:JSON.stringify(value)});
  }

  async function googleCallback(identity,{wrongState=false,cancel=false,referral,callbackReferral}={}){
    const startUrl=new URL('/auth/google',base);
    if(referral)startUrl.searchParams.set('ref',referral);
    const start=await fetch(startUrl,{redirect:'manual'});
    assert.equal(start.status,302);
    const authorize=new URL(start.headers.get('location'));
    assert.equal(authorize.origin,oauthBase);
    const nonce=authorize.searchParams.get('nonce');
    const state=authorize.searchParams.get('state');
    const stateCookie=start.headers.get('set-cookie').split(';')[0];
    assert.ok(nonce&&state&&stateCookie);
    const code=`test-code-${nextCode++}`;
    if(!wrongState&&!cancel)loginCodes.set(code,{nonce,...identity});
    const params=new URLSearchParams({state:wrongState?'wrong':state,...(cancel?{error:'access_denied'}:{code})});
    if(callbackReferral)params.set('ref',callbackReferral);
    return fetch(`${base}/auth/google/callback?${params}`,{redirect:'manual',headers:{Cookie:stateCookie}});
  }

  async function signIn(identity,options){
    const response=await googleCallback(identity,options);
    assert.equal(response.status,302);
    assert.equal(response.headers.get('location'),'/');
    const cookie=response.headers.getSetCookie().find(value=>value.startsWith('sid='))?.split(';')[0];
    assert.ok(cookie);
    const account=await (await call('/api/me',{session:{cookie,csrf:''}})).json();
    assert.ok(account.user&&account.csrf);
    assert.equal(account.user.email,identity.email);
    return {cookie,csrf:account.csrf};
  }

  function assertFailedSignIn(response,error){
    assert.equal(response.status,302);
    assert.equal(new URL(response.headers.get('location'),base).searchParams.get('auth'),error);
    assert.ok(!response.headers.getSetCookie().some(value=>/^sid=[^;]/.test(value)));
  }

  function submitReview(session,topic,parameters={}){
    return call('/api/jobs',{method:'POST',session,value:{
      topic,discipline:'Education',from_year:2020,to_year:2025,
      output_format:'docx',n_requested:2,start_discovery:false,...parameters
    }});
  }

  async function createReview(session,topic,parameters){
    const response=await submitReview(session,topic,parameters);
    assert.equal(response.status,202);
    const jobId=(await response.json()).job_id;
    const detail=await call(`/api/jobs/${jobId}`,{session});
    assert.equal(detail.status,200);
    const {job}=await detail.json();
    return job;
  }

  async function listJobs(session){
    const response=await call('/api/jobs',{session});
    assert.equal(response.status,200);
    return (await response.json()).jobs;
  }

  async function readBilling(session){
    const response=await call('/api/me',{session});
    assert.equal(response.status,200);
    return (await response.json()).billing;
  }

  async function readPicture(session){
    const response=await call('/api/me',{session});
    assert.equal(response.status,200);
    return (await response.json()).user.picture;
  }

  const alicePicture='https://lh3.googleusercontent.com/a/alice-photo=s96-c';
  const bobPicture='https://lh4.googleusercontent.com/a/bob-photo=s96-c';
  const aliceIdentity={sub:'google-test-alice',email:'researcher@example.com',name:'Researcher'};
  const bobIdentity={sub:'google-test-bob',email:'researcher2@example.com',name:'Researcher',picture:bobPicture};
  try{
    await startApp();
    assert.equal((await call('/api/jobs')).status,401);
    for(const route of ['/api/login','/api/register']){
      assert.equal((await call(route,{method:'POST',value:{}})).status,404);
    }
    assert.equal((await call('/api/dev-login',{method:'POST',value:{}})).status,403);
    assertFailedSignIn(await googleCallback(aliceIdentity,{wrongState:true}),'google_failed');
    assertFailedSignIn(await googleCallback(aliceIdentity,{cancel:true}),'google_cancelled');
    assertFailedSignIn(await googleCallback({...aliceIdentity,nonce:'wrong'}),'google_failed');
    assertFailedSignIn(await googleCallback({...aliceIdentity,aud:'wrong'}),'google_failed');
    assertFailedSignIn(await googleCallback({...aliceIdentity,badSignature:true}),'google_failed');

    const alice=await signIn(aliceIdentity);
    const bob=await signIn(bobIdentity);
    assert.notEqual(alice.cookie,bob.cookie);
    assert.equal(await readPicture(alice),null);
    assert.equal(await readPicture(bob),bobPicture);

    const aliceJobs=[];
    for(let i=1;i<=7;i++)aliceJobs.push(await createReview(alice,`Private literature review ${i}`));
    const bobJob=await createReview(bob,'Second account literature review');
    const newestFive=aliceJobs.slice(-5).reverse();
    const aliceRecent=await listJobs(alice);
    assert.deepEqual(aliceRecent.map(job=>job.id),newestFive.map(job=>job.id));
    assert.deepEqual(aliceRecent.map(job=>job.created_at),newestFive.map(job=>job.created_at));
    for(const job of aliceRecent)assert.equal(new Date(job.created_at).toISOString(),job.created_at);
    assert.deepEqual((await listJobs(bob)).map(job=>job.id),[bobJob.id]);

    const aliceJobRoute=`/api/jobs/${newestFive[0].id}`;
    assert.equal((await call(aliceJobRoute)).status,401);
    assert.equal((await call(aliceJobRoute,{session:bob})).status,404);
    assert.equal((await call(`${aliceJobRoute}/export?format=docx`,{session:bob})).status,404);
    assert.equal((await call(`/api/jobs/${bobJob.id}`,{session:alice})).status,404);
    assert.equal((await call(`/api/jobs/${aliceJobs[0].id}`,{session:alice})).status,200);

    assert.equal((await call('/api/logout',{method:'POST',session:alice,value:{}})).status,200);
    assert.equal((await call('/api/jobs',{session:alice})).status,401);
    await stopApp();
    await startApp();

    const aliceAgain=await signIn({...aliceIdentity,email:'researcher-updated@example.com',picture:alicePicture});
    assert.equal(await readPicture(aliceAgain),alicePicture);
    assert.deepEqual((await listJobs(aliceAgain)).map(job=>job.id),newestFive.map(job=>job.id));
    const reopened=await (await call(aliceJobRoute,{session:aliceAgain})).json();
    assert.equal(reopened.job.params.topic,newestFive[0].params.topic);
    assert.equal(reopened.job.created_at,newestFive[0].created_at);

    const paidMode={STUDIO_TEST_BILLING_BYPASS:'0',PAYSTACK_SECRET_KEY:'',PAYSTACK_WEBHOOK_SECRET:'',
      PAYSTACK_API_URL:oauthBase,PAYSTACK_ENABLE_LIVE:'0',BILLING_ENCRYPTION_KEY:''};
    await stopApp();
    await startApp(paidMode);

    assert.equal(await readPicture(aliceAgain),alicePicture);
    assert.equal(await readPicture(bob),bobPicture);
    const {referral:{code:inviterCode}}=await readBilling(bob);
    const {referral:{code:otherCode}}=await readBilling(aliceAgain);
    assert.match(inviterCode,/^[A-Z0-9]{6}$/);
    assert.match(otherCode,/^[A-Z0-9]{6}$/);

    const recordReferral=(session,code)=>call('/api/billing/referral',{method:'POST',session,value:{code}});
    const manualIdentity={sub:'google-test-manual-referral',email:'manual-referral@example.com',name:'Manual Referral'};
    const manual=await signIn(manualIdentity);
    const beforeReferral=await readBilling(manual);
    assert.equal(beforeReferral.referral.can_record,true);
    assert.equal(beforeReferral.referral.referred_by,null);
    assert.equal((await recordReferral(undefined,inviterCode)).status,401);
    assert.equal((await recordReferral({...manual,csrf:''},inviterCode)).status,403);

    const recorded=await recordReferral(manual,` ${inviterCode.toLowerCase()} `);
    assert.equal(recorded.status,200);
    const {ok,billing:manualBilling}=await recorded.json();
    assert.equal(ok,true);
    assert.equal(manualBilling.referral.referred_by,inviterCode);
    assert.equal(manualBilling.referral.can_record,false);
    assert.deepEqual(manualBilling.access,beforeReferral.access);
    for(const session of [manual,bob]){
      const {referral}=await readBilling(session);
      assert.equal(referral.available_usd_cents,0);
      assert.equal(referral.pending_usd_cents,0);
      assert.equal(referral.used_usd_cents,0);
    }
    assert.equal((await recordReferral(manual,otherCode)).status,409);
    const manualAgain=await signIn(manualIdentity,{referral:otherCode});
    assert.equal((await readBilling(manualAgain)).referral.referred_by,inviterCode);

    const trialIdentity={sub:'google-test-trial',email:'trial-researcher@example.com',name:'Trial Researcher',
      picture:'https://lh3.googleusercontent.com.example.test/untrusted'};
    const firstLoginAt=Date.now();
    const trial=await signIn(trialIdentity,{referral:inviterCode.toLowerCase(),callbackReferral:otherCode});
    assert.equal(await readPicture(trial),null);
    const trialBilling=await readBilling(trial);
    assert.equal(trialBilling.access.kind,'trial');
    assert.equal(trialBilling.access.reviews_remaining,2);
    assert.equal(trialBilling.access.can_export,false);
    assert.equal(trialBilling.referral.referred_by,inviterCode);
    assert.equal((await recordReferral(trial,otherCode)).status,409);
    const expiry=Date.parse(trialBilling.access.expires_at);
    assert.ok(expiry>=firstLoginAt+10*60_000&&expiry<=Date.now()+10*60_000);

    const tooManySources=await submitReview(trial,'Invalid source limit',{n_requested:31});
    assert.equal(tooManySources.status,422);
    assert.equal((await readBilling(trial)).access.reviews_remaining,2);
    const firstTrialJob=await createReview(trial,'First trial literature review',{n_requested:30});
    assert.equal(firstTrialJob.params.n_requested,30);
    await createReview(trial,'Second trial literature review');
    const thirdTrial=await submitReview(trial,'Third trial literature review');
    assert.equal(thirdTrial.status,409);
    assert.equal((await thirdTrial.json()).error.code,'REVIEW_LIMIT');
    assert.equal((await readBilling(trial)).access.reviews_remaining,0);
    assert.equal((await listJobs(trial)).length,2);

    const choosePack=(session,pack_id)=>call('/api/billing/admin/pack',{method:'POST',session,value:{pack_id}});
    const forbiddenAdminPack=await choosePack(trial,'monthly');
    assert.equal(forbiddenAdminPack.status,403);
    assert.equal((await forbiddenAdminPack.json()).error.code,'ADMIN_REQUIRED');
    const admin=await signIn({sub:'google-test-admin',email:'eautocorrelation@gmail.com',name:'Test Administrator'});
    const missingPack=await submitReview(admin,'Admin review before selecting a pack');
    assert.equal(missingPack.status,409);
    assert.equal((await missingPack.json()).error.code,'SELECT_PACK');
    const selectedPack=await choosePack(admin,'monthly');
    assert.equal(selectedPack.status,200);
    const {billing:{access:adminAccess}}=await selectedPack.json();
    assert.equal(adminAccess.kind,'admin');
    assert.equal(adminAccess.pack_id,'monthly');
    assert.equal(adminAccess.can_export,true);
    await createReview(admin,'Administrator literature review');

    await stopApp();
    const fixtureDb=new DatabaseSync(path.join(temp,'app.sqlite'));
    try{
      fixtureDb.prepare("UPDATE jobs SET state='completed',review_revision=1 WHERE id=?").run(firstTrialJob.id);
      fixtureDb.prepare(`INSERT INTO reviews(id,job_id,revision,body,citations,references_text,approved,created_at)
        VALUES(?,?,1,?,'[]',?,1,?)`).run('completed-trial-fixture',firstTrialJob.id,'Fixture review prose.',
        'Fixture reference list.',new Date().toISOString());
    }finally{fixtureDb.close();}
    await startApp(paidMode);
    const trialAgain=await signIn(trialIdentity,{referral:otherCode});
    assert.equal((await readBilling(trialAgain)).referral.referred_by,inviterCode);
    const trialJobUrl=`/api/jobs/${firstTrialJob.id}`;
    assert.equal((await (await call(trialJobUrl,{session:trialAgain})).json()).review.body,'Fixture review prose.');
    for(const format of ['docx','latex']){
      const exportResponse=await call(`${trialJobUrl}/export?format=${format}`,{session:trialAgain});
      assert.equal(exportResponse.status,402);
      assert.equal((await exportResponse.json()).error.code,'SUBSCRIPTION_REQUIRED');
    }
  }finally{
    await stopApp();
    await new Promise(resolve=>mock.close(resolve));
    try{fs.rmSync(temp,{recursive:true,force:true});}catch{/* SQLite file locks can linger briefly on Windows. */}
  }
});


