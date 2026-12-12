import { catchError } from "./error";
import { getString } from "../utils/locale";
import { getPref } from "../utils/prefs";
import { config } from "../../package.json";

type XULCheckbox = HTMLElement & { checked: boolean; disabled: boolean };

export class Preferences {
  @catchError
  static registerPreferences() {
    return Zotero.PreferencePanes.register({
      pluginID: config.addonID,
      src: rootURI + "content/preferences.xhtml",
      stylesheets: [`chrome://${config.addonRef}/content/preferences.css`],
      label: getString("prefs-title"),
      image: `chrome://${config.addonRef}/content/icons/favicon.svg`,
    });
  }

  @catchError
  static onPrefsLoad(win: Window) {
    const doc = win.document;
    const sourceArXiv = doc.getElementById(
      `zotero-prefpane-${config.addonRef}-source-arXiv`,
    ) as XULCheckbox | null;
    const alwaysCheck = doc.getElementById(
      `zotero-prefpane-${config.addonRef}-source-arXiv-alwaysCheck`,
    ) as XULCheckbox | null;
    if (!sourceArXiv || !alwaysCheck) return;

    alwaysCheck.disabled = !getPref("updateSource.arXiv");
    sourceArXiv.addEventListener("command", () => {
      alwaysCheck.disabled = !sourceArXiv.checked;
    });
    sourceArXiv.addEventListener("syncfrompreference", () => {
      alwaysCheck.disabled = !getPref("updateSource.arXiv");
    });
  }
}
