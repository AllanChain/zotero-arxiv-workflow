import { assert } from "chai";
import PQueue from "p-queue";
import type Addon from "@/addon";
import {
  createItemByZotero,
  type ImportTarget,
  UpdateManager,
} from "@/modules/arxiv-update/manager";
import { UpdateDialog } from "@/modules/arxiv-update/update-dialog";
import {
  SOURCE_KEYS,
  type ArXivPaperIdentifier,
  type PaperIdentifier,
} from "@/types";
import { getString } from "@/utils/locale";
import {
  clearLibrary,
  createPDFAttachment,
  getPlugin,
  setPluginPref,
} from "@test/helpers";
import {
  createDBLPFuzzyHit,
  createFetcher,
  createJournalItem,
  createPreprintItem,
  createSOAPPreprint,
  createUpdateManager,
  getItem,
  resetUpdateSourcePrefs,
  stubDownloadArXivPDF,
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
    setPluginPref("merge.trashUnannotatedPDF", false);
    setPluginPref("mergePreferJournalPDF", true);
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

  function pdfTitlesOf(item: Zotero.Item): string[] {
    return item
      .getAttachments()
      .map((id: number) => Zotero.Items.get(id))
      .filter((att) => att && att.isPDFAttachment())
      .map((att) => att.getField("title"));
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

  describe("arXiv version checks on update", function () {
    const abstractPage =
      '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/1234.5678" />' +
      '<body data-doi="10.1000/published"><strong>[v3]</strong></body></html>';

    async function withPDFFullText(text: string, fn: () => Promise<void>) {
      const origGetFullText = Zotero.PDFWorker.getFullText;
      Zotero.PDFWorker.getFullText = async () => ({ text });
      try {
        await fn();
      } finally {
        Zotero.PDFWorker.getFullText = origGetFullText;
      }
    }

    async function withJournalPDFStub(
      addAvailableFile: typeof Zotero.Attachments.addAvailableFile,
      fn: () => Promise<void>,
    ) {
      const origCanFind = Zotero.Attachments.canFindPDFForItem;
      const origAddFile = Zotero.Attachments.addAvailableFile;
      Zotero.Attachments.canFindPDFForItem = () => true;
      Zotero.Attachments.addAvailableFile = addAvailableFile;
      try {
        await fn();
      } finally {
        Zotero.Attachments.canFindPDFForItem = origCanFind;
        Zotero.Attachments.addAvailableFile = origAddFile;
      }
    }

    function spyDownloadArXivPDF() {
      const downloaded: ArXivPaperIdentifier[] = [];
      return {
        downloaded,
        downloadArXivPDF: async (
          targetItem: Zotero.Item,
          arxiv: ArXivPaperIdentifier,
        ) => {
          downloaded.push(arxiv);
          return stubDownloadArXivPDF(targetItem, arxiv);
        },
      };
    }

    it("downloads journal PDF and latest arXiv PDF in preference order when alwaysCheck is on", async function () {
      setPluginPref("downloadJournalPDF", true);
      setPluginPref("mergePreferJournalPDF", true);
      setPluginPref("updateSource.arXiv.alwaysCheck", true);
      const item = await createPreprintItem();
      const { fetcher, calls } = createFetcher({
        fetchText: async () => abstractPage,
      });
      const { downloaded, downloadArXivPDF } = spyDownloadArXivPDF();
      const { queue, manager } = createUpdateManager({
        fetcher,
        downloadArXivPDF,
      });

      await withJournalPDFStub(
        async (parent) =>
          createPDFAttachment(parent, {
            path: "/tmp/journal.pdf",
            title: "Temp",
            url: "https://publisher.example/paper.pdf",
          }),
        async () => {
          manager.createUpdateTasks([item]);
          await queue.onIdle();
        },
      );

      const row = manager.getRow(item.id);
      assert.equal(row?.status, "updated");
      assert.equal(row?.sources?.arXivPDF?.outcome, "found");
      assert.lengthOf(
        calls,
        1,
        "abstract HTML should be fetched once and reused across channels",
      );
      assert.deepEqual(downloaded, [
        {
          url: "https://arxiv.org/abs/1234.5678",
          pdfUrl: "https://arxiv.org/pdf/1234.5678",
          title: "arXiv v3 PDF",
        },
      ]);

      const merged = await getItem(item.id);
      assert.equal(merged.itemType, "journalArticle");
      assert.equal(merged.getField("DOI"), "10.1000/published");
      assert.includeMembers(pdfTitlesOf(merged), [
        "Published PDF",
        "arXiv v3 PDF",
      ]);

      const attachments = merged
        .getAttachments()
        .map((id: number) => Zotero.Items.get(id))
        .filter((att): att is Zotero.Item =>
          Boolean(att && att.isPDFAttachment()),
        );
      const journalAtt = attachments.find(
        (att) => att.getField("title") === "Published PDF",
      );
      const arxivAtt = attachments.find(
        (att) => att.getField("title") === "arXiv v3 PDF",
      );
      assert.isDefined(journalAtt);
      assert.isDefined(arxivAtt);
      assert.isBelow(
        new Date(journalAtt!.dateAdded).getTime(),
        new Date(arxivAtt!.dateAdded).getTime(),
      );
    });

    it("passes canonical options to Zotero.Attachments.importFromURL by default", async function () {
      setPluginPref("downloadJournalPDF", false);
      setPluginPref("updateSource.arXiv.alwaysCheck", true);
      const item = await createPreprintItem(
        "https://arxiv.org/abs/1234.5678v1",
      );
      const { fetcher } = createFetcher({
        fetchText: async () => abstractPage,
      });

      const imports: Record<string, unknown>[] = [];
      const original = Zotero.Attachments.importFromURL;
      Zotero.Attachments.importFromURL = (async (
        options: Record<string, unknown>,
      ) => {
        imports.push(options);
        const parent = await getItem(options.parentItemID as number);
        return createPDFAttachment(parent, {
          path: "/tmp/arxiv.pdf",
          title: options.title as string,
          url: options.url as string,
        });
      }) as typeof Zotero.Attachments.importFromURL;

      try {
        const queue = new PQueue({ concurrency: 1 });
        const manager = new UpdateManager(queue, {
          fetcher,
          createItem: createJournalItem,
        });

        manager.createUpdateTasks([item]);
        await queue.onIdle();

        assert.equal(manager.getRow(item.id)?.status, "updated");
        assert.lengthOf(imports, 1);
        assert.include(imports[0], {
          libraryID: item.libraryID,
          url: "https://arxiv.org/pdf/1234.5678",
          title: "arXiv v3 PDF",
          contentType: "application/pdf",
          renameIfAllowedType: true,
          referrer: "https://arxiv.org/abs/1234.5678v1",
        });
      } finally {
        Zotero.Attachments.importFromURL = original;
      }
    });

    for (const tc of [
      {
        name: "skips checking arXiv when a published version is found and alwaysCheck is off",
        arXiv: true,
        alwaysCheck: false,
      },
      {
        name: "respects the updateSource.arXiv master switch even when alwaysCheck is on",
        arXiv: false,
        alwaysCheck: true,
      },
    ]) {
      it(tc.name, async function () {
        setPluginPref("downloadJournalPDF", false);
        setPluginPref("updateSource.arXiv", tc.arXiv);
        setPluginPref("updateSource.arXiv.alwaysCheck", tc.alwaysCheck);
        const item = await createPreprintItem();
        const { fetcher, calls } = createFetcher({
          fetchText: async () => abstractPage,
        });
        const { downloaded, downloadArXivPDF } = spyDownloadArXivPDF();
        const { queue, manager } = createUpdateManager({
          fetcher,
          downloadArXivPDF,
        });

        manager.createUpdateTasks([item]);
        await queue.onIdle();

        const row = manager.getRow(item.id);
        assert.equal(row?.status, "updated");
        assert.isUndefined(row?.sources?.arXivPDF);
        assert.lengthOf(calls, 1, "only the related-DOI lookup");
        assert.isEmpty(downloaded);
      });
    }

    it("skips arXiv PDF download when local PDF is already at the latest version", async function () {
      await withPDFFullText("arXiv:1234.5678v3", async () => {
        setPluginPref("downloadJournalPDF", false);
        setPluginPref("updateSource.arXiv.alwaysCheck", true);
        const item = await createPreprintItem();
        await createPDFAttachment(item, {
          path: "/tmp/v3.pdf",
          title: "Existing v3 PDF",
          url: "https://arxiv.org/pdf/1234.5678v3",
        });
        const { fetcher } = createFetcher({
          fetchText: async () => abstractPage,
        });
        const { downloaded, downloadArXivPDF } = spyDownloadArXivPDF();
        const { queue, manager } = createUpdateManager({
          fetcher,
          downloadArXivPDF,
        });

        manager.createUpdateTasks([item]);
        await queue.onIdle();

        const row = manager.getRow(item.id);
        assert.equal(row?.status, "updated");
        assert.equal(row?.sources?.arXivPDF?.outcome, "empty");
        assert.isEmpty(downloaded);

        const merged = await getItem(item.id);
        assert.equal(merged.itemType, "journalArticle");
        assert.deepEqual(pdfTitlesOf(merged), ["Existing v3 PDF"]);
      });
    });

    it("checks arXiv after confirming a fuzzy match when alwaysCheck is on", async function () {
      setPluginPref("downloadJournalPDF", false);
      setPluginPref("updateSource.arXiv.alwaysCheck", true);
      const item = await createSOAPPreprint(undefined, { date: "2024-09-17" });
      const { fetcher, calls } = createFetcher({
        fetchText: async () =>
          '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/2409.11321" /><strong>[v4]</strong></html>',
        fetchJSON: async (url) => {
          if (url.includes("semanticscholar")) return {};
          if (url.includes("dblp")) {
            return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
          }
          return {};
        },
      });
      const { downloaded, downloadArXivPDF } = spyDownloadArXivPDF();
      const { queue, manager } = createUpdateManager({
        fetcher,
        downloadArXivPDF,
      });

      manager.createUpdateTasks([item]);
      await queue.onIdle();
      assert.equal(manager.getRow(item.id)?.status, "needs-confirmation");

      const statuses = trackStatuses(manager);
      await manager.confirm(item.id);
      await queue.onIdle();

      assert.equal(statuses[0], "finding-update");
      assertInOrder(
        statuses,
        "finding-update",
        "downloading-metadata",
        "downloading-pdf",
        "updated",
      );
      const row = manager.getRow(item.id);
      assert.equal(row?.status, "updated");
      assert.equal(row?.sources?.arXivPDF?.outcome, "found");
      assert.lengthOf(
        calls.filter((c) => c.type === "text"),
        1,
        "cached abstract HTML should survive confirmation pause",
      );
      assert.lengthOf(downloaded, 1);
      assert.equal(downloaded[0].title, "arXiv v4 PDF");
    });

    it("still downloads arXiv PDF and trashes old unannotated PDF when journal PDF download fails", async function () {
      await withPDFFullText("arXiv:1234.5678v1", async () => {
        setPluginPref("downloadJournalPDF", true);
        setPluginPref("merge.trashUnannotatedPDF", true);
        setPluginPref("updateSource.arXiv.alwaysCheck", true);
        const item = await createPreprintItem();
        await createPDFAttachment(item, {
          path: "/tmp/old-v1.pdf",
          title: "Old v1 PDF",
          url: "https://arxiv.org/pdf/1234.5678v1",
        });
        const { fetcher } = createFetcher({
          fetchText: async () => abstractPage,
        });
        const { queue, manager } = createUpdateManager({ fetcher });

        await withJournalPDFStub(
          async () => {
            throw new Error("publisher error");
          },
          async () => {
            manager.createUpdateTasks([item]);
            await queue.onIdle();
          },
        );

        const row = manager.getRow(item.id);
        assert.equal(row?.status, "updated");
        assert.equal(
          row?.message,
          getString("update-message", "download-pdf-error"),
        );
        const merged = await getItem(item.id);
        assert.deepEqual(pdfTitlesOf(merged), ["arXiv v3 PDF"]);
      });
    });

    it("keeps the old unannotated PDF when trashUnannotatedPDF is on and arXiv PDF download fails", async function () {
      await withPDFFullText("arXiv:1234.5678v1", async () => {
        setPluginPref("downloadJournalPDF", false);
        setPluginPref("merge.trashUnannotatedPDF", true);
        setPluginPref("updateSource.arXiv.alwaysCheck", true);
        const item = await createPreprintItem();
        await createPDFAttachment(item, {
          path: "/tmp/old-v1.pdf",
          title: "Old v1 PDF",
          url: "https://arxiv.org/pdf/1234.5678v1",
        });
        const { fetcher } = createFetcher({
          fetchText: async () => abstractPage,
        });
        const { queue, manager } = createUpdateManager({
          fetcher,
          downloadArXivPDF: async () => {
            throw new Error("arXiv download failed");
          },
        });

        manager.createUpdateTasks([item]);
        await queue.onIdle();

        const row = manager.getRow(item.id);
        assert.equal(row?.status, "updated");
        assert.equal(
          row?.message,
          getString("update-message", "download-pdf-error"),
        );
        const merged = await getItem(item.id);
        assert.deepEqual(pdfTitlesOf(merged), ["Old v1 PDF"]);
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
    assert.lengthOf(sources, SOURCE_KEYS.length);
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
      fetchText: async () =>
        '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/1234.5678" /><strong>[v2]</strong></html>',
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
      pdfUrl: "https://arxiv.org/pdf/1234.5678",
      title: "arXiv v2 PDF",
    });
    const merged = await getItem(item.id);
    assert.equal(merged.itemType, "journalArticle");
    assert.equal(merged.getField("url"), "https://arxiv.org/abs/1234.5678");
    assert.deepEqual(pdfTitlesOf(merged), ["arXiv v2 PDF"]);
  });

  it("routes the URL import through the injected fetcher", async function () {
    setPluginPref("downloadJournalPDF", false);
    const item = await createPreprintItem();
    // No `createItem` stub: exercise the real default import, which must reach
    // the raw-request seam of the injected fetcher (and stop there).
    const { fetcher, calls } = createFetcher({
      fetchText: async () =>
        '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/1234.5678" /><strong>[v2]</strong></html>',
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
        fetchText: async () =>
          '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/2409.11321" /><strong>[v2]</strong></html>',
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
        pdfUrl: "https://arxiv.org/pdf/2409.11321",
        title: "arXiv v2 PDF",
      });
      // The resumed finder keeps its callback and the row keeps the earlier
      // entries: arXiv is added once and its running check is replaced by the
      // found check, not duplicated.
      const resumesSources = Object.values(row?.sources ?? {});
      assert.lengthOf(resumesSources, SOURCE_KEYS.length);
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

  describe("createItemByZotero", function () {
    it("returns false when no search translator matches an invalid DOI", async function () {
      const { fetcher, calls } = createFetcher();
      const created = await createItemByZotero(
        { doi: "NA", title: "Published PDF" },
        { libraryID: Zotero.Libraries.userLibraryID, collections: [] },
        fetcher,
      );
      assert.isFalse(created);
      assert.lengthOf(calls, 0);
    });

    it("returns false when no web translator matches a page URL", async function () {
      const url = "https://example.invalid/no-translator";
      const { fetcher, calls } = createFetcher({
        request: async () =>
          ({
            response: new DOMParser().parseFromString(
              "<html><body>No metadata</body></html>",
              "text/html",
            ),
            responseURL: url,
          }) as unknown as XMLHttpRequest,
      });
      const created = await createItemByZotero(
        { url, title: "Published PDF" },
        { libraryID: Zotero.Libraries.userLibraryID, collections: [] },
        fetcher,
      );
      assert.isFalse(created);
      assert.deepEqual(calls, [{ type: "request", url }]);
    });
  });
});
