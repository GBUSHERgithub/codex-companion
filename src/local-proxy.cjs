'use strict';
const net = require('node:net');
const http = require('node:http');
const {once} = require('node:events');

function normalizeLocalProxy(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      !['http','socks5'].includes(config.protocol) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      Object.keys(config).some(k => !['protocol','port'].includes(k))) throw new Error('Укажи тип прокси и локальный порт от 1 до 65535.');
  return {protocol:config.protocol,port:config.port};
}
function readExactly(socket, size) {
  return new Promise((resolve,reject)=>{
    let buffer=Buffer.alloc(0);
    const done=(err,data)=>{socket.pause();socket.removeListener('data',dataHandler);socket.removeListener('error',fail);socket.removeListener('end',end);socket.removeListener('close',end);socket.removeListener('timeout',timeout);err?reject(err):resolve(data);};
    const fail=e=>done(e),end=()=>done(new Error('Прокси отключён.')),timeout=()=>done(new Error('Прокси не ответил.'));
    const dataHandler=data=>{buffer=Buffer.concat([buffer,data]);if(buffer.length>=size){const rest=buffer.subarray(size);socket.pause();if(rest.length)socket.unshift(rest);done(null,buffer.subarray(0,size));}};
    socket.on('data',dataHandler);socket.once('error',fail);socket.once('end',end);socket.once('close',end);socket.once('timeout',timeout);socket.resume();
  });
}
async function socksConnect(socket, host, port) {
  socket.write(Buffer.from([5,1,0]));
  const hello=await readExactly(socket,2);
  if(hello[0]!==5||hello[1]!==0) throw new Error('SOCKS5 требует неподдерживаемую авторизацию.');
  if(host.startsWith('[')&&host.endsWith(']')) host=host.slice(1,-1);
  const bytes=Buffer.from(host,'utf8');
  if(!bytes.length||bytes.length>255) throw new Error('Некорректный адрес назначения.');
  const request=Buffer.alloc(7+bytes.length);request.set([5,1,0,3,bytes.length]);bytes.copy(request,5);request.writeUInt16BE(port,5+bytes.length);
  socket.write(request);
  const reply=await readExactly(socket,4);
  if(reply[0]!==5||reply[1]!==0) throw new Error('SOCKS5 не смог подключиться.');
  let length=reply[3]===1?4:reply[3]===4?16:reply[3]===3?(await readExactly(socket,1))[0]:0;
  if(!length)throw new Error('Некорректный ответ SOCKS5.');
  await readExactly(socket,length+2);
}
class LocalProxy {
  constructor({listenPort=18900}={}) {this.listenPort=listenPort;this.sockets=new Set();this.server=null;this.port=null;}
  get proxyUrl(){return this.port? `http://127.0.0.1:${this.port}`:null;}
  track(socket) {this.sockets.add(socket);socket.on('close',()=>this.sockets.delete(socket));return socket;}
  upstream(port){const s=this.track(net.connect(port,'127.0.0.1'));s.setTimeout(10000);s.on('timeout',()=>s.destroy());s.on('error',()=>{});return s;}
  async connect(config) {
    config=normalizeLocalProxy(config);if(config.port===this.listenPort)throw new Error('Порт локального прокси совпадает с портом Companion.');
    this.stop();
    const pair=(a,b)=>{a.setTimeout(0);b.setTimeout(0);a.on('error',()=>b.destroy());b.on('error',()=>a.destroy());a.on('close',()=>b.destroy());b.on('close',()=>a.destroy());a.pipe(b).pipe(a);};
    const server=config.protocol==='http'?net.createServer(client=>{
      this.track(client);client.on('error',()=>{});const upstream=this.upstream(config.port);upstream.on('error',()=>client.destroy());pair(client,upstream);
    }):http.createServer((req,res)=>{res.writeHead(405,{'Connection':'close'});res.end('Поддерживается HTTPS CONNECT.');});
    if(config.protocol==='socks5'){
      server.on('connection',s=>{this.track(s);s.on('error',()=>{});});
      server.on('connect',async(req,client,head)=>{
        let upstream;
        try{
          if(!/^(?:\[[0-9a-fA-F:]+\]|[^:\s\/@]+):\d{1,5}$/.test(req.url))throw new Error('Bad CONNECT');
          const i=req.url.lastIndexOf(':'),host=req.url.slice(0,i),port=Number(req.url.slice(i+1));if(port<1||port>65535)throw new Error('Bad port');
          client.pause();upstream=this.upstream(config.port);await once(upstream,'connect');
          await socksConnect(upstream,host,port);
          if(client.destroyed){upstream.destroy();return;}
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);pair(client,upstream);client.resume();upstream.resume();
        }catch{upstream?.destroy();if(!client.destroyed)client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');}
      });
    }
    this.server=server;
    try{server.listen({host:'127.0.0.1',port:this.listenPort,exclusive:true});await once(server,'listening');this.port=server.address().port;}
    catch(e){this.stop();throw new Error('Не удалось открыть локальный порт Companion.',{cause:e});}
    server.on('error',()=>this.stop());
  }
  stop(){for(const s of this.sockets)s.destroy();this.sockets.clear();this.server?.close();this.server=null;this.port=null;}
}
module.exports={LocalProxy,normalizeLocalProxy};
