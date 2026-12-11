import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { BitrixBridge } from './connection.js';
import type { ExportChange } from './export-job.js';

const encoder = new TextEncoder();

const bridge: BitrixBridge = {
  saveConnection: (url) => ipcRenderer.invoke('bitrix:save-connection', url),
  restoreConnection: () => ipcRenderer.invoke('bitrix:restore-connection'),
  forgetConnection: () => ipcRenderer.invoke('bitrix:forget-connection'),
  listPipelines: () => ipcRenderer.invoke('bitrix:list-pipelines'),
  listFields: (source) => ipcRenderer.invoke('bitrix:list-fields', source),
  startExport: (payload) => {
    // Sandboxed preload has no local imports. Keep this in step with exportRequestBytes.
    const limit = 256 * 1024;
    if (typeof payload !== 'string' || payload.length > limit || encoder.encode(payload).byteLength > limit) {
      return Promise.resolve({ kind: 'error', message: 'Настройки выгрузки слишком велики.' });
    }
    return ipcRenderer.invoke('bitrix:start-export', payload);
  },
  listExports: () => ipcRenderer.invoke('bitrix:list-exports'),
  onExportChange: (callback) => {
    const listener = (_event: IpcRendererEvent, change: ExportChange) => callback(change);
    ipcRenderer.on('bitrix:export-change', listener);
    return () => { ipcRenderer.off('bitrix:export-change', listener); };
  },
  cancelExport: (id) => ipcRenderer.invoke('bitrix:cancel-export', id),
  openExport: (id) => ipcRenderer.invoke('bitrix:open-export', id),
};

contextBridge.exposeInMainWorld('bitrix', bridge);
