// Minimal API for pages in the app windows (sandboxed preload, bundled to CommonJS).
// Editor pages (from the host) get the version, a title setter, fonts and the saved name/colour; the local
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
        /** 파일 > 문서 닫기: end (host, after asking) or leave (participant) and go back to the start page. */
        closeDocument: () => ipcRenderer.invoke('shell:close-doc'),
        /** Installed fonts, listed by the app (the page cannot use queryLocalFonts over http://<LAN address>). */
        fonts: {
          list: () => ipcRenderer.invoke('fonts:list'),
          names: (id: number) => ipcRenderer.invoke('fonts:names', Number(id)),
          file: (id: number) => ipcRenderer.invoke('fonts:file', Number(id)),
        },
        /** Display name, author colour, the host's memo name and 자주 쓰는 문자 used last time on this PC (checked again in the main process). */
        profile: {
          get: () => ipcRenderer.invoke('profile:get'),
          set: (p: { name?: string; color?: string; memoName?: string; symbols?: string }) =>
            ipcRenderer.invoke('profile:set', {
              name: typeof p?.name === 'string' ? p.name : undefined,
              color: typeof p?.color === 'string' ? p.color : undefined,
              memoName: typeof p?.memoName === 'string' ? p.memoName : undefined,
              symbols: typeof p?.symbols === 'string' ? p.symbols : undefined,
            }),
        },
        /** Windows Firewall warning for the host (firewall.ts; the main process answers the host window only). */
        firewall: {
          state: () => ipcRenderer.invoke('firewall:state'),
          fix: () => ipcRenderer.invoke('firewall:fix'),
          copyGuide: () => ipcRenderer.invoke('firewall:copy-guide'),
          onState: (cb: (info: unknown) => void) => {
            if (typeof cb === 'function') ipcRenderer.on('firewall:state', (_e, info: unknown) => cb(info));
          },
        },
      }),
  ...(isStartPage
    ? {
        start: {
          state: () => ipcRenderer.invoke('start:state'),
          open: () => ipcRenderer.invoke('start:open'),
          blank: () => ipcRenderer.invoke('start:blank'),
          forms: () => ipcRenderer.invoke('start:forms'),
          form: (id: string) => ipcRenderer.invoke('start:form', id),
          relayForms: () => ipcRenderer.invoke('start:relay-forms'),
          relayForm: (id: string) => ipcRenderer.invoke('start:relay-form', id),
          formsFolder: () => ipcRenderer.invoke('start:forms-folder'),
          host: (doc: string) => ipcRenderer.invoke('start:host', doc),
          resume: (id: string) => ipcRenderer.invoke('start:resume', id),
          join: (link: string) => ipcRenderer.invoke('start:join', link),
          /** One line about updates for the footer ('' for none). */
          onNote: (cb: (text: string) => void) => {
            if (typeof cb === 'function') ipcRenderer.on('start:note', (_e, text: unknown) => cb(String(text ?? '')));
          },
          /** A long step (taking a document from Hangul) started (text) or ended (null). */
          onBusy: (cb: (text: string | null) => void) => {
            if (typeof cb === 'function') ipcRenderer.on('start:busy', (_e, text: unknown) => cb(typeof text === 'string' ? text : null));
          },
        },
      }
    : {}),
});
