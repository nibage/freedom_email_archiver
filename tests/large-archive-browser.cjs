/* Synthetic 35,939-message archive. No real emails, no network. */
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url'),{performance}=require('node:perf_hooks'),{chromium}=require('playwright');
const repo=path.resolve(__dirname,'..'),total=35939,batchSize=50,account='synthetic';
const wrap=x=>'MailArchive.receive('+JSON.stringify(x)+');';
const makeRecord=i=>{
 const id=i.toString(16).padStart(64,'0'),folder=account+'/2025/2025-01';
 return {id,account,folder,path:folder+'/email-'+id+'.html',subject:'Fictional message '+String(i).padStart(5,'0'),from:'sender@example.invalid',to:'reader@example.invalid',date:new Date(Date.UTC(2025,0,1,0,0,i)).toISOString(),day:'2025-01-01',labels:['Sample'],attachments:[]};
};
(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'large-archive-browser-')),data=path.join(root,'archived_emails');
 let browser;
 try{
  for(const name of ['index.html','assets'])await fs.cp(path.join(repo,name),path.join(root,name),{recursive:true});
  await fs.mkdir(path.join(data,account,'catalog'),{recursive:true});await fs.mkdir(path.join(data,'catalog'));
  const manifest={kind:'manifest',format:1,generation:1,accounts:[account],segments:[],total};
  for(let offset=0;offset<total;offset+=batchSize){
   const records=Array.from({length:Math.min(batchSize,total-offset)},(_,j)=>makeRecord(offset+j));
   const base=account+'/catalog/part-'+String(offset/batchSize).padStart(4,'0'),meta=base+'.js',search=base+'-text.js';
   await Promise.all([fs.writeFile(path.join(data,meta),wrap({kind:'metadata',records})),
    fs.writeFile(path.join(data,search),wrap({kind:'search',records:records.map(r=>({key:account+'/'+r.id,text:'fictional body'}))}))]);
   manifest.segments.push({meta,search,count:records.length});
  }
  await fs.writeFile(path.join(data,'catalog','archive.js'),wrap(manifest));
  const firstOnSecondPage=makeRecord(total-1-50);
  await fs.mkdir(path.join(data,firstOnSecondPage.folder),{recursive:true});
  await fs.writeFile(path.join(data,firstOnSecondPage.path),'<!doctype html><title>Fictional message</title><a href="../../../../index.html">Back to archive</a>');
  browser=await chromium.launch({headless:true,args:['--disable-features=BackForwardCache'],...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  const context=await browser.newContext({offline:true}),page=await context.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  // Instrument actual local script insertions, not fake catalog data. Hold the
  // metadata requests on return so the preview must work independently.
  await page.addInitScript(()=>{
   if(!location.pathname.endsWith('/index.html'))return;
   const original=Element.prototype.append,held=[];
   const hold=sessionStorage.getItem('hold-test-metadata')==='yes';
   let outstanding=0;
   window.archiveLoadStats={metadata:0,manifest:0,peak:0,search:0};
   window.releaseTestMetadata=()=>{sessionStorage.removeItem('hold-test-metadata');window.testMetadataReleased=true;for(const run of held.splice(0))run();};
   Element.prototype.append=function(...nodes){
    if(this===document.head&&nodes.length===1&&nodes[0].tagName==='SCRIPT'){
     const node=nodes[0],src=node.src;
     if(/\/catalog\/archive\.js\?/.test(src))window.archiveLoadStats.manifest++;
     if(/\/synthetic\/catalog\/part-\d+-text\.js$/.test(src))window.archiveLoadStats.search++;
     if(/\/synthetic\/catalog\/part-\d+\.js$/.test(src)){
      outstanding++;window.archiveLoadStats.metadata++;window.archiveLoadStats.peak=Math.max(outstanding,window.archiveLoadStats.peak);
      // Count the read as completed before the app's onload promise can
      // schedule the next batch; later DOM event listeners can run after that microtask.
      for(const event of ['load','error']){
       const key='on'+event,originalHandler=node[key];
       node[key]=function(...args){outstanding--;return originalHandler?.apply(this,args);};
      }
      if(hold&&!window.testMetadataReleased){held.push(()=>original.call(this,node));return;}
     }
    }
    return original.apply(this,nodes);
   };
  });
  const url=pathToFileURL(path.join(root,'index.html')).href;
  const started=performance.now();await page.goto(url);await page.waitForFunction(n=>window.ArchiveUI?.records.size===n,total);
  const initialMs=Math.round(performance.now()-started);
  const loadStats=await page.evaluate(()=>archiveLoadStats);
  assert.equal(loadStats.manifest,1);assert.equal(loadStats.metadata,manifest.segments.length);
  assert(loadStats.peak>1&&loadStats.peak<=12,'Bounded parallel metadata loads: '+JSON.stringify(loadStats));
  await page.fill('#pageTargetTop','719');await page.click('#pageGoTop');
  await page.waitForFunction(()=>document.getElementById('pageInfo').textContent==='719 / 719');
  assert.equal(await page.locator('.subject').count(),39);
  assert.equal(await page.locator('#pageTarget').inputValue(),'719');
  await page.fill('#pageTarget','2');await page.locator('#pageTarget').press('Enter');
  await page.waitForFunction(()=>document.getElementById('pageInfo').textContent==='2 / 719');
  const previousRows=await page.locator('.subject').allTextContents();
  assert.equal(previousRows.length,50);assert.equal(previousRows[0],firstOnSecondPage.subject);
  await page.evaluate(()=>sessionStorage.setItem('hold-test-metadata','yes'));
  await page.locator('.subject').first().click();await page.waitForURL(/email-[a-f0-9]+\.html\?/);
  // Change a single metadata record while away. The final authoritative
  // result must replace the cached preview even without a manifest change.
  const part=manifest.segments[Math.floor((total-1-50)/batchSize)];
  const changed=JSON.parse((await fs.readFile(path.join(data,part.meta),'utf8')).slice('MailArchive.receive('.length,-2));
  changed.records.find(r=>r.id===firstOnSecondPage.id).subject='Updated fictional subject';
  await fs.writeFile(path.join(data,part.meta),wrap(changed));
  const returned=performance.now();
  await page.getByText('Back to archive').click();await page.waitForURL(url);
  await page.waitForFunction(()=>window.ArchiveUI?.restoring===true&&document.querySelectorAll('#rows tr').length===50);
  const previewMs=Math.round(performance.now()-returned);
  assert.equal(await page.evaluate(()=>ArchiveUI.records.size),0,'Preview is not a populated authoritative catalog');
  assert.deepEqual(await page.locator('.subject').allTextContents(),previousRows);
  assert.match(await page.locator('#resultInfo').textContent(),/Refreshing catalog/);
  assert.equal(await page.locator('#pageInfo').textContent(),'2 / 719');
  assert.equal(await page.locator('#query').isDisabled(),true);
  assert.equal(await page.locator('#nextTop').isDisabled(),true);
  assert.equal(await page.locator('#pageTargetTop').isDisabled(),true);
  assert.equal(await page.locator('#pageGo').isDisabled(),true);
  await page.waitForFunction(()=>archiveLoadStats.metadata>0);
  // While the catalog is still deliberately held, scroll away from the
  // restored return position. Completion must not snap back to the old row.
  const restoredY=await page.evaluate(()=>window.scrollY);
  await page.mouse.move(600,400);await page.mouse.wheel(0,650);
  await page.waitForFunction(y=>window.scrollY>=y+400,restoredY);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const scrolledY=await page.evaluate(()=>window.scrollY);
  await page.evaluate(()=>releaseTestMetadata());
  await page.waitForFunction(n=>window.ArchiveUI?.records.size===n&&!ArchiveUI.restoring,total);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert(Math.abs((await page.evaluate(()=>window.scrollY))-scrolledY)<=2,'Catalog refresh must preserve the user’s new scroll position');
  assert.equal(await page.locator('.subject').first().textContent(),'Updated fictional subject');
  assert.equal(await page.locator('#pageInfo').textContent(),'2 / 719');
  assert.equal(await page.locator('#query').isDisabled(),false);
  assert.equal(await page.locator('#nextTop').isDisabled(),false);
  assert.equal(await page.locator('#pageGoTop').isDisabled(),false);
  assert.equal(await page.locator('#pageTarget').inputValue(),'2');
  assert.equal((await page.evaluate(()=>archiveLoadStats)).manifest,1);
  assert.equal((await page.evaluate(()=>archiveLoadStats)).metadata,manifest.segments.length);
  // Repeat a query that needs message text, not just metadata. All small
  // synthetic text shards fit within the LRU byte budget.
  const fulltextStarted=performance.now();
  await page.evaluate(async()=>{document.getElementById('query').value='fictional body';await ArchiveUI.search();});
  const fulltextMs=Math.round(performance.now()-fulltextStarted);
  assert.match(await page.locator('#resultInfo').textContent(),/35,939 messages/);
  const searchReads=(await page.evaluate(()=>archiveLoadStats)).search;
  assert.equal(searchReads,manifest.segments.length);
  const repeatStarted=performance.now();
  await page.evaluate(async()=>{document.getElementById('query').value='body fictional';await ArchiveUI.search();});
  const repeatMs=Math.round(performance.now()-repeatStarted);
  assert.match(await page.locator('#resultInfo').textContent(),/35,939 messages/);
  assert.equal((await page.evaluate(()=>archiveLoadStats)).search,searchReads,'Repeat full-text search should reuse cached small shards');
  assert.deepEqual(errors,[]);
  console.log('PASS '+total+' synthetic records, '+manifest.segments.length+' metadata shards, peak '+loadStats.peak+' concurrent loads, initial '+initialMs+' ms, cached return '+previewMs+' ms (full refresh intentionally held), full-text '+fulltextMs+' ms, repeated full-text '+repeatMs+' ms');
  await context.close();
 }finally{if(browser)await browser.close();await fs.rm(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
