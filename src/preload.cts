import { contextBridge, ipcRenderer } from 'electron';
import type { BitrixBridge } from './connection.js';

const bridge: BitrixBridge = {
  saveConnection: (url) => ipcRenderer.invoke('bitrix:save-connection', url),
  restoreConnection: () => ipcRenderer.invoke('bitrix:restore-connection'),
  forgetConnection: () => ipcRenderer.invoke('bitrix:forget-connection'),
  listPipelines: () => ipcRenderer.invoke('bitrix:list-pipelines'),
  listFields: (source) => ipcRenderer.invoke('bitrix:list-fields', source),
  startExport: (config) => ipcRenderer.invoke('bitrix:start-export', config),
  listExports: () => ipcRenderer.invoke('bitrix:list-exports'),
  cancelExport: (id) => ipcRenderer.invoke('bitrix:cancel-export', id),
  openExport: (id) => ipcRenderer.invoke('bitrix:open-export', id),
};

contextBridge.exposeInMainWorld('bitrix', bridge);
