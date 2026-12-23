/// This file provides the browser impl of bridges.ts declarations.  This code works for
/// chrome-based browser, but safari/firefox/etc. don't support this file ops.
///
/// src/models/appglobals.tsx wires up the handlers.
///
import type { FileBridge, AppStorageBridge, KeyBindingBridge as KeyBindingBridge, OpenResult } from "./bridges";

///
//// File Bridge
///

/// Sometimes gpt5 generates && "showSaveFilePicker" in window for extra carefulness.
const hasFS = typeof window !== "undefined" && "showOpenFilePicker" in window;

export const browserFileBridge: FileBridge = {
  async open (): Promise<OpenResult> {
    // Chromium File System Access API
    if (hasFS) {
      let handle: FileSystemFileHandle;
      try {
        [handle] = await (window as any).showOpenFilePicker({
          types: [{ description: "SGF", accept: { "text/plain": [".sgf", ".txt"] } }],
          excludeAcceptAllOption: false,
          multiple: false,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return null;
        throw err;
      }
      const file = await handle.getFile();
      const data = await file.text();
      return { path: handle.name ?? file.name, data, cookie: handle };
    }
    // Fallback: <input type="file">
    // JS provides resolve and reject functions to complete the promise.  The lambda executes
    // immediately to set up the input element and its event handlers.  Later, onchange reads the
    // selected file and calls resolve with the result.  If reading the file fails, call reject so
    // the caller's await throws the exception.  If the user cancels the file picker, oncancel calls
    // resolve with null.
    return await new Promise<OpenResult>((resolve, reject) => {
      // Cancel resolves to null; reading failures reject the enclosing promise.
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".sgf,text/plain";
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return resolve(null);
        try {
          const data = await file.text();
          resolve({ path: file.name, data });
        } catch (err) {
          reject(err);
        }
      };
      input.oncancel = () => resolve(null);
      input.click();
    });
  },

  async save (cookie: unknown | null, suggestedName: string, data: string): 
      Promise<{ filename: string; cookie: unknown | null } | null> {
    // If we have a file handle, don't prompt user for name.
    // if (hasFS && cookie && typeof (cookie as any).createWritable === "function") {
    if (hasFS && cookie && (cookie as any).createWritable) {
      const handle = cookie as FileSystemFileHandle;
      await writeFileHandle(handle, data);
      const name = (handle as any).name ?? ""; 
      return { filename: name, cookie: handle };
    }
    // Otherwise, prompt for where to write (or download in older browsers).
    return this.saveAs(suggestedName, data);
  },

  async saveAs (suggestedName: string, data: string): 
      Promise<{ filename: string; cookie: unknown | null } | null> {
    if (hasFS) {
      let handle: FileSystemFileHandle;
      try {
        handle = await (window as any).showSaveFilePicker({
          suggestedName,
          types: [{ description: "SGF", accept: { "text/plain": [".sgf"] } }], });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return null;
        throw err;
      }
      await writeFileHandle(handle, data);
      return { filename: handle.name ?? suggestedName, cookie: handle };
    }
    // Fallback: download (no persistent cookie possible)
    const a = document.createElement("a");
    const url = URL.createObjectURL(new Blob([data], { type: "text/plain" }));
    a.href = url;
    a.download = suggestedName;
    a.click();
    // Clean up the object URL immediately after the click is dispatched.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return { filename: suggestedName, cookie: null };
  },

  // async pickOpenFile(accept: string[] = [".sgf", ".txt"]): 
  async pickOpenFile (): 
      Promise<{ cookie: unknown; filename: string } | null> {
    if (hasFS) {
      let handle: FileSystemFileHandle;
      try {
        [handle] = await (window as any).showOpenFilePicker({
          // gpt5 generated this line, but I commented it out so that open and pickOpen were the
          // same.  types: [{ description: "SGF", accept: { "application/octet-stream": accept,
          // "text/plain": accept }}], pickOpenFile param list was: accept: string[] = [".sgf",
          // ".txt"]
          types: [{ description: "SGF", accept: { "text/plain": [".sgf", ".txt"] } }],
          excludeAcceptAllOption: false,
          multiple: false,});
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return null;
        throw err;
      }
      const file = await handle.getFile();
      //return { cookie: handle, filename: path ?? "unknown" };
      return { cookie: handle, filename: handle.name ?? file.name };
    }
    return null;
  },

  // async pickSaveFile(suggestedName = "game01.sgf", accept: string[] = [".sgf"]):
  async pickSaveFile (suggestedName = "game01.sgf"):
    Promise<{ cookie: unknown; filename: string } | null> {
    if (hasFS) {
      let handle: FileSystemFileHandle;
      try {
        handle = await (window as any).showSaveFilePicker({
          suggestedName,
          // types: [{ description: "Files", accept: { "application/octet-stream": accept,
          // "text/plain": accept } }],
          types: [{ description: "SGF", accept: { "text/plain": [".sgf"] } }], });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return null;
        throw err;
      }
      const file = await handle.getFile();
      return { cookie: handle, filename: file.name ?? suggestedName };
    }
    // OLD COMMENT: Fallback has no real save picker; we only “suggest” a name and return it
    return null; //{ cookie: null, filename: suggestedName };
  },

  async readText (cookie: unknown): Promise<string | null> {
    const h = cookie as any;
    if (h && typeof h.getFile === "function") {
      const f = await h.getFile();
      return await f.text();
    }
    return null; // unsupported or no handle
  },

  canPickFiles (): boolean {
      return hasFS;
    },

  async getWriteDate (cookie) {
    const h = cookie as any;
    try {
      if (h === null || typeof h.getFile !== "function") return null;
      const f: File = await h.getFile();
      //
      return f.lastModified;
    } catch {
      return null;
    }
  },

}; // browserFileBridge


/// writeFileHandle commits the file on close.  If writing or closing fails, try to abort the
/// temporary writable stream and propagate the original error rather than reporting cancellation.
///
async function writeFileHandle (handle: FileSystemFileHandle, data: string): Promise<void> {
  const w = await handle.createWritable();
  try {
    await w.write(data);
    await w.close();
  } catch (err) {
    try { await w.abort(); } catch { /* stream may already have closed or aborted */ }
    throw err;
  }
}

///
//// App Storage Bridge
///

const hasOPFS = typeof navigator !== "undefined" && (navigator as any).storage &&
                typeof (navigator as any).storage.getDirectory === "function";


/// OpfsStorage is the primary class we expect to always use, even in Electron.
///
class OpfsStorage implements AppStorageBridge {
  private rootPromise: Promise<FileSystemDirectoryHandle>;
  private folder = "sgfeditor"; // keep our files in a subfolder

  constructor() {
    this.rootPromise = (navigator as any).storage.getDirectory();
  }

  private async getFolder (): Promise<FileSystemDirectoryHandle> {
    const root = await this.rootPromise;
    return await root.getDirectoryHandle(this.folder, { create: true });
  }

  async writeText (name: string, text: string): Promise<void> {
    const dir = await this.getFolder();
    const fh = await dir.getFileHandle(name, { create: true });
    await writeFileHandle(fh, text);
  }

  async readText (name: string): Promise<string | null> {
    try {
      const dir = await this.getFolder();
      const fh = await dir.getFileHandle(name, { create: false });
      const file = await fh.getFile();
      return await file.text();
    } catch {
      return null;
    }
  }

  async delete (name: string): Promise<boolean> {
    try {
      const dir = await this.getFolder();
      await dir.removeEntry(name);
      return true;
    } catch {
      return false;
    }
  }

  async exists (name: string): Promise<boolean> {
    try {
      const dir = await this.getFolder();
      await dir.getFileHandle(name, { create: false });
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotFoundError") return false;
      throw err;
    }
  }

  async timestamp (name: string): Promise<number | null> {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(this.folder, { create: true })
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      return typeof file.lastModified === "number" ? file.lastModified : null;
    } catch {
      return null;
    }
  }

  async list(): Promise<string[]> {
    const dir = await this.getFolder();
    const out: string[] = [];
    // @ts-ignore: async iterator is supported in modern TS lib
    for await (const [key, entry] of (dir as any).entries()) {
      if (entry && entry.kind === "file") out.push(key);
    }
    return out;
  }

  // async writeJSON<T>(name: string, value: T): Promise<void> {
  //   await this.writeText(name, JSON.stringify(value));
  // }

  // async readJSON<T>(name: string): Promise<T | null> {
  //   const s = await this.readText(name);
  //   if (s == null) return null;
  //   try {
  //     return JSON.parse(s) as T;
  //   } catch {
  //     return null;
  //   }
  // }
} // OpfsStorage class

/// LocalStorageStorage is purely generalized defensive coding, should never need this.
///
class LocalStorageStorage implements AppStorageBridge {
  private prefix = "sgfeditor/";
  private key(name: string) { return this.prefix + name; }

  async writeText(name: string, text: string): Promise<void> {
    localStorage.setItem(this.key(name), text);
    // Keep a tiny meta record for fallback stores (no native timestamp).
    localStorage.setItem(`${this.prefix}${name}:meta`, Date.now().toString());
  }

  async readText(name: string): Promise<string | null> {
    return localStorage.getItem(this.key(name));
  }

  async delete (name: string): Promise<boolean> {
    const k = this.key(name);
    const had = localStorage.getItem(k) !== null;
    localStorage.removeItem(k);
    localStorage.removeItem(`${this.prefix}${name}:meta`);
    return had;
  }

  async exists (name: string): Promise<boolean> {
    return localStorage.getItem(this.key(name)) !== null;
  }

  async timestamp (name: string): Promise<number | null> {
    const v = localStorage.getItem(`${this.prefix}${name}`);
    if (v === null) return null;
    const metaRaw = localStorage.getItem(`${this.prefix}${name}:meta`);
    if (metaRaw) {
      const timestamp = parseInt(metaRaw, 10);
      return Number.isNaN(timestamp) ? null : timestamp;
    }
    return null;
  }

  async list(): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      if (k.startsWith(this.prefix)) out.push(k.substring(this.prefix.length));
    }
    return out;
  }
  
  // async writeJSON<T>(name: string, value: T): Promise<void> {
  //   await this.writeText(name, JSON.stringify(value));
  // }
  
  // async readJSON<T>(name: string): Promise<T | null> {
  //   const s = await this.readText(name);
  //   if (s == null) return null;
  //   try { return JSON.parse(s) as T; } catch { return null; }
  // }
} // LocalStorageStorage class

export const browserAppStorageBridge = hasOPFS ? new OpfsStorage() : new LocalStorageStorage();

///
//// Keybindings Bridge
///

export const browserKeybindings: KeyBindingBridge = {
  on(handler) { window.addEventListener("keydown", handler, { capture: true }); },
  off(handler) { window.removeEventListener("keydown", handler, { capture: true }); },
  commonKeyBindingsHijacked: true,
};
