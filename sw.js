/* Service worker: push-уведомления и офлайн-оболочка гостевого приложения (чтобы без интернета открывалась карта с резервным QR).
   Сначала кэш, обновление в фоне (приложение открывается сразу). API, панели баристы и владельца не кэшируются. */
const CK='loco-shell-v14';
const BASE=new URL(self.registration.scope).pathname;
/* всё нужное для запуска без сети кладём в кэш сразу при установке; версии ?v= должны совпадать с index.html */
const SHELL=['','css/guest.css?v=19','fonts/v2/fonts.css','js/config.js?v=3','demo/runtime.js?v=14','lib/qrcode.js','js/seed.js?v=3','js/core.js?v=10','img/logo.svg','fonts/v2/Manrope-400-cyrillic.woff2','fonts/v2/Manrope-400-latin.woff2','fonts/v2/Manrope-600-cyrillic.woff2','fonts/v2/Manrope-600-latin.woff2','fonts/v2/Manrope-700-cyrillic.woff2','fonts/v2/Manrope-700-latin.woff2','fonts/v2/Unbounded-300-cyrillic.woff2','fonts/v2/Unbounded-300-latin.woff2','fonts/v2/Unbounded-400-cyrillic.woff2','fonts/v2/Unbounded-400-latin.woff2','fonts/v2/Unbounded-500-cyrillic.woff2','fonts/v2/Unbounded-500-latin.woff2','img/card_cup.jpg','img/splash.h264'];
/* Сначала кэш, обновление в фоне: приложение открывается сразу, без ожидания сети. Если версия страницы изменилась, клиентам уходит 'lc-updated'. */
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==location.origin||/^(api|staff|admin|consent|privacy|seller|terms)(\/|$)/.test(u.pathname.slice(BASE.length))||u.pathname.includes('/api/'))return;   // документы всегда свежие, без кэша
  e.respondWith((async()=>{
    const c=await caches.open(CK);
    const hit=(await c.match(r))||(r.mode==='navigate'?([BASE,BASE+'index.html'].includes(u.pathname)?await c.match(BASE,{ignoreSearch:true}):null):null);
    const hc=hit&&hit.clone();   // копия до отдачи: тело отданного ответа читать уже нельзя
    const net=(async()=>{
      const res=await Promise.race([fetch(r.url,{cache:'no-cache',credentials:'same-origin'}),new Promise((_,j)=>setTimeout(j,hit?20000:8000))]);
      if(res&&res.ok&&res.type==='basic'){
        const txt=r.mode==='navigate'||['script','style','document'].includes(r.destination);
        const old=hit&&txt?await hc.text().catch(()=>null):null;
        await c.put(r,res.clone());
        if(old!==null&&old!==await res.clone().text().catch(()=>old)){await new Promise(k=>setTimeout(k,2500));const l=await self.clients.matchAll({type:'window'});l.forEach(x=>x.postMessage('lc-updated'))}   // пауза: страница, открывшаяся из кэша, должна успеть появиться
      }
      return res;
    })();
    if(hit){e.waitUntil(net.catch(()=>{}));return hit}
    try{return await net}catch(x){return (await c.match(r,{ignoreSearch:true}))||Response.error()}
  })());
});
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(CK).then(c=>Promise.all(SHELL.map(f=>c.add(BASE+f).catch(()=>{})))).catch(()=>{}))});
/* при обновлении сервис-воркера старые кэши удаляются, а открытые окна один раз перезагружаются: гость сразу получает новую версию без переустановки закладки */
self.addEventListener('activate',e=>e.waitUntil((async()=>{
  const keys=await caches.keys(),old=keys.filter(n=>n.startsWith('loco-shell-')&&n!==CK);
  await Promise.all(old.map(n=>caches.delete(n)));
  await self.clients.claim();
  if(old.length){const l=await self.clients.matchAll({type:'window'});l.forEach(c=>{try{c.navigate(c.url)}catch(x){}})}
})()));
self.addEventListener('push',e=>{
  let d={};try{d=e.data.json()}catch(x){}
  e.waitUntil(self.registration.showNotification(d.title||'Loco',{body:d.body||'',icon:'img/icon-192.png',badge:'img/icon-192.png',tag:d.tag||undefined,data:{url:d.url||'./'},...(d.urgent?{requireInteraction:true,renotify:true,vibrate:d.vibrate||[300,120,300,120,600]}:{})}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(l=>{
    const to=new URL((e.notification.data&&e.notification.data.url)||'./',self.registration.scope).pathname;
    for(const c of l)if('focus' in c&&new URL(c.url).pathname.startsWith(to))return c.focus();
    if(to.endsWith('/staff/'))return self.clients.openWindow(to);
    for(const c of l)if('focus' in c)return c.focus();
    return self.clients.openWindow((e.notification.data&&e.notification.data.url)||'./');
  }));
});
