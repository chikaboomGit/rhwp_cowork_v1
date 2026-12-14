// Minimal API for pages in the app windows (sandboxed preload, bundled to CommonJS).
// Editor pages (from the host) get the version and a title setter only; the local
// start page also gets the start actions (the main process re-checks the sender).

import { contextBridge, ipcRenderer } from 'electron';

const isStartPage = location.protocol === 'file:';

contextBridge.exposeInMainWorld('rhwpCoworkShell', {
  version: process.versions.electron,
  setTitle: (title: string) => void ipcRenderer.invoke('shell:title', String(title)),
  /** Keys the app takes before Windows does (Alt+Space), delivered to the editor page. */
  onShellKey: (cb: (key: string) => void) => {
    if (typeof cb === 'function') ipcRenderer.on('shell:key', (_e, key: unknown) => cb(String(key)));
  },
  ...(isStartPage
    ? {}
    : {
        /** Installed fonts, listed by the app (the page cannot use queryLocalFonts over http://<LAN address>). */
        fonts: {
          list: () => ipcRenderer.invoke('fonts:list'),
          names: (id: number) => ipcRenderer.invoke('fonts:names', Number(id)),
          file: (id: number) => ipcRenderer.invoke('fonts:file', Number(id)),
        },
      }),
  ...(isStartPage
    ? {
        start: {
          state: () => ipcRenderer.invoke('start:state'),
          open: () => ipcRenderer.invoke('start:open'),
          blank: () => ipcRenderer.invoke('start:blank'),
          host: (doc: string) => ipcRenderer.invoke('start:host', doc),
          resume: (id: string) => ipcRenderer.invoke('start:resume', id),
          join: (link: string) => ipcRenderer.invoke('start:join', link),
          /** A long step (taking a document from Hangul) started (text) or ended (null). */
          onBusy: (cb: (text: string | null) => void) => {
            if (typeof cb === 'function') ipcRenderer.on('start:busy', (_e, text: unknown) => cb(typeof text === 'string' ? text : null));
          },
        },
      }
    : {}),
});
