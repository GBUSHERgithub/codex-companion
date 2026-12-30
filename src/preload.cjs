'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('companion', {
  getState: () => ipcRenderer.invoke('companion:get-state'),
  action: (name, payload) => ipcRenderer.invoke('companion:action', name, payload),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('companion:state', listener);
    return () => ipcRenderer.removeListener('companion:state', listener);
  }
});
