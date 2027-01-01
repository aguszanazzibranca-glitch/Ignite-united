const express=require('express'),http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),bcrypt=require('bcryptjs');
const app=express(),server=http.createServer(app),io=require('socket.io')(server,{maxHttpBufferSize:3e6});
const FILE=path.join(process.env.DATA_DIR||__dirname,'data.json');
let db={users:{},tokens:{},chats:{}};
// With DATABASE_URL set, data lives in Postgres and survives restarts. Without it, a local file is used.
const pg=process.env.DATABASE_URL?new (require('pg').Pool)({connectionString:process.env.DATABASE_URL,max:2}):null;
if(pg)pg.on('error',e=>console.error(e.message));
const stored=new Map();
const rows=()=>new Map([['users',db.users],['tokens',db.tokens],...Object.entries(db.chats).map(([id,c])=>['chat:'+id,c])].map(([k,v])=>[k,JSON.stringify(v)]));
async function load(){
  if(!pg){if(fs.existsSync(FILE))db=JSON.parse(fs.readFileSync(FILE));return console.log('Saving to a file. Set DATABASE_URL to keep data on free hosting.')}
  await pg.query('create table if not exists ignite(k text primary key, v text not null)');
  for(const{k,v}of(await pg.query('select k,v from ignite')).rows){stored.set(k,v);
    if(k.startsWith('chat:'))db.chats[k.slice(5)]=JSON.parse(v);else db[k]=JSON.parse(v)}
  console.log('Database connected');
}
async function write(){
  if(!pg)return fs.promises.writeFile(FILE,JSON.stringify(db));
  const now=rows();
  for(const[k,v]of now)if(stored.get(k)!==v){await pg.query('insert into ignite values($1,$2) on conflict(k) do update set v=$2',[k,v]);stored.set(k,v)}
  for(const k of[...stored.keys()])if(!now.has(k)){await pg.query('delete from ignite where k=$1',[k]);stored.delete(k)}
}
let timer,queue=Promise.resolve();
const flush=()=>{timer=null;return queue=queue.then(write).catch(e=>{console.error('Save failed:',e.message);save()})};
const save=()=>{timer||(timer=setTimeout(flush,300))};
process.on('SIGTERM',()=>{clearTimeout(timer);flush().finally(()=>process.exit(0))});
const has=(o,k)=>typeof k==='string'&&Object.hasOwn(o,k);
const ice=[{urls:'stun:stun.l.google.com:19302'},...JSON.parse(process.env.ICE_SERVERS||'[]')];
const page=fs.readFileSync(path.join(__dirname,'public/index.html'),'utf8');
const sha=crypto.createHash('sha256').update(page.split('<script>')[1].split('</script>')[0]).digest('base64');
app.use((q,res,next)=>{res.set({'Content-Security-Policy':`default-src 'self'; script-src 'self' 'sha256-${sha}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'`,
 'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Strict-Transport-Security':'max-age=31536000'});next()});
app.use(express.static(path.join(__dirname,'public')));
const digest=t=>crypto.createHash('sha256').update(String(t)).digest('hex');
const blocked=(a,b)=>db.users[a].blocked.includes(b)||db.users[b].blocked.includes(a);
const checkBox=b=>{if(!b||typeof b.iv!=='string'||typeof b.body!=='string'||typeof b.keys!=='object'||JSON.stringify(b).length>2.2e6)throw Error('Message is too large or invalid');return{iv:b.iv,body:b.body,keys:b.keys}};
const hits={};const limit=(k,max,ms)=>{const h=hits[k]&&Date.now()-hits[k].t<ms?hits[k]:(hits[k]={c:0,t:Date.now()});if(++h.c>max)throw Error('Slow down and try again shortly')};
const online=n=>io.sockets.adapter.rooms.has('u:'+n);
const contacts=n=>[...new Set([n,...Object.values(db.chats).filter(c=>c.members.includes(n)).flatMap(c=>[...c.members,...c.msgs.map(m=>m.from)])])];
function state(n){const chats=Object.values(db.chats).filter(c=>c.members.includes(n));chats.forEach(c=>{if(c.group&&!c.admins?.length)c.admins=[c.members[0]]});
  const owner=n===String(process.env.OWNER||'').trim().toLowerCase();
  return{me:n,ice,owner,chats,blocked:db.users[n].blocked,
  users:contacts(n).map(name=>({name,avatar:db.users[name].avatar,display:db.users[name].display||'',tag:db.users[name].tag||'',pub:db.users[name].pub,online:!blocked(n,name)&&online(name)}))}}
const sync=names=>names.forEach(n=>online(n)&&io.to('u:'+n).emit('state',state(n)));
const toChat=(c,ev,d)=>c.members.forEach(n=>io.to('u:'+n).emit(ev,d));
const fails={};

io.on('connection',s=>{
  let me;
  const on=(ev,fn)=>s.on(ev,async(d,ack)=>{
    try{if(ev!=='auth'&&!me)return;const r=await fn(d||{});ack&&ack(r||{})}
    catch(e){ack&&ack({error:e.message})}});
  const mine=id=>{if(!has(db.chats,id)||!db.chats[id].members.includes(me))throw Error('Chat not found');return db.chats[id]};
  const leaveCall=()=>{const r=s.data.call;if(!r)return;s.leave(r);s.data.call=null;io.to(r).emit('peer-left',s.id)};

  on('auth',async({mode,user,pass,token,pub,vault})=>{
    let n;const ip=String(s.handshake.headers['x-forwarded-for']||s.handshake.address).split(',').pop().trim();
    if(token){const t=has(db.tokens,digest(token))&&db.tokens[digest(token)];if(!t||t.exp<Date.now())throw Error('Please log in again');n=t.n}
    else{
      limit('ip:'+ip,20,600000);
      n=String(user||'').trim().toLowerCase();pass=String(pass||'');
      if(!/^[a-z0-9_]{3,20}$/.test(n)||!/^[a-f0-9]{64}$/.test(pass))throw Error('Username: 3-20 letters, numbers or _');
      if(mode==='register'){
                if(typeof pub?.x!=='string'||typeof pub?.y!=='string'||typeof vault?.data!=='string'||JSON.stringify(vault).length>2000)throw Error('Could not create keys');
        const hash=await bcrypt.hash(pass,10);
        if(has(db.users,n))throw Error('That username is taken');
        db.users[n]={hash,avatar:'',pub:{kty:'EC',crv:'P-256',x:pub.x,y:pub.y},vault:{iv:vault.iv,data:vault.data},blocked:[]};
      }else{
        limit('login:'+n,8,60000);
        if(!has(db.users,n)||!await bcrypt.compare(pass,db.users[n].hash))throw Error('Wrong username or password');
      }
      token=crypto.randomBytes(24).toString('hex');db.tokens[digest(token)]={n,exp:Date.now()+30*864e5};save();
    }
    me=n;s.data.token=token;s.join('u:'+n);sync(contacts(n));
    setTimeout(()=>Object.values(db.chats).filter(c=>c.members.includes(n)).forEach(c=>{const id=[...(io.sockets.adapter.rooms.get('c:'+c.id)||[])][0],t=id&&io.sockets.sockets.get(id);if(t&&t.data.name!==n)s.emit('ring',{chat:c.id,from:t.data.name})}),1500);return{token,name:n,vault:db.users[n].vault,pub:db.users[n].pub};
  });
  on('logout',()=>{delete db.tokens[digest(s.data.token)];save();s.disconnect()});
  on('avatar',({data})=>{
    if(!/^data:image\/(png|jpeg|webp);base64,[\w+/=]+$/.test(data)||data.length>100000)throw Error('Use a small image');
    db.users[me].avatar=data;save();sync(contacts(me))});

  on('block',({name})=>{if(!has(db.users,name)||name===me)return;const b=db.users[me].blocked,i=b.indexOf(name);
    i<0?b.push(name):b.splice(i,1);save();leaveCall();sync([me,name])});
  on('open',({members,name})=>{
    limit('open:'+me,20,60000);
    const want=[...new Set((members||[]).filter(x=>x!==me))];
    if(!want.length)throw Error('Enter a username');
    if(want.length>15||!want.every(x=>has(db.users,x)&&!blocked(me,x)))throw Error('Someone on that list is not available');
    const m=[me,...want],group=m.length>2||!!name;
    let c=!group&&Object.values(db.chats).find(c=>!c.group&&m.every(x=>c.members.includes(x)));
    if(!c){const id=crypto.randomUUID();c=db.chats[id]={id,group,name:String(name||'').slice(0,40),members:m,admins:[me],msgs:[]};save()}
    sync(m);return{id:c.id}});
  on('name',({value})=>{db.users[me].display=String(value||'').trim().slice(0,30);save();sync(contacts(me))});
  on('tag',({name,value})=>{if(!state(me).owner)throw Error('Only the app owner can give nametags');
    name=String(name||'').trim().toLowerCase();if(!has(db.users,name))throw Error('No user with that username');
    db.users[name].tag=String(value||'').trim().slice(0,20);save();sync(contacts(name))});
  on('group',({chat,action,value})=>{
    const c=mine(chat);if(!c.group)return;if(!c.admins?.length)c.admins=[c.members[0]];
    const before=[...c.members],admin=c.admins.includes(me);
    if(action!=='leave'&&!admin)throw Error('Only group admins can do that');
    const drop=n=>{c.members=c.members.filter(x=>x!==n);c.admins=c.admins.filter(x=>x!==n);
      for(const id of [...(io.sockets.adapter.rooms.get('c:'+chat)||[])]){const t=io.sockets.sockets.get(id);
        if(t.data.name===n){t.leave('c:'+chat);t.data.call=null;t.emit('call-end');io.to('c:'+chat).emit('peer-left',id)}}};
    if(action==='add'){if(!has(db.users,value)||blocked(me,value)||c.members.length>15)throw Error('That person is not available');if(!c.members.includes(value))c.members.push(value)}
    if(action==='rename')c.name=String(value).slice(0,40);
    if(action==='admin'&&c.members.includes(value)){if(!c.admins.includes(value))c.admins.push(value);else if(c.admins.length>1)c.admins=c.admins.filter(x=>x!==value);else throw Error('A group needs at least one admin')}
    if(action==='remove'&&value!==me)drop(value);
    if(action==='leave'){drop(me);if(!c.members.length)delete db.chats[chat];else if(!c.admins.length)c.admins=[c.members[0]]}
    save();sync([...new Set([...before,...c.members])])});

  const open_=c=>{if(!c.group&&c.members.some(x=>x!==me&&blocked(me,x)))throw Error('You cannot message this person')};
  on('msg',({chat,box})=>{
    const c=mine(chat);open_(c);limit('msg:'+me,30,10000);
    const m={id:crypto.randomUUID(),from:me,box:checkBox(box),at:Date.now(),reacts:{}};
    c.msgs.push(m);if(c.msgs.length>200)c.msgs.shift();save();toChat(c,'msg',{chat,m})});
  on('change',({chat,id,type,value})=>{
    const c=mine(chat),m=c.msgs.find(x=>x.id===id);if(!m)return;
    if(type==='react'&&['👍','❤️','😂','🔥'].includes(value)){
      const l=m.reacts[value]||[];m.reacts[value]=l.includes(me)?l.filter(x=>x!==me):[...l,me]}
    else if(m.from!==me)return;
    else if(type==='edit'&&!m.deleted){m.box=checkBox(value);m.edited=true}
    else if(type==='delete'){delete m.box;m.deleted=true}
    save();toChat(c,'change',{chat,m})});
  on('typing',({chat})=>{const c=mine(chat);c.members.filter(n=>n!==me).forEach(n=>io.to('u:'+n).emit('typing',{chat,from:me}))});

  on('call-join',({chat,video})=>{
    const c=mine(chat),r='c:'+chat;open_(c);leaveCall();
    const peers=[...(io.sockets.adapter.rooms.get(r)||[])].map(id=>({id,name:io.sockets.sockets.get(id).data.name}));
    s.data.name=me;s.data.call=r;s.join(r);
    if(!peers.length)c.members.filter(n=>n!==me).forEach(n=>io.to('u:'+n).emit('ring',{chat,from:me,video}));
    return{peers}});
  on('call-leave',leaveCall);
  on('signal',({to,data})=>{const t=io.sockets.sockets.get(to);
    if(t&&s.data.call&&t.data.call===s.data.call)t.emit('signal',{from:s.id,name:me,data})});
  s.on('disconnect',()=>{leaveCall();if(me)sync(contacts(me))});
});
load().then(()=>server.listen(process.env.PORT||3000,()=>console.log('TheyChat running'))).catch(e=>{console.error('Could not load data:',e.message);process.exit(1)});
