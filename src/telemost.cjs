'use strict';
const fs=require('node:fs');const path=require('node:path');const cp=require('node:child_process');
function findTelemost(env=process.env,exists=fs.existsSync){
  for(const root of [env.ProgramFiles,env['ProgramFiles(x86)']]){
    if(!root)continue;const exe=path.win32.join(root,'Yandex','YandexTelemost','YandexTelemost.exe');if(exists(exe))return exe;
  }return null;
}
async function launchTelemost({env=process.env,exists=fs.existsSync,spawn=cp.spawn}={}){
  const exe=findTelemost(env,exists);if(!exe)throw Error('Яндекс Телемост не установлен.');
  await new Promise((resolve,reject)=>{const child=spawn(exe,['-startmenu'],{cwd:path.win32.dirname(exe),shell:false,detached:true,stdio:'ignore'});child.once('error',()=>reject(Error('Не удалось открыть Телемост.')));child.once('spawn',()=>{child.unref();resolve();});});
}
// When the vendor's web launcher forwards to the desktop client, bring that exact executable forward.
// A chat navigation is never a second launch or a call. A browser fallback remains available.
async function openContactAndFocus(links,mode,{target=findTelemost(),open,pause=ms=>new Promise(r=>setTimeout(r,ms)),focus=(p,w)=>require('./app-launch.cjs').queryWindow(p,'raise',w)}={}){
 const nativeChat=mode==='chat'&&!!target,url=mode==='video'?links.videoUrl:(nativeChat?links.chatUrl:links.webUrl);
 if(!url)throw Error('Сначала настрой контакт.');
 await open(url);
 if(nativeChat){await pause(1000);let focused=await focus(target,true);if(!focused){await pause(700);focused=await focus(target,true);}return {focused};}
 return {focused:false};
}
module.exports={findTelemost,launchTelemost,openContactAndFocus};
