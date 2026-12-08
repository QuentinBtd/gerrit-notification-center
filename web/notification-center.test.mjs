import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Window} from 'happy-dom';

const btn=(root,label)=>root.querySelector(`button[aria-label="${label}"]`);
const settle=()=>new Promise(r=>setTimeout(r,10));
async function harness({loggedIn=true,fail=false,failSave=false,fakePolling=false,stateful=false,count={unread:3,pollSeconds:45},prefs={email:false,browser:false,subscriptions:[]},setup=()=>{}}={}) {
  const bundle=await build({entryPoints:['web/notification-center.ts'],bundle:true,format:'iife',write:false});
  const w=new Window({url:'https://review.example.org/gerrit/'});
  const calls=[],registrations=[],timers=new Map();
  let timerId=0;
  if(fakePolling) {
    w.setTimeout=(callback,delay)=>{const id=++timerId;timers.set(id,{callback,delay});return id;};
    w.clearTimeout=id=>timers.delete(id);
  }
  let callback,gate=null;
  const rows=[{id:2,account_id:7,type:'MENTION',actor:8,project:'<img src=x onerror=alert(1)>',change:12,url:'/c/p/+/12',created_at:100,read_at:null,archived_at:null}];
  const api={getLoggedIn:async()=>loggedIn,get:async url=>{
    calls.push(['get',url]); if(fail) throw Error('private backend detail');
    if(url.includes('count='))return {...count}; // a fresh object per response, like real REST
    const account=url.match(/^\/accounts\/(\d+)$/);
    if(account)return account[1]==='8'?{_account_id:8,name:'Ada Lovelace',username:'ada'}:Promise.reject(Error('404'));
    if(url.includes('~preferences'))return JSON.parse(JSON.stringify(prefs));
    if(!stateful)return {items:rows,next:null};
    const state=new URLSearchParams(url.split('?')[1]).get('state');
    const keep={all:r=>!r.archived_at,unread:r=>!r.archived_at&&!r.read_at,saved:r=>r.saved_at,archived:r=>r.archived_at}[state];
    // Snapshot copies before an optional hold, like a real response computed server-side earlier.
    const page={items:rows.filter(keep).map(r=>({...r})),next:null};
    if(gate)await gate;
    return page;
  },post:async(url,payload)=>{
    calls.push(['post',url,payload]);if(failSave) throw Error('private mutation detail');
    throw Error('Response payload is not prefixed json. Payload: ');
  },fetch:async(method,url,payload)=>{
    if(method==='PUT') {
      calls.push(['put',url,JSON.parse(JSON.stringify(payload))]);
      if(payload.subscriptions.some(x=>x.query==='bad'))return new w.Response('invalid query "bad": unsupported operator',{status:400});
      prefs=JSON.parse(JSON.stringify(payload));return new w.Response(null,{status:200});
    }
    assert.equal(method,'POST');calls.push(['post',url,payload]);
    if(stateful&&!failSave) {
      const [field,value]={read:['read_at',1],unread:['read_at',null],archive:['archived_at',1],unarchive:['archived_at',null],save:['saved_at',1],unsave:['saved_at',null]}[payload.action];
      for(const id of payload.ids??[payload.id])rows.find(r=>r.id===id)[field]=value;
    }
    return new w.Response(failSave?'private mutation detail':null,{status:failSave?500:204});
  }};
  const plugin={url:()=> 'https://review.example.org/gerrit/plugins/notification-center/',restApi:()=>api,
    screen:(...a)=>registrations.push(['screen',...a]),
    registerCustomComponent:(...a)=>registrations.push(['component',...a])};
  w.Gerrit={install:cb=>{callback=cb;}};
  setup(w);
  w.eval(bundle.outputFiles[0].text); callback(plugin);
  const screen=w.document.createElement('notification-center-screen');screen.plugin=plugin;
  w.document.body.append(screen);await settle();
  const hold=()=>{let release;gate=new Promise(r=>{release=()=>{gate=null;r();};});return release;};
  return {w,screen,calls,registrations,plugin,timers,hold};
}

test('official registration and full inbox actions use authenticated Gerrit REST',async()=>{
  const {w,screen,calls,registrations,plugin}=await harness();
  try {
    assert.ok(registrations.some(r=>r[0]==='screen'&&r[1]==='notifications'));
    assert.ok(registrations.some(r=>r[1]==='header-top-right'));
    const root=screen.shadowRoot;
    assert.match(root.textContent,/Inbox/);assert.match(root.textContent,/Saved/);assert.match(root.textContent,/Done/);
    assert.match(root.textContent,/Mentioned/);
    assert.match(root.textContent,/Mentioned · Ada Lovelace/);
    assert.doesNotMatch(root.textContent,/Account 8/);
    assert.match(root.textContent,/<img src=x/);
    assert.equal(root.querySelector('img'),null);
    assert.equal(root.querySelector('a[data-change]').href,'https://review.example.org/gerrit/c/p/+/12');
    const bell=w.document.createElement('notification-center-bell');bell.plugin=plugin;
    w.document.body.append(bell);await settle();
    assert.equal(bell.shadowRoot.querySelector('a').href,'https://review.example.org/gerrit/x/notification-center/notifications');
    assert.equal(bell.shadowRoot.querySelector('gr-icon').getAttribute('icon'),'notifications');
    assert.ok(bell.shadowRoot.querySelector('gr-icon').hasAttribute('filled'));
    assert.equal(bell.shadowRoot.querySelector('.badge').textContent,'3');
    const read=btn(root,'Mark as read');
    read.click();await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.find(c=>c[0]==='post')[2])),{action:'read',id:2});
    btn(root,'Mark as done').click();await settle();
    assert.ok(calls.some(c=>c[2]?.action==='archive'));
    btn(root,'Mark all as read').click();await settle();
    assert.ok(calls.some(c=>c[2]?.action==='read-all'));
    btn(root,'Save').click();await settle();
    assert.ok(calls.some(c=>c[2]?.action==='save'));
    btn(root,'Saved').click();await settle();
    assert.ok(calls.some(c=>c[1].includes('state=saved')));
    assert.equal(btn(root,'Saved').getAttribute('aria-current'),'page');
    btn(root,'Done').click();await settle();
    assert.ok(calls.some(c=>c[1].includes('state=archived')));
  } finally {await w.happyDOM.close();}
});

test('empty 204 mutation response refreshes without a false save failure',async()=>{
  const {w,screen,calls,timers}=await harness({fakePolling:true});
  try {
    const reads=calls.filter(c=>c[0]==='get').length;
    btn(screen.shadowRoot,'Mark as read').click();
    await settle();
    assert.doesNotMatch(screen.shadowRoot.textContent,/Unable to save/);
    assert.equal(calls.filter(c=>c[0]==='post').length,1);
    assert.equal(calls.filter(c=>c[0]==='get').length,reads+2);
    assert.equal(timers.size,1);
  } finally {await w.happyDOM.close();}
});

test('failed save resumes bounded read polling without replaying mutation; detach cancels it',async()=>{
  const {w,screen,calls,timers}=await harness({failSave:true,fakePolling:true});
  try {
    assert.equal(timers.size,1);
    assert.ok(screen.shadowRoot.querySelector('.row.unread'));
    btn(screen.shadowRoot,'Mark as read').click();
    await settle();
    assert.match(screen.shadowRoot.textContent,/Unable to save/);
    assert.doesNotMatch(screen.shadowRoot.textContent,/private mutation detail/);
    assert.equal(calls.filter(c=>c[0]==='post').length,1);
    assert.equal(timers.size,1,'failed save must rearm polling');
    const [id,timer]=[...timers][0];
    assert.equal(timer.delay,45000);
    const reads=calls.filter(c=>c[0]==='get').length;
    timers.delete(id);timer.callback();await settle();
    assert.equal(calls.filter(c=>c[0]==='get').length,reads+2);
    assert.equal(calls.filter(c=>c[0]==='post').length,1,'poll must not retry the save');
    assert.ok(screen.shadowRoot.querySelector('.row.unread'));
    assert.equal(timers.size,1);
    screen.remove();
    assert.equal(timers.size,0);
  } finally {await w.happyDOM.close();}
});

test('anonymous users never query inbox; backend failures reveal no raw payload',async()=>{
  const a=await harness({loggedIn:false});
  try {assert.equal(a.calls.length,0);assert.match(a.screen.shadowRoot.textContent,/Sign in/);} finally {await a.w.happyDOM.close();}
  const b=await harness({fail:true});
  try {assert.match(b.screen.shadowRoot.textContent,/Unable to load/);assert.doesNotMatch(b.screen.shadowRoot.textContent,/private backend detail/);} finally {await b.w.happyDOM.close();}
});

test('Unread filter, Save/Unsave and Done/Move to inbox round-trip',async()=>{
  const {w,screen,calls}=await harness({stateful:true});
  const root=screen.shadowRoot,post=()=>JSON.parse(JSON.stringify(calls.filter(c=>c[0]==='post').at(-1)[2]));
  try {
    btn(root,'Unread').click();await settle();
    assert.ok(calls.at(-1)[1].includes('state=unread'));
    assert.equal(btn(root,'Unread').getAttribute('aria-pressed'),'true');
    assert.equal(btn(root,'Inbox').getAttribute('aria-current'),'page');
    assert.ok(root.querySelector('.row.unread'));
    btn(root,'Mark as read').click();await settle();
    assert.equal(root.querySelector('.row'),null,'read rows leave the Unread filter');
    btn(root,'Unread').click();await settle();
    assert.equal(btn(root,'Unread').getAttribute('aria-pressed'),'false');
    btn(root,'Save').click();await settle();
    assert.deepEqual(post(),{action:'save',id:2});
    btn(root,'Saved').click();await settle();
    btn(root,'Unsave').click();await settle();
    assert.deepEqual(post(),{action:'unsave',id:2});
    assert.equal(root.querySelector('.row'),null);
    btn(root,'Inbox').click();await settle();
    btn(root,'Mark as done').click();await settle();
    assert.equal(root.querySelector('.row'),null);
    btn(root,'Done').click();await settle();
    btn(root,'Move to inbox').click();await settle();
    assert.deepEqual(post(),{action:'unarchive',id:2});
    assert.equal(root.querySelector('.row'),null);
    btn(root,'Inbox').click();await settle();
    assert.ok(root.querySelector('.row'));
  } finally {await w.happyDOM.close();}
});

test('opening an unread notification marks it read and surfaces a failed save',async()=>{
  const ok=await harness({stateful:true});
  try {
    const a=ok.screen.shadowRoot.querySelector('a[data-change]');
    a.addEventListener('click',e=>e.preventDefault()); // keep happy-dom from navigating
    a.click();await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(ok.calls.find(c=>c[0]==='post')[2])),{action:'read',id:2});
    assert.equal(ok.screen.shadowRoot.querySelector('.row.unread'),null);
  } finally {await ok.w.happyDOM.close();}
  const bad=await harness({failSave:true});
  try {
    const a=bad.screen.shadowRoot.querySelector('a[data-change]');
    a.addEventListener('click',e=>e.preventDefault());
    a.click();await settle();
    assert.match(bad.screen.shadowRoot.textContent,/Unable to save/);
    assert.doesNotMatch(bad.screen.shadowRoot.textContent,/private mutation detail/);
  } finally {await bad.w.happyDOM.close();}
});

test('opening an unread notification during a pending refresh still marks it read',async()=>{
  const {w,screen,calls,hold}=await harness({stateful:true});
  const root=screen.shadowRoot;
  try {
    const release=hold(); // holds the list response, already computed as unread
    btn(root,'Refresh').click();await settle();
    assert.ok(btn(root,'Refresh').disabled,'refresh is pending');
    const a=root.querySelector('a[data-change]');
    a.addEventListener('click',e=>e.preventDefault());
    a.click();await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.find(c=>c[0]==='post')[2])),{action:'read',id:2});
    release();await settle();
    assert.equal(root.querySelector('.row.unread'),null);
  } finally {await w.happyDOM.close();}
});

test('Settings tab edits delivery channels and query subscriptions without polling',async()=>{
  const {w,screen,calls,timers}=await harness({fakePolling:true,prefs:{email:false,browser:false,bell:'dropdown',subscriptions:[{query:'project:a',types:['MERGED']}]}});
  const root=screen.shadowRoot;
  try {
    btn(root,'Settings').click();await settle();
    assert.ok(calls.some(c=>c[1].includes('notification-center~preferences')));
    assert.equal(timers.size,0,'no polling while editing settings');
    assert.equal(root.querySelector('input[aria-label="Subscription query"]').value,'project:a');
    assert.match(root.textContent,/Gerrit watched projects/);
    root.querySelector('label input[type=checkbox]').click(); // Email
    assert.ok(root.querySelector('input[name=bell][value=dropdown]').checked,'dropdown by default');
    root.querySelector('input[name=bell][value=drawer]').click();
    btn(root,'Add subscription').click();
    const queries=root.querySelectorAll('input[aria-label="Subscription query"]');
    queries[1].value='bad';queries[1].dispatchEvent(new w.Event('input'));
    btn(root,'Save settings').click();await settle();
    assert.match(root.textContent,/invalid query "bad"/);
    const q=root.querySelectorAll('input[aria-label="Subscription query"]')[1];
    q.value='project:^team/.* branch:main';q.dispatchEvent(new w.Event('input'));
    btn(root,'Save settings').click();await settle();
    const put=calls.filter(c=>c[0]==='put').at(-1)[2];
    assert.equal(put.email,true);
    assert.equal(put.bell,'drawer');
    assert.deepEqual(put.subscriptions[1],{query:'project:^team/.* branch:main',types:['NEW_CHANGE','PATCHSET','COMMENT','MERGED','ABANDONED']});
    assert.match(root.textContent,/Saved\./);
    btn(root,'Remove subscription').click();
    assert.equal(root.querySelectorAll('input[aria-label="Subscription query"]').length,1);
  } finally {await w.happyDOM.close();}
});

test('Settings tab edits block rules like subscriptions',async()=>{
  const {w,screen,calls}=await harness({prefs:{email:false,browser:false,bell:'dropdown',subscriptions:[],blocks:[]}});
  const root=screen.shadowRoot;
  try {
    btn(root,'Settings').click();await settle();
    btn(root,'Add block rule').click();
    const row=root.querySelector('input[aria-label="Block query"]').parentElement;
    assert.ok([...row.querySelectorAll('input[type=checkbox]')].every(b=>!b.checked),'a new rule blocks nothing until a type is picked');
    const q=row.querySelector('input[aria-label="Block query"]');q.value='project:^infra/.*';q.dispatchEvent(new w.Event('input'));
    [...row.querySelectorAll('label')].find(l=>l.textContent==='Comment').querySelector('input').click();
    const from=row.querySelector('input[aria-label="Block authors"]');from.value=' ci-bot, jenkins@example.com ';from.dispatchEvent(new w.Event('input'));
    btn(root,'Save settings').click();await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(c=>c[0]==='put').at(-1)[2].blocks)),
      [{query:'project:^infra/.*',types:['COMMENT'],accounts:['ci-bot','jenkins@example.com']}]);
    btn(root,'Remove block rule').click();
    assert.equal(root.querySelector('input[aria-label="Block query"]'),null);
    assert.equal(root.activeElement,btn(root,'Add block rule'));
  } finally {await w.happyDOM.close();}
});

test('an older server without blocks gets no Blocked controls',async()=>{
  const {screen}=await harness({prefs:{email:false,browser:false,bell:'dropdown',subscriptions:[]}});
  const root=screen.shadowRoot;
  try {
    btn(root,'Settings').click();await settle();
    assert.doesNotMatch(root.textContent,/Blocked/);
    assert.equal(btn(root,'Add block rule'),null);
  } finally {await screen.ownerDocument.defaultView.happyDOM.close();}
});

test('blocked authors show their label and send back the saved ID',async()=>{
  const {w,screen,calls}=await harness({prefs:{email:false,browser:false,bell:'dropdown',subscriptions:[],
    blocks:[{query:'',types:['COMMENT'],accounts:['1001','1002'],names:{'1001':'ci-bot','1002':'1002'}}]}});
  const root=screen.shadowRoot;
  try {
    btn(root,'Settings').click();await settle();
    const from=root.querySelector('input[aria-label="Block authors"]');
    assert.equal(from.value,'ci-bot 1002');
    from.value='ci-bot 1002 other';from.dispatchEvent(new w.Event('input'));
    btn(root,'Save settings').click();await settle();
    assert.deepEqual(calls.filter(c=>c[0]==='put').at(-1)[2].blocks[0].accounts,['1001','1002','other']);
  } finally {await w.happyDOM.close();}
});

test('bell shows browser notifications only for new unread items once permission is granted',async()=>{
  const shown=[];
  const setup=w=>{w.Notification=class {constructor(title,o){shown.push([title,o.tag]);} static permission='granted';};};
  const count={unread:1,latest:2,pollSeconds:45,browser:true};
  const {w,plugin,calls}=await harness({count,setup});
  try {
    const bell=()=>{const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);return b;};
    bell();await settle();
    assert.equal(shown.length,0,'first poll only records a baseline');
    assert.equal(w.localStorage.getItem('notification-center-last-browser-id'),'2');
    w.localStorage.setItem('notification-center-last-browser-id','1');
    bell();await settle();
    assert.deepEqual(shown,[['Mentioned: <img src=x onerror=alert(1)> #12','notification-center-2']]);
    bell();await settle();
    assert.equal(shown.length,1,'already shown items are not repeated');
    count.browser=false;w.localStorage.setItem('notification-center-last-browser-id','1');
    const before=calls.length;bell();await settle();
    assert.equal(shown.length,1);assert.ok(!calls.slice(before).some(c=>c[1].includes('state=unread')));
  } finally {await w.happyDOM.close();}
});

test('first arrival after an empty-inbox baseline is shown',async()=>{
  const shown=[];
  const setup=w=>{w.Notification=class {constructor(title,o){shown.push(o.tag);} static permission='granted';};};
  const count={unread:0,latest:0,pollSeconds:45,browser:true};
  const {w,plugin}=await harness({count,setup});
  try {
    const bell=()=>{const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);};
    bell();await settle();
    assert.equal(w.localStorage.getItem('notification-center-last-browser-id'),'0');
    Object.assign(count,{unread:1,latest:2});
    bell();await settle();
    assert.deepEqual(shown,['notification-center-2']);
  } finally {await w.happyDOM.close();}
});

test('a failed detail fetch is retried on the next poll instead of being lost',async()=>{
  const shown=[];
  const setup=w=>{
    w.Notification=class {constructor(title,o){shown.push(o.tag);} static permission='granted';};
    w.localStorage.setItem('notification-center-last-browser-id','1');
  };
  const {w,plugin}=await harness({count:{unread:1,latest:2,pollSeconds:45,browser:true},setup});
  try {
    const api=plugin.restApi(),get=api.get;let failOnce=true;
    api.get=async url=>{if(url.includes('state=unread')&&failOnce){failOnce=false;throw Error('network');}return get(url);};
    const bell=()=>{const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);return b;};
    const b=bell();await settle();
    assert.equal(shown.length,0);
    assert.equal(w.localStorage.getItem('notification-center-last-browser-id'),'1','not advanced on failure');
    assert.ok(b.shadowRoot.querySelector('.badge'),'bell keeps working after a failed fetch');
    bell();await settle();
    assert.deepEqual(shown,['notification-center-2']);
    assert.equal(w.localStorage.getItem('notification-center-last-browser-id'),'2');
  } finally {await w.happyDOM.close();}
});

test('a browser notification waits for an actor name not yet known',async()=>{
  const shown=[];
  const setup=w=>{
    w.Notification=class {constructor(title,o){shown.push(o.body);} static permission='granted';};
    w.localStorage.setItem('notification-center-last-browser-id','1');
  };
  const {w,plugin}=await harness({count:{unread:1,latest:3,pollSeconds:45,browser:true},setup});
  try {
    const api=plugin.restApi(),get=api.get;
    api.get=async url=>{
      if(url==='/accounts/9')return {_account_id:9,name:'Grace Hopper'};
      if(url.includes('state=unread'))return {items:[{id:3,account_id:7,type:'MERGED',actor:9,project:'p',change:13,url:'/c/p/+/13',created_at:200}],next:null};
      return get(url);
    };
    const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);await settle();
    // An OS notification can't be patched once shown, so it must not fall back to "Account 9".
    assert.deepEqual(shown,['Grace Hopper']);
  } finally {await w.happyDOM.close();}
});

test('an item arriving between the count and the detail fetch is shown once',async()=>{
  const shown=[];
  const setup=w=>{
    w.Notification=class {constructor(title,o){shown.push(o.tag);} static permission='granted';};
    w.localStorage.setItem('notification-center-last-browser-id','1');
  };
  const count={unread:1,latest:2,pollSeconds:45,browser:true};
  const {w,plugin}=await harness({count,setup});
  try {
    const api=plugin.restApi(),get=api.get;
    const newer={id:3,account_id:7,type:'MERGED',actor:8,project:'p',change:13,url:'/c/p/+/13',created_at:200};
    api.get=async url=>{
      if(!url.includes('state=unread'))return get(url);
      const page=await get(url);return {...page,items:[newer,...page.items]};
    };
    const bell=()=>{const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);};
    bell();await settle(); // count says 2, details already contain 3
    assert.deepEqual(shown,['notification-center-2','notification-center-3']);
    assert.equal(w.localStorage.getItem('notification-center-last-browser-id'),'3');
    count.latest=3;
    bell();await settle();
    assert.equal(shown.length,2,'3 is not displayed again');
  } finally {await w.happyDOM.close();}
});

test('unresolvable actors keep their account ID and are fetched only once',async()=>{
  const {w,plugin,calls}=await harness();
  try {
    const api=plugin.restApi(),get=api.get;
    api.get=async url=>{
      if(url.includes('state=')&&!url.includes('count=')){calls.push(['get',url]);return {items:[{id:5,type:'MERGED',actor:99,project:'p',change:3,url:'/c/p/+/3',created_at:100}]};}
      return get(url);
    };
    const open=async()=>{const s=w.document.createElement('notification-center-screen');s.plugin=plugin;w.document.body.append(s);await settle();return s;};
    const s=await open();
    assert.match(s.shadowRoot.textContent,/Merged · Account 99/);
    await open();
    assert.equal(calls.filter(c=>c[1]==='/accounts/99').length,1);
  } finally {await w.happyDOM.close();}
});

test('bell badge follows screen changes and tab focus without waiting for its poll',async()=>{
  const count={unread:3,pollSeconds:45};
  const {w,screen,plugin,calls}=await harness({count,fakePolling:true});
  try {
    const bell=w.document.createElement('notification-center-bell');bell.plugin=plugin;
    w.document.body.append(bell);await settle();
    assert.equal(bell.shadowRoot.querySelector('.badge').textContent,'3');
    count.unread=2;
    btn(screen.shadowRoot,'Mark as read').click();await settle();
    assert.equal(bell.shadowRoot.querySelector('.badge').textContent,'2','updated right after the change');
    count.unread=5;
    w.document.dispatchEvent(new w.Event('visibilitychange'));await settle();
    assert.equal(bell.shadowRoot.querySelector('.badge').textContent,'5','updated when the tab is shown again');
    bell.remove();count.unread=1;
    const before=calls.length;
    btn(screen.shadowRoot,'Mark as read').click();await settle();
    // Only the screen's own refresh reads the count: a detached bell no longer listens.
    assert.equal(calls.slice(before).filter(c=>c[1].includes('count=')).length,1);
  } finally {await w.happyDOM.close();}
});

test('a slow actor-name lookup never blocks the inbox',async()=>{
  const {w,plugin}=await harness();
  try {
    const api=plugin.restApi(),get=api.get;let release;
    api.get=async url=>{
      if(url.includes('state=')&&!url.includes('count='))return {items:[{id:6,type:'MERGED',actor:77,project:'p',change:4,url:'/c/p/+/4',created_at:100}]};
      if(url==='/accounts/77'){await new Promise(r=>{release=r;});return {name:'Grace Hopper'};}
      return get(url);
    };
    const s=w.document.createElement('notification-center-screen');s.plugin=plugin;w.document.body.append(s);await settle();
    const root=s.shadowRoot;
    assert.ok(root.querySelector('.row'),'rows shown while the name is pending');
    assert.match(root.textContent,/Merged · Account 77/);
    assert.equal(btn(root,'Mark as read').disabled,false,'buttons usable while the name is pending');
    release();await settle();
    assert.match(root.textContent,/Merged · Grace Hopper/);
  } finally {await w.happyDOM.close();}
});

test('a late actor-name lookup does not disturb Settings editing',async()=>{
  const {w,plugin}=await harness();
  try {
    const api=plugin.restApi(),get=api.get;let release;
    api.get=async url=>{
      if(url.includes('state=')&&!url.includes('count='))return {items:[{id:6,type:'MERGED',actor:78,project:'p',change:4,url:'/c/p/+/4',created_at:100}]};
      if(url.includes('~preferences'))return {email:false,browser:false,subscriptions:[{query:'project:a',types:['MERGED']}]};
      if(url==='/accounts/78'){await new Promise(r=>{release=r;});return {name:'Grace Hopper'};}
      return get(url);
    };
    const s=w.document.createElement('notification-center-screen');s.plugin=plugin;w.document.body.append(s);await settle();
    const root=s.shadowRoot;
    btn(root,'Settings').click();await settle();
    const input=root.querySelector('input[aria-label="Subscription query"]');
    input.focus();input.value='project:a branch:ma';input.dispatchEvent(new w.Event('input'));
    release();await settle();
    assert.ok(input.isConnected,'focused input is not replaced');
    assert.equal(root.activeElement,input);
    assert.equal(input.value,'project:a branch:ma');
    btn(root,'Inbox').click();await settle();
    assert.match(root.textContent,/Merged · Grace Hopper/,'resolved name used once back in the inbox');
  } finally {await w.happyDOM.close();}
});

test('inbox shows 25 per page with Previous/Next over keyset cursors',async()=>{
  const {w,plugin,calls}=await harness();
  try {
    const all=Array.from({length:60},(_,i)=>({id:60-i,type:'MERGED',actor:8,project:'p',change:100+i,url:'/c/p/+/1',created_at:1}));
    const api=plugin.restApi(),get=api.get;let failList=false;
    api.get=async url=>{
      if(!url.includes('state=')||url.includes('count='))return get(url);
      calls.push(['get',url]);if(failList)throw Error('down');
      const q=new URLSearchParams(url.split('?')[1]),before=Number(q.get('before')||Infinity),limit=Number(q.get('limit'));
      const items=all.filter(n=>n.id<before&&!n.archived_at).slice(0,limit);
      return {items,next:items.length===limit&&items.at(-1).id>1?items.at(-1).id:undefined};
    };
    const s=w.document.createElement('notification-center-screen');s.plugin=plugin;w.document.body.append(s);await settle();
    const root=s.shadowRoot,rows=()=>root.querySelectorAll('.row').length,range=()=>root.querySelector('.range').textContent;
    assert.ok(calls.some(c=>c[1].includes('limit=25')));
    assert.equal(rows(),25);assert.equal(range(),'1–25');
    assert.equal(btn(root,'Previous page').disabled,true);
    btn(root,'Next page').click();await settle();
    assert.equal(range(),'26–50');assert.ok(calls.at(-1)[1].includes('before=36'));
    btn(root,'Next page').click();await settle();
    assert.equal(rows(),10);assert.equal(range(),'51–60');
    assert.equal(btn(root,'Next page').disabled,true);
    btn(root,'Previous page').click();await settle();
    assert.equal(range(),'26–50');assert.ok(calls.at(-1)[1].includes('before=36'));
    btn(root,'Next page').click();await settle();
    const fetch=api.fetch;
    api.fetch=async(method,url,payload)=>{for(const id of payload.ids??[])all.find(n=>n.id===id).archived_at=1;return fetch(method,url,payload);};
    root.querySelector('input[aria-label="Select all on this page"]').click();await settle();
    btn(root,'Mark selected as done').click();await settle();await settle();
    assert.equal(range(),'26–50','an emptied last page steps back');assert.equal(rows(),25);
    btn(root,'Done').click();await settle();
    assert.equal(range(),'1–25','switching folders goes back to page 1');
    btn(root,'Next page').click();await settle();
    failList=true;btn(root,'Refresh').click();await settle();
    assert.equal(range(),'','a failed page 2 shows no range');
    assert.equal(btn(root,'Previous page').disabled,false);
    failList=false;btn(root,'Previous page').click();await settle();
    assert.equal(range(),'1–25','Previous recovers from a failed page');
  } finally {await w.happyDOM.close();}
});

test('selected notifications are marked read or done in one request',async()=>{
  const {w,screen,calls}=await harness({stateful:true});
  const root=screen.shadowRoot,posts=()=>calls.filter(c=>c[0]==='post').map(c=>JSON.parse(JSON.stringify(c[2])));
  try {
    assert.equal(btn(root,'Mark selected as done'),null,'bulk actions only with a selection');
    root.querySelector('input[aria-label="Select all on this page"]').click();await settle();
    assert.match(root.textContent,/1 selected/);
    assert.ok(root.querySelector('.row.selected'));
    btn(root,'Mark selected as read').click();await settle();
    assert.deepEqual(posts().at(-1),{action:'read',ids:[2]});
    assert.equal(root.querySelector('.row.unread'),null);
    assert.doesNotMatch(root.textContent,/\d+ selected/,'selection cleared after the action');
    root.querySelector('input[aria-label^="Select p"],input[aria-label^="Select <img"]').click();await settle();
    btn(root,'Mark selected as done').click();await settle();
    assert.deepEqual(posts().at(-1),{action:'archive',ids:[2]});
    assert.equal(root.querySelector('.row'),null);
    btn(root,'Done').click();await settle();
    root.querySelector('input[aria-label="Select all on this page"]').click();await settle();
    btn(root,'Move selected to inbox').click();await settle();
    assert.deepEqual(posts().at(-1),{action:'unarchive',ids:[2]});
  } finally {await w.happyDOM.close();}
});

test('selecting by keyboard keeps focus on the checkbox',async()=>{
  const {w,screen}=await harness({stateful:true});
  const root=screen.shadowRoot;
  try {
    // Select all (checks the row), then untick the row: each click re-renders the screen.
    for (const [label,checked] of [['Select all on this page',true],['Select <img src=x onerror=alert(1)> #12',false]]) {
      const box=root.querySelector(`input[aria-label="${label}"]`);
      box.focus();box.click();await settle();
      assert.notEqual(root.activeElement,box,'the screen was re-rendered');
      assert.equal(root.activeElement?.getAttribute('aria-label'),label,'focus kept: '+label);
      assert.equal(root.activeElement.checked,checked);
    }
  } finally {await w.happyDOM.close();}
});

test('bell opens a compact dropdown or drawer per preference, or keeps the page link',async()=>{
  const count={unread:3,pollSeconds:45,bell:'dropdown'};
  const {w,plugin,calls}=await harness({count});
  const panel=()=>w.document.querySelector('notification-center-screen[compact]');
  const click=(a,init={})=>{const e=new w.MouseEvent('click',{bubbles:true,cancelable:true,composed:true,...init});a.dispatchEvent(e);return e;};
  try {
    const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);await settle();
    const link=()=>b.shadowRoot.querySelector('a.bell');
    const counts=()=>calls.filter(c=>c[1]?.includes('count=true')).length, before=counts();
    assert.ok(click(link()).defaultPrevented);
    assert.equal(w.document.activeElement,panel(),'keyboard focus moves into the panel while it loads');
    await settle();
    assert.equal(panel().getAttribute('compact'),'dropdown');
    assert.equal(counts(),before,'the panel reuses the bell count');
    assert.equal(link().getAttribute('aria-expanded'),'true');
    const root=panel().shadowRoot;
    assert.match(root.textContent,/Mentioned/,'same inbox content as the page');
    assert.equal(btn(root,'Settings'),null);
    assert.equal(root.querySelector('a[aria-label="Open notification center"]').href,'https://review.example.org/gerrit/x/notification-center/notifications');
    w.document.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape'}));
    assert.equal(panel(),null);
    assert.equal(link().getAttribute('aria-expanded'),'false');
    assert.ok(!click(link(),{ctrlKey:true}).defaultPrevented,'modified click opens the page');
    assert.equal(panel(),null);
    count.bell='drawer';b.remove();w.document.body.append(b);await settle();
    click(link());await settle();
    assert.equal(panel().getAttribute('compact'),'drawer');
    btn(panel().shadowRoot,'Close').click();
    assert.equal(panel(),null);
    assert.equal(b.shadowRoot.activeElement,link(),'Close returns focus to the bell');
    // happy-dom 21 throws in ShadowRoot.activeElement while focus sits in another shadow root.
    link().blur();
    click(link());await settle();
    const dialog=w.document.querySelector('dialog.notification-center-drawer');
    assert.ok(dialog.open&&dialog.contains(panel()),'the drawer is a modal dialog: the page beneath is inert');
    assert.equal(dialog.getAttribute('aria-label'),'Notifications');
    assert.equal(panel().getAttribute('role'),null,'one dialog role, on the <dialog>');
    btn(panel().shadowRoot,'Refresh').click(); // busy: every action waits, but Close stays usable
    assert.equal(btn(panel().shadowRoot,'Close').disabled,false);
    await settle();
    dialog.dispatchEvent(new w.MouseEvent('click',{bubbles:true}));
    assert.equal(panel(),null,'a click on the backdrop closes the drawer');
    assert.equal(w.document.querySelector('dialog'),null);
    click(link());await settle();
    w.document.querySelector('dialog').dispatchEvent(new w.Event('cancel',{cancelable:true}));
    assert.equal(panel(),null,'a native dismiss request closes the drawer');
    assert.equal(w.document.querySelector('dialog'),null);
    count.bell='dropdown';b.remove();w.document.body.append(b);await settle();
    click(link());await settle();
    w.document.addEventListener('click',e=>e.preventDefault(),{capture:true,once:true}); // no real navigation
    panel().shadowRoot.querySelector('a.title').dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true,composed:true,ctrlKey:true}));
    await settle();
    assert.ok(panel(),'Ctrl-click on a change opens a background tab and keeps the panel');
    w.document.body.dispatchEvent(new w.PointerEvent('pointerdown',{bubbles:true,composed:true}));
    assert.equal(panel(),null,'outside click closes the dropdown');
    link().focus();w.document.dispatchEvent(new w.Event('notification-center-changed'));await settle();
    assert.equal(b.shadowRoot.activeElement,link(),'a bell re-render keeps keyboard focus');
    link().blur();
    count.bell='page';b.remove();w.document.body.append(b);await settle();
    assert.ok(!click(link()).defaultPrevented);
    assert.equal(link().getAttribute('aria-haspopup'),null);
    assert.equal(panel(),null);
  } finally {await w.happyDOM.close();}
});

test('panel keeps its scroll on refresh and still updates the bell when closed mid-save',async()=>{
  const {w,plugin,calls,hold}=await harness({stateful:true});
  try {
    const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);await settle();
    b.shadowRoot.querySelector('a.bell').click();await settle();
    const p=w.document.querySelector('notification-center-screen[compact]');
    const list=()=>p.shadowRoot.querySelector('.list');
    Object.defineProperty(w.HTMLElement.prototype,'scrollTop',{configurable:true,get(){return this._st??0;},set(v){this._st=v;}});
    list().scrollTop=120;
    btn(p.shadowRoot,'Refresh').click();await settle();
    assert.equal(list().scrollTop,120,'same folder and page keep the scroll position');
    let changed=0;w.document.addEventListener('notification-center-changed',()=>changed++);
    const release=hold();
    btn(p.shadowRoot,'Mark as read').click();
    w.document.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape'}));
    assert.equal(w.document.querySelector('notification-center-screen[compact]'),null);
    await settle();release();await settle();
    assert.ok(calls.some(c=>c[2]?.action==='read'));
    assert.equal(changed,1,'a save that finishes after closing still refreshes the bell');
  } finally {await w.happyDOM.close();}
});

test('panel keeps focus and the newest count, and its saves refresh the full screen',async()=>{
  const count={unread:3,pollSeconds:45,bell:'dropdown'};
  const {w,screen,plugin,hold}=await harness({count,stateful:true});
  try {
    const b=w.document.createElement('notification-center-bell');b.plugin=plugin;w.document.body.append(b);await settle();
    b.shadowRoot.querySelector('a.bell').click();await settle();
    const p=w.document.querySelector('notification-center-screen[compact]'),r=p.shadowRoot;
    const deep=()=>{let a=w.document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;return a;};
    r.querySelector('a.title').focus();
    count.unread=2;w.document.dispatchEvent(new w.Event('notification-center-changed'));await settle();
    assert.equal(r.querySelector('.side .n').textContent,'2');
    assert.equal(deep()?.dataset.focus,'change-2','a count update or list refresh keeps focus on the change link');
    const release=hold();
    btn(r,'Refresh').click();await settle(); // the list request is held
    count.unread=1;w.document.dispatchEvent(new w.CustomEvent('notification-center-changed',{detail:p}));await settle();
    release();await settle();
    assert.equal(r.querySelector('.side .n').textContent,'1','a slow list response does not roll the count back');
    const mark=r.querySelector('[data-focus="read-2"]');mark.focus();mark.click();await settle();
    assert.equal(btn(r,'Mark as unread').dataset.focus,'read-2');
    assert.equal(deep()?.dataset.focus,'read-2','focus stays on the toggled button after the save');
    assert.ok(screen.shadowRoot.querySelector('.row'));
    btn(r,'Mark as done').click();await settle();
    assert.equal(screen.shadowRoot.querySelector('.row'),null,'a save in the panel refreshes the full screen beneath');
    const again=hold(),refresh=btn(r,'Refresh');refresh.focus();refresh.click();await settle();
    assert.ok(btn(r,'Refresh').disabled,'loading: the focused control is disabled');
    again();await settle();
    assert.equal(deep()?.dataset.focus,'Refresh','focus returns once the control is enabled again');
    const focusOpts=[],focus=w.HTMLElement.prototype.focus;
    w.HTMLElement.prototype.focus=function(o){focusOpts.push(o);return focus.call(this,o);};
    count.unread=0;btn(r,'Refresh').click();await settle(); // another tab read everything
    assert.equal(r.querySelector('.side .n'),null,'panel Refresh also recounts');
    assert.equal(b.shadowRoot.querySelector('.badge'),null);
    assert.ok(focusOpts.length&&focusOpts.every(o=>o?.preventScroll),'restoring focus never scrolls the list');
    w.HTMLElement.prototype.focus=focus;
    b.remove(); // closes the panel before teardown, like leaving the page
  } finally {await w.happyDOM.close();}
});

test('removing a subscription by keyboard focuses the one now in its place',async()=>{
  const subs=['a','b','c'].map(q=>({query:'project:'+q,types:['MERGED']}));
  const {w,screen}=await harness({prefs:{email:false,browser:false,bell:'dropdown',subscriptions:subs}});
  const root=screen.shadowRoot;
  const queries=()=>[...root.querySelectorAll('input[aria-label="Subscription query"]')].map(q=>q.value);
  try {
    btn(root,'Settings').click();await settle();
    const removes=()=>root.querySelectorAll('button[aria-label="Remove subscription"]');
    removes()[1].focus();removes()[1].click();
    assert.deepEqual(queries(),['project:a','project:c']);
    assert.equal(root.activeElement,removes()[1],'focus moves to the next subscription, not the first');
    removes()[1].click();
    assert.equal(root.activeElement,removes()[0],'after the last one, focus moves to the previous');
    removes()[0].click();
    assert.equal(root.activeElement,btn(root,'Add subscription'));
  } finally {await w.happyDOM.close();}
});
