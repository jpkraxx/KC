'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CALLS = ['hosts:list', 'hosts:save', 'hosts:fav', 'hosts:env', 'hosts:delete', 'hosts:groups', 'import:scan', 'import:file', 'import:apply', 'rdp:open', 'rdp:sessions', 'rdp:logoff', 'settings:view', 'settings:folded',
  'status:check', 'app:info', 'settings:theme', 'settings:sizes', 'update:check', 'update:install', 'update:page', 'session:open', 'clipboard:read', 'clipboard:write', 'clipboard:secret', 'key:create', 'cert:create', 'pfx:files', 'pfx:create',
  'files:list', 'files:mkdir', 'files:rename', 'files:delete', 'files:cancel', 'files:download', 'files:pick', 'files:send', 'files:dragout', 'local:list',
  'commands:list', 'commands:save', 'commands:delete', 'backup:save', 'backup:load', 'export:ssh'];
const SENDS = ['rdp:data', 'rdp:ack', 'rdp:ready', 'window:full', 'session:write', 'session:resize', 'session:ack', 'session:close', 'prompt:reply'];
const EVENTS = ['rdp:data', 'window:full', 'session:status', 'session:data', 'session:open', 'session:end', 'status', 'prompt', 'prompt:cancel', 'menu', 'files:progress'];

async function invoke(name, ...args) {
  const r = await ipcRenderer.invoke(name, ...args);
  if (r.error) throw new Error(r.error);
  return r.value;
}

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  call: async (name, ...args) => {
    if (!CALLS.includes(name)) throw new Error('Okänt anrop');
    return invoke(name, ...args);
  },
  // Filer som släpps från Utforskaren. Sökvägen tas från filobjektet, som sidan inte kan hitta på.
  dropFiles: async (id, dir, ...files) => {
    const paths = files.map((f) => webUtils.getPathForFile(f)).filter(Boolean);
    if (!paths.length) throw new Error('Inga filer att skicka.');
    return invoke('files:drop', id, dir, paths);
  },
  send: (name, ...args) => { if (SENDS.includes(name)) ipcRenderer.send(name, ...args); },
  on: (name, fn) => { if (EVENTS.includes(name)) ipcRenderer.on(name, (_e, ...args) => fn(...args)); },
});
