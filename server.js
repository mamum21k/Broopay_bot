const express=require('express'),{Telegraf,Markup}=require('telegraf'),QR=require('qrcode');
const fs=require('fs'),path=require('path'),crypto=require('crypto'),{execFile}=require('child_process');
const {BOT_TOKEN,ADMIN_ID,APP_URL,PORT=3000,DATA_DIR='./data'}=process.env;
if(!BOT_TOKEN||!ADMIN_ID||!APP_URL) throw new Error('Set BOT_TOKEN, ADMIN_ID, APP_URL');
fs.mkdirSync(DATA_DIR,{recursive:true});
const load=(f,d)=>{try{return JSON.parse(fs.readFileSync(path.join(DATA_DIR,f)))}catch(e){if(e.code==='ENOENT')return d;throw e}};
const save=(f,v)=>{const p=path.join(DATA_DIR,f);fs.writeFileSync(p+'.tmp',JSON.stringify(v));fs.renameSync(p+'.tmp',p)};
let offers=load('offers.json',[{id:'yibin',title:'YiBin',price:'FREE',link:'https://yibin.app/?ref=0x1909610083556D1177805Eaf125AC22825FD94Dc',info:'Mint up to 10 shares with your .ai agent wallet'}]);const users=new Set(load('users.json',[]));
const addUser=id=>{if(!users.has(id)){users.add(id);save('users.json',[...users])}};

// wallet CLI: every user gets a separate folder; max 2 processes at once (low CPU)
const BAW=path.join(__dirname,'node_modules/.bin/baw');let running=0;const queue=[];
async function baw(uid,args){
  if(running>=2) await new Promise(r=>queue.push(r)); else running++;
  try{return await new Promise((res,rej)=>execFile(BAW,[...args,'--json'],
    {timeout:45000,env:{PATH:process.env.PATH,HOME:process.env.HOME,DBUS_SESSION_BUS_ADDRESS:'disabled',
      BINANCE_BAW_DIR:path.resolve(DATA_DIR,'wallets',String(uid))}},
    (err,out,errOut)=>{try{const j=JSON.parse(out);if(j.success===false)return rej(new Error(j.error?.message||'Wallet error'));res(j.data??j)}
      catch{rej(new Error((errOut||err?.message||'Wallet error').slice(0,200)))}}))}
  finally{const next=queue.shift();next?next():running--}
}

// verify that the request really comes from Telegram
function auth(req,res,next){
  const p=new URLSearchParams(req.get('x-init-data')||''),hash=p.get('hash')||'';p.delete('hash');
  const data=[...p].map(([k,v])=>k+'='+v).sort().join('\n');
  const key=crypto.createHmac('sha256','WebAppData').update(BOT_TOKEN).digest();
  const ok=crypto.createHmac('sha256',key).update(data).digest('hex');
  if(ok!==hash||Date.now()/1000-p.get('auth_date')>86400) return res.status(401).json({error:'Open from Telegram'});
  req.uid=JSON.parse(p.get('user')).id;req.admin=String(req.uid)===ADMIN_ID;addUser(req.uid);next();
}
const app=express();app.use(express.json({limit:'10kb'}));
app.get('/',(q,r)=>r.sendFile(path.join(__dirname,'index.html')));
const api=(m,url,fn)=>app[m]('/api'+url,auth,async(q,r)=>{try{r.json(await fn(q))}catch(e){r.status(400).json({error:e.message})}});
const onlyAdmin=q=>{if(!q.admin)throw new Error('Admin only')};

const lastQR=new Map();
api('get','/me',q=>({admin:q.admin,offers,wait:Math.max(0,Math.ceil((60000-(Date.now()-(lastQR.get(q.uid)||0)))/1000))}));
api('post','/qr',async q=>{
  const left=60000-(Date.now()-(lastQR.get(q.uid)||0));
  if(left>0) throw new Error(`Wait ${Math.ceil(left/1000)}s`);
  lastQR.set(q.uid,Date.now());
  const d=await baw(q.uid,['auth','signin']);
  if(d.status==='ALREADY_CONNECTED') return {connected:true};
  return {id:d.qrCodeId,url:d.urlForWeb,img:await QR.toDataURL(d.urlForWeb,{width:400,margin:2})};
});
api('post','/verify',async q=>{
  const {id,code}=q.body;
  if(!/^[\w-]{4,80}$/.test(id)||!/^[A-Za-z0-9]{6}$/.test(code)) throw new Error('Enter the 6-character code');
  await baw(q.uid,['auth','verify','--qrCodeId',id,'--code',code.toUpperCase()]);return {ok:true};
});
api('get','/wallet',async q=>{
  const status=await baw(q.uid,['wallet','status']);
  if(!JSON.stringify(status).includes('"CONNECTED"')) return {connected:false};
  return {connected:true,balance:await baw(q.uid,['wallet','balance']).catch(()=>null)};
});

const bot=new Telegraf(BOT_TOKEN);
const open=Markup.inlineKeyboard([Markup.button.webApp('🚀 Open App',APP_URL)]);
async function broadcast(text){for(const id of users){await bot.telegram.sendMessage(id,text,open).catch(()=>{});await new Promise(r=>setTimeout(r,60))}}
api('post','/offers',q=>{onlyAdmin(q);
  const s=(k,n)=>String(q.body[k]||'').trim().slice(0,n);
  const o={id:crypto.randomUUID(),title:s('title',80),price:s('price',30)||'FREE',link:s('link',300),info:s('info',300)};
  if(!o.title) throw new Error('অফারের নাম দিন');
  if(o.link&&!o.link.startsWith('https://')) throw new Error('লিংক https:// দিয়ে শুরু হতে হবে');
  offers.unshift(o);save('offers.json',offers);broadcast(`🆕 New offer: ${o.title} (${o.price})`);return {offers};
});
api('delete','/offers/:id',q=>{onlyAdmin(q);offers=offers.filter(o=>o.id!==q.params.id);save('offers.json',offers);return {offers}});

bot.start(ctx=>{addUser(ctx.from.id);return ctx.reply('Welcome! Tap below to open the app.',open)});
app.listen(PORT,()=>console.log('Web on',PORT));
bot.launch().catch(e=>{console.error(e.message);process.exit(1)});
