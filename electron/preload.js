const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('popup', {
  protected: process.argv.includes('--content-protected'),
});
