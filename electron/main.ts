/// This is the electron shell main start up code.
/// npm starts the Vite dev server starts at http://localhost:5173 (where the web build runs).
/// This file creates a BrowserWindow and does:
///    loadURL("http://localhost:5173") (so the renderer is the Vite site)
///    attaches the compiled electron/dist/preload.js)
/// Preload runs before the web page's js and exposes window.electron (file picking, reading, etc.).
/// Vite then runs the browser app by serving up index.html that calls into main.tsx which createroot.
/// 
/// In a packaged build, vite build produces static files in /dist.  electron/dist/main.js and
/// preload.js compile, and main creates BrowserWindow, then:
///    loadFile("<project>/dist/index.html") (no dev server)
///    Preload still exposes window.electron before React app runs
///    renderer boots the same React tree (<App />, providers, etc.) but from local files, not from
///       Vite.
///

import { app, BrowserWindow, Menu, ipcMain, dialog } from "electron";
import * as path from "path"; // "node:path" ???
import { fileURLToPath } from "url";
/// For debugging with preloadrel, preloadbs
import * as fs from "node:fs"; // for existsSync, createReadStream, etc. (sync/callback API)
import { promises as fsp } from "node:fs"; // // for async readFile/writeFile/stat (promise API)


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/// For debugging...
const preloadRel = process.env.ELECTRON_PRELOAD_PATH || "preload.js";
const preloadAbs = path.join(__dirname, preloadRel);

///
//// App Lifecycle Callbacks/Hooks
///

/// Non-null only when the application was launched with an SGF file to open and the renderer
/// has not yet consumed that path.  Subsequent file activations never set this variable.
let startupFilePath: string | null = null;
/// Retain the first subsequent OS file-open request while the renderer is not ready.
let pendingOpenPath: string | null = null;
/// The renderer has installed its onOpenFile callback and called initStartupFileActivation.
/// Loading a page is not sufficient to establish that React is ready to receive activations.
let rendererReady = false;

/// Single-instance behavior:
/// - Windows/Linux: activation file arrives on argv, and a second activation starts a second
///   process unless we take the lock.
/// - macOS: open-file is delivered to the existing instance, but the lock is harmless.
const gotLock = app.requestSingleInstanceLock();
if (! gotLock) {
  app.quit();
  process.exit(0);
}

app.on("second-instance", (_event, argv, workingDirectory) => {
  // Relative arguments belong to the second process's working directory, not ours.
  const p = extractSgfPathFromArgv(argv, workingDirectory);
  if (p !== null) requestOpenFile(p);
  else focusMainWindow();
});

/// macOS file activation (Finder double-click).  AppKit delivers launch-time file opens
/// before applicationDidFinishLaunching, which Electron uses for its ready event.
/// Register before ready and distinguish initial launch from subsequent activation here.
///
app.on("open-file", (event, p) => {
  event.preventDefault();
  if (p === "") return;
  if (! app.isReady()) {
    if (startupFilePath === null)
      startupFilePath = p;
  } else {
    requestOpenFile(p);
  }
});

app.whenReady().then(() => {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null); // remove default app menus on Windows/Linux.
  }
  // Windows/Linux file association launches supply argv.  Also support direct executable
  // invocation on macOS, without overriding a launch-time open-file event.
  if (startupFilePath === null)
    startupFilePath = extractSgfPathFromArgv(process.argv, process.cwd());
  // Establish launch intent BEFORE loading the renderer, not when it finishes loading.
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/// This runs after close requested and win.close hook and saving games, etc.
app.on("window-all-closed", () => {
  // if (process.platform !== "darwin") app.quit();
  app.quit(); // stop mac from keeping dead app running and making new random windows
});

/// Subsequent OS file activation, not the file that launched the application.  Retain one
/// request if the renderer has not subscribed yet.  Once ready, hand ownership to the
/// renderer immediately; it decides whether a foreground command can execute or must wait.
///
function requestOpenFile (filePath: string) {
  focusMainWindow();
  if (mainWindow === null || ! rendererReady) {
    if (pendingOpenPath === null)
      pendingOpenPath = filePath;
    return;
  }
  mainWindow.webContents.send("app:open-file", filePath);
}

/// Main window singleton for file-activation (single instance) and focus behavior.
let mainWindow: BrowserWindow | null = null;

function focusMainWindow () {
  if (! mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/// Extract an SGF file path from argv (file association or direct executable invocation).
/// Notes:
/// - In Windows dev, argv includes electron.exe + app path + args.
/// - We only accept existing files to avoid treating flags as paths.
function extractSgfPathFromArgv (argv: string[], workingDirectory: string): string | null {
  for (let arg of argv) {
    if (! arg) continue;
    arg = arg.trim(); // Trim whitespace
    // Strip surrounding quotes (Windows sometimes passes quoted paths)
    if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
      arg = arg.slice(1, -1).trim();
    }
    // Strip common trailing punctuation that can sneak into argv (copy/paste, wrappers).
    while (arg.endsWith(".") || arg.endsWith(",") || arg.endsWith(";")) {
      arg = arg.slice(0, -1);
    }
    if (! arg.toLowerCase().endsWith(".sgf")) continue;
    try {
      const filePath = path.resolve(workingDirectory, arg);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) return filePath;
    } catch {
      // ignore
    }
  } // for args
  return null;
}

///
//// IPC for app to get system services from Electron.
///

ipcMain.handle("ping", () => "pong");

/// The renderer registers its onOpenFile callback before invoking this operation.  Return the
/// initial launch path exactly once, separately from subsequent OS file activations.  The
/// renderer's startup command is still reserved while this exchange is in progress.
///
ipcMain.handle("app:init-startup-file-activation", (event): string | null => {
  if (mainWindow === null || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame)
    throw new Error("Unexpected renderer initializing file activation.");

  // There is no await here, so another main-process event cannot intervene between taking
  // ownership of these paths and marking the renderer ready.  A subsequent activation may
  // reach the renderer before the Promise for the initial path resolves; that is fine
  // because the renderer defers subsequent commands until its startup command completes.
  const initial = startupFilePath;
  startupFilePath = null;
  rendererReady = true;
  if (pendingOpenPath !== null) {
    const p = pendingOpenPath;
    pendingOpenPath = null;
    event.sender.send("app:open-file", p);
  }
  return initial;
});

// ipcMain.handle("dialog:open", async () => {
//   const res = await dialog.showOpenDialog({
//     properties: ["openFile"],
//     filters: [{ name: "SGF", extensions: ["sgf"] }]  });
//   // res is OpenDialogReturnValue { canceled: boolean, filePaths: string[] }
//   return res.canceled ? null : res.filePaths[0] ?? null;
// });

/// Pick a File to Open
///
ipcMain.handle("file:pickOpen", async () => {
  const retValue = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [{ name: "SGF", extensions: ["sgf"] }],
  });
  return retValue.canceled ? null : retValue.filePaths[0] ?? null;
});

/// pick a save path
///
ipcMain.handle("file:pickSave", async (_e, suggested?: string) => {
  const retValue = await dialog.showSaveDialog({
    defaultPath: suggested ?? "game.sgf",
    filters: [{ name: "SGF", extensions: ["sgf"] }],
  });
  return retValue.canceled ? null : retValue.filePath ?? null;
});

/// read a file
///
// ipcMain.handle("file:readText", async (_e, p: string) => fs.readFile(p, "utf8"));
ipcMain.handle("file:readText", async (_e, p: string) => {
  return fsp.readFile(p, { encoding: "utf8" }); });

/// write a file
///
ipcMain.handle("file:writeText", async (_e, p: string, data: string) => {
  await fsp.writeFile(p, data, { encoding: "utf8" });
  return true;
});

/// write date
///
ipcMain.handle("file:timestamp", async (_e, p: string) => (await fsp.stat(p)).mtimeMs);

///
//// Create the App's main window.
///

/// CLOSING:
/// Main owns the native window close event.  The renderer executes the entire application close
/// command under runCommand, including deciding which confirmations to display, saving games,
/// and deleting autosaves.  Main supplies a native confirmation dialog as an IPC system service,
/// just as it supplies the native file pickers.  Only a positive reply from the renderer approves
/// closing the native window.
///
/// app:close-request and app:close-result are the main-to-renderer request/reply pair.
/// app:confirm-close is a renderer-to-main invoke that displays a native dialog.

/// Display the multiple-game overview or the individual game confirmation.  The renderer owns
/// the loop over dirty games; main only presents the requested choices and returns the answer.
///
type AppCloseChoice = "promptEach" | "saveAll" | "save" | "discard" | "cancel";
ipcMain.handle("app:confirm-close", async (event, dirtyFilenames: string[]): Promise<AppCloseChoice> => {
  const win = mainWindow;
  if (win === null || event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame || dirtyFilenames.length === 0)
    throw new Error("Unexpected application close confirmation request.");

  if (dirtyFilenames.length > 1) {
    const result = await dialog.showMessageBox(win, {
      type: "question", title: "Unsaved Games",
      message: `You have unsaved changes in ${dirtyFilenames.length} games.`,
      detail: "Choose Prompt for Each to decide whether to save each game individually, " +
              "or choose Save All.\n\n" + dirtyFilenames.join("\n"),
      buttons: ["Prompt for Each", "Save All", "Cancel Close"],
      defaultId: 0, cancelId: 2, noLink: true,
    });
    if (result.response === 0) return "promptEach";
    if (result.response === 1) return "saveAll";
    return "cancel";
  }

  const filename = dirtyFilenames[0];
  const unnamed = filename === "unnamed";
  const result = await dialog.showMessageBox(win, {
    type: "question", title: "Unsaved Game",
    message: `Save changes to ${unnamed ? "the unnamed game" : filename} before closing?`,
    detail: unnamed ? "Choosing Save will open a Save As dialog." : undefined,
    buttons: ["Save", "Don’t Save", "Cancel Close"],
    defaultId: 0, cancelId: 2, noLink: true,
  });
  if (result.response === 0) return "save";
  if (result.response === 1) return "discard";
  return "cancel";
});

const devUrl = process.env.ELECTRON_START_URL || process.env.VITE_DEV_SERVER_URL;

// function getWindowIconPath (): string | undefined {
//   if (process.platform === "darwin") {
//     return undefined;
//   }
//   return path.join(process.cwd(), "src", "assets", "filelogo50.ico");
// }

/// createWindow must be after the ipcMain.handle calls above.
///
function createWindow () {
  // Make the browser instance hosted in Electron
  const win = new BrowserWindow({
    x: 140, y: 40, width: 1025, height: 600,
    title: "SGF Editor",
    // icon: path.join(process.cwd(), "src", "assets", "filelogo50.ico"),
    // autoHideMenuBar: true,
    
    icon: process.platform === "darwin" ? undefined 
                                        : path.join(process.cwd(), "src", "assets", "filelogo50.ico"),
    autoHideMenuBar: process.platform !== "darwin",
    webPreferences: {
      preload: preloadAbs, // path.join(__dirname, process.env.ELECTRON_PRELOAD_PATH || "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    }
  });
  mainWindow = win; // Set global The Window for single instancing
  rendererReady = false;
  // A full renderer reload loses the application's callback registration.  Wait for its
  // new initialization IPC before sending more activations.  Do not replay a consumed
  // startupFilePath.  Same-document navigation does not replace the renderer application.
  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (mainWindow === win && isMainFrame && ! isInPlace)
      rendererReady = false;
  });
  win.webContents.on("render-process-gone", () => {
    if (mainWindow === win)
      rendererReady = false;
  });
  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
      rendererReady = false;
    }
  });
  let isClosing = false;
  let closeApproved = false;
  // Keep the native window open until the renderer has completed its application close command.
  // Ignore repeated native close requests, and requests before the renderer is ready.  The
  // renderer also refuses close while another foreground command (including startup) is executing.
  win.on("close", async (e) => {
    if (closeApproved) {
      closeApproved = false; // Consume the approval for this native close event.
      return;
    }
    e.preventDefault();
    if (isClosing || ! rendererReady) return;
    isClosing = true;
    try {
      const approved = await requestAppClose(win);
      if (! approved || win.isDestroyed() || ! rendererReady) return;
      // runCommand in the renderer has returned.  We accept the small handoff interval before
      // closing the window rather than introducing a separate renderer shutdown reservation.
      closeApproved = true;
      win.close();
    } catch (err) {
      closeApproved = false;
      console.error("Could not complete application close:", err);
    } finally {
      // A refused or cancelled close can be retried.  On approval, let the native close event
      // consume closeApproved rather than assuming the event dispatches inside win.close().
      isClosing = false;
    }
  });

  if (process.platform !== "darwin") {
    win.setMenuBarVisibility(false); // keeps users from using alt key to show menus.
  }

  if (devUrl) {
    win.loadURL(devUrl);
    // The next line can be commented out, but debug window is sort of nice while developing.
    // c-s-i may launch it on demand if comment out line.
    win.webContents.openDevTools({ mode: "detach" });
  } else {
    //win.loadFile(path.join(__dirname, "..", "dist", "index.html")); error file not found
    const indexHtml = path.resolve(__dirname, "..", "..", "dist", "index.html");
    // console.log("[main] loading:", indexHtml, "exists:", fs.existsSync(indexHtml));
    win.loadFile(indexHtml);
  }


} // createWindow()


/// Identify the one outstanding close request so a reply from a previous renderer document
/// cannot approve a later close.  There is no time limit on the user's save decisions.
let nextAppCloseRequestId = 0;

/// Send the close request and await the renderer's approval.  A reload, renderer exit, or
/// destruction abandons the handshake; an unresponsive renderer is not treated as approval.
///
function requestAppClose (win: BrowserWindow): Promise<boolean> {
  const contents = win.webContents;
  const requestId = ++nextAppCloseRequestId;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (approved: boolean) => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener("app:close-result", onReply);
      contents.removeListener("render-process-gone", onGone);
      contents.removeListener("destroyed", onGone);
      contents.removeListener("did-start-navigation", onNavigation);
      resolve(approved);
    };
    const onReply = (event: Electron.IpcMainEvent, id: number, approved: boolean) => {
      if (id !== requestId || event.sender !== contents ||
          event.senderFrame !== contents.mainFrame) return;
      finish(approved === true);
    };
    const onGone = () => finish(false);
    const onNavigation = (_event: Electron.Event, _url: string, isInPlace: boolean,
                          isMainFrame: boolean) => {
      if (isMainFrame && ! isInPlace) finish(false);
    };
    // Install listeners before sending so every reply or renderer teardown can settle the request.
    ipcMain.on("app:close-result", onReply);
    contents.on("render-process-gone", onGone);
    contents.on("destroyed", onGone);
    contents.on("did-start-navigation", onNavigation);
    try {
      contents.send("app:close-request", requestId);
    } catch (err) {
      console.error("Could not request application close:", err);
      finish(false);
    }
  });
}

