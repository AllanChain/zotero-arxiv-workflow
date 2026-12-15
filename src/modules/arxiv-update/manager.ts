import PQueue from "p-queue";
import { getString } from "../../utils/locale";
import { getPref } from "../../utils/prefs";
import { arXivMerge } from "../arxiv-merge";
import { type Fetcher, defaultFetcher } from "./fetcher";
import { PaperFinder } from "./paper-finder";
import {
  ArXivPaperIdentifier,
  PaperIdentifier,
  SourceCheck,
  TentativePaperIdentifier,
  UpdateStatus,
  UpdateTableData,
  isTentativePaperIdentifier,
} from "../../types";
import { simplifyUpdateStatus, sortByStatusPriority } from "./status";

type ReportProgress = (status: UpdateStatus, msg?: string) => void;

export interface ImportTarget {
  libraryID: number;
  collections: number[];
}

export async function createItemByZotero(
  paper: PaperIdentifier,
  target: ImportTarget,
  fetcher: Fetcher,
): Promise<Zotero.Item | false> {
  let translate;
  if (paper.doi) {
    translate = new Zotero.Translate.Search();
    translate.setIdentifier({ DOI: paper.doi });
  } else if (paper.url) {
    translate = new Zotero.Translate.Web();
    // Imports can re-hit a host (e.g. the DBLP BibTeX view used for
    // OpenReview records), so they share the per-host queue.
    const xhr = await fetcher.request(paper.url, {
      timeout: 30000,
      responseType: "document",
    });
    const doc = Zotero.HTTP.wrapDocument(
      xhr.response as Document,
      xhr.responseURL || paper.url,
    );
    translate.setDocument(doc);
  } else {
    return false;
  }
  const translators = await translate.getTranslators();
  // Zotero's Translate.Base#translate() leaves its returned promise
  // unsettled when invoked with an empty translator list and re-detection
  // also finds none.
  if (!translators?.length) return false;
  translate.setTranslator(translators);
  const items = await translate.translate({
    libraryID: target.libraryID,
    collections: target.collections,
    saveAttachments: false, // we will do it later
  });
  if (items.length === 0) return false;
  return items[0];
}

async function downloadArXivPDFByZotero(
  targetItem: Zotero.Item,
  arxiv: ArXivPaperIdentifier,
): Promise<Zotero.Item | false> {
  return Zotero.Attachments.importFromURL({
    libraryID: targetItem.libraryID,
    parentItemID: targetItem.id,
    url: arxiv.pdfUrl,
    title: arxiv.title,
    contentType: "application/pdf",
    renameIfAllowedType: true,
    referrer: arxiv.url,
  });
}

/**
 * Injectable seams for UpdateManager. Production uses the defaults (the
 * production fetcher and the translator-based import); tests pass stubs so
 * the whole update pipeline runs without the network.
 */
export interface UpdateManagerOptions {
  /** Network seam for the finder and the import. Defaults to production. */
  fetcher?: Fetcher;
  /**
   * Creates the journal item from a found identifier. Defaults to
   * `createItemByZotero` (translator-based DOI/URL import).
   */
  createItem?: (
    paper: PaperIdentifier,
    target: ImportTarget,
    fetcher: Fetcher,
  ) => Promise<Zotero.Item | false>;
  /**
   * Downloads the arXiv PDF attachment onto the target item. Defaults to
   * `downloadArXivPDFByZotero` (`Zotero.Attachments.importFromURL`).
   */
  downloadArXivPDF?: (
    targetItem: Zotero.Item,
    arxiv: ArXivPaperIdentifier,
  ) => Promise<Zotero.Item | false>;
}

/** Options of one queued update task. */
type TaskOptions = {
  /** Continue a parked task after user confirmation or skip. */
  resolved?: {
    published?: PaperIdentifier;
    finder: PaperFinder;
    noPaperMessage?: string;
  };
};

/** At least one update source (published record, newer arXiv PDF, or both). */
type ResolvedUpdate =
  | { published: PaperIdentifier; arxiv?: ArXivPaperIdentifier }
  | { published?: undefined; arxiv: ArXivPaperIdentifier };

/** A paused review: the candidate the user is confirming, and the finder for the arXiv check. */
type Review = {
  item: Zotero.Item;
  paper: TentativePaperIdentifier;
  finder: PaperFinder;
};

/**
 * Owns the update task queue and the row list backing the update dialog.
 * Rows are kept in display order; every mutation goes through the methods
 * here, which re-sort and notify `onChange` so the dialog can refresh.
 *
 * Queue discipline: a task that lands on `needs-confirmation` ends there —
 * it parks the review in `reviews` and returns, releasing its concurrency
 * slot, so waiting rows never block other items. Confirm and skip never do
 * work inline; both re-enter through the queue.
 */
export class UpdateManager {
  unregisterObserver?: () => void;
  /** Set by the update dialog to refresh the open table on row changes. */
  onChange?: () => void;
  private tableData: UpdateTableData[] = [];
  private readonly fetcher: Fetcher;
  private readonly createItem: NonNullable<UpdateManagerOptions["createItem"]>;
  private readonly downloadArXivPDF: NonNullable<
    UpdateManagerOptions["downloadArXivPDF"]
  >;
  /**
   * Paused reviews keyed by item id; a row is in `needs-confirmation` iff
   * it has an entry. Read-only by convention — entries are created by the
   * task body and deleted by confirm/skip.
   */
  readonly reviews = new Map<number, Review>();

  constructor(
    public queue: PQueue,
    options: UpdateManagerOptions = {},
  ) {
    this.fetcher = options.fetcher ?? defaultFetcher;
    this.createItem = options.createItem ?? createItemByZotero;
    this.downloadArXivPDF =
      options.downloadArXivPDF ?? downloadArXivPDFByZotero;
  }

  /** The canonical row list. Read-only by convention; mutate through the methods here. */
  getRows(): UpdateTableData[] {
    return this.tableData;
  }

  getRow(id: number): UpdateTableData | undefined {
    return this.tableData.find((data) => data.id === id);
  }

  /** The candidate awaiting confirmation for the item, if any. */
  getPendingPaper(id: number): TentativePaperIdentifier | undefined {
    return this.reviews.get(id)?.paper;
  }

  createUpdateTasks(preprintItems: Zotero.Item[]) {
    for (const preprintItem of preprintItems) {
      if (
        this.tableData.findIndex((data) => data.id === preprintItem.id) === -1
      ) {
        this.tableData.push({
          id: preprintItem.id,
          title: preprintItem.getDisplayTitle(),
          status: "pending",
          message: undefined,
        });
        ztoolkit.log(
          `Enqueueing update task for "${preprintItem.getDisplayTitle()}" (queue size=${this.queue.size}, pending=${this.queue.pending})`,
        );
        this.runTask(preprintItem);
      } else {
        ztoolkit.log(
          `Item "${preprintItem.getDisplayTitle()}" already in update table`,
        );
      }
    }
    this.sort();
    this.onChange?.();
  }

  /**
   * The single row mutation path: apply a patch, keep rows sorted, notify.
   * A `sources` patch is merged per source rather than replacing the map, so
   * one source can be updated without the caller re-reading the row.
   */
  updateRow(
    id: number,
    patch: Partial<Pick<UpdateTableData, "status" | "message" | "sources">>,
  ) {
    const row = this.tableData.find((data) => data.id === id);
    if (!row) return;
    const { sources, ...rest } = patch;
    Object.assign(row, rest);
    if (sources) row.sources = { ...row.sources, ...sources };
    // The sort is stable and keyed on status, so a sources-only patch leaves
    // the order untouched; sorting unconditionally keeps one mutation path.
    this.sort();
    this.onChange?.();
  }

  /**
   * Place one source's progress on the row. A result replaces that source's
   * own `running` entry; sources not yet run stay absent.
   */
  private recordSource(id: number, check: SourceCheck) {
    const { key, ...state } = check;
    this.updateRow(id, { sources: { [key]: state } });
  }

  /** Drop finished rows when the dialog is reopened; pending confirmations are kept. */
  filterInactive() {
    const active = this.tableData.filter((data) =>
      ["processing", "pending", "needs-confirmation"].includes(
        simplifyUpdateStatus(data.status),
      ),
    );
    if (active.length !== this.tableData.length) {
      this.tableData.splice(0, this.tableData.length, ...active);
      this.onChange?.();
    }
  }

  /**
   * Confirm the paused candidate: run the arXiv version check if configured,
   * then apply the user-approved published paper. The import runs through the
   * queue so it stays throttled with the other tasks.
   */
  async confirm(id: number) {
    const review = this.reviews.get(id);
    if (!review) return;
    this.reviews.delete(id);
    this.runTask(review.item, {
      resolved: { published: review.paper, finder: review.finder },
    });
  }

  /**
   * Skip the paused candidate: fall back to the arXiv self-update if enabled,
   * without a published paper.
   */
  async skip(id: number) {
    const review = this.reviews.get(id);
    if (!review) return;
    this.reviews.delete(id);
    this.runTask(review.item, {
      resolved: {
        published: undefined,
        finder: review.finder,
        noPaperMessage: getString("review-message", "skipped"),
      },
    });
  }

  private sort() {
    const sorted = sortByStatusPriority(this.tableData);
    this.tableData.splice(0, this.tableData.length, ...sorted);
  }

  /** The single enqueue point: every task funnels through here. */
  private runTask(preprintItem: Zotero.Item, options: TaskOptions = {}) {
    void this.queue.add(() =>
      this.updateItemWithProgress(
        preprintItem,
        (status, message) =>
          this.updateRow(preprintItem.id, { status, message }),
        options,
      ),
    );
  }

  private async updateItemWithProgress(
    preprintItem: Zotero.Item,
    reportProgress: ReportProgress,
    options: TaskOptions = {},
  ) {
    ztoolkit.log(`Update task started for "${preprintItem.getDisplayTitle()}"`);
    try {
      if (options.resolved) {
        await this.finishUpdate(
          preprintItem,
          options.resolved.finder,
          options.resolved.published,
          reportProgress,
          options.resolved.noPaperMessage,
        );
        return;
      }
      reportProgress("finding-update");
      const finder = new PaperFinder(preprintItem, this.fetcher);
      const published = await finder.findPublished((check) =>
        this.recordSource(preprintItem.id, check),
      );
      if (isTentativePaperIdentifier(published)) {
        // Park the candidate and the finder until the user confirms or skips.
        this.reviews.set(preprintItem.id, {
          item: preprintItem,
          paper: published,
          finder,
        });
        return reportProgress("needs-confirmation");
      }
      await this.finishUpdate(preprintItem, finder, published, reportProgress);
    } catch (err) {
      ztoolkit.log(err);
      reportProgress(
        "general-error",
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Unknown error",
      );
    }
  }

  /**
   * Check arXiv when no published version was found or when
   * `updateSource.arXiv.alwaysCheck` is enabled, then apply whatever updates
   * were found.
   */
  private async finishUpdate(
    preprintItem: Zotero.Item,
    finder: PaperFinder,
    published: PaperIdentifier | undefined,
    reportProgress: ReportProgress,
    noPaperMessage?: string,
  ) {
    const report = (check: SourceCheck) =>
      this.recordSource(preprintItem.id, check);
    const shouldCheckArXiv =
      getPref("updateSource.arXiv") &&
      (!published || getPref("updateSource.arXiv.alwaysCheck"));
    let arxiv: ArXivPaperIdentifier | undefined;
    if (shouldCheckArXiv) {
      if (this.getRow(preprintItem.id)?.status !== "finding-update") {
        reportProgress("finding-update");
      }
      arxiv = await finder.findArXiv(report);
    }
    const update: ResolvedUpdate | undefined = published
      ? { published, arxiv }
      : arxiv
        ? { arxiv }
        : undefined;
    if (!update) {
      return reportProgress(
        "up-to-date",
        noPaperMessage ?? this.sourcesFailedMessage(preprintItem.id),
      );
    }
    await this.applyUpdate(preprintItem, update, reportProgress);
  }

  /**
   * "Some sources failed" when the run ended without a paper but a source
   * errored, so an empty result is not mistaken for a clean miss.
   */
  private sourcesFailedMessage(id: number): string | undefined {
    const failed = Object.values(this.getRow(id)?.sources ?? {}).some(
      (source) => source.outcome === "failed",
    );
    return failed ? getString("update-message", "sources-failed") : undefined;
  }

  /** Import metadata, download published and/or arXiv PDFs, and merge. */
  private async applyUpdate(
    preprintItem: Zotero.Item,
    update: ResolvedUpdate,
    reportProgress: ReportProgress,
  ) {
    const metadataSource = update.published ? update.published : update.arxiv;
    const { published, arxiv } = update;
    reportProgress("downloading-metadata");
    const targetItem = await this.createItem(
      metadataSource,
      {
        libraryID: preprintItem.libraryID,
        collections: preprintItem.getCollections(),
      },
      this.fetcher,
    );
    if (!targetItem) return reportProgress("download-error");
    await targetItem.saveTx();

    let hasErrorDownloadingPDF = false;
    if (
      published &&
      getPref("downloadJournalPDF") &&
      Zotero.Attachments.canFindPDFForItem(targetItem)
    ) {
      reportProgress("downloading-pdf");
      try {
        const attachment = await Zotero.Attachments.addAvailableFile(
          targetItem,
          // Only download from publisher
          { methods: ["doi"] },
        );
        if (attachment) {
          attachment.setField("title", published.title);
          await attachment.saveTx();
        } else {
          hasErrorDownloadingPDF = true;
        }
      } catch (e) {
        ztoolkit.log("Error downloading journal PDF:", e);
        hasErrorDownloadingPDF = true;
      }
    }

    if (arxiv) {
      reportProgress("downloading-pdf");
      try {
        const attachment = await this.downloadArXivPDF(targetItem, arxiv);
        if (!attachment) {
          hasErrorDownloadingPDF = true;
        }
      } catch (e) {
        ztoolkit.log("Error downloading arXiv PDF:", e);
        hasErrorDownloadingPDF = true;
      }
    }

    await arXivMerge.merge(preprintItem, targetItem, true);

    if (hasErrorDownloadingPDF) {
      reportProgress(
        "updated",
        getString("update-message", "download-pdf-error"),
      );
    } else {
      reportProgress("updated");
    }
  }
}
