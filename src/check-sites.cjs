'use strict';
const http=require('node:http');
const tls=require('node:tls');
const {SERVICE_GROUPS,normalizeBrowserRoutes}=require('./browser-routes.cjs');
const {normalizeLocalProxy}=require('./local-proxy.cjs');

// Only configured public hosts, never an arbitrary URL/port from the renderer.
// No cookies, redirects, saved credentials, direct fallback or TLS exceptions.
function selectedSites(routes) {
  const {groups,custom}=normalizeBrowserRoutes(routes);
  const names={ai:'chatgpt.com',youtube:'www.youtube.com',rutracker:'rutracker.org'};
  const standard=SERVICE_GROUPS.filter(g=>groups.includes(g.id)).map(g=>names[g.id]||g.domains[0]);
  return [...new Set([...standard,...custom])];
}
function checkHttps(host,port,timeout=7500) {
  return new Promise(resolve=>{
    let phase='proxy',stream,pipe,done=false,req;
    const started=Date.now();
    const finish=(status,code=0)=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      stream?.destroy();pipe?.destroy();req?.destroy();
      resolve({status,code,ms:Date.now()-started});
    };
    const timer=setTimeout(()=>finish(phase+'-timeout'),timeout);
    try {
      req=http.request({hostname:'127.0.0.1',port,agent:false,method:'CONNECT',path:host+':443',headers:{Host:host+':443'}});
      req.once('error',()=>finish(phase));
      req.once('connect',(reply,socket,head)=>{
        if(done){socket.destroy();return;}
        pipe=socket;
        socket.once('error',()=>finish(phase));
        if(reply.statusCode!==200)return finish('refused',reply.statusCode);
        if(head.length)socket.unshift(head);
        phase='tls';
        stream=tls.connect({socket,servername:host,rejectUnauthorized:true,ALPNProtocols:['http/1.1']});
        stream.once('error',err=>finish(/CERT|ISSUER|SELF_SIGNED/.test(err.code||'')?'certificate':phase));
        stream.once('close',()=>finish(phase));
        stream.once('secureConnect',()=>{
          phase='http';
          const path=host==='rutracker.org'?'/forum/index.php':'/';
          stream.write('HEAD '+path+' HTTP/1.1\r\nHost: '+host+'\r\nUser-Agent: CompanionMini/0.4\r\nConnection: close\r\n\r\n');
        });
        let prefix='';
        stream.on('data',chunk=>{
          prefix+=chunk.toString('latin1',0,150);
          const found=/^HTTP\/1\.[01] (\d{3})/.exec(prefix);
          if(found)finish('response',Number(found[1]));
          else if(prefix.length>100)finish('http');
        });
      });
      req.end();
    } catch {finish(phase);}
  });
}
async function routeFor(resolve,host,port) {
  let timer;
  try {
    const rule=await Promise.race([resolve('https://'+host+'/'),new Promise((_,reject)=>{timer=setTimeout(reject,5200);})]);
    const first=rule.split(';')[0].trim().toUpperCase();
    if(first==='PROXY 127.0.0.1:'+port)return 'local';
    return first==='DIRECT'?'direct':'other';
  } catch {return 'unknown';} finally{clearTimeout(timer);}
}
async function checkSites({settings,choice,resolve,probe=checkHttps}) {
  const {port,protocol}=normalizeLocalProxy(settings.localProxy);
  if(!['local','awg'].includes(settings.connectionMode)||protocol!=='http')throw Error('Для проверки нужен локальный HTTP-прокси.');
  const allowed=selectedSites(settings.browserRoutes);
  let hosts;
  if(choice==='saved')hosts=allowed;
  else if(choice==='main')hosts=['chatgpt.com','www.youtube.com','rutracker.org'].filter(h=>allowed.includes(h));
  else if(allowed.includes(choice))hosts=[choice];
  if(!hosts?.length)throw Error('Сначала выбери и сохрани сайты для проверки.');
  const rows=[];
  let next=0;
  const worker=async()=>{
    while(next<hosts.length) {
      const i=next++,host=hosts[i];
      const [route,response]=await Promise.all([routeFor(resolve,host,port),probe(host,port)]);
      rows[i]={host,route,...response};
    }
  };
  await Promise.all(Array.from({length:Math.min(hosts.length,5)},worker));
  return rows;
}
module.exports={selectedSites,checkSites,checkHttps};
