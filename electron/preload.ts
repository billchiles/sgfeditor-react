/// Preload runs in the UI/renderer/app process.  It exposes an API that extends window for
/// UI/rendering code.
///
import { contextBridge, ipcRenderer } from "electron";


/// Main retains subsequent OS file activations until the renderer registers its callback
/// here and calls initStartupFileActivation.  Preload only relays the notification, so it
/// does not need a separate pending file path.
///
const openFileListeners = new Set<(path: string) => void>();
/// Renderer supplies one callback for the entire application close command.  True authorizes
/// main to close the native window; false means the command was refused, cancelled, or failed.
let appCloseHandler: (() => Promise<boolean>) | null = null;


/// IPC listener from electron get the event from main when it calls:
///    win.webContents.send("app:open-file", filePath);
ipcRenderer.on("app:open-file", (_event, filePath: string) => {
  for (const cb of openFileListeners) {
    try { cb(filePath); } catch { /* keep other listeners alive */ }
  }
});

/// Relay the native close request to the renderer.  Reply once after the whole command settles,
/// even if the renderer has not installed its callback or the command throws.
ipcRenderer.on("app:close-request", async (_event, requestId: number) => {
  let approved = false;
  try {
    if (appCloseHandler !== null)
      approved = await appCloseHandler();
  } catch (err) {
    console.error(err);
  }
  ipcRenderer.send("app:close-result", requestId, approved);
});

contextBridge.exposeInMainWorld("electron", {
  isElectron: true,
  platform: process.platform,

  ping: (): Promise<string> =>
    ipcRenderer.invoke("ping"),

  pickOpenFile: (): Promise<string | null> => ipcRenderer.invoke("file:pickOpen"),

  pickSaveFile: (suggested?: string): Promise<string | null> =>
    ipcRenderer.invoke("file:pickSave", suggested),

  readText: (p: string): Promise<string> => ipcRenderer.invoke("file:readText", p),

  writeText: (p: string, data: string): Promise<boolean> =>
    ipcRenderer.invoke("file:writeText", p, data),

  timestamp: (p: string): Promise<number> => ipcRenderer.invoke("file:timestamp", p),

  /// Called once during renderer startup, AFTER registering onOpenFile.  Main returns the
  /// initial launch path (or null for default initialization) and begins delivering
  /// subsequent OS file-open notifications.
  initStartupFileActivation: (): Promise<string | null> =>
    ipcRenderer.invoke("app:init-startup-file-activation"),

  /// onOpenFile is a push event from main.ts for subsequent file activation (double click .sgf).
  /// This returns an unsubscribe function.
  onOpenFile: (handler: (path: string) => void) => {
    openFileListeners.add(handler);
    return () => openFileListeners.delete(handler);
  },

  /// Register the renderer's application close command and return its unsubscribe function.
  onAppCloseRequest: (handler: () => Promise<boolean>) => {
    appCloseHandler = handler;
    return () => { if (appCloseHandler === handler) appCloseHandler = null; };
  },

  /// Native close confirmation.  Multiple filenames request the overview; one filename requests
  /// the individual Save / Don't Save / Cancel Close dialog.
  confirmAppClose: (dirtyFilenames: string[]):
    Promise<"promptEach" | "saveAll" | "save" | "discard" | "cancel"> =>
      ipcRenderer.invoke("app:confirm-close", dirtyFilenames),

});

