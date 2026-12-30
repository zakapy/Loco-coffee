/* Общее ядро: данные кофейни, пароли, TOTP, QR. Подключается в гостевом приложении и в обеих панелях. */
const SHOP_KEY='loco_shop_v5',GUEST_KEY='loco_guest_v2';
const PLACE_DEF={limit:false,from:8,to:22,geo:false,lat:0,lon:0,radius:150,addr:''};
/* номер заказа, который видят и гость, и бариста: номер за день с сервера (у заказов без него — уникальный номер сервера, у локальных — свой) */
const ono=o=>o.num||o.sid||o.id;
const SHOP_FIELDS=['groups','cats','items','mods','bonus','banner','banners','orders','nextId','staff','breaks','brk','log','admin','base','week','live','demoStaff','kitchen','place','pause','pauses','clients','mig'];
const GUEST_FIELDS=['favs','cart','user','mine','last'];

const ML=(ms,ps,alts)=>ms.map((m,i)=>({l:m+' мл',p:ps[i],...(alts?{alt:alts[i]}:{})}));
const V1=(p,l)=>[{l:l||'',p}];
/* меню Loco: названия и цены с меню-борда кофейни. Цена 0 — позиция есть на фото, но цены на борде нет:
   гость видит «цена уточняется» и заказать не может, пока владелец не поставит цену в кабинете. */
function seedShop(){
  const I=[];let id=100;
  const add=(c,n,img,d,vs,x={})=>I.push({id:++id,img:img?(['espresso','cappuccino','latte','flatwhite'].includes(img)?'img/photo/':'img/menu/')+img+'.webp':'',c,n,a:'latte',d,vs,on:1,ch:[],...x});
  /* объёмы и цены; milk — позиция с молоком: с альтернативным молоком каждый объём дороже на 100 ₽ */
  const two=(l,ps)=>ML(l,ps),milk=(l,ps)=>ML(l,ps,ps.map(p=>p+100)),M={alt:1},one=p=>V1(p);
  add('Классика','Эспрессо','espresso','Плотный и короткий',ML([30],[100]));
  add('Классика','Допио','doppio','Двойная порция эспрессо',ML([60],[130]));
  add('Классика','Ристретто','ristretto','Самый концентрированный',ML([18],[100]));
  add('Классика','Американо','americano','Эспрессо и горячая вода',two([200,300],[150,190]));
  add('Классика','Капучино','cappuccino','Эспрессо под плотной молочной пенкой',milk([250,350],[200,250]),M);
  add('Классика','Латте','latte','Мягкий и молочный',milk([350],[220]),M);
  add('Классика','Флэт уайт','flatwhite','Двойной эспрессо и бархатное молоко',milk([250,350],[230,280]),M);
  add('Классика','Раф','raf','Эспрессо на ванильных сливках',milk([250,350],[300,350]),M);
  add('Классика','Бамбл','bumble','Эспрессо и апельсиновый сок со льдом',ML([400],[350]));
  const S1=(n,img,d,ps)=>add('Фирменный кофе',n,img,d,milk([250,350],ps),M);
  S1('Вишнёвая панакота','cherry-pannacotta','Кофе со вкусом сливочного десерта и вишни',[300,350]);
  S1('Банан-черника','','Кофе с бананом и черникой',[350,400]);
  S1('Сырный','cheese','Нежный, со сливочно-сырным вкусом',[300,350]);
  S1('Раф солёный крекер','raf-cracker','Сливочный раф с солоноватой ноткой крекера',[380,430]);
  S1('Раф лимонный','raf-lemon','Сливочный раф с лимоном',[380,430]);
  S1('Раф халва-арахис','raf-halva','Сливочный раф с халвой и арахисом',[380,430]);
  S1('Лав ис','loveis','Вкус той самой жвачки из детства',[300,350]);
  S1('Тёмный элексир Loco','elixir','Фирменный напиток Loco',[350,400]);
  S1('Тарт с малиной','raspberry-tart','Кофе со вкусом малинового тарта',[350,400]);
  const T=(n,img,d)=>add('Авторский чай',n,img,d,two([350,650],[300,400]));
  T('Облепиховый','seabuckthorn','Яркий чай с облепихой');
  T('Груша-карамель-ромашка','pear-chamomile','Ромашковый чай с грушей и карамелью');
  T('Манго-яблоко-ваниль','','Фруктовый чай с ванилью');
  T('Малина-мята','','Малина и свежая мята');
  const leaf=(n,d,v)=>add('Листовой чай',n,'',d,two([350,650],[130,190]),{ch:[{k:'sort',t:'Сорт',v}]});
  leaf('Чёрный чай','Листовой, заваривается для вас',['Эрл грей','Ассам','Чабрец','Мятный','Фруктовый']);
  leaf('Зелёный чай','Листовой, заваривается для вас',['Молочный улун','Жасмин','Сенча','Монастырский']);
  add('Горячие напитки','Глинтвейн пряная ягода','mulled','Безалкогольный, согревающий, с ягодами и специями',one(250));
  add('Горячие напитки','Горячий шоколад','hot-chocolate','Густой и шоколадный',one(250));
  add('Горячие напитки','Какао','cocoa','Как в детстве',milk([250,350],[200,250]),M);
  add('Горячие напитки','Детский некофе','kids','Тёплый молочный напиток без кофеина',one(150));
  const MT=(n,img,d)=>add('Матча',n,img,d,milk([0],[300]).map(v=>({...v,l:''})),M);
  MT('Матча классическая','matcha','Японская матча на молоке');
  MT('Матча груша-манго','matcha-pear','Матча с грушей и манго');
  MT('Матча зелёное яблоко','matcha-apple','Матча с кислинкой зелёного яблока');
  MT('Матча сакура-миндаль','matcha-sakura','Матча с сакурой и миндалём');
  const C=(n,img,d,vs,x)=>add('Кофейные напитки',n,img,d,vs,x);
  C('Холодный латте','','Латте со льдом',milk([450,600],[320,420]),M);
  C('Американо Дальгона','','Американо со взбитой кофейной пенкой',one(250));
  C('Эспрессо-тоник','','Эспрессо, тоник и лёд',one(300));
  C('Бамбл вишня-шоколад','','Эспрессо, вишня и шоколад со льдом',two([450,600],[350,450]));
  C('Бамбл апельсин','bumble','Эспрессо и апельсин со льдом',two([450,600],[350,450]));
  C('Бамбл ананас','','Эспрессо и ананас со льдом',two([450,600],[350,450]));
  const K=(n,d)=>add('Молочные коктейли',n,'',d,ML([500],[250]));
  K('Банановая гранола','Молочный коктейль с бананом и гранолой');
  K('Шокомикс','Шоколадный молочный коктейль');
  K('Клубничный чизкейк','Молочный коктейль со вкусом чизкейка');
  K('Ванильный пломбир','Классика на пломбире');
  add('Смузи','Пина-банана','','Ананас-миндаль-клубника / малина-банан',ML([450],[450]));
  const N=(n,img,d)=>add('Зимние новинки',n,img,d,one(0));
  N('Яблочный пунш','apple-punch','Тёплый пунш с яблоком и корицей');
  N('Какао пряный мандарин','cocoa-tangerine','Какао с мандарином и специями');
  N('Капучино по-австрийски','cappuccino-vienna','Капучино с пышной пенкой');
  N('Фильтр с цитрусовой пеной','filter-citrus','Фильтр-кофе под цитрусовой пеной');
  N('Руби нуар','ruby-noir','Сезонная новинка Loco');
  N('Матча убэ-черника','matcha-ube','Матча с убэ и черникой');
  const D=(n,img,d)=>add('Десерты',n,img,d,one(0));
  D('Медовик с вишней','honey-cake','Медовые коржи и вишнёвая прослойка');
  D('Моти-кейк','mochi-cake','Десерт под нежной моти-глазурью');
  D('Чизкейк с карамелью и арахисом','cheesecake','Сливочный чизкейк, карамель и арахис');

  const coffee=['var','milk','syrup','sugar','extra'];
  const cat=(n,g,o)=>({n,g,o,on:1});
  const coffeeCats=['Классика','Фирменный кофе','Горячие напитки','Матча','Кофейные напитки'];
  const teaCats=['Авторский чай','Листовой чай'];
  return {
    groups:['Кофе','Чай','Матча','Холодное','Новинки','Десерты'],
    cats:[
      cat('Классика','Кофе',coffee),
      cat('Фирменный кофе','Кофе',coffee),
      cat('Авторский чай','Чай',['var','sugar','extra']),
      cat('Листовой чай','Чай',['var','sugar','extra']),
      cat('Горячие напитки','Чай',coffee),
      cat('Матча','Матча',coffee),
      cat('Кофейные напитки','Холодное',coffee),
      cat('Молочные коктейли','Холодное',['var','syrup','extra']),
      cat('Смузи','Холодное',['var','extra']),
      cat('Зимние новинки','Новинки',['var']),
      cat('Десерты','Десерты',['var'])
    ],
    items:I,
    mods:{
      altMilks:['Без лактозы','Банановое','Фундучное','Кокосовое','Миндальное'],
      syrups:['Банан','Ваниль','Попкорн','Арахис','Груша','Фисташка','Лесной орех','Ирландский крем','Сгущёнка','Кокос','Миндаль','Макадамия','Имбирный пряник','Табак-ваниль','Специи','Булочка с корицей','Шоколад','Пало санто','Клён','Карамель','Солёная карамель','Паприка','Вишня','Клубника','Малина','Бабл гам','Персик','Лаванда','Огурец','Тропический микс','Коньячный','Зелёный банан','Мята','Мёд'],syrupP:30,
      extras:[
        {id:'decaf',n:'Кофе декаф',p:100,cats:['Классика','Фирменный кофе','Кофейные напитки']},
        {id:'cream',n:'Молоко или сливки',p:30,cats:[...coffeeCats,...teaCats]},
        {id:'lemon',n:'Лимон или лайм',p:20,cats:teaCats},
        {id:'ice',n:'Стакан со льдом',p:60,cats:[...coffeeCats,...teaCats,'Молочные коктейли','Смузи']}
      ]
    },
    kitchen:{limit:true,from:9,to:21},
    place:{...PLACE_DEF},
    bonus:{rates:[3,5,7,9],thresholds:[0,5000,12000,25000],names:['Зерно','Обжарка','Купаж','Резерв'],maxPct:30,welcome:100,birthday:100},
    banner:{bc:'mini',head:'Зимнее меню',sub:'Сезонные напитки для тёплого настроения'},
    banners:[
      {id:3,k:'',t:'Твой кофейный ритуал',s:'Согревает в снегопад',img:'img/photo/winter.webp',item:I.find(i=>i.n=='Капучино').id,link:{k:'item',id:I.find(i=>i.n=='Капучино').id},on:1},
      {id:1,k:'Сезонный хит',t:'Глинтвейн пряная ягода',s:'Согревает с первого глотка',item:I.find(i=>i.n=='Глинтвейн пряная ягода').id,link:{k:'item',id:I.find(i=>i.n=='Глинтвейн пряная ягода').id},on:1},
      {id:2,k:'Фирменный кофе',t:'Тёмный элексир Loco',s:'Попробуйте наш фирменный',item:I.find(i=>i.n=='Тёмный элексир Loco').id,link:{k:'item',id:I.find(i=>i.n=='Тёмный элексир Loco').id},on:1}
    ],
    orders:[],nextId:101,
    staff:[],breaks:[],brk:{count:2,minutes:30},log:[],admin:null,pause:null,pauses:[],clients:{},mig:[],
    base:{},
    week:[0,0,0,0,0,0,0],
    live:0
  };
}
/* ---------- расчёт цен: общий для приложения гостя и панелей ---------- */
const catOf=(S,n)=>S.cats.find(c=>c.n==n)||{o:[]};
const itemOf=(S,id)=>S.items.find(i=>i.id==id);
const varOf=(it,l)=>it.vs[l.vi]||it.vs[0];
const minPrice=it=>Math.min(...it.vs.map(v=>v.p));
function altDelta(it,l){const v=varOf(it,l);return it.alt&&v.alt!=null?v.alt-v.p:0}
function extrasFor(S,it){if(!catOf(S,it.c).o.includes('extra'))return [];return S.mods.extras.filter(e=>!e.off&&(e.only?e.only.includes(it.id):(e.cats||[]).includes(it.c)))}
function newLine(it){const ch={};(it.ch||[]).forEach(g=>ch[g.k]=0);return {iid:it.id,vi:0,milk:-1,syr:[],sugar:0,cin:false,ex:[],ch,note:'',qty:1}}
function lineOpts(S,l){
  const it=itemOf(S,l.iid);if(!it)return null;
  const o=catOf(S,it.c).o,v=varOf(it,l),r=[];
  if(v.l)r.push({t:v.l,p:v.p-it.vs[0].p});
  if(o.includes('milk')&&it.alt&&l.milk>=0&&S.mods.altMilks[l.milk])r.push({t:'Молоко: '+S.mods.altMilks[l.milk].toLowerCase(),p:altDelta(it,l)});
  (it.ch||[]).forEach(g=>r.push({t:g.t+': '+g.v[l.ch[g.k]||0].toLowerCase(),p:0}));
  if(o.includes('syrup'))l.syr.forEach(i=>{if(S.mods.syrups[i])r.push({t:'Сироп: '+S.mods.syrups[i].toLowerCase(),p:S.mods.syrupP})});
  if(o.includes('sugar')&&l.sugar>0)r.push({t:'Сахар: '+l.sugar+' '+(l.sugar==1?'ложка':'ложки'),p:0});
  if(o.includes('sugar')&&l.cin)r.push({t:'Корица',p:0});
  const ex=extrasFor(S,it);
  l.ex.forEach(id=>{const e=ex.find(x=>x.id==id);if(e)r.push({t:e.n,p:e.top?0:e.p})});
  return r;
}
function unitPrice(S,l){const it=itemOf(S,l.iid);return it?it.vs[0].p+(lineOpts(S,l)||[]).reduce((a,x)=>a+x.p,0):0}
let SRV_OFF=0;/* разница часов сервера и устройства: время кухни считается по Москве и не зависит от часов телефона */
const mskHour=t=>(((t==null?Date.now()+SRV_OFF:t)+108e5)%864e5)/36e5;
/* кофейня: часы приёма заказов (МСК) и место для проверки по геолокации */
const placeOf=S=>({...PLACE_DEF,...((S&&S.place)||{})});
function ordersOpen(S,now){const p=placeOf(S);if(!p.limit)return true;const h=mskHour(now);return p.from<=p.to?h>=p.from&&h<p.to:h>=p.from||h<p.to}
function distM(a,b,c,d){const r=Math.PI/180,x=(c-a)*r,y=(d-b)*r,q=Math.sin(x/2)**2+Math.cos(a*r)*Math.cos(c*r)*Math.sin(y/2)**2;return 12742e3*Math.asin(Math.min(1,Math.sqrt(q)))}
function kitchenOpen(S,now){const k=S.kitchen;if(!k||!k.limit)return true;const h=mskHour(now);return h>=k.from&&h<k.to}
const catClosed=(S,n)=>!!catOf(S,n).kitchen&&!kitchenOpen(S);
const seedGuest=()=>({favs:[],cart:[],user:null,mine:[],last:null});
function pick(o,keys){const r={};keys.forEach(k=>{if(o[k]!==undefined)r[k]=o[k]});return r}
function readJSON(k){try{return JSON.parse(localStorage.getItem(k))}catch(e){return null}}
const migrateShop=s=>s;
/* Если в локальной копии нет какого-то общего поля (её записала старая версия страницы), берём его из последнего снимка сервера, а не из демо-набора:
   иначе демо-значение (например, один баннер) выглядело бы как правка владельца и перезаписало бы настоящие данные на сервере */
function srvFill(s,d){
  let sn=null;try{sn=JSON.parse(localStorage.getItem('lc_shop_snap3'))}catch(e){}
  if(!sn)return d;const o={...d};
  ['groups','cats','items','mods','bonus','banner','banners','kitchen','place'].forEach(f=>{if(s[f]===undefined&&sn[f]!==undefined){try{o[f]=JSON.parse(sn[f])}catch(e){}}});
  return o;
}
function loadShop(){const s=readJSON(SHOP_KEY),d=seedShop();return s?migrateShop({...srvFill(s,d),...s,mig:s.mig||[]},d):d}
function saveShop(S){try{localStorage.setItem(SHOP_KEY,JSON.stringify(pick(S,SHOP_FIELDS)))}catch(e){}if(typeof shopChanged=='function')shopChanged()}
function loadGuest(){return {...seedGuest(),...(readJSON(GUEST_KEY)||{})}}
function saveGuest(S){try{localStorage.setItem(GUEST_KEY,JSON.stringify(pick(S,GUEST_FIELDS)))}catch(e){}}
/* изменить общие данные: перечитать, применить, записать */
function shopMut(fn){const S=loadShop();const r=fn(S);saveShop(S);return r}
/* приостановка приёма заказов: S.pause = текущая остановка (или null), S.pauses = история для владельца */
const PAUSE_REASONS=['Авария или поломка оборудования','Нет электричества или воды','Чрезвычайная ситуация','Срочная уборка','Другое'];
function setPause(on,by,reason,note){
  const res=shopMut(x=>{
    x.pauses=x.pauses||[];const t=Date.now();
    if(on){
      if(x.pause)return false;
      const e={id:t,t,by,reason,note:note||'',end:null,endBy:''};
      x.pauses.unshift(e);x.pauses=x.pauses.slice(0,100);x.pause={id:t,t,by,reason,note:e.note};
      logAct(x,by,'Приём заказов приостановлен: '+reason+(note?' ('+note+')':''));return true;
    }
    if(!x.pause)return false;
    const e=x.pauses.find(p=>p.id==x.pause.id);if(e){e.end=t;e.endBy=by}
    x.pause=null;logAct(x,by,'Приём заказов возобновлён');return true;
  });
  if(res)pausePush(on,reason,note);
  return res;
}
const fmtDur=ms=>{const m=Math.max(1,Math.round(ms/60000));return m<60?m+' мин':Math.floor(m/60)+' ч '+(m%60?m%60+' мин':'')};
function logAct(S,who,text){S.log.unshift({t:Date.now(),who,text});S.log=S.log.slice(0,80);if(typeof srvLog=='function')srvLog(text)}

const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rub=n=>Math.round(n).toLocaleString('ru-RU')+' ₽';
const hm=t=>new Date(t).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const ago=t=>{const m=Math.floor((Date.now()-t)/60000);return m<1?'только что':(m<60?m+' мин':m<1440?Math.floor(m/60)+' ч':Math.floor(m/1440)+' дн.')+' назад'};

/* ---------- пароли и 2FA (WebCrypto) ---------- */
const b64e=u=>btoa(String.fromCharCode(...u));
const b64d=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const rnd=n=>crypto.getRandomValues(new Uint8Array(n));
const newSalt=()=>b64e(rnd(16));
async function hashPw(pw,salt){
  const k=await crypto.subtle.importKey('raw',new TextEncoder().encode(pw),'PBKDF2',false,['deriveBits']);
  const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt:b64d(salt),iterations:150000,hash:'SHA-256'},k,256);
  return b64e(new Uint8Array(bits));
}
async function makeCred(pw){const salt=newSalt();return {salt,hash:await hashPw(pw,salt)}}
async function checkPw(pw,cred){return !!cred&&(await hashPw(pw,cred.salt))===cred.hash}
const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32enc(bytes){let bits=0,val=0,out='';for(const b of bytes){val=(val<<8)|b;bits+=8;while(bits>=5){out+=B32[(val>>>(bits-5))&31];bits-=5}}if(bits>0)out+=B32[(val<<(5-bits))&31];return out}
function b32dec(s){s=s.replace(/[\s=]/g,'').toUpperCase();let bits=0,val=0;const out=[];for(const ch of s){const i=B32.indexOf(ch);if(i<0)continue;val=(val<<5)|i;bits+=5;if(bits>=8){out.push((val>>>(bits-8))&255);bits-=8}}return new Uint8Array(out)}
const newTotpSecret=()=>b32enc(rnd(20));
async function hotp(key,counter){
  const k=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-1'},false,['sign']);
  const buf=new ArrayBuffer(8),dv=new DataView(buf);dv.setUint32(0,Math.floor(counter/4294967296));dv.setUint32(4,counter>>>0);
  const h=new Uint8Array(await crypto.subtle.sign('HMAC',k,buf)),o=h[19]&15;
  const n=((h[o]&127)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3];
  return String(n%1000000).padStart(6,'0');
}
async function totpMatch(secret,code,now){
  code=String(code||'').replace(/\s/g,'');if(!/^\d{6}$/.test(code))return -1;
  const c=Math.floor((now||Date.now())/30000),key=b32dec(secret);
  for(const d of [-1,0,1])if(await hotp(key,c+d)===code)return c+d;
  return -1;
}
const otpUri=(login,secret,issuer)=>`otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(login)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
function qrSvgOf(text,cell){const q=qrcode(0,'M');q.addData(text);q.make();return q.createSvgTag({cellSize:cell||5,margin:2,scalable:true})}
function genPassword(){const a='abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';return Array.from(rnd(12),b=>a[b%a.length]).join('')}
function backupCodes(){return Array.from({length:8},()=>Array.from(rnd(8),b=>'0123456789'[b%10]).join(''))}

/* ---------- защита от подбора: блокировка после неудачных попыток ---------- */
function lockState(name){const s=readJSON('lc_lock_'+name)||{n:0,until:0};return s}
function lockLeft(name){const s=lockState(name);return Math.max(0,Math.ceil((s.until-Date.now())/1000))}
function lockFail(name){const s=lockState(name);s.n++;if(s.n>=5){s.until=Date.now()+Math.min(900000,60000*Math.pow(2,s.n-5));}try{localStorage.setItem('lc_lock_'+name,JSON.stringify(s))}catch(e){}}
function lockReset(name){try{localStorage.removeItem('lc_lock_'+name)}catch(e){}}

/* пауза приёма заказов хранится на сервере: так она одинакова на ноутбуке, телефоне и у гостей */
const PZ_API=(window.LC_API||'').replace(/\/+$/,'')+'/api/';
const pzTok=()=>{try{const p=location.pathname;return p.includes('/admin')?localStorage.getItem('lc_admin_srv'):p.includes('/staff')?localStorage.getItem('lc_staff_srv'):null}catch(e){return null}};   // у каждой панели свой токен, даже если обе открыты в одном браузере
let pzSrv=false,pzBusy=0;
async function pzCall(path,body){
  const t=pzTok(),r=await fetch(PZ_API+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{})},body:body?JSON.stringify(body):undefined});
  const j=await r.json();if(!r.ok)throw Object.assign(new Error(j.error||'Ошибка'),{status:r.status});return j;
}
async function pausePull(){
  if(pzBusy)return false;
  try{
    const j=await pzCall('pause');pzSrv=true;const p=j.pause||null,cur=loadShop().pause||null;
    if((cur&&cur.id)!==(p&&p.id)){shopMut(x=>{x.pause=p});return true}
    return false;
  }catch(e){return false}
}
function pausePush(on,reason,note){
  if(!pzSrv)return;
  pzBusy++;
  pzCall('staff/pause',{on,reason,note}).catch(e=>{if(typeof toast=='function')toast('Остановка не сохранилась на сервере: '+e.message)}).finally(()=>{pzBusy--;pausePull()});
}

/* ---------- общие данные кофейни (меню, цены, стоп-лист, бонусные условия, баннер) живут на сервере ---------- */
const SH_FIELDS=['groups','cats','items','mods','bonus','banner','banners','kitchen','place'],SH_VER='lc_shop_ver3',SH_SNAP='lc_shop_snap3';
let shBusy=0,shTimer=0,shPulling=false;
const shSnap=()=>{try{return JSON.parse(localStorage.getItem(SH_SNAP))||{}}catch(e){return {}}};
const shOwner=()=>location.pathname.includes('/admin')&&!!pzTok();
function srvLog(text){if(pzTok())pzCall('log/add',{text}).catch(()=>{})}
function shopChanged(){if(shPulling||!pzSrv||!pzTok())return;clearTimeout(shTimer);shTimer=setTimeout(shopPush,500)}
async function shopPull(force){
  if(shBusy||shTimer)return false;
  try{
    let lost=false;   // локальная копия меню без баннеров (её мог перезаписать старый экран) при совпадающей версии: грузим заново, не чаще раза в минуту
    try{const st=JSON.parse(localStorage.getItem(SHOP_KEY)||'null');if(st&&st.banners===undefined&&Date.now()-(+localStorage.getItem('lc_sh_fix')||0)>6e4){lost=true;localStorage.setItem('lc_sh_fix',String(Date.now()))}}catch(e){}
    const v=(force||lost)?0:(+localStorage.getItem(SH_VER)||0);
    const j=await pzCall('shop?v='+v);pzSrv=true;if(j.now)SRV_OFF=j.now-Date.now();
    if(j.same)return false;
    if(j.empty){if(shOwner())await shopPush(true);return false}
    if(shBusy||shTimer)return false;
    const snap={};let ch=false;shPulling=true;
    try{shopMut(x=>{SH_FIELDS.forEach(f=>{if(j[f]!==undefined){snap[f]=JSON.stringify(j[f]);if(JSON.stringify(x[f])!==snap[f]){x[f]=j[f];ch=true}}})})}finally{shPulling=false}
    localStorage.setItem(SH_SNAP,JSON.stringify(snap));localStorage.setItem(SH_VER,String(j.ver));
    if(shOwner()){const miss=SH_FIELDS.filter(f=>j[f]===undefined);if(miss.length)shopPush(miss)}   // поля, которых на сервере ещё нет (новые разделы данных), владелец отправляет сам
    return ch;
  }catch(e){return false}
}
async function shopPush(all){
  shTimer=0;if(!pzTok()||!pzSrv)return;
  const x=loadShop(),snap=shSnap(),fields={};
  SH_FIELDS.forEach(f=>{const cur=JSON.stringify(x[f]);if(all===true?x[f]!==undefined:Array.isArray(all)&&all.includes(f)?x[f]!==undefined:(snap[f]!==undefined&&cur!==snap[f]))fields[f]=x[f]});
  if(!Object.keys(fields).length)return;
  shBusy++;
  try{
    const prev=+localStorage.getItem(SH_VER)||0,j=await pzCall('shop/save',{fields});
    const sn=shSnap();Object.keys(fields).forEach(f=>sn[f]=JSON.stringify(fields[f]));localStorage.setItem(SH_SNAP,JSON.stringify(sn));
    localStorage.setItem(SH_VER,String(j.ver===prev+1||all===true?j.ver:0));
  }catch(e){
    if(typeof toast=='function')toast('Изменения не сохранились на сервере: '+e.message);
    try{localStorage.setItem(SH_VER,'0')}catch(z){}
  }finally{shBusy--}
  if(!localStorage.getItem(SH_VER)||localStorage.getItem(SH_VER)==='0')shopPull(true);
}

/* автообновление: открытое приложение (особенно на экране «Домой» iPhone) не залипает на старой версии */
(function(){
  if(location.protocol==='file:')return;
  let cur=null,pending=false,lastTouch=Date.now();
  ['pointerdown','keydown'].forEach(e=>addEventListener(e,()=>{lastTouch=Date.now()},{passive:true}));
  const go=()=>{const a=document.activeElement;if(!(a&&['INPUT','TEXTAREA'].includes(a.tagName)))location.reload()};
  const chk=async()=>{
    try{
      const j=await (await fetch((window.LC_API||'').replace(/\/+$/,'')+'/api/version',{cache:'no-store'})).json();
      if(cur===null)cur=j.v;else if(j.v!==cur){cur=j.v;pending=true}
      if(pending&&(document.hidden?false:Date.now()-lastTouch>20000))go();
    }catch(e){}
  };
  chk();setInterval(chk,45000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){chk();if(pending)setTimeout(go,300)}});
})();
