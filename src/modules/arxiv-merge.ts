import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { catchError } from "./error";
import { getPref } from "../utils/prefs";
import { safeURL } from "../utils/url";
import { diffWords } from "diff";

export class arXivMerge {
  @catchError
  static registerRightClickMenuItem() {
    const menuIcon = `chrome://${config.addonRef}/content/icons/favicon.svg`;
    Zotero.MenuManager.registerMenu({
      menuID: `${config.addonRef}-merge`,
      pluginID: config.addonID,
      target: "main/library/item",
      menus: [
        {
          menuType: "menuitem",
          l10nID: `${config.addonRef}-menuitem-merge`,
          icon: menuIcon,
          onCommand: async (ev) => {
            const items =
              Zotero.getActiveZoteroPane()?.getSelectedItems() ?? [];
            if (items.length !== 2) {
              Zotero.alert(
                // @ts-expect-error null is also a valid argument
                null,
                "Impossible",
                "Only supports merging 2 items.",
              );
              return;
            }
            const { preprintItem, publishedItem } =
              arXivMerge.identifyItems(items);
            if (preprintItem === undefined || publishedItem === undefined) {
              Zotero.alert(
                // @ts-expect-error null is also a valid argument
                null,
                "Impossible",
                "Select one arXiv and one journal",
              );
              return;
            }
            await this.merge(preprintItem, publishedItem);
          },
          onShowing: (ev, { setVisible }) => {
            const items =
              Zotero.getActiveZoteroPane()?.getSelectedItems() ?? [];
            if (items.length !== 2) {
              setVisible(false);
              return;
            }
            const { preprintItem, publishedItem } =
              arXivMerge.identifyItems(items);
            if (preprintItem === undefined || publishedItem === undefined) {
              setVisible(false);
              return;
            }
            setVisible(true);
          },
        },
      ],
    });
  }

  static identifyItems(items: Zotero.Item[]) {
    const publishedTypes: _ZoteroTypes.Item.ItemType[] = [
      "journalArticle",
      "conferencePaper",
      "thesis",
      "book",
      "bookSection",
    ];
    const preprintItem = items.find((item) => item.itemType === "preprint");
    const publishedItem = items.find((item) =>
      publishedTypes.includes(item.itemType),
    );
    return { preprintItem, publishedItem };
  }

  static async confirmMerge(
    preprintItem: Zotero.Item,
    publishedItem: Zotero.Item,
  ): Promise<boolean> {
    const loadLock = Zotero.Promise.defer();
    const answer = Zotero.Promise.defer();
    const window = Zotero.getMainWindow().openDialog(
      `chrome://${config.addonRef}/content/merge-confirm.xhtml`,
      "_blank",
      "chrome,scroll,centerscreen",
      { loadLock, answer },
    )!;
    await loadLock.promise;
    window.document.title = getString("merge-confirm-title");

    const diff = diffWords(
      preprintItem.getDisplayTitle(),
      publishedItem.getDisplayTitle(),
      { ignoreCase: true },
    );
    const firstElement = window.document.getElementById(
      `${config.addonRef}-first-item`,
    );
    if (firstElement) {
      for (const part of diff) {
        if (!part.added && !part.removed)
          firstElement.appendChild(window.document.createTextNode(part.value));
        if (part.removed) {
          const b = window.document.createElement("b");
          b.textContent = part.value;
          b.style.color = "var(--accent-red)";
          firstElement.appendChild(b);
        }
      }
    } else {
      ztoolkit.log(
        `Unable to display preprint title. The display element is missing.`,
      );
    }
    const secondElement = window.document.getElementById(
      `${config.addonRef}-second-item`,
    );
    if (secondElement) {
      for (const part of diff) {
        if (!part.added && !part.removed)
          secondElement.appendChild(window.document.createTextNode(part.value));
        if (part.added) {
          const b = window.document.createElement("b");
          b.textContent = part.value;
          b.style.color = "var(--accent-green)";
          secondElement.appendChild(b);
        }
      }
    } else {
      ztoolkit.log(
        `Unable to display published title. The display element is missing.`,
      );
    }
    ztoolkit.log("wait");
    const result = await answer.promise;
    ztoolkit.log("adfadsfafd", result);
    // @ts-expect-error: promise is untyped
    return result;
    // return await answer.promise;
  }

  static async merge(
    preprintItem: Zotero.Item,
    publishedItem: Zotero.Item,
    suppressWarn = false,
  ) {
    if (
      !suppressWarn &&
      preprintItem.getDisplayTitle().toLowerCase() !==
        publishedItem.getDisplayTitle().toLowerCase() &&
      !(await arXivMerge.confirmMerge(preprintItem, publishedItem))
    ) {
      return;
    }
    preprintItem.setType(publishedItem.itemTypeID);
    const journalJSON = publishedItem.toJSON();
    const preprintJSON = preprintItem.toJSON();

    ztoolkit.log("merge.reservedKeys", getPref("merge.reservedKeys"));
    const reservedKeys = (
      getPref("merge.reservedKeys") ??
      "collections,dateAdded,dateModified,key,tags,relations"
    )
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean);
    reservedKeys.forEach((field) => {
      if (Object.hasOwn(preprintJSON, field)) {
        // @ts-expect-error TypeScript does not treat hasOwn as type guards
        journalJSON[field] = preprintJSON[field];
      }
    });
    // Use URL from journal by default, but can be configured to use arXiv URL
    if (getPref("merge.arXivURL")) journalJSON.url = preprintJSON.url;
    // `extra` field need more care. If the user reserves the whole `extra`
    // field, it is already copied verbatim above and merging the preprint
    // extra into it again would duplicate its free-text lines.
    if (!reservedKeys.includes("extra")) {
      const preprintExtra = Zotero.Utilities.Internal.extractExtraFields(
        (preprintJSON.extra ?? "") as string,
      );
      journalJSON.extra = Zotero.Utilities.Internal.combineExtraFields(
        (journalJSON.extra ?? "") as string,
        preprintExtra.fields,
      );
      let notes = preprintExtra.extra;
      // We generally want to keep extra information, but remove arXiv info
      if (!getPref("merge.arXivExtra"))
        notes = notes
          .split("\n")
          .filter((line) => !line.startsWith("arXiv:"))
          .join("\n");
      if (notes) journalJSON.extra += "\n" + notes;
    }

    /* Avoid citation key collision after preprint item updates (say year)
     * For example, no collision:
     * - Published item: li_wang_2024-1
     * - Preprint item: li_wang_2024
     * Thing will work without problem.
     * Collision:
     * - Published item: li_wang_2024
     * - Preprint item: li_wang_2023
     * If we do nothing, after `preprintItem.saveTx`, the citation key will update
     * to li_wang_2024-1, which is something we don't want. One approach is to fix
     * the citation key for the preprint item. But it involves working with BBT.
     * The workaround here is to set a random citation key for the published item.
     * TODO: What if the user wants to keep the citation key (not fixed in BBT)?
     */
    const tempExtra = Zotero.Utilities.Internal.combineExtraFields(
      (journalJSON.extra ?? "") as string,
      // @ts-expect-error key not listed in type
      new Map([["Citation Key", crypto.randomUUID()]]),
    );
    publishedItem.setField("extra", tempExtra);
    await publishedItem.saveTx();
    preprintItem.fromJSON(journalJSON);
    /* Persist the new item type before any child attachment is saved or
     * trashed. Saving or trashing a child reloads the master item's primary
     * data with `reload = true`, and Zotero then calls `setType()` with the
     * type read from the database. If the in-memory type (already the journal
     * type) differs from the not-yet-persisted database type, `setType()`
     * throws "Cannot change type in loadIn mode".
     *
     * Saving the preprint here would also queue Zotero's automatic attachment
     * rename (`autoRenameFiles.onMetadataChange`), which runs asynchronously;
     * if it lands while `Zotero.Items.merge` is hashing the attachments,
     * `md5Async` fails with NS_ERROR_FILE_NOT_FOUND. `skipRenameFile`
     * suppresses that observer for this save, deferring the rename to the
     * merge's own final save, after hashing.
     */
    await preprintItem.saveTx({
      notifierData: { skipRenameFile: true },
    });
    /* Create a web link attachment for arXiv URL.
     * Some preprint items already has a snapshot attachment containing the URL.
     * In that case we will skip the creation of the link attachment.
     */
    let hasSnapshot = false;
    for (const attachmentID of preprintItem.getAttachments()) {
      const attachment = await Zotero.Items.getAsync(attachmentID);
      if (attachment && attachment.isSnapshotAttachment()) {
        hasSnapshot = true;
        break;
      }
    }
    if (
      !hasSnapshot &&
      typeof preprintJSON.url === "string" &&
      safeURL(preprintJSON.url)
    ) {
      await Zotero.Attachments.linkFromURL({
        url: preprintJSON.url,
        parentItemID: preprintItem.id,
        title: preprintJSON.archiveID ?? "Preprint URL",
      });
    }
    if (getPref("merge.trashUnannotatedPDF")) {
      for (const attachmentID of preprintItem.getAttachments()) {
        const attachment = await Zotero.Items.getAsync(attachmentID);
        if (!attachment) continue;
        if (!attachment.isPDFAttachment()) continue;
        if (attachment.getAnnotations().length) continue;
        await Zotero.Items.trashTx(attachmentID);
      }
    }
    // Set prefered PDF
    if (getPref("mergePreferJournalPDF")) {
      let oldestPDFDate = new Date();
      for (const attachmentID of preprintItem.getAttachments()) {
        const attachment = await Zotero.Items.getAsync(attachmentID);
        if (!attachment) continue;
        const attachmentDate = new Date(attachment.dateAdded);
        if (attachmentDate.getTime() < oldestPDFDate.getTime()) {
          oldestPDFDate = attachmentDate;
        }
      }
      oldestPDFDate = new Date(oldestPDFDate.getTime() - 100);
      for (const attachmentID of publishedItem.getAttachments()) {
        const attachment = await Zotero.Items.getAsync(attachmentID);
        if (attachment && attachment.isPDFAttachment()) {
          attachment.dateAdded = oldestPDFDate.toISOString();
          await attachment.saveTx();
        }
      }
    }
    await Zotero.Items.merge(preprintItem, [publishedItem]);
    preprintItem.clearBestAttachmentState();
  }
}
