// Двухсторонний e2e в Edge: врач + гость через реальный сервер (по умолчанию localhost:5000) и собранный web (127.0.0.1:3002).
// Запуск: node olm-e2e-browser.cjs; puppeteer-core берётся из C:/Users/volyy/webtest. Алгоритм (olm-v1 или x25519-box) зависит от сборки (REACT_APP_OLM=1).
const p=require('puppeteer-core');
const API=process.env.API_URL||'http://localhost:5000', WEB=process.env.WEB_URL||'http://localhost:3002';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const j=async(path,opt={})=>{const r=await fetch(API+path,{...opt,headers:{'Content-Type':'application/json',...(opt.headers||{})}});return r.json()};
(async()=>{
 const login=await j('/api/auth/login',{method:'POST',body:JSON.stringify({email:'doctor@medchat.test',password:'Test1234!'})});
 const H={Authorization:'Bearer '+login.accessToken};
 const inv=await j('/api/chats/invites',{method:'POST',headers:H,body:'{}'});
 console.log('invite',!!inv.token);
 const b=await p.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:'new'});
 const errs=[];
 const mk=async(name)=>{const ctx=await b.createBrowserContext();const pg=await ctx.newPage();
  pg.on('response',async r=>{if(r.status()>=400&&r.url().includes(API+'/api')||r.status()>=400&&r.url().includes(':5000/api')){let t='';try{t=(await r.text()).slice(0,260)}catch(e){}errs.push(name+' HTTP '+r.status()+' '+r.request().method()+' '+r.url().replace(API,'')+' '+t)}});
  pg.on('pageerror',e=>errs.push(name+': '+e.message.slice(0,200)));
  pg.on('console',m=>{if(m.type()==='error')errs.push(name+' console: '+m.text().slice(0,200))});
  return pg};
 const g=await mk('guest');
 await g.goto(WEB+'/connect?token='+inv.token,{waitUntil:'networkidle2'});
 await g.waitForSelector('input[type=checkbox]',{timeout:15000});
 await g.click('input[type=checkbox]');
 await g.evaluate(()=>document.querySelector('button[type=submit],form button').click());
 await g.waitForFunction(()=>location.pathname.startsWith('/chats/'),{timeout:20000});
 const chatId=g.url().split('/chats/')[1];
 console.log('guest in chat',chatId);
 await g.waitForSelector('textarea',{timeout:20000}); await wait(3000);
 const d=await mk('doctor');
 await d.goto(WEB+'/login',{waitUntil:'domcontentloaded'});
 await d.evaluate(async ({apiUrl,credentials})=>{
  const response=await fetch(apiUrl+'/api/auth/login',{
   method:'POST',
   credentials:'include',
   headers:{'Content-Type':'application/json','X-Requested-With':'MedChat-Web'},
   body:JSON.stringify(credentials),
  });
  if(!response.ok) throw new Error('Cookie login failed: HTTP '+response.status);
 },{apiUrl:API,credentials:{email:'doctor@medchat.test',password:'Test1234!'}});
 await d.goto(WEB+'/chats/'+chatId,{waitUntil:'networkidle2'});
 await d.waitForSelector('textarea',{timeout:20000}); await wait(3000);
 const send=async(pg,t)=>{await pg.click('textarea');await pg.type('textarea',t);await pg.evaluate(()=>document.querySelector('form button[type=submit], form .btn-primary').click());await wait(2500)};
 const body=pg=>pg.evaluate(()=>document.body.innerText);
 await send(d,'Здравствуйте, это врач (olm)');
 await wait(1500);
 console.log('guest sees doctor msg:',(await body(g)).includes('Здравствуйте, это врач (olm)'));
 await send(g,'Ответ гостя (olm)');
 await wait(1500);
 console.log('doctor sees guest msg:',(await body(d)).includes('Ответ гостя (olm)'));
 await send(d,'Второе от врача');
 console.log('guest sees 2nd:',(await body(g)).includes('Второе от врача'));
 // reload both: history must decrypt from cache
 await g.reload({waitUntil:'networkidle2'});await wait(3000);
 await d.reload({waitUntil:'networkidle2'});await wait(3000);
 const gb=await body(g), db=await body(d);
 console.log('guest after reload:',['Здравствуйте, это врач (olm)','Ответ гостя (olm)','Второе от врача'].map(s=>gb.includes(s)));
 console.log('doctor after reload:',['Здравствуйте, это врач (olm)','Ответ гостя (olm)','Второе от врача'].map(s=>db.includes(s)));
 const msgs=await j('/api/chats/'+chatId+'/messages?limit=10',{headers:H});
 console.log('server algs:',(msgs.data||[]).map(m=>(m.metadata&&m.metadata.e2e&&m.metadata.e2e.alg)+'|content='+JSON.stringify(m.content)));
 console.log('plaintext on server:',JSON.stringify(msgs).includes('Ответ гостя'));
 console.log('errors',errs.filter(e=>!e.includes('console:')).slice(0,8));
 await b.close();
})().catch(e=>{console.log('FAIL',e.message);process.exit(1)});
