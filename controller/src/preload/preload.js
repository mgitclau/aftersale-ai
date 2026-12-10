'use strict';
// Narrow bridge between the sandboxed renderer and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const INVOKE = new Set([
  'init', 'settings:save', 'model:save', 'model:test', 'customer:update', 'customer:delete',
  'templates:save', 'templates:use', 'conn:connect', 'conn:cancel', 'conn:disconnect', 'conn:reconnect',
  'conn:fileTransfer', 'conn:remote', 'conn:agent', 'conn:view', 'conn:applyConfig', 'win:big', 'ops', 'danger:test',
  'clipboard:write', 'app:quit', 'model:list', 'hwinfo:pick', 'hwinfo:clear', 'hwinfo:save', 'conn:hwinfo'
]);
const EVENTS = new Set(['conn', 'customer', 'toast', 'settings', 'pending']);

contextBridge.exposeInMainWorld('as', {
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error('blocked channel ' + channel));
    return ipcRenderer.invoke(channel, ...args);
  },
  layout(state) { ipcRenderer.send('layout', state); },
  on(event, cb) {
    if (!EVENTS.has(event)) throw new Error('blocked event ' + event);
    const fn = (_e, data) => cb(data);
    ipcRenderer.on(event, fn);
    return () => ipcRenderer.removeListener(event, fn);
  }
});
