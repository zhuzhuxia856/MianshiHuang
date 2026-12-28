// Launch the built app in an isolated Electron profile with synthetic data only.
const {app, BrowserWindow, session}=require('electron');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const base=fs.mkdtempSync(path.join(os.tmpdir(),'coach-smoke-'));
app.setPath('userData',base);
app.disableHardwareAcceleration();
const output=path.join(root,'.verification','coach-v02');
fs.mkdirSync(output,{recursive:true});
delete process.env.ELECTRON_RENDERER_URL;
delete process.env.COACH_BACKEND_URL;
const mainFile=path.join(root,'out/main/index.js');
if (!/const releaseBackendUrl = ["']{2};/.test(fs.readFileSync(mainFile,'utf8'))) {
  fs.writeFileSync(path.join(output,'result.txt'),'Only a local build without an embedded backend may run this smoke test.');
  app.exit(1);return;
}
const fail=err=>{fs.writeFileSync(path.join(output,'result.txt'),String(err.stack||err)+'\n'+trace.join('\n'));app.exit(1);};
const trace=[];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const fake=http.createServer(async(req,res)=>{
  let data='';for await(const chunk of req)data+=chunk;
  const input=JSON.parse(data);
  const content=input.messages[0].content;
  let result;
  if(input.messages.some(m=>Array.isArray(m.content)&&m.content.filter(x=>x.type==='image_url').length===4))result='四张题目图片均已收到';
  else if(content.includes('feedback'))result=JSON.stringify({score:63,feedback:'补充指标',reference:'对照测试',followUp:'如何验证结果？'});
  else result=JSON.stringify(['请描述一个项目','团队如何分工？']);
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:result}}]}));
});
fake.listen(0,'127.0.0.1');
BrowserWindow.prototype.show=function(){};
setTimeout(()=>fail(new Error('timeout')),55000);
app.on('browser-window-created',(_,win)=>{
  const page=win.webContents;
  page.on('console-message',(_event,level,message)=>{if(level>1)trace.push(String(message).slice(0,200))});
  page.once('did-finish-load',async()=>{
    try {
      const run=js=>page.executeJavaScript(js);
      const wait=async(js)=>{for(let i=0;i<80;i++){if(await run(js))return;await pause(75)} throw Error(js+' '+await run('document.body.innerText.slice(0,1400)'))};
      const snapshot=async name=>{
        await pause(290);
        fs.writeFileSync(path.join(output,name+'.png'),(await page.capturePage()).toPNG());
        const info=await run('({width:innerWidth,scroll:document.body.scrollWidth,heading:[...document.querySelectorAll("h1")].find(x=>x.offsetWidth)?.textContent})');
        trace.push(name+': '+JSON.stringify(info));
        assert.ok(info.scroll<=info.width+1,name+' horizontal overflow');
      };
      const click=async(label,selector='button')=>{
        const target='[...document.querySelectorAll('+JSON.stringify(selector)+')].find(x=>x.offsetWidth&&!x.disabled&&x.innerText.trim()==='+JSON.stringify(label)+')';
        await wait('Boolean('+target+')');await run(target+'.click()');await pause(180)
      };
      const field=async(sel,v)=>{
        await wait('Boolean(document.querySelector('+JSON.stringify(sel)+'))');
        await run('(()=>{const x=document.querySelector('+JSON.stringify(sel)+');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(x),"value").set.call(x,'+JSON.stringify(v)+');x.dispatchEvent(new Event(x.tagName==="SELECT"?"change":"input",{bubbles:true}))})()');await pause(80)
      };
      win.setContentSize(1180,800);
      await wait('Boolean(document.querySelector(".practice-tile"))');
      await wait('!document.querySelector(".loading-state")');
      await wait('Boolean([...document.querySelectorAll("h1")].find(x=>x.offsetWidth)?.textContent.includes("工作台"))');
      assert.equal(await run('window.coach.getBillingMode()'),false);
      await pause(800);
      await snapshot('home');
      await run('window.coach.updateSettings('+JSON.stringify({llmBaseUrl:'http://127.0.0.1:'+fake.address().port+'/v1',llmModel:'fixture'})+')');
      await click('个人知识库','.nav-item');
      await click('新建资料');await field('.knowledge-editor-body input','数据库项目');await field('.knowledge-editor-body textarea','我的项目运用了事务和索引。');await click('保存资料');
      assert.equal(await run('window.coach.listKnowledge().then(x=>x.length)'),1);
      await snapshot('knowledge');
      await click('练习题库','.nav-item'); await click('导入面经'); await field('#question-position','数据工程师');await field('#question-paste','1. 索引如何选择？\n2. 怎么回滚？');await click('保存到题库');
      await wait('document.body.innerText.includes("怎么回滚")');
      await click('AI 模拟面试','.nav-item'); await field('#mock-position','数据工程师');await field('#mock-count','1');
      await snapshot('setup');await click('开始模拟面试');
      await field('#mock-answer','我先排查瓶颈，再做基准测试。');await click('提交并继续');await wait('document.body.innerText.includes("如何验证结果")');
      await snapshot('followup');await field('#mock-answer','我对比了两版耗时。');await click('提交并继续');
      await wait('document.body.innerText.includes("本场练习报告")');await snapshot('report');
      assert.equal(await run('window.coach.listMocks().then(r=>r[0].turns.length)'),2);
      await click('图片练习','.nav-item');await snapshot('image');
      await run('(async()=>{const canvas=document.createElement("canvas");canvas.width=80;canvas.height=80;const dt=new DataTransfer();for(let i=0;i<4;i++){const blob=await new Promise(r=>canvas.toBlob(r));dt.items.add(new File([blob],"q"+i+".png",{type:"image/png"}))}const x=[...document.querySelectorAll("input[type=file]")].find(x=>x.accept.includes("image"));x.files=dt.files;x.dispatchEvent(new Event("change",{bubbles:true}))})()');
      await pause(240);
      const btn=await run('[...document.querySelectorAll("button.primary")].find(x=>x.offsetWidth&&!x.disabled&&/提交|开始解析|解析题目|发送/.test(x.innerText))?.innerText');
      if(!btn) throw Error(await run('document.body.innerText'));
      await click(btn.trim());await wait('document.body.innerText.includes("四张题目图片均已收到")');
      await snapshot('solved');await click('设置','.nav-item');await snapshot('settings');
      await click('添加热词');await field('#vocabulary-term-0','PyTorch');await field('#vocabulary-alias-0','派托奇，派托池');await click('保存设置');
      assert.equal(await run('window.coach.getBootstrap().then(x=>x.settings.vocabulary[0].aliases.length)'),2);
      win.setContentSize(945,645);await click('对话练习','.nav-item');await snapshot('conversation');
      await click('AI 模拟面试','.nav-item');await snapshot('narrow');
      await click('历史与复盘','.nav-item');await snapshot('history');
      if(trace.some(line=>line.includes('Uncaught')))throw Error(trace.join('\n'));
      fs.writeFileSync(path.join(output,'result.txt'),'PASS\n'+trace.join('\n'));
      fake.close();app.exit(0);
    }catch(error){fail(error)}
  });
});
app.whenReady().then(()=>{session.defaultSession.setPermissionRequestHandler((_w,_p,cb)=>cb(false));});
require(mainFile);
