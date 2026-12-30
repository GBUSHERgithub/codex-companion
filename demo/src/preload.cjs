'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('demo',{
 async call(k,d={}){const r=await ipcRenderer.invoke('demo',k,d);if(!r.ok)throw Error(r.error||'Действие недоступно.');return r.result},
 on(name,fn){if(['sync','device','live','page'].includes(name))ipcRenderer.on(name,(_,v)=>fn(v))}
});
