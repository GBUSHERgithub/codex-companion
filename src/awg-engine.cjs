'use strict';
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const AWG_PROXY=Object.freeze({protocol:'http',port:19081});
function probe(port) {return new Promise(resolve=>{const s=net.connect(port,'127.0.0.1'); const done=ok=>{s.destroy();resolve(ok);};s.once('connect',()=>done(true));s.once('error',()=>done(false));s.setTimeout(300,()=>done(false));});}
class AwgEngine {
 constructor({root=path.join(process.env.LOCALAPPDATA||'', 'Companion-Public-AWG')}={}){this.root=root;this.exe=path.join(root,'amnezia-box.exe');this.config=path.join(root,'private','client.json');this.child=null;this.pending=null;this.generation=0;}
 get configured(){return fs.existsSync(this.exe)&&fs.existsSync(this.config);}
 get running(){return !!this.child&&this.child.exitCode===null&&!this.child.killed;}
 async start(){if(this.pending)return this.pending;if(this.running&&await probe(AWG_PROXY.port))return;const gen=++this.generation;
  const task=this.launch(gen);this.pending=task;try{await task;}finally{if(this.pending===task)this.pending=null;}}
 async launch(gen){
  if(!this.configured)throw Error('Amnezia Premium: конфигурация или движок не установлены.');
  if(await probe(AWG_PROXY.port))throw Error('Amnezia Premium: внутренний порт занят.');
  if(gen!==this.generation)throw Error('Подключение отменено.');
  const child=spawn(this.exe,['run','-c',this.config],{windowsHide:true,stdio:'ignore',cwd:this.root});
  this.child=child;let failed=false;child.once('error',()=>{failed=true;if(this.child===child)this.child=null;});child.once('exit',()=>{if(this.child===child)this.child=null;});
  for(let n=0;n<40;n++){if(gen!==this.generation||failed||!this.running){if(this.child===child)this.stop();throw Error('Amnezia Premium: запуск не завершён.');}if(await probe(AWG_PROXY.port)&&this.child===child&&this.running)return;await delay(250);}
  if(this.child===child)this.stop();throw Error('Amnezia Premium: движок не открыл прокси.');
 }
 stop(){++this.generation;const child=this.child;this.child=null;if(child&&child.exitCode===null&&!child.killed)child.kill();}
}
module.exports={AwgEngine,AWG_PROXY};
