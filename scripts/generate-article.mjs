import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {collectEvidence,chooseSlot,discoverReactive,fallbackSources,normalizeUrlList,slugify,writeArticle,wordCount,readSeeds,publishedIndex,isDuplicate,monetizeScore} from './lib/editorial.mjs';

const key=process.env.GEMINI_API_KEY||'';
const model=process.env.GEMINI_MODEL||'gemini-2.5-flash';

const slot=chooseSlot();
const index=publishedIndex();
const alternateSources={
  'insurance-claims':['https://content.naic.org/consumer/how-to-file-complaint','https://content.naic.org/article/how-do-i-file-complaint-against-my-insurance-company','https://content.naic.org/article/how-file-complaint-and-research-complaints-against-insurance-carriers'],
  refunds:['https://www.consumerfinance.gov/ask-cfpb/how-do-i-dispute-a-charge-on-my-credit-card-bill-en-61/','https://consumer.ftc.gov/articles/using-credit-cards-and-disputing-charges','https://www.consumerfinance.gov/ask-cfpb/how-can-i-get-a-refund-on-a-product-or-service-i-purchased-with-my-credit-card-en-1969/']
};
const candidates=slot.kind==='pillar'
  ? readSeeds().filter(x=>slot.categories.includes(x.category)&&!isDuplicate(x.title,index))
      .sort((a,b)=>monetizeScore(b.title)-monetizeScore(a.title))
      .map(x=>({...x,sourceTitle:x.title,sourceSummary:'Evergreen evidence-first consumer money guide.'}))
  : (await discoverReactive(slot)).filter(x=>!isDuplicate(x.title,index))
      .map(x=>({title:x.title,category:x.category,keywords:[x.title],sources:[x.url],sourceTitle:x.title,sourceSummary:x.summary,published:x.published}));
if(!candidates.length){
  console.error('NO ELIGIBLE TOPIC: fail closed.');
  process.exit(slot.kind==='pillar'?3:4);
}
// Cache successful fetches only. A failed source may be transient.
const cache=new Map();
async function evidenceFor(urls){
  const normalized=normalizeUrlList(urls);
  const missing=normalized.filter(url=>!cache.has(url));
  const results=await Promise.all(missing.map(async url=>{
    let rows=await collectEvidence([url]);
    if(!rows.length){
      await new Promise(resolve=>setTimeout(resolve,750));
      rows=await collectEvidence([url]);
    }
    if(rows.length)cache.set(url,rows[0]);
    else console.warn('SOURCE UNAVAILABLE:',url);
    return rows;
  }));
  const unique=new Map();
  for(const row of [...normalized.map(url=>cache.get(url)).filter(Boolean),...results.flat()]){
    if(!unique.has(row.url)&&![...unique.values()].some(e=>e.sha256===row.sha256))unique.set(row.url,row);
  }
  return [...unique.values()];
}
let topic,evidence=[];
for(const candidate of candidates.slice(0,8)){
  console.log('EVIDENCE ATTEMPT:',candidate.title);
  if(slot.kind==='reactive'){
    const primary=await evidenceFor(candidate.sources.slice(0,1));
    if(!primary.some(x=>x.official)){
      console.warn('REACTIVE PRIMARY UNAVAILABLE:',candidate.title);
      continue;
    }
  }
  const sources=[...(candidate.sources||[]),...(fallbackSources[candidate.category]||[]),...(slot.kind==='pillar'?(alternateSources[candidate.category]||[]):[])];
  const rows=await evidenceFor(sources);
  if(rows.length>=2&&rows.some(x=>x.official)){
    topic=candidate;evidence=rows;break;
  }
  console.warn('EVIDENCE REJECTED:',candidate.title,rows.length,'usable sources');
}
if(!topic){
  console.error('EVIDENCE COLLECTION FAIL: no eligible topic met the evidence threshold after bounded fallback.');
  process.exit(5);
}
console.log('EVIDENCE SELECTED:',topic.title,evidence.length,'distinct sources');

const evidenceText=evidence.map((e,i)=>`SOURCE S${i+1}\nURL: ${e.url}\nEXTRACT:\n${e.text.slice(0,7500)}`).join('\n\n');
const min=slot.targetWords[0],max=slot.targetWords[1];
const prompt=`You are the editorial desk of RefundMoneyNow.com, a US consumer-money publication.

Write ONE ${slot.kind==='pillar'?'evergreen pillar':'timely reactive'} article based ONLY on the evidence supplied below. Do not rely on memory for changing rules, dates, dollar amounts, deadlines, eligibility or legal rights. If the evidence does not support a claim, omit it.

TOPIC: ${topic.title}
CATEGORY: ${topic.category}
TARGET LENGTH: ${min}-${max} words.
AUDIENCE: US consumers.

STYLE:
- Natural newsroom English, varied sentence length, concrete examples, no fake personal anecdotes.
- No clickbait, no hype, no generic AI phrases such as "in today's fast-paced world", "delve", "unlock", "game-changer", "navigate the complexities", or "comprehensive guide".
- For reactive stories, include sections titled exactly "## What changed", "## What this means for consumers", and "## What to verify before you act".
- For pillar stories, include a practical section whose H2 contains "checklist" or "step-by-step", plus "## What to verify before you act".
- Add original utility: synthesize the sources into a decision path, checklist, exceptions, and escalation options. Do not merely rewrite or stitch the source pages.
- Never promise a refund, payout, approval, legal outcome or savings.
- Never invent quotes.
- Use H2 headings with ##. Bullets are allowed.
- Every paragraph containing a material factual rule, deadline, amount, agency action or eligibility statement MUST end with one or more citation markers like [S1] or [S1][S2].
- Include a short section titled "What to verify before you act".
- Do not include a Sources section; the site renders sources separately.

Return STRICT JSON only with keys: title, description, body. The description must be 120-165 characters. The body must be Markdown.

EVIDENCE:
${evidenceText}`;

async function callGemini(){
  const endpoint=`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  let last;
  for(let attempt=0;attempt<3;attempt++){
    const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{temperature:0.55,topP:0.9,responseMimeType:'application/json'}})});
    if(r.ok){
      const data=await r.json();
      return data?.candidates?.[0]?.content?.parts?.map(x=>x.text||'').join('')||'';
    }
    last={status:r.status,text:(await r.text()).slice(0,1000)};
    if(![429,500,502,503,504].includes(r.status))break;
    await new Promise(res=>setTimeout(res,1200*(attempt+1)));
  }
  console.error('Gemini API failed:',last?.status,last?.text);
  return '';
}

function callCopilot(){
  const r=spawnSync('copilot',['-p',prompt,'-s'],{
    encoding:'utf8',
    env:process.env,
    maxBuffer:16*1024*1024
  });
  if(r.status!==0){
    console.error('Copilot CLI failed:',r.status,(r.stderr||r.stdout||'').slice(-3000));
    return '';
  }
  return (r.stdout||'').trim();
}

let raw='';
let provider='';
if(key){
  raw=await callGemini();
  provider='gemini';
}
if(!raw && process.env.GITHUB_TOKEN){
  raw=callCopilot();
  provider='github-copilot-cli';
}
if(!raw){
  console.error('GENERATION FAIL: no working generator is available. Nothing was published.');
  process.exit(6);
}

let obj;
try{obj=JSON.parse(raw)}
catch{
  const m=raw.match(/\{[\s\S]*\}/);
  if(m)try{obj=JSON.parse(m[0])}catch{}
}
if(!obj?.title||!obj?.description||!obj?.body){
  console.error('Generator did not return valid JSON article. Provider:',provider);
  console.error(raw.slice(0,1800));
  process.exit(7);
}
if(wordCount(obj.body)<Math.floor(min*0.82)){
  console.error(`Draft too short: ${wordCount(obj.body)} words`);
  process.exit(8);
}

const slug=slugify(obj.title);
const sourceHash=evidence.map(x=>x.sha256).join('-');
const file=writeArticle({
  slug,title:obj.title,description:obj.description,category:topic.category,
  published:new Date().toISOString(),modified:new Date().toISOString(),
  author:'Refund Money Now Desk',status:'draft',content_type:slot.kind,
  source_hash:sourceHash,sources:evidence.map(x=>x.url),body:obj.body
});
fs.writeFileSync('data/last-generation.json',JSON.stringify({
  slot,provider,topic:{title:topic.title,category:topic.category},slug,file,
  evidence:evidence.map(({url,sha256,official})=>({url,sha256,official})),
  words:wordCount(obj.body),createdAt:new Date().toISOString()
},null,2));
console.log(`DRAFT CREATED ${slug} (${wordCount(obj.body)} words, ${evidence.length} sources, slot=${slot.id}, provider=${provider})`);
