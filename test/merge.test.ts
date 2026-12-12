import { assert } from "chai";
import type Addon from "@/addon";
import {
  clearLibrary,
  clearPluginPref,
  createLinkAttachment,
  createPDFAttachment,
  getAllItems,
  getPlugin,
  setPluginPref,
} from "./helpers";

describe("merge", function () {
  let plugin: Addon;

  this.timeout(30000);

  before(function () {
    plugin = getPlugin();
    assert.isDefined(plugin, "Plugin should be initialized");
  });

  afterEach(async function () {
    setPluginPref("merge.arXivURL", false);
    setPluginPref("merge.arXivExtra", false);
    setPluginPref("merge.trashUnannotatedPDF", false);
    setPluginPref("mergePreferJournalPDF", true);
    clearPluginPref("merge.reservedKeys");
    await clearLibrary();
  });

  async function createMergeItems(
    options: {
      preprintExtra?: string;
      publishedExtra?: string;
      preprintFields?: Record<string, string>;
      publishedFields?: Record<string, string>;
      publishedType?:
        | "journalArticle"
        | "conferencePaper"
        | "thesis"
        | "book"
        | "bookSection";
    } = {},
  ) {
    const preprintItem = new Zotero.Item("preprint");
    preprintItem.setField("title", "Preprint title");
    preprintItem.setField("url", "https://arxiv.org/abs/1234.5678");
    preprintItem.setField("DOI", "10.48550/arXiv.1234.5678");
    preprintItem.setField("archiveID", "arXiv:1234.5678");
    if (options.preprintExtra !== undefined) {
      preprintItem.setField("extra", options.preprintExtra);
    }
    for (const [field, value] of Object.entries(options.preprintFields ?? {})) {
      preprintItem.setField(field, value);
    }
    await preprintItem.saveTx();

    const publishedItem = new Zotero.Item(
      options.publishedType ?? "journalArticle",
    );
    publishedItem.setField("title", "Published title");
    publishedItem.setField("url", "https://example.com/published");
    publishedItem.setField("DOI", "10.1000/published");
    if (options.publishedExtra !== undefined) {
      publishedItem.setField("extra", options.publishedExtra);
    }
    for (const [field, value] of Object.entries(
      options.publishedFields ?? {},
    )) {
      publishedItem.setField(field, value);
    }
    await publishedItem.saveTx();

    return { preprintItem, publishedItem };
  }

  async function attachDatedPDFs(
    preprintItem: Zotero.Item,
    publishedItem: Zotero.Item,
  ) {
    const baseTime = new Date("2024-06-01T00:00:00.000Z").getTime();

    const preprintPDF = await createPDFAttachment(preprintItem, {
      path: "/tmp/preprint.pdf",
      title: "Preprint PDF",
      url: "https://arxiv.org/pdf/1234.5678",
    });
    preprintPDF.dateAdded = new Date(baseTime + 1000).toISOString();
    await preprintPDF.saveTx();

    const journalPDF = await createPDFAttachment(publishedItem, {
      path: "/tmp/journal.pdf",
      title: "Journal PDF",
      url: "https://example.com/journal.pdf",
    });
    journalPDF.dateAdded = new Date(baseTime + 2000).toISOString();
    await journalPDF.saveTx();
  }

  function getPDFDatesByTitle(item: Zotero.Item): Record<string, number> {
    const dates: Record<string, number> = {};
    for (const id of item.getAttachments()) {
      const att = Zotero.Items.get(id);
      if (att && att.isPDFAttachment()) {
        dates[att.getField("title")] = new Date(att.dateAdded).getTime();
      }
    }
    return dates;
  }

  it("should keep the arXiv URL when merge.arXivURL is enabled", async function () {
    setPluginPref("merge.arXivURL", true);
    const { preprintItem, publishedItem } = await createMergeItems();

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(
      mergedItem.getField("url"),
      "https://arxiv.org/abs/1234.5678",
      "Merged item should keep the preprint URL when configured",
    );
  });

  it("should remove arXiv lines from extra by default", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintExtra: "arXiv:1234.5678\nKept note",
      publishedExtra: "Published note",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const extra = mergedItem.getField("extra");
    assert.include(extra, "Published note");
    assert.include(extra, "Kept note");
    assert.notInclude(extra, "arXiv:1234.5678");
  });

  it("should keep arXiv lines from extra when merge.arXivExtra is enabled", async function () {
    setPluginPref("merge.arXivExtra", true);
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintExtra: "arXiv:1234.5678\nKept note",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const extra = mergedItem.getField("extra");
    assert.include(extra, "arXiv:1234.5678");
    assert.include(extra, "Kept note");
  });

  it("should not duplicate extra notes when extra is reserved", async function () {
    setPluginPref(
      "merge.reservedKeys",
      "collections,dateAdded,dateModified,key,tags,relations,extra",
    );
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintExtra: "Citations: 53",
      publishedExtra: "Published note",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const extra = mergedItem.getField("extra");
    assert.equal(extra, "Citations: 53");
  });

  it("should merge items without extra when extra is reserved", async function () {
    setPluginPref(
      "merge.reservedKeys",
      "collections,dateAdded,dateModified,key,tags,relations,extra",
    );
    const { preprintItem, publishedItem } = await createMergeItems();

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("extra"), "");
  });

  it("should trim whitespace around comma-separated reservedKeys", async function () {
    setPluginPref("merge.reservedKeys", "collections, extra ");
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintExtra: "Citations: 53",
      publishedExtra: "Published note",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("extra"), "Citations: 53");
  });

  it("should trash unannotated PDFs and keep annotated ones when merge.trashUnannotatedPDF is enabled", async function () {
    setPluginPref("merge.trashUnannotatedPDF", true);
    const { preprintItem, publishedItem } = await createMergeItems();

    await createPDFAttachment(preprintItem, {
      path: "/tmp/unannotated.pdf",
      title: "Unannotated PDF",
      url: "https://example.com/unannotated.pdf",
    });

    const annotatedPDF = await createPDFAttachment(preprintItem, {
      path: "/tmp/annotated.pdf",
      title: "Annotated PDF",
      url: "https://example.com/annotated.pdf",
    });

    const annotation = new Zotero.Item("annotation");
    annotation.libraryID = annotatedPDF.libraryID;
    annotation.key = Zotero.DataObjectUtilities.generateKey();
    await annotation.loadPrimaryData();
    annotation.parentID = annotatedPDF.id;
    annotation.annotationType = "note";
    annotation.annotationComment = "Test annotation";
    annotation.annotationColor = "#ffd400";
    annotation.annotationSortIndex = "00000|000000|00000";
    annotation.annotationPosition = JSON.stringify({
      pageIndex: 0,
      rects: [[0, 0, 100, 10]],
    });
    await annotation.saveTx();

    await createPDFAttachment(publishedItem, {
      path: "/tmp/published.pdf",
      title: "Published PDF",
      url: "https://example.com/published.pdf",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const pdfTitles = mergedItem
      .getAttachments()
      .map((id: number) => Zotero.Items.get(id))
      .filter((att) => att && att.isPDFAttachment())
      .map((att) => att.getField("title"));
    assert.sameMembers(
      pdfTitles,
      ["Annotated PDF", "Published PDF"],
      "Only the annotated preprint PDF and published PDF should survive",
    );
  });

  it("should keep unannotated preprint PDF when merge.trashUnannotatedPDF is enabled but published item has no PDF", async function () {
    setPluginPref("merge.trashUnannotatedPDF", true);
    const { preprintItem, publishedItem } = await createMergeItems();

    await createPDFAttachment(preprintItem, {
      path: "/tmp/preprint.pdf",
      title: "Preprint PDF",
      url: "https://arxiv.org/pdf/1234.5678",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.deepEqual(Object.keys(getPDFDatesByTitle(mergedItem)), [
      "Preprint PDF",
    ]);
  });

  it("should not create a link attachment when preprint already has a snapshot", async function () {
    const { preprintItem, publishedItem } = await createMergeItems();

    await createLinkAttachment(preprintItem, {
      url: "https://arxiv.org/abs/1234.5678",
      title: "arXiv:1234.5678",
      contentType: "text/html",
      snapshot: true,
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const linkAttachmentCount = mergedItem
      .getAttachments()
      .filter((id: number) => {
        const att = Zotero.Items.get(id);
        return att && !att.isPDFAttachment() && att.isSnapshotAttachment();
      }).length;
    assert.isAtMost(
      linkAttachmentCount,
      1,
      "Should not create a duplicate link when a snapshot exists",
    );
  });

  it("should merge a preprint with a conferencePaper", async function () {
    const preprintItem = new Zotero.Item("preprint");
    preprintItem.setField("title", "Preprint title");
    preprintItem.setField("url", "https://arxiv.org/abs/1234.5678");
    preprintItem.setField("DOI", "10.48550/arXiv.1234.5678");
    preprintItem.setField("archiveID", "arXiv:1234.5678");
    preprintItem.addTag("preprint-tag");
    await preprintItem.saveTx();

    const publishedItem = new Zotero.Item("conferencePaper");
    publishedItem.setField("title", "Published title");
    publishedItem.setField(
      "conferenceName",
      "International Conference on Testing",
    );
    publishedItem.setField("proceedingsTitle", "Proceedings of ICT");
    publishedItem.setField("DOI", "10.1000/published");
    await publishedItem.saveTx();

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getDisplayTitle(), "Published title");
    assert.equal(mergedItem.itemType, "conferencePaper");
    assert.equal(
      mergedItem.getField("conferenceName"),
      "International Conference on Testing",
    );
    assert.equal(mergedItem.getField("proceedingsTitle"), "Proceedings of ICT");

    const tags = mergedItem.getTags().map((t: { tag: string }) => t.tag);
    assert.include(tags, "preprint-tag");
  });

  it("should preserve ordering across multiple published PDFs when mergePreferJournalPDF is enabled", async function () {
    setPluginPref("mergePreferJournalPDF", true);
    const { preprintItem, publishedItem } = await createMergeItems();
    const baseTime = new Date("2024-06-01T00:00:00.000Z").getTime();

    const preprintPDF = await createPDFAttachment(preprintItem, {
      path: "/tmp/preprint.pdf",
      title: "Preprint PDF",
      url: "https://arxiv.org/pdf/1234.5678v1",
    });
    preprintPDF.dateAdded = new Date(baseTime + 1000).toISOString();
    await preprintPDF.saveTx();

    const journalPDF = await createPDFAttachment(publishedItem, {
      path: "/tmp/journal.pdf",
      title: "Published PDF",
      url: "https://example.com/journal.pdf",
    });
    journalPDF.dateAdded = new Date(baseTime + 2000).toISOString();
    await journalPDF.saveTx();

    const arXivPDF = await createPDFAttachment(publishedItem, {
      path: "/tmp/arxiv-v2.pdf",
      title: "arXiv v2 PDF",
      url: "https://arxiv.org/pdf/1234.5678",
    });
    arXivPDF.dateAdded = new Date(baseTime + 3000).toISOString();
    await arXivPDF.saveTx();

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const dates = getPDFDatesByTitle(mergedItem);
    assert.isBelow(dates["Published PDF"], dates["arXiv v2 PDF"]);
    assert.isBelow(dates["arXiv v2 PDF"], dates["Preprint PDF"]);
  });

  it("should prefer journal PDF when mergePreferJournalPDF is enabled", async function () {
    setPluginPref("mergePreferJournalPDF", true);
    const { preprintItem, publishedItem } = await createMergeItems();
    await attachDatedPDFs(preprintItem, publishedItem);

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const dates = getPDFDatesByTitle(mergedItem);
    assert.isAtLeast(
      Object.keys(dates).length,
      2,
      "Both PDFs should be present",
    );
    assert.isBelow(
      dates["Journal PDF"],
      dates["Preprint PDF"],
      "Journal PDF should have an earlier dateAdded than Preprint PDF",
    );
  });

  it("should persist a preprint link attachment before merge resolves", async function () {
    const { preprintItem, publishedItem } = await createMergeItems();

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    const links = mergedItem
      .getAttachments()
      .map((id: number) => Zotero.Items.get(id))
      .filter((att) => att && !att.isPDFAttachment());
    assert.lengthOf(links, 1, "Preprint link attachment should be created");
    assert.equal(links[0].getField("url"), "https://arxiv.org/abs/1234.5678");
    assert.equal(links[0].getField("title"), "arXiv:1234.5678");
  });

  it("should complete cleanly and keep preprint PDF earliest when mergePreferJournalPDF is disabled", async function () {
    setPluginPref("mergePreferJournalPDF", false);
    const { preprintItem, publishedItem } = await createMergeItems();
    await attachDatedPDFs(preprintItem, publishedItem);

    await plugin.api.merge(preprintItem, publishedItem, true);

    const items = await getAllItems();
    assert.lengthOf(items, 1, "Published item should be removed after merge");
    const dates = getPDFDatesByTitle(items[0]);
    assert.lengthOf(Object.keys(dates), 2, "Both PDFs should be present");
    assert.isBelow(
      dates["Preprint PDF"],
      dates["Journal PDF"],
      "Preprint PDF should keep its earlier dateAdded",
    );
  });

  it("should skip creating a link attachment when the preprint URL is empty", async function () {
    const { preprintItem, publishedItem } = await createMergeItems();
    preprintItem.setField("url", "");
    await preprintItem.saveTx();

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.itemType, "journalArticle");
    assert.lengthOf(
      mergedItem.getAttachments(),
      0,
      "No link attachment should be created without a valid URL",
    );
  });

  it("should keep the published URL when merge.arXivURL is enabled but preprint URL is empty", async function () {
    setPluginPref("merge.arXivURL", true);
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintFields: { url: "" },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(
      mergedItem.getField("url"),
      "https://example.com/published",
      "Published URL should be kept when preprint URL is empty",
    );
  });

  it("should clear preprint bibliographic fields when published omits them", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintFields: {
        repository: "arXiv",
        abstractNote: "Preprint abstract",
        citationKey: "preprint_2024",
      },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("publisher"), "");
    assert.equal(mergedItem.getField("abstractNote"), "");
    assert.equal(mergedItem.getField("citationKey"), "");
  });

  it("should keep published native publisher over preprint repository", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintFields: { repository: "arXiv" },
      publishedFields: { publisher: "IOP Publishing" },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("publisher"), "IOP Publishing");
  });

  it("should migrate published Extra publisher even when preprint has repository", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintFields: { repository: "arXiv" },
      publishedExtra: "Publisher: Nature Publishing Group",
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("publisher"), "Nature Publishing Group");
    assert.equal(mergedItem.getField("extra"), "");
  });

  it("should clear repository and genre when merging into a thesis", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      publishedType: "thesis",
      preprintFields: {
        repository: "arXiv",
        genre: "Preprint",
      },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.itemType, "thesis");
    assert.equal(mergedItem.getField("university"), "");
    assert.equal(mergedItem.getField("thesisType"), "");
  });

  it("should drop bibliographic Extra fields from preprint while keeping non-bibliographic lines", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintExtra:
        "Publisher: arXiv\nversion: 2\nCitation Key: preprint_key\narXiv:1234.5678 [physics.plasm-ph]\nCitations: 53\nKept note",
      publishedExtra: "Published note",
      publishedFields: { citationKey: "published_2025" },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("publisher"), "");
    assert.equal(mergedItem.getField("citationKey"), "published_2025");
    assert.equal(
      mergedItem.getField("extra"),
      "Published note\nCitations: 53\nKept note",
    );
  });

  it("should preserve citationKey and abstractNote when listed in merge.reservedKeys", async function () {
    setPluginPref(
      "merge.reservedKeys",
      "collections,dateAdded,dateModified,key,tags,relations,citationKey,abstractNote",
    );
    const { preprintItem, publishedItem } = await createMergeItems({
      preprintFields: {
        citationKey: "preprint_2024",
        abstractNote: "Preprint abstract",
      },
      publishedFields: {
        citationKey: "published_2025",
        abstractNote: "Published abstract",
      },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("citationKey"), "preprint_2024");
    assert.equal(mergedItem.getField("abstractNote"), "Preprint abstract");
  });

  it("should randomize the trashed published citationKey without affecting the merged item", async function () {
    const { preprintItem, publishedItem } = await createMergeItems({
      publishedFields: { citationKey: "published_2025" },
    });

    await plugin.api.merge(preprintItem, publishedItem, true);

    const mergedItem = await Zotero.Items.getAsync(preprintItem.id);
    assert.equal(mergedItem.getField("citationKey"), "published_2025");

    const trashedPublished = await Zotero.Items.getAsync(publishedItem.id);
    assert.isTrue(trashedPublished.deleted);
    assert.isNotEmpty(trashedPublished.getField("citationKey"));
    assert.notEqual(trashedPublished.getField("citationKey"), "published_2025");
    assert.equal(trashedPublished.getField("extra"), "");
  });
});
