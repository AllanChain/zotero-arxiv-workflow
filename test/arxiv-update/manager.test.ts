import { assert } from "chai";
import PQueue from "p-queue";
import type Addon from "@/addon";
import {
  type ImportTarget,
  UpdateManager,
} from "@/modules/arxiv-update/manager";
import { UpdateDialog } from "@/modules/arxiv-update/update-dialog";
import type { PaperIdentifier } from "@/types";
import { getString } from "@/utils/locale";
import { clearLibrary, getPlugin, setPluginPref } from "@test/helpers";
import {
  createDBLPFuzzyHit,
  createFetcher,
  createJournalItem,
  createPreprintItem,
  createSOAPPreprint,
  createUpdateManager,
  getItem,
  resetUpdateSourcePrefs,
} from "./helpers";

/**
 * Pipeline coverage of UpdateManager's task execution: a real PQueue runs
 * PaperFinder (with an injected Fetcher), imports the journal item (with an
 * injected createItem stub), and merges it into the preprint. Only the two
 * network seams are faked. Dialog-level end-to-end coverage (real dialog +
 * real task) lives in update-dialog.test.ts. The production fetcher's own
 * behavior (per-host auth headers) lives in fetcher.test.ts.
 */
describe("update-manager", function () {
  this.timeout(60000);

  let plugin: Addon;
  let originalManager: UpdateManager;

  before(function () {
    plugin = getPlugin();
    assert.isDefined(plugin, "Plugin should be initialized");
    originalManager = addon.data.arXivUpdate.manager;
  });

  afterEach(async function () {
    setPluginPref("downloadJournalPDF", true);
    resetUpdateSourcePrefs();
    // Never leave a dialog window/table pointing at our swapped manager.
    UpdateDialog.window = undefined;
    UpdateDialog.tableHelper = undefined;
    addon.data.arXivUpdate.manager = originalManager;
    await clearLibrary();
  });

  // Track the statuses the manager reports. A task starts synchronously
  // inside PQueue.add(), before createUpdateTasks fires its own onChange, so
  // collapse consecutive duplicates rather than asserting an exact sequence.
  function trackStatuses(manager: UpdateManager): string[] {
    const seen: string[] = [];
    manager.onChange = () => {
      const status = manager.getRows()[0]?.status;
      if (status && seen[seen.length - 1] !== status) seen.push(status);
    };
    return seen;
  }

  function assertInOrder(haystack: string[], ...needles: string[]) {
    let idx = -1;
    for (const needle of needles) {
      const i = haystack.indexOf(needle, idx + 1);
      assert.isAbove(
        i,
        idx,
        `"${needle}" not found in order in ${JSON.stringify(haystack)}`,
      );
      idx = i;
    }
  }

  it("finds a DOI, imports the journal item, and merges it into the preprint", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher, calls } = createFetcher({
      fetchText: async () => '<html data-doi="10.1000/published"></html>',
    });
    const { queue, manager } = createUpdateManager({ fetcher });
    const statuses = trackStatuses(manager);

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    assert.lengthOf(calls, 1, "only the arXiv abstract page should be fetched");
    assert.equal(calls[0].url, "https://arxiv.org/abs/1234.5678");
    assertInOrder(
      statuses,
      "finding-update",
      "downloading-metadata",
      "updated",
    );
    assert.equal(manager.getRows()[0].status, "updated");

    const merged = await getItem(item.id);
    assert.equal(merged.itemType, "journalArticle");
    assert.equal(merged.getField("DOI"), "10.1000/published");
    assert.equal(merged.getDisplayTitle(), "Published title");
  });

  describe("update.checkArXivVersion", function () {
    const abstractPage =
      '<html data-doi="10.1000/published"><strong>[v3]</strong></html>';

    // Capture arXiv PDF downloads instead of reaching the network.
    async function withImportFromURLStub(
      run: (imports: Record<string, unknown>[]) => Promise<void>,
    ) {
      const imports: Record<string, unknown>[] = [];
      const original = Zotero.Attachments.importFromURL;
      Zotero.Attachments.importFromURL = (async (
        options: Record<string, unknown>,
      ) => {
        imports.push(options);
        return createJournalItem({ doi: "10.1000/stub", title: "Stub" });
      }) as typeof Zotero.Attachments.importFromURL;
      try {
        await run(imports);
      } finally {
        Zotero.Attachments.importFromURL = original;
        setPluginPref("update.checkArXivVersion", false);
      }
    }

    it("attaches the latest arXiv PDF when a published version is found", async function () {
      await withImportFromURLStub(async (imports) => {
        setPluginPref("downloadJournalPDF", false);
        setPluginPref("update.checkArXivVersion", true);
        const item = await createPreprintItem();
        const { fetcher } = createFetcher({
          fetchText: async () => abstractPage,
        });
        const { queue, manager } = createUpdateManager({ fetcher });

        manager.createUpdateTasks([item]);
        await queue.onIdle();

        assert.equal(manager.getRows()[0].status, "updated");
        assert.lengthOf(imports, 1);
        assert.include(imports[0], {
          parentItemID: item.id,
          url: "https://arxiv.org/pdf/1234.5678",
          title: "arXiv v3 PDF",
        });
      });
    });

    it("does not check arXiv when the pref is off", async function () {
      await withImportFromURLStub(async (imports) => {
        setPluginPref("downloadJournalPDF", false);
        const item = await createPreprintItem();
        const { fetcher, calls } = createFetcher({
          fetchText: async () => abstractPage,
        });
        const { queue, manager } = createUpdateManager({ fetcher });

        manager.createUpdateTasks([item]);
        await queue.onIdle();

        assert.equal(manager.getRows()[0].status, "updated");
        assert.lengthOf(calls, 1, "only the related-DOI lookup");
        assert.lengthOf(imports, 0);
      });
    });
  });

  it("imports into the preprint item's library and collections", async function () {
    setPluginPref("downloadJournalPDF", false);
    const collection = new Zotero.Collection();
    collection.name = "Preprint Collection";
    await collection.saveTx();
    try {
      const item = await createPreprintItem();
      item.setCollections([collection.id]);
      await item.saveTx();

      const { fetcher } = createFetcher({
        fetchText: async () => '<html data-doi="10.1000/published"></html>',
      });
      let seenTarget: ImportTarget | undefined;
      const { queue, manager } = createUpdateManager({
        fetcher,
        createItem: async (paper, target) => {
          seenTarget = target;
          return createJournalItem(paper);
        },
      });

      manager.createUpdateTasks([item]);
      await queue.onIdle();

      assert.deepEqual(seenTarget, {
        libraryID: item.libraryID,
        collections: [collection.id],
      });
    } finally {
      await collection.eraseTx();
    }
  });

  it("reports up-to-date when no source locates a published version", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher(); // every source misses
    const { queue, manager } = createUpdateManager({ fetcher });

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    assert.equal(manager.getRows()[0].status, "up-to-date");
    const after = await getItem(item.id);
    assert.equal(after.itemType, "preprint", "item should be left untouched");
  });

  it("records each source's progress on the row", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher(); // every source misses
    const { queue, manager } = createUpdateManager({ fetcher });

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    const row = manager.getRow(item.id)!;
    // The per-source reporting contract (which keys, in what order) is
    // paper-finder's; here we only assert every check reaches the row and
    // every source resolves to a terminal outcome.
    const sources = Object.values(row.sources ?? {});
    assert.lengthOf(sources, 6);
    assert.isTrue(sources.every((source) => source.outcome === "empty"));
    // A clean miss is not a failure, so the row keeps its bare "No update".
    assert.isUndefined(row.message);
  });

  it("surfaces a failed source instead of swallowing it", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher({
      fetchText: async () => {
        throw new Error("network down");
      },
      fetchJSON: async () => ({}),
    });
    const { queue, manager } = createUpdateManager({ fetcher });

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    const row = manager.getRow(item.id)!;
    assert.equal(row.status, "up-to-date");
    const failed = Object.values(row.sources ?? {}).filter(
      (source) => source.outcome === "failed",
    );
    assert.isAtLeast(failed.length, 1);
    assert.include(failed[0]?.detail ?? "", "network down");
    // The failure is surfaced, not swallowed: the row carries the same message
    // the table cell and the drawer render.
    assert.equal(row.message, getString("update-message", "sources-failed"));
  });

  it("reports download-error when the journal item cannot be created", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher({
      fetchText: async () => '<html data-doi="10.1000/published"></html>',
    });
    const { queue, manager } = createUpdateManager({
      fetcher,
      createItem: async () => false,
    });

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    assert.equal(manager.getRows()[0].status, "download-error");
    const after = await getItem(item.id);
    assert.equal(after.itemType, "preprint", "item should be left untouched");
  });

  it("still merges and reports download-pdf-error if PDF download throws", async function () {
    setPluginPref("downloadJournalPDF", true);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher({
      fetchText: async () => '<html data-doi="10.1000/published"></html>',
    });
    const { queue, manager } = createUpdateManager({ fetcher });

    const origCanFind = Zotero.Attachments.canFindPDFForItem;
    const origAddFile = Zotero.Attachments.addAvailableFile;
    Zotero.Attachments.canFindPDFForItem = () => true;
    Zotero.Attachments.addAvailableFile = async () => {
      throw new Error("pdf download failed");
    };
    try {
      manager.createUpdateTasks([item]);
      await queue.onIdle();

      const row = manager.getRow(item.id);
      assert.equal(row?.status, "updated");
      assert.equal(
        row?.message,
        getString("update-message", "download-pdf-error"),
      );

      const merged = await getItem(item.id);
      assert.equal(merged.itemType, "journalArticle");
      assert.equal(merged.getField("DOI"), "10.1000/published");
    } finally {
      Zotero.Attachments.canFindPDFForItem = origCanFind;
      Zotero.Attachments.addAvailableFile = origAddFile;
    }
  });

  it("imports the newer arXiv PDF when no DOI-based source matches", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher({
      fetchText: async () => "<html><strong>[v2]</strong></html>",
      fetchJSON: async () => ({}),
    });
    let located: PaperIdentifier | undefined;
    const { queue, manager } = createUpdateManager({
      fetcher,
      createItem: async (paper) => {
        located = paper;
        return createJournalItem(paper);
      },
    });

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    assert.equal(manager.getRows()[0].status, "updated");
    assert.deepEqual(located, {
      url: "https://arxiv.org/abs/1234.5678",
      title: "v2 PDF",
    });
    const merged = await getItem(item.id);
    assert.equal(merged.itemType, "journalArticle");
    assert.equal(merged.getField("url"), "https://arxiv.org/abs/1234.5678");
  });

  it("routes the URL import through the injected fetcher", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    // No `createItem` stub: exercise the real default import, which must reach
    // the raw-request seam of the injected fetcher (and stop there).
    const { fetcher, calls } = createFetcher({
      fetchText: async () => "<html><strong>[v2]</strong></html>",
      fetchJSON: async () => ({}),
      request: async () => {
        throw new Error("import request reached");
      },
    });
    const queue = new PQueue({ concurrency: 1 });
    const manager = new UpdateManager(queue, { fetcher });

    manager.createUpdateTasks([item]);
    await queue.onIdle();

    assert.ok(
      calls.some((call) => call.type === "request"),
      "the import should request the paper URL",
    );
    assert.equal(manager.getRows()[0].status, "general-error");
    assert.equal(manager.getRows()[0].message, "import request reached");
  });

  it("runs the whole update through the public arXivUpdate API", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    const { fetcher } = createFetcher({
      fetchText: async () => '<html data-doi="10.1000/published"></html>',
    });
    const { queue, manager } = createUpdateManager({ fetcher });
    addon.data.arXivUpdate.manager = manager;

    plugin.api.arXivUpdate([item], { openWindow: false });
    await queue.onIdle();

    assert.equal(manager.getRows()[0].status, "updated");
    const merged = await getItem(item.id);
    assert.equal(merged.itemType, "journalArticle");
  });

  describe("review flow", function () {
    // A fetcher whose only result is the SOAP DBLP fuzzy candidate, so every
    // update task ends in `needs-confirmation`.
    function fuzzyFetcher() {
      return createFetcher({
        fetchText: async () => "<html></html>",
        fetchJSON: async (url) => {
          if (url.includes("semanticscholar")) return {};
          if (url.includes("dblp")) {
            return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
          }
          return {};
        },
      });
    }

    it("holds a fuzzy match for confirmation without importing it", async function () {
      setPluginPref("downloadJournalPDF", false);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      let importCalls = 0;
      const { queue, manager } = createUpdateManager({
        fetcher: fuzzyFetcher().fetcher,
        createItem: async (paper) => {
          importCalls++;
          return createJournalItem(paper);
        },
      });

      manager.createUpdateTasks([item]);
      await queue.onIdle();

      const row = manager.getRow(item.id);
      assert.equal(row?.status, "needs-confirmation");
      assert.ok(
        manager.getPendingPaper(item.id),
        "the candidate should be held for review",
      );
      assert.equal(importCalls, 0, "tentative matches must not be imported");
      const after = await getItem(item.id);
      assert.equal(after.itemType, "preprint", "item should be left untouched");
    });

    it("confirm imports and merges the confirmed candidate", async function () {
      setPluginPref("downloadJournalPDF", false);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher } = fuzzyFetcher();
      const { queue, manager } = createUpdateManager({ fetcher });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");

      await manager.confirm(item.id);
      await queue.onIdle();

      const row = manager.getRow(item.id);
      assert.equal(row?.status, "updated");
      assert.isUndefined(
        manager.getPendingPaper(item.id),
        "pending paper should be cleared",
      );
      const merged = await getItem(item.id);
      assert.equal(merged.itemType, "journalArticle");
      assert.equal(merged.getField("DOI"), "10.5555/soap-example");
    });

    it("skip marks the row up-to-date when the arXiv source is disabled", async function () {
      setPluginPref("downloadJournalPDF", false);
      setPluginPref("updateSource.arXiv", false);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher } = fuzzyFetcher();
      const { queue, manager } = createUpdateManager({ fetcher });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");

      await manager.skip(item.id);
      await queue.onIdle();

      const row = manager.getRow(item.id);
      assert.equal(row?.status, "up-to-date");
      assert.equal(row?.message, getString("review-message", "skipped"));
    });

    it("skip falls back to the arXiv self-update when enabled", async function () {
      setPluginPref("downloadJournalPDF", false);
      setPluginPref("updateSource.arXiv", true);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher } = createFetcher({
        fetchText: async () => "<html><strong>[v2]</strong></html>",
        fetchJSON: async (url) => {
          if (url.includes("semanticscholar")) return {};
          if (url.includes("dblp")) {
            return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
          }
          return {};
        },
      });
      let located: PaperIdentifier | undefined;
      const { queue, manager } = createUpdateManager({
        fetcher,
        createItem: async (paper) => {
          located = paper;
          return createJournalItem(paper);
        },
      });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");

      await manager.skip(item.id);
      await queue.onIdle();

      const row = manager.getRow(item.id);
      assert.equal(row?.status, "updated");
      assert.deepEqual(located, {
        url: "https://arxiv.org/abs/2409.11321",
        title: "v2 PDF",
      });
      // The resumed finder keeps its callback and the row keeps the earlier
      // entries: arXiv is added once and its running check is replaced by the
      // found check, not duplicated.
      const resumesSources = Object.values(row?.sources ?? {});
      assert.lengthOf(resumesSources, 6);
      assert.equal(row?.sources?.arXivPDF?.outcome, "found");
    });

    it("does not report finding-update when importing a confirmed candidate", async function () {
      setPluginPref("downloadJournalPDF", false);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher } = fuzzyFetcher();
      const { queue, manager } = createUpdateManager({ fetcher });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");

      const seen: string[] = [];
      manager.onChange = () => {
        const status = manager.getRow(item.id)?.status;
        if (status) seen.push(status);
      };
      await manager.confirm(item.id);
      await queue.onIdle();

      assert.notInclude(seen, "finding-update");
      assert.equal(manager.getRow(item.id)?.status, "updated");
    });

    it("a waiting confirmation does not block other items", async function () {
      setPluginPref("downloadJournalPDF", false);
      const a = await createSOAPPreprint("https://arxiv.org/abs/1111.1111", {
        date: "2024-09-17",
      });
      const b = await createPreprintItem("https://arxiv.org/abs/2222.2222", {
        title: "Paper B",
      });
      const c = await createPreprintItem("https://arxiv.org/abs/3333.3333", {
        title: "Paper C",
      });
      const { fetcher } = createFetcher({
        fetchText: async (url) => {
          if (url.includes("2222")) return '<html data-doi="10.5555/b"></html>';
          if (url.includes("3333")) return '<html data-doi="10.5555/c"></html>';
          return "<html></html>"; // item A: no related DOI
        },
        fetchJSON: async (url) => {
          if (url.includes("semanticscholar")) return {};
          if (url.includes("dblp")) {
            return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
          }
          return {};
        },
      });
      const { queue, manager } = createUpdateManager({ fetcher });

      manager.createUpdateTasks([a, b, c]);
      await queue.onIdle();

      assert.equal(
        manager.getRow(a.id)?.status,
        "needs-confirmation",
        "item A should be waiting on the user",
      );
      assert.equal(
        manager.getRow(b.id)?.status,
        "updated",
        "waiting item A must not block item B",
      );
      assert.equal(
        manager.getRow(c.id)?.status,
        "updated",
        "waiting item A must not block item C",
      );
      assert.ok(manager.getPendingPaper(a.id));
    });

    it("confirmations are throttled through the queue, not run inline", async function () {
      setPluginPref("downloadJournalPDF", false);
      const a = await createSOAPPreprint("https://arxiv.org/abs/1111.1111", {
        date: "2024-09-17",
      });
      const b = await createSOAPPreprint("https://arxiv.org/abs/2222.2222", {
        date: "2024-09-17",
      });
      const { fetcher } = createFetcher({
        fetchText: async () => "<html></html>",
        fetchJSON: async (url) => {
          if (url.includes("semanticscholar")) return {};
          if (url.includes("dblp")) {
            return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
          }
          return {};
        },
      });
      let concurrent = 0;
      let maxConcurrent = 0;
      const { queue, manager } = createUpdateManager({
        fetcher,
        createItem: async (paper) => {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await Zotero.Promise.delay(30);
          concurrent--;
          return createJournalItem(paper);
        },
      });

      manager.createUpdateTasks([a, b]);
      await queue.onIdle();
      assert.equal(manager.getRow(a.id)?.status, "needs-confirmation");
      assert.equal(manager.getRow(b.id)?.status, "needs-confirmation");

      await manager.confirm(a.id);
      await manager.confirm(b.id);
      await queue.onIdle();

      assert.equal(manager.getRow(a.id)?.status, "updated");
      assert.equal(manager.getRow(b.id)?.status, "updated");
      assert.equal(maxConcurrent, 1, "imports must run one at a time");
    });

    it("re-running update while a row awaits confirmation does not re-find", async function () {
      setPluginPref("downloadJournalPDF", false);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher, calls } = fuzzyFetcher();
      const { queue, manager } = createUpdateManager({ fetcher });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      const pending = manager.getPendingPaper(item.id);
      const callCount = calls.length;

      manager.createUpdateTasks([item]);
      await queue.onIdle();

      assert.lengthOf(manager.getRows(), 1);
      assert.equal(calls.length, callCount, "no new finder requests");
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");
      assert.equal(manager.getPendingPaper(item.id), pending);
    });

    it("confirm or skip without a paused review is a no-op", async function () {
      setPluginPref("downloadJournalPDF", false);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher } = fuzzyFetcher();
      const { queue, manager } = createUpdateManager({ fetcher });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");

      // The review is already consumed (e.g. a duplicate click): confirm and
      // skip must no-op rather than re-run the task.
      manager.reviews.delete(item.id);
      const before = manager.getRow(item.id)?.status;
      await manager.confirm(item.id);
      await manager.skip(item.id);
      await queue.onIdle();

      assert.equal(manager.getRow(item.id)?.status, before);
    });
  });
});
