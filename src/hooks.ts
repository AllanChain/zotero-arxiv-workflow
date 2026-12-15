import { config } from "../package.json";
import { arXivMerge } from "./modules/arxiv-merge";
import { arXivUpdate } from "./modules/arxiv-update";
import { UpdateDialog } from "./modules/arxiv-update/update-dialog";
import { PreferPDF } from "./modules/prefer-pdf";
import { Preferences } from "./modules/preferences";
import { initLocale } from "./utils/locale";
import { UpdatePDF } from "./modules/update-pdf";
import { getPref, registerPrefObserver } from "./utils/prefs";
import { isWindowAlive } from "./utils/window";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();

  await Preferences.registerPreferences();

  if (getPref("features.arXivMerge")) arXivMerge.registerRightClickMenuItem();
  if (getPref("features.preferPDF")) PreferPDF.registerRightClickMenuItem();
  if (getPref("features.updatePDF")) UpdatePDF.registerRightClickMenuItem();
  if (getPref("features.arXivUpdate")) {
    arXivUpdate.registerRightClickMenuItem();
    addon.data.arXivUpdate.manager.unregisterObserver = registerPrefObserver(
      "update.concurrency",
      (concurrency) => {
        addon.data.arXivUpdate.manager.queue.concurrency = concurrency;
      },
    );
  }

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  // Mark initialized as true to confirm plugin loading status
  // outside of the plugin (e.g. scaffold testing process)
  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  win.MozXULElement.insertFTLIfNeeded(`${config.addonRef}-addon.ftl`);
}

async function onMainWindowUnload(_win: Window): Promise<void> {}

function onShutdown(): void {
  if (isWindowAlive(UpdateDialog.window)) {
    UpdateDialog.window.close();
  }
  ztoolkit.unregisterAll();
  // Remove addon object
  addon.data.alive = false;
  addon.data.arXivUpdate.manager.unregisterObserver?.();
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

// Add your hooks here. For element click, etc.
// Keep in mind hooks only do dispatch. Don't add code that does real jobs in hooks.
// Otherwise the code would be hard to read and maintain.

function onPrefsLoad(win: Window): void {
  Preferences.onPrefsLoad(win);
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsLoad,
};
