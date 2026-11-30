const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('connection', {
  locale: ipcRenderer.sendSync('rokbot-local:locale'),
  status: () => ipcRenderer.invoke('rokbot-local:status'),
  pair: (server, key, tailcat, edit = false, mode = 'password', username = '') => ipcRenderer.invoke('rokbot-local:pair', { server, key, tailcat, edit, mode, username }),
  disconnect: () => ipcRenderer.invoke('rokbot-local:disconnect'),
  listAccounts: () => ipcRenderer.invoke('rokbot-local:accounts-list'),
  switchAccount: accountId => ipcRenderer.invoke('rokbot-local:accounts-switch', { accountId }),
  removeAccount: accountId => ipcRenderer.invoke('rokbot-local:accounts-remove', { accountId }),
});
