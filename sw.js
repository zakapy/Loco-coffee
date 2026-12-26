/* Service worker: push-уведомления и офлайн-оболочка гостевого приложения (чтобы без интернета открывалась карта с резервным QR).
   Сначала кэш, обновление в фоне (приложение открывается сразу). API, панели баристы и владельца не кэшируются. */
const CK='loco-shell-v3';
const BASE=new URL(self.registration.scope).pathname;
/* Видео-заставка из кэша: iPhone запрашивает видео кусками (Range), поэтому из сохранённого файла отдаём нужный кусок. */
async function video(e,r){
  const c=await caches.open(CK),hit=await c.match(r.url);
  if(!hit){e.waitUntil(c.add(r.url).catch(()=>{}));return fetch(r)}   // ещё не сохранено: играем из сети и параллельно кладём в кэш
  const m=/bytes=(\d*)-(\d*)/.exec(r.headers.get('range')||'');if(!m)return hit;
  const b=await hit.arrayBuffer(),n=b.byteLength;
  let from=m[1]?+m[1]:n-+m[2],to=m[1]&&m[2]?Math.min(+m[2],n-1):n-1;
  return new Response(b.slice(from,to+1),{status:206,headers:{'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Range':'bytes '+from+'-'+to+'/'+n,'Content-Length':String(to-from+1)}});
}
/* Сначала кэш, обновление в фоне: приложение открывается сразу, без ожидания сети. Если версия страницы изменилась, клиентам уходит 'lc-updated'. */
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method==='GET'&&u.origin===location.origin&&u.pathname.endsWith('.mp4')){e.respondWith(video(e,r));return}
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
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(CK).then(c=>c.add(BASE+'img/splash.mp4')).catch(()=>{}))});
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
