import { assert } from "chai";
import {
  PaperFinder,
  extractArXivPDFURL,
  extractBioMedRxivDOI,
  extractOnlineVersion,
  extractPDFVersion,
  isKnownPreprintURL,
  localarXivVersion,
} from "@/modules/arxiv-update/paper-finder";
import { isTentativePaperIdentifier, TentativePaperIdentifier } from "@/types";
import { FUZZY_TITLE_THRESHOLD } from "@/utils/title-match";
import { clearLibrary, getPlugin, setPluginPref } from "@test/helpers";
import {
  createCrossrefFuzzyHit,
  createDBLPFuzzyHit,
  createFetcher,
  createPreprintItem,
  createSOAPPreprint,
  resetUpdateSourcePrefs,
} from "./helpers";

describe("paper-finder", function () {
  this.timeout(30000);

  before(function () {
    const plugin = getPlugin();
    assert.isDefined(plugin, "Plugin should be initialized");
  });

  afterEach(async function () {
    resetUpdateSourcePrefs();
    await clearLibrary();
  });

  describe("isKnownPreprintURL", function () {
    it("accepts bare and www hosts for all known preprint servers", function () {
      assert.isTrue(isKnownPreprintURL("https://arxiv.org/abs/1234.5678"));
      assert.isTrue(isKnownPreprintURL("https://www.arxiv.org/abs/1234.5678"));
      assert.isTrue(
        isKnownPreprintURL(
          "https://biorxiv.org/content/10.1101/2020.01.01.1v1",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.1v1",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL(
          "https://WWW.BioRxiv.org/content/10.1101/2020.01.01.1v1",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL(
          "https://medrxiv.org/content/10.1101/2020.01.01.1v1",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL(
          "https://www.medrxiv.org/content/10.1101/2020.01.01.1v1",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL(
          "https://chemrxiv.org/engage/chemrxiv/article-details/9f8e7d6c5b4a3",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL(
          "https://www.chemrxiv.org/engage/chemrxiv/article-details/9f8e7d6c5b4a3",
        ),
      );
      assert.isTrue(
        isKnownPreprintURL("https://osf.io/preprints/psyarxiv/abc"),
      );
      assert.isTrue(
        isKnownPreprintURL("https://www.osf.io/preprints/psyarxiv/abc"),
      );
    });

    it("rejects unknown hosts and non-www subdomains", function () {
      assert.isFalse(isKnownPreprintURL("https://example.com/paper"));
      assert.isFalse(
        isKnownPreprintURL(
          "https://api.biorxiv.org/details/biorxiv/10.1101/2020.01.01.1",
        ),
      );
      assert.isFalse(
        isKnownPreprintURL(
          "https://www.www.biorxiv.org/content/10.1101/2020.01.01.1v1",
        ),
      );
    });

    it("rejects empty and malformed URLs without throwing", function () {
      assert.isFalse(isKnownPreprintURL(""));
      assert.isFalse(isKnownPreprintURL("not a url"));
    });
  });

  describe("extractBioMedRxivDOI", function () {
    it("extracts versioned DOIs from content paths", function () {
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1",
        ),
        "10.1101/2020.01.01.123456",
      );
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/001234v1",
        ),
        "10.1101/001234",
      );
    });

    it("extracts versionless DOIs from content and lookup paths", function () {
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.123456",
        ),
        "10.1101/2020.01.01.123456",
      );
      assert.equal(
        extractBioMedRxivDOI(
          "http://biorxiv.org/lookup/doi/10.1101/2020.01.01.123456",
        ),
        "10.1101/2020.01.01.123456",
      );
    });

    it("supports openRxiv 10.64898 DOIs", function () {
      assert.equal(
        extractBioMedRxivDOI(
          "https://biorxiv.org/lookup/doi/10.64898/2026.01.01.123456",
        ),
        "10.64898/2026.01.01.123456",
      );
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.64898/2026.01.01.123456v2",
        ),
        "10.64898/2026.01.01.123456",
      );
    });

    it("handles view suffixes, trailing slashes, and query parameters", function () {
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1.abstract",
        ),
        "10.1101/2020.01.01.123456",
      );
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1.full.pdf",
        ),
        "10.1101/2020.01.01.123456",
      );
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1.full.pdf+html",
        ),
        "10.1101/2020.01.01.123456",
      );
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/10.1101/2020.01.01.123456/?rss=1",
        ),
        "10.1101/2020.01.01.123456",
      );
    });

    it("falls back to the item DOI field when the URL has no embedded DOI", function () {
      assert.isUndefined(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/early/2018/05/01/123456",
        ),
      );
      assert.equal(
        extractBioMedRxivDOI(
          "https://www.biorxiv.org/content/early/2018/05/01/123456",
          "10.1101/123456v1",
        ),
        "10.1101/123456",
      );
    });
  });

  describe("extractPDFVersion", function () {
    it("extracts the version from arXiv identifiers in full text", function () {
      assert.equal(extractPDFVersion("see arXiv:1234.5678v3 for details"), 3);
    });

    it("extracts the version from old-style arXiv identifiers", function () {
      assert.equal(extractPDFVersion("arXiv:hep-th/9612115v2 22 Dec 1996"), 2);
      assert.equal(extractPDFVersion("arXiv:math.AG/0101001v1"), 1);
      assert.equal(extractPDFVersion("arXiv:2112.05054v4 [gr-qc]"), 4);
    });

    it("returns undefined when no version marker exists", function () {
      assert.isUndefined(extractPDFVersion("no version here"));
      assert.isUndefined(extractPDFVersion("arXiv:1234.5678"));
    });
  });

  describe("localarXivVersion", function () {
    it("tracks the maximum version across PDFs", function () {
      assert.deepEqual(
        localarXivVersion(["arXiv:1234.5678v2", "arXiv:1234.5678v5"]),
        {
          hasPDF: true,
          version: 5,
        },
      );
    });

    it("reports no PDF when the list is empty", function () {
      assert.deepEqual(localarXivVersion([]), { hasPDF: false, version: 0 });
    });

    it("keeps version 0 when no PDF text matches", function () {
      assert.deepEqual(localarXivVersion(["unrelated text"]), {
        hasPDF: true,
        version: 0,
      });
    });
  });

  describe("extractOnlineVersion", function () {
    it("extracts the version from an arXiv abstract page", function () {
      assert.equal(extractOnlineVersion("<strong>[v4]</strong>"), 4);
    });

    it("returns undefined when the page has no version", function () {
      assert.isUndefined(extractOnlineVersion("<html>not found</html>"));
    });
  });

  describe("extractArXivPDFURL", function () {
    it("extracts citation_pdf_url from meta tags", function () {
      assert.equal(
        extractArXivPDFURL(
          '<meta name="citation_pdf_url" content="https://arxiv.org/pdf/2409.11321" />',
        ),
        "https://arxiv.org/pdf/2409.11321",
      );
      assert.equal(
        extractArXivPDFURL(
          "<meta content='https://arxiv.org/pdf/hep-th/9901001' name='citation_pdf_url'>",
        ),
        "https://arxiv.org/pdf/hep-th/9901001",
      );
    });

    it("returns undefined when the meta tag is missing or invalid", function () {
      assert.isUndefined(extractArXivPDFURL("<html></html>"));
      assert.isUndefined(
        extractArXivPDFURL(
          '<meta name="citation_pdf_url" content="/pdf/2409.11321" />',
        ),
      );
      assert.isUndefined(
        extractArXivPDFURL(
          '<meta name="citation_pdf_url" content="not a url" />',
        ),
      );
    });
  });

  describe("PaperFinder constructor", function () {
    it("throws an Error for unknown hosts and malformed URLs", async function () {
      const unknownHost = await createPreprintItem("https://example.com/paper");
      assert.throws(
        () => new PaperFinder(unknownHost, createFetcher().fetcher),
        Error,
        /not a valid preprint server URL/,
      );
      const malformed = await createPreprintItem("not a url");
      assert.throws(
        () => new PaperFinder(malformed, createFetcher().fetcher),
        Error,
        /not a valid preprint server URL/,
      );
    });
  });

  describe("relatedDOI", function () {
    it("extracts the DOI from an arXiv abstract page", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher, calls } = createFetcher({
        fetchText: async () => '<html data-doi="10.1000/published"></html>',
      });
      const papers = await new PaperFinder(item, fetcher).relatedDOI();
      assert.deepEqual(papers, [
        { doi: "10.1000/published", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        { type: "text", url: "https://arxiv.org/abs/1234.5678" },
      ]);
    });

    it("returns an empty list when the arXiv page has no DOI", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher } = createFetcher({
        fetchText: async () => "<html></html>",
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).relatedDOI(), []);
    });

    it("queries the biorxiv API for biorxiv preprints", async function () {
      const item = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1",
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1101/2020.01.01.123456" }],
        }),
      });
      const papers = await new PaperFinder(item, fetcher).relatedDOI();
      assert.deepEqual(papers, [
        { doi: "10.1101/2020.01.01.123456", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        {
          type: "json",
          url: "https://api.biorxiv.org/details/biorxiv/10.1101/2020.01.01.123456",
        },
      ]);
    });

    it("queries the medrxiv API for medrxiv preprints", async function () {
      const item = await createPreprintItem(
        "https://www.medrxiv.org/content/10.1101/2020.01.02.123456v1",
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1101/2020.01.02.123456" }],
        }),
      });
      const papers = await new PaperFinder(item, fetcher).relatedDOI();
      assert.deepEqual(papers, [
        { doi: "10.1101/2020.01.02.123456", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        {
          type: "json",
          url: "https://api.medrxiv.org/details/medrxiv/10.1101/2020.01.02.123456",
        },
      ]);
    });

    it("queries the biorxiv and medrxiv APIs for bare hosts without www.", async function () {
      const biorxiv = await createPreprintItem(
        "https://biorxiv.org/content/10.1101/2020.01.01.123456v1",
      );
      const { fetcher: biorxivFetcher, calls: biorxivCalls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1101/2020.01.01.123456" }],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(biorxiv, biorxivFetcher).relatedDOI(),
        [{ doi: "10.1101/2020.01.01.123456", title: "Published PDF" }],
      );
      assert.deepEqual(biorxivCalls, [
        {
          type: "json",
          url: "https://api.biorxiv.org/details/biorxiv/10.1101/2020.01.01.123456",
        },
      ]);

      const medrxiv = await createPreprintItem(
        "https://medrxiv.org/content/10.1101/2020.01.02.123456v1",
      );
      const { fetcher: medrxivFetcher, calls: medrxivCalls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1101/2020.01.02.123456" }],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(medrxiv, medrxivFetcher).relatedDOI(),
        [{ doi: "10.1101/2020.01.02.123456", title: "Published PDF" }],
      );
      assert.deepEqual(medrxivCalls, [
        {
          type: "json",
          url: "https://api.medrxiv.org/details/medrxiv/10.1101/2020.01.02.123456",
        },
      ]);
    });

    it("queries the API for versionless biorxiv and medrxiv URLs", async function () {
      const lookupItem = await createPreprintItem(
        "http://biorxiv.org/lookup/doi/10.1101/2020.01.01.123456",
      );
      const { fetcher: lookupFetcher, calls: lookupCalls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1101/2020.01.01.123456" }],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(lookupItem, lookupFetcher).relatedDOI(),
        [{ doi: "10.1101/2020.01.01.123456", title: "Published PDF" }],
      );
      assert.deepEqual(lookupCalls, [
        {
          type: "json",
          url: "https://api.biorxiv.org/details/biorxiv/10.1101/2020.01.01.123456",
        },
      ]);

      const contentItem = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2020.01.01.123456",
      );
      const { fetcher: contentFetcher, calls: contentCalls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1101/2020.01.01.123456" }],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(contentItem, contentFetcher).relatedDOI(),
        [{ doi: "10.1101/2020.01.01.123456", title: "Published PDF" }],
      );
      assert.deepEqual(contentCalls, [
        {
          type: "json",
          url: "https://api.biorxiv.org/details/biorxiv/10.1101/2020.01.01.123456",
        },
      ]);
    });

    it("falls back to the item DOI for legacy biorxiv URLs without an embedded DOI", async function () {
      const withDOI = await createPreprintItem(
        "https://www.biorxiv.org/content/early/2018/05/01/123456",
        { doi: "10.1101/123456" },
      );
      const { fetcher: doiFetcher, calls: doiCalls } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "10.1000/published" }],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(withDOI, doiFetcher).relatedDOI(),
        [{ doi: "10.1000/published", title: "Published PDF" }],
      );
      assert.deepEqual(doiCalls, [
        {
          type: "json",
          url: "https://api.biorxiv.org/details/biorxiv/10.1101/123456",
        },
      ]);

      const withoutDOI = await createPreprintItem(
        "https://www.biorxiv.org/content/early/2018/05/01/123456",
      );
      const { fetcher: emptyFetcher, calls: emptyCalls } = createFetcher();
      assert.deepEqual(
        await new PaperFinder(withoutDOI, emptyFetcher).relatedDOI(),
        [],
      );
      assert.lengthOf(emptyCalls, 0);
    });

    it("uses the chemrxiv public API for chemrxiv preprints", async function () {
      const item = await createPreprintItem(
        "https://chemrxiv.org/engage/chemrxiv/article-details/9f8e7d6c5b4a3",
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          vor: { vorDoi: "10.26434/chemrxiv-2023-abcd" },
        }),
      });
      const papers = await new PaperFinder(item, fetcher).relatedDOI();
      assert.deepEqual(papers, [
        { doi: "10.26434/chemrxiv-2023-abcd", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        {
          type: "json",
          url: "https://chemrxiv.org/engage/chemrxiv/public-api/v1/items/9f8e7d6c5b4a3",
        },
      ]);
    });

    it("returns an empty list for other preprint hosts (e.g. psyarxiv)", async function () {
      const item = await createPreprintItem(
        "https://osf.io/preprints/psyarxiv/abc",
      );
      const { fetcher, calls } = createFetcher();
      assert.deepEqual(await new PaperFinder(item, fetcher).relatedDOI(), []);
      assert.lengthOf(calls, 0);
    });

    it("rejects placeholder published values from biorxiv and medrxiv", async function () {
      const biorxiv = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2022.07.22.501076v3",
      );
      const { fetcher: biorxivFetcher } = createFetcher({
        fetchJSON: async () => ({
          collection: [
            { published: "NA" },
            { published: "N/A" },
            { published: "" },
          ],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(biorxiv, biorxivFetcher).relatedDOI(),
        [],
      );

      const medrxiv = await createPreprintItem(
        "https://www.medrxiv.org/content/10.1101/2022.12.16.520507v1",
      );
      const { fetcher: medrxivFetcher } = createFetcher({
        fetchJSON: async () => ({
          collection: [{ published: "NA" }],
        }),
      });
      assert.deepEqual(
        await new PaperFinder(medrxiv, medrxivFetcher).relatedDOI(),
        [],
      );
    });

    it("scans biorxiv collection versions newest-first for a valid DOI", async function () {
      const item = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v2",
      );
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          collection: [
            { published: "NA" },
            { published: "10.1038/s41592-023-02026-3" },
          ],
        }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).relatedDOI(), [
        { doi: "10.1038/s41592-023-02026-3", title: "Published PDF" },
      ]);
    });

    it("rejects non-DOI strings from arXiv data-doi and chemRxiv vorDoi", async function () {
      const arxiv = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher: arxivFetcher } = createFetcher({
        fetchText: async () => '<html data-doi="NA"></html>',
      });
      assert.deepEqual(
        await new PaperFinder(arxiv, arxivFetcher).relatedDOI(),
        [],
      );

      const chemrxiv = await createPreprintItem(
        "https://chemrxiv.org/engage/chemrxiv/article-details/9f8e7d6c5b4a3",
      );
      const { fetcher: chemrxivFetcher } = createFetcher({
        fetchJSON: async () => ({ vor: { vorDoi: "N/A" } }),
      });
      assert.deepEqual(
        await new PaperFinder(chemrxiv, chemrxivFetcher).relatedDOI(),
        [],
      );
    });
  });

  describe("openAlex", function () {
    it("resolves the published DOI for a bioRxiv lookup URL", async function () {
      const item = await createPreprintItem(
        "http://biorxiv.org/lookup/doi/10.1101/2023.01.06.522937",
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          doi: "https://doi.org/10.1038/s41586-024-08085-6",
          type: "article",
        }),
      });
      const papers = await new PaperFinder(item, fetcher).openAlex();
      assert.deepEqual(papers, [
        { doi: "10.1038/s41586-024-08085-6", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        {
          type: "json",
          url: "https://api.openalex.org/works/https://doi.org/10.1101/2023.01.06.522937?select=doi,type",
        },
      ]);
    });

    it("resolves published DOIs for modern and old-style arXiv URLs", async function () {
      const modern = await createPreprintItem(
        "https://arxiv.org/abs/1810.04805v2",
      );
      const { fetcher: modernFetcher, calls: modernCalls } = createFetcher({
        fetchJSON: async () => ({
          doi: "https://doi.org/10.18653/v1/n19-1423",
          type: "conference-paper",
        }),
      });
      assert.deepEqual(
        await new PaperFinder(modern, modernFetcher).openAlex(),
        [{ doi: "10.18653/v1/n19-1423", title: "Published PDF" }],
      );
      assert.deepEqual(modernCalls, [
        {
          type: "json",
          url: "https://api.openalex.org/works/https://doi.org/10.48550/arXiv.1810.04805?select=doi,type",
        },
      ]);

      const oldStyle = await createPreprintItem(
        "https://arxiv.org/abs/hep-th/9711200v3",
      );
      const { fetcher: oldFetcher, calls: oldCalls } = createFetcher({
        fetchJSON: async () => ({
          doi: "https://doi.org/10.1023/a:1026654312961",
          type: "article",
        }),
      });
      assert.deepEqual(await new PaperFinder(oldStyle, oldFetcher).openAlex(), [
        { doi: "10.1023/a:1026654312961", title: "Published PDF" },
      ]);
      assert.deepEqual(oldCalls, [
        {
          type: "json",
          url: "https://api.openalex.org/works/https://doi.org/10.48550/arXiv.hep-th/9711200?select=doi,type",
        },
      ]);
    });

    it("uses the item DOI for chemRxiv and PsyArXiv, and skips when missing", async function () {
      const chemrxiv = await createPreprintItem(
        "https://chemrxiv.org/engage/chemrxiv/article-details/9f8e7d6c5b4a3",
        { doi: "10.26434/chemrxiv-2023-abc" },
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          doi: "https://doi.org/10.1021/jacs.3c00001",
          type: "article",
        }),
      });
      assert.deepEqual(await new PaperFinder(chemrxiv, fetcher).openAlex(), [
        { doi: "10.1021/jacs.3c00001", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        {
          type: "json",
          url: "https://api.openalex.org/works/https://doi.org/10.26434/chemrxiv-2023-abc?select=doi,type",
        },
      ]);

      const psyarxivNoDOI = await createPreprintItem(
        "https://osf.io/preprints/psyarxiv/abc",
      );
      const { fetcher: emptyFetcher, calls: emptyCalls } = createFetcher();
      assert.deepEqual(
        await new PaperFinder(psyarxivNoDOI, emptyFetcher).openAlex(),
        [],
      );
      assert.lengthOf(emptyCalls, 0);
    });

    it("ignores non-published work types like preprint, dataset, and erratum", async function () {
      const item = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2023.01.06.522937v1",
      );
      for (const type of ["preprint", "dataset", "erratum"]) {
        const { fetcher } = createFetcher({
          fetchJSON: async () => ({
            doi: "https://doi.org/10.1038/s41586-024-08085-6",
            type,
          }),
        });
        assert.deepEqual(
          await new PaperFinder(item, fetcher).openAlex(),
          [],
          `type ${type} should be ignored`,
        );
      }
    });

    it("ignores the preprint DOI itself and any arXiv DOI", async function () {
      const arxiv = await createPreprintItem(
        "https://arxiv.org/abs/2106.09685",
      );
      const { fetcher: selfFetcher } = createFetcher({
        fetchJSON: async () => ({
          doi: "https://doi.org/10.48550/arxiv.2106.09685",
          type: "conference-paper",
        }),
      });
      assert.deepEqual(
        await new PaperFinder(arxiv, selfFetcher).openAlex(),
        [],
      );

      const biorxiv = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2023.01.06.522937v1",
      );
      const { fetcher: bioFetcher } = createFetcher({
        fetchJSON: async () => ({
          doi: "https://doi.org/10.1101/2023.01.06.522937",
          type: "article",
        }),
      });
      assert.deepEqual(
        await new PaperFinder(biorxiv, bioFetcher).openAlex(),
        [],
      );
    });

    it("treats HTTP 404 as empty and rethrows other errors", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher: status404 } = createFetcher({
        fetchJSON: async () => {
          throw Object.assign(new Error("HTTP 404"), { status: 404 });
        },
      });
      assert.deepEqual(await new PaperFinder(item, status404).openAlex(), []);

      const { fetcher: xhr404 } = createFetcher({
        fetchJSON: async () => {
          throw Object.assign(new Error("Unexpected status 404"), {
            xmlhttp: { status: 404 },
          });
        },
      });
      assert.deepEqual(await new PaperFinder(item, xhr404).openAlex(), []);

      const { fetcher: status500 } = createFetcher({
        fetchJSON: async () => {
          throw Object.assign(new Error("HTTP 500"), { status: 500 });
        },
      });
      let caught: unknown;
      try {
        await new PaperFinder(item, status500).openAlex();
      } catch (e) {
        caught = e;
      }
      assert.instanceOf(caught, Error);
      assert.match((caught as Error).message, /HTTP 500/);
    });
  });

  describe("semanticScholar", function () {
    it("resolves the DOI from Semantic Scholar externalIds", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ externalIds: { DOI: "10.1000/published" } }),
      });
      const papers = await new PaperFinder(item, fetcher).semanticScholar();
      assert.deepEqual(papers, [
        { doi: "10.1000/published", title: "Published PDF" },
      ]);
      assert.deepEqual(calls, [
        {
          type: "json",
          url: "https://api.semanticscholar.org/graph/v1/paper/ARXIV:1234.5678?fields=externalIds",
        },
      ]);
    });

    it("ignores arXiv DOIs returned by Semantic Scholar", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          externalIds: { DOI: "10.48550/arXiv.1234.5678" },
        }),
      });
      assert.deepEqual(
        await new PaperFinder(item, fetcher).semanticScholar(),
        [],
      );
    });

    it("returns an empty list when there are no externalIds", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher } = createFetcher({ fetchJSON: async () => ({}) });
      assert.deepEqual(
        await new PaperFinder(item, fetcher).semanticScholar(),
        [],
      );
    });

    it("returns an empty list for non-arXiv hosts", async function () {
      const item = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1",
      );
      const { fetcher, calls } = createFetcher();
      assert.deepEqual(
        await new PaperFinder(item, fetcher).semanticScholar(),
        [],
      );
      assert.lengthOf(calls, 0);
    });
  });

  describe("dblp", function () {
    const arxivItem = () =>
      createPreprintItem("https://arxiv.org/abs/1234.5678", {
        title: "Attention Is All You Need",
      });

    it("returns the DOI when a hit matches with a non-arXiv DOI", async function () {
      const item = await arxivItem();
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          result: {
            hits: {
              hit: [
                {
                  info: {
                    key: "conf/nips/Vaswani17",
                    title: "Attention is all you need.",
                    venue: "NeurIPS",
                    year: 2017,
                    doi: "10.5555/3295222.3295349",
                    ee: "https://papers.nips.cc/paper/7181.pdf",
                  },
                },
              ],
            },
          },
        }),
      });
      const papers = await new PaperFinder(item, fetcher).dblp();
      assert.deepEqual(papers, [
        { doi: "10.5555/3295222.3295349", title: "Published PDF" },
      ]);
      assert.match(calls[0].url, /^https:\/\/dblp\.org\/search\/publ\/api\?q=/);
    });

    it("skips CoRR records and uses the next hit", async function () {
      const item = await arxivItem();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          result: {
            hits: {
              hit: [
                {
                  info: {
                    key: "journals/corr/Vaswani17",
                    title: "Attention is all you need.",
                    venue: "CoRR",
                    year: 2017,
                    url: "https://arxiv.org/abs/1706.03762",
                  },
                },
                {
                  info: {
                    key: "conf/nips/Vaswani17",
                    title: "Attention is all you need.",
                    venue: "NeurIPS",
                    year: 2017,
                    doi: "10.5555/3295222.3295349",
                  },
                },
              ],
            },
          },
        }),
      });
      const papers = await new PaperFinder(item, fetcher).dblp();
      assert.deepEqual(papers, [
        { doi: "10.5555/3295222.3295349", title: "Published PDF" },
      ]);
    });

    it("skips records whose page points back to arXiv", async function () {
      const item = await arxivItem();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          result: {
            hits: {
              hit: [
                {
                  info: {
                    key: "journals/corr/Vaswani17",
                    title: "Attention is all you need.",
                    venue: "arXiv",
                    year: 2017,
                    ee: "https://arxiv.org/abs/1706.03762",
                  },
                },
                {
                  info: {
                    key: "conf/nips/Vaswani17",
                    title: "Attention is all you need.",
                    venue: "NeurIPS",
                    year: 2017,
                    url: "https://papers.nips.cc/paper/7181",
                  },
                },
              ],
            },
          },
        }),
      });
      const papers = await new PaperFinder(item, fetcher).dblp();
      assert.deepEqual(papers, [
        { url: "https://papers.nips.cc/paper/7181", title: "Published PDF" },
      ]);
    });

    it("rewrites openreview links to the DBLP BibTeX view", async function () {
      const item = await arxivItem();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          result: {
            hits: {
              hit: [
                {
                  info: {
                    key: "conf/iclr/Example19",
                    title: "Attention is all you need.",
                    venue: "ICLR",
                    year: 2019,
                    ee: "https://openreview.net/forum?id=abc",
                  },
                },
              ],
            },
          },
        }),
      });
      const papers = await new PaperFinder(item, fetcher).dblp();
      assert.deepEqual(papers, [
        {
          url: "https://dblp.org/rec/conf/iclr/Example19.html?view=bibtex",
          title: "Published PDF",
        },
      ]);
    });

    it("returns an empty list when no hit matches the title", async function () {
      const item = await arxivItem();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          result: {
            hits: {
              hit: [
                {
                  info: {
                    key: "x",
                    title: "A different paper",
                    venue: "NeurIPS",
                    year: 2017,
                  },
                },
              ],
            },
          },
        }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).dblp(), []);
    });

    it("returns an empty list when there are no hits", async function () {
      const item = await arxivItem();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({ result: { hits: { hit: [] } } }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).dblp(), []);
    });

    it("narrows the query with the first author when present", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678", {
        title: "Attention Is All You Need",
        authorLastName: "Vaswani",
      });
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ result: { hits: { hit: [] } } }),
      });
      await new PaperFinder(item, fetcher).dblp();
      assert.include(
        decodeURIComponent(calls[0].url),
        "Attention Is All You Need Vaswani",
      );
    });

    it("queries with the title only when the item has no authors", async function () {
      const item = await arxivItem();
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ result: { hits: { hit: [] } } }),
      });
      await new PaperFinder(item, fetcher).dblp();
      assert.include(
        decodeURIComponent(calls[0].url),
        "Attention Is All You Need",
      );
      assert.notInclude(decodeURIComponent(calls[0].url), "Vaswani");
    });
  });

  describe("pubMed", function () {
    const item = () =>
      createPreprintItem("https://arxiv.org/abs/1234.5678", {
        title: "Attention Is All You Need",
      });

    it("resolves the DOI from esearch + esummary", async function () {
      const { fetcher, calls } = createFetcher({
        fetchJSON: async (url) =>
          url.includes("esearch")
            ? { esearchresult: { idlist: ["12345"] } }
            : {
                result: {
                  "12345": {
                    title: "Attention Is All You Need.",
                    articleids: [{ idtype: "doi", value: "10.1000/published" }],
                  },
                },
              },
      });
      const papers = await new PaperFinder(await item(), fetcher).pubMed();
      assert.deepEqual(papers, [
        { doi: "10.1000/published", title: "Published PDF" },
      ]);
      assert.lengthOf(calls, 2);
      assert.match(calls[0].url, /esearch\.fcgi/);
      assert.equal(
        new URL(calls[0].url).searchParams.get("term"),
        "(Attention Is All You Need) NOT preprint[pt]",
      );
      assert.match(calls[1].url, /esummary\.fcgi\?db=pubmed&id=12345/);
    });

    it("returns an empty list when the summary title does not match", async function () {
      const { fetcher } = createFetcher({
        fetchJSON: async (url) =>
          url.includes("esearch")
            ? { esearchresult: { idlist: ["12345"] } }
            : {
                result: {
                  "12345": {
                    title: "Something Else",
                    articleids: [{ idtype: "doi", value: "10.1000/published" }],
                  },
                },
              },
      });
      assert.deepEqual(
        await new PaperFinder(await item(), fetcher).pubMed(),
        [],
      );
    });

    it("returns an empty list when the search has no results", async function () {
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ esearchresult: { idlist: [] } }),
      });
      assert.deepEqual(
        await new PaperFinder(await item(), fetcher).pubMed(),
        [],
      );
      assert.lengthOf(calls, 1);
    });

    it("returns an empty list when no DOI article id is present", async function () {
      const { fetcher } = createFetcher({
        fetchJSON: async (url) =>
          url.includes("esearch")
            ? { esearchresult: { idlist: ["12345"] } }
            : {
                result: {
                  "12345": {
                    title: "Attention Is All You Need.",
                    articleids: [{ idtype: "pmid", value: "12345" }],
                  },
                },
              },
      });
      assert.deepEqual(
        await new PaperFinder(await item(), fetcher).pubMed(),
        [],
      );
    });
  });

  describe("crossref", function () {
    const CROSSREF_EMAIL = "user@example.com";
    const SOAP_TITLE = "SOAP: Improving and Stabilizing Shampoo using Adam";
    const SOAP_HIT_TITLE =
      "SOAP: Improving and Stabilizing Shampoo using Adam for Language Modeling";

    beforeEach(function () {
      setPluginPref("updateSource.crossref.email", CROSSREF_EMAIL);
    });

    it("omits the polite-pool mailto when no contact email is set", async function () {
      setPluginPref("updateSource.crossref.email", "");
      const item = await createSOAPPreprint();
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ message: { items: [] } }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).crossref(), []);
      assert.lengthOf(calls, 1);
      assert.notInclude(calls[0].url, "mailto=");
    });

    it("queries by title, first author, and the polite-pool mailto", async function () {
      const item = await createSOAPPreprint();
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ message: { items: [] } }),
      });
      await new PaperFinder(item, fetcher).crossref();
      assert.include(calls[0].url, "https://api.crossref.org/works?");
      assert.include(calls[0].url, "query.title=");
      assert.include(calls[0].url, "query.author=Vyas");
      // URLSearchParams percent-encodes the address.
      assert.include(calls[0].url, "mailto=user%40example.com");
      // Preprints (`posted-content`) must be excluded server-side: they
      // rank above the journal article for the same title.
      assert.include(
        calls[0].url,
        "filter=type%3Ajournal-article%2Ctype%3Aproceedings-article%2Ctype%3Abook-chapter",
      );
    });

    it("queries with the title only when the item has no authors", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678", {
        title: "Attention Is All You Need",
      });
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({ message: { items: [] } }),
      });
      await new PaperFinder(item, fetcher).crossref();
      assert.include(calls[0].url, "query.title=");
      assert.notInclude(calls[0].url, "query.author=");
    });

    it("returns an empty list when no work matches the title", async function () {
      const item = await createSOAPPreprint();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          message: {
            items: [createCrossrefFuzzyHit({ title: ["A different paper"] })],
          },
        }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).crossref(), []);
    });

    it("surfaces a passing fuzzy hit as a tentative candidate", async function () {
      const item = await createSOAPPreprint(undefined, {
        date: "2024-09-17",
      });
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          message: { items: [createCrossrefFuzzyHit()] },
        }),
      });
      const [paper] = await new PaperFinder(item, fetcher).crossref();
      assert.ok(
        isTentativePaperIdentifier(paper),
        "fuzzy match should be tentative",
      );
      const t = paper as TentativePaperIdentifier;
      assert.equal(t.doi, "10.5555/soap-crossref");
      assert.equal(t.title, "Published PDF");
      assert.equal(t.candidate.source, "Crossref");
      assert.equal(
        t.candidate.publication,
        "Journal of Machine Learning Research",
      );
      assert.equal(t.candidate.year, "2024");
      assert.isAtLeast(t.candidate.score, FUZZY_TITLE_THRESHOLD);
      assert.equal(t.candidate.candidateTitle, SOAP_HIT_TITLE);
      assert.equal(t.candidate.url, "https://doi.org/10.5555/soap-crossref");
    });

    it("rejects a fuzzy hit whose first author does not match", async function () {
      const item = await createSOAPPreprint(undefined, {
        date: "2024-09-17",
      });
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          message: {
            items: [
              createCrossrefFuzzyHit({
                author: [{ family: "Ng", given: "Andrew" }],
              }),
            ],
          },
        }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).crossref(), []);
    });

    it("rejects a fuzzy hit published before the preprint", async function () {
      const item = await createSOAPPreprint(undefined, {
        date: "2024-09-17",
      });
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          message: {
            items: [
              createCrossrefFuzzyHit({ issued: { "date-parts": [[2023]] } }),
            ],
          },
        }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).crossref(), []);
    });

    it("skips an exact match without a DOI and resolves the next hit", async function () {
      const item = await createSOAPPreprint();
      const { fetcher } = createFetcher({
        fetchJSON: async () => ({
          message: {
            items: [
              // Exact title, but nothing importable: keep looking.
              createCrossrefFuzzyHit({ title: [SOAP_TITLE], DOI: undefined }),
              createCrossrefFuzzyHit({ title: [SOAP_TITLE] }),
            ],
          },
        }),
      });
      assert.deepEqual(await new PaperFinder(item, fetcher).crossref(), [
        { doi: "10.5555/soap-crossref", title: "Published PDF" },
      ]);
    });
  });

  describe("arXivPDF", function () {
    it("returns the download candidate when there is no local PDF", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher } = createFetcher({
        fetchText: async () =>
          '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/1234.5678" /><strong>[v2]</strong></html>',
      });
      const paper = await new PaperFinder(item, fetcher).arXivPDF();
      assert.deepEqual(paper, {
        url: "https://arxiv.org/abs/1234.5678",
        pdfUrl: "https://arxiv.org/pdf/1234.5678",
        title: "arXiv v2 PDF",
      });
    });

    it("returns undefined when the abstract page omits citation_pdf_url", async function () {
      const item = await createPreprintItem(
        "https://arxiv.org/abs/2409.11321v1",
      );
      const { fetcher } = createFetcher({
        fetchText: async () => "<html><strong>[v3]</strong></html>",
      });
      assert.isUndefined(await new PaperFinder(item, fetcher).arXivPDF());
    });

    it("returns undefined when the abstract page has no version", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher } = createFetcher({
        fetchText: async () => "<html></html>",
      });
      assert.isUndefined(await new PaperFinder(item, fetcher).arXivPDF());
    });

    it("does nothing for non-arXiv hosts", async function () {
      const item = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1",
      );
      const { fetcher, calls } = createFetcher();
      assert.isUndefined(await new PaperFinder(item, fetcher).arXivPDF());
      assert.lengthOf(calls, 0);
    });
  });

  describe("findPublished", function () {
    it("returns the first hit and short-circuits later finders", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher, calls } = createFetcher({
        fetchText: async () => '<html data-doi="10.1000/published"></html>',
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.1000/published",
        title: "Published PDF",
      });
      assert.lengthOf(calls, 1);
      assert.equal(calls[0].type, "text");
    });

    it("consults finders in pref order when earlier ones miss", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678", {
        title: "Attention Is All You Need",
      });
      const { fetcher, calls } = createFetcher({
        fetchText: async () => "<html></html>",
        fetchJSON: async (url) =>
          url.includes("semanticscholar")
            ? { externalIds: { DOI: "10.1000/published" } }
            : {},
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.1000/published",
        title: "Published PDF",
      });
      assert.lengthOf(calls, 3);
      assert.equal(calls[0].type, "text");
      assert.match(calls[1].url, /api\.openalex\.org/);
      assert.match(calls[2].url, /semanticscholar/);
    });

    it("respects disabled sources via prefs", async function () {
      setPluginPref("updateSource.doi", false);
      setPluginPref("updateSource.openAlex", false);
      setPluginPref("updateSource.semanticScholar", false);
      setPluginPref("updateSource.dblp", true);
      setPluginPref("updateSource.pubmed", false);
      setPluginPref("updateSource.crossref", false);
      setPluginPref("updateSource.arXiv", false);
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678", {
        title: "Attention Is All You Need",
      });
      const { fetcher, calls } = createFetcher({
        fetchJSON: async () => ({
          result: {
            hits: {
              hit: [
                {
                  info: {
                    key: "k",
                    title: "Attention Is All You Need",
                    venue: "NeurIPS",
                    year: 2017,
                    doi: "10.1000/published",
                  },
                },
              ],
            },
          },
        }),
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.1000/published",
        title: "Published PDF",
      });
      assert.lengthOf(calls, 1);
      assert.match(calls[0].url, /dblp\.org/);
    });

    it("continues when a finder throws", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher } = createFetcher({
        fetchText: async () => {
          throw new Error("network down");
        },
        fetchJSON: async () => ({ externalIds: { DOI: "10.1000/published" } }),
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.1000/published",
        title: "Published PDF",
      });
    });

    it("returns undefined when no finder succeeds", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher, calls } = createFetcher();
      assert.isUndefined(await new PaperFinder(item, fetcher).findPublished());
      assert.deepEqual(
        calls.map((c) => c.type),
        ["text", "json", "json", "json", "json", "json"],
      );
    });

    it("consults crossref after the other sources when enabled", async function () {
      setPluginPref("updateSource.crossref", true);
      const item = await createSOAPPreprint(undefined, {
        date: "2024-09-17",
      });
      const { fetcher, calls } = createFetcher({
        fetchText: async () => "<html></html>",
        fetchJSON: async (url) =>
          url.includes("api.crossref.org")
            ? {
                message: {
                  items: [
                    createCrossrefFuzzyHit({
                      title: [
                        "SOAP: Improving and Stabilizing Shampoo using Adam",
                      ],
                    }),
                  ],
                },
              }
            : {},
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.5555/soap-crossref",
        title: "Published PDF",
      });
      const pubmedIndex = calls.findIndex((c) => c.url.includes("esearch"));
      const crossrefIndex = calls.findIndex((c) =>
        c.url.includes("api.crossref.org"),
      );
      assert.isAbove(
        crossrefIndex,
        pubmedIndex,
        "crossref runs after the earlier sources",
      );
    });

    it("falls through biorxiv published 'NA' to PubMed", async function () {
      const title =
        "Benchmarking long-read RNA-sequencing analysis tools using in silico mixtures";
      const item = await createPreprintItem(
        "https://www.biorxiv.org/content/10.1101/2022.07.22.501076v3",
        { title },
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async (url) => {
          if (url.includes("api.biorxiv.org")) {
            return {
              collection: [
                { published: "NA" },
                { published: "NA" },
                { published: "NA" },
              ],
            };
          }
          if (url.includes("esearch")) {
            return { esearchresult: { idlist: ["37783886"] } };
          }
          if (url.includes("esummary")) {
            return {
              result: {
                "37783886": {
                  title: `${title}.`,
                  articleids: [
                    { idtype: "doi", value: "10.1038/s41592-023-02026-3" },
                  ],
                },
              },
            };
          }
          return {};
        },
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.1038/s41592-023-02026-3",
        title: "Published PDF",
      });
      assert.isTrue(calls.some((c) => c.url.includes("api.biorxiv.org")));
      assert.isTrue(calls.some((c) => c.url.includes("esearch.fcgi")));
    });

    it("falls through biorxiv published 'NA' to OpenAlex before PubMed/Crossref", async function () {
      const item = await createPreprintItem(
        "http://biorxiv.org/lookup/doi/10.1101/2023.01.06.522937",
        {
          title:
            "Chromatin Remodeling Drives Immune-Fibroblast Crosstalk in Heart Failure Pathogenesis",
        },
      );
      const { fetcher, calls } = createFetcher({
        fetchJSON: async (url) => {
          if (url.includes("api.biorxiv.org")) {
            return { collection: [{ published: "NA" }] };
          }
          if (url.includes("api.openalex.org")) {
            return {
              doi: "https://doi.org/10.1038/s41586-024-08085-6",
              type: "article",
            };
          }
          throw new Error(`unexpected fallback query: ${url}`);
        },
      });
      const paper = await new PaperFinder(item, fetcher).findPublished();
      assert.deepEqual(paper, {
        doi: "10.1038/s41586-024-08085-6",
        title: "Published PDF",
      });
      assert.deepEqual(
        calls.map((c) => new URL(c.url).hostname),
        ["api.biorxiv.org", "api.openalex.org"],
      );
    });
  });

  describe("findArXiv", function () {
    it("reuses cached arXiv HTML fetched during findPublished", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      const { fetcher, calls } = createFetcher({
        fetchText: async () =>
          '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/1234.5678" /><strong>[v2]</strong></html>',
        fetchJSON: async () => ({}),
      });
      const finder = new PaperFinder(item, fetcher);
      assert.isUndefined(await finder.findPublished());
      const arxiv = await finder.findArXiv();
      assert.deepEqual(arxiv, {
        url: "https://arxiv.org/abs/1234.5678",
        pdfUrl: "https://arxiv.org/pdf/1234.5678",
        title: "arXiv v2 PDF",
      });
      assert.lengthOf(
        calls.filter((c) => c.type === "text"),
        1,
      );
    });

    it("retries arXiv HTML fetch when an earlier relatedDOI fetch failed", async function () {
      const item = await createPreprintItem("https://arxiv.org/abs/1234.5678");
      let textAttempts = 0;
      const { fetcher, calls } = createFetcher({
        fetchText: async () => {
          textAttempts++;
          if (textAttempts === 1) {
            throw new Error("transient network error");
          }
          return '<html><meta name="citation_pdf_url" content="https://arxiv.org/pdf/1234.5678" /><strong>[v2]</strong></html>';
        },
        fetchJSON: async () => ({}),
      });
      const finder = new PaperFinder(item, fetcher);
      assert.isUndefined(await finder.findPublished());
      const arxiv = await finder.findArXiv();
      assert.lengthOf(
        calls.filter((c) => c.type === "text"),
        2,
      );
      assert.deepEqual(arxiv, {
        url: "https://arxiv.org/abs/1234.5678",
        pdfUrl: "https://arxiv.org/pdf/1234.5678",
        title: "arXiv v2 PDF",
      });
    });
  });

  describe("fuzzy matching", function () {
    const SOAP_TITLE = "SOAP: Improving and Stabilizing Shampoo using Adam";
    const SOAP_HIT_TITLE =
      "SOAP: Improving and Stabilizing Shampoo using Adam for Language Modeling";

    describe("dblp fuzzy", function () {
      it("surfaces a passing fuzzy hit as a tentative candidate", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher } = createFetcher({
          fetchJSON: async () => ({
            result: { hits: { hit: [createDBLPFuzzyHit()] } },
          }),
        });
        const [paper] = await new PaperFinder(item, fetcher).dblp();
        assert.ok(
          isTentativePaperIdentifier(paper),
          "fuzzy match should be tentative",
        );
        const t = paper as TentativePaperIdentifier;
        assert.equal(t.doi, "10.5555/soap-example");
        assert.equal(t.title, "Published PDF");
        assert.equal(t.candidate.source, "DBLP");
        assert.equal(t.candidate.publication, "ICLR");
        assert.equal(t.candidate.year, "2024");
        assert.isAtLeast(t.candidate.score, FUZZY_TITLE_THRESHOLD);
        assert.equal(t.candidate.candidateTitle, SOAP_HIT_TITLE);
        // No importable page on the record: the review link falls back to
        // the DOI resolver.
        assert.equal(t.candidate.url, "https://doi.org/10.5555/soap-example");
      });

      it("rejects a fuzzy hit whose first author does not match", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher } = createFetcher({
          fetchJSON: async () => ({
            result: {
              hits: {
                hit: [
                  createDBLPFuzzyHit({
                    authors: { author: { text: "Andrew Ng" } },
                  }),
                ],
              },
            },
          }),
        });
        assert.deepEqual(await new PaperFinder(item, fetcher).dblp(), []);
      });

      it("rejects a fuzzy hit published before the preprint", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher } = createFetcher({
          fetchJSON: async () => ({
            result: { hits: { hit: [createDBLPFuzzyHit({ year: "2023" })] } },
          }),
        });
        assert.deepEqual(await new PaperFinder(item, fetcher).dblp(), []);
      });

      it("passes a fuzzy hit for a preprint without a date", async function () {
        const item = await createSOAPPreprint();
        const { fetcher } = createFetcher({
          fetchJSON: async () => ({
            result: { hits: { hit: [createDBLPFuzzyHit()] } },
          }),
        });
        const [paper] = await new PaperFinder(item, fetcher).dblp();
        assert.ok(
          isTentativePaperIdentifier(paper),
          "dateless preprints should still surface candidates",
        );
      });

      it("returns every passing fuzzy hit in hit order", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const farther = createDBLPFuzzyHit({
          key: "conf/iclr/Vyas24b",
          doi: "10.5555/farther",
        });
        const closer = createDBLPFuzzyHit({
          key: "conf/iclr/Vyas24a",
          title: `${SOAP_TITLE} 2`,
          doi: "10.5555/closer",
        });
        const { fetcher } = createFetcher({
          fetchJSON: async () => ({
            result: { hits: { hit: [farther, closer] } },
          }),
        });
        const papers = await new PaperFinder(item, fetcher).dblp();
        assert.deepEqual(
          papers.map((p) => (p as TentativePaperIdentifier).doi),
          ["10.5555/farther", "10.5555/closer"],
        );
      });
    });

    describe("pubMed fuzzy", function () {
      it("surfaces a passing fuzzy hit among several candidates", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher, calls } = createFetcher({
          fetchJSON: async (url) =>
            url.includes("esearch")
              ? { esearchresult: { idlist: ["1", "2"] } }
              : {
                  result: {
                    "1": {
                      title: "Something completely different",
                      articleids: [{ idtype: "doi", value: "10.5555/no" }],
                    },
                    "2": {
                      title: SOAP_HIT_TITLE,
                      pubdate: "2024 Feb 18",
                      fulljournalname: "JMLR",
                      authors: [{ name: "Nikhil Vyas 0001" }],
                      articleids: [{ idtype: "doi", value: "10.5555/pubmed" }],
                    },
                  },
                },
        });
        const [paper] = await new PaperFinder(item, fetcher).pubMed();
        assert.ok(
          isTentativePaperIdentifier(paper),
          "fuzzy match should be tentative",
        );
        const t = paper as TentativePaperIdentifier;
        assert.equal(t.doi, "10.5555/pubmed");
        assert.equal(t.candidate.source, "PubMed");
        assert.equal(t.candidate.publication, "JMLR");
        assert.equal(t.candidate.year, "2024 Feb 18");
        assert.equal(t.candidate.url, "https://pubmed.ncbi.nlm.nih.gov/2/");
        assert.match(calls[1].url, /id=1,2/);
      });

      it("rejects a fuzzy hit whose first author does not match", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher } = createFetcher({
          fetchJSON: async (url) =>
            url.includes("esearch")
              ? { esearchresult: { idlist: ["2"] } }
              : {
                  result: {
                    "2": {
                      title: SOAP_HIT_TITLE,
                      pubdate: "2024 Feb 18",
                      authors: [{ name: "Andrew Ng" }],
                      articleids: [{ idtype: "doi", value: "10.5555/pubmed" }],
                    },
                  },
                },
        });
        assert.deepEqual(await new PaperFinder(item, fetcher).pubMed(), []);
      });

      it("skips an exact match without a DOI in favor of a fuzzy match with one", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher } = createFetcher({
          fetchJSON: async (url) =>
            url.includes("esearch")
              ? { esearchresult: { idlist: ["1", "2"] } }
              : {
                  result: {
                    "1": {
                      title: SOAP_TITLE,
                      articleids: [{ idtype: "pmid", value: "1" }],
                    },
                    "2": {
                      title: SOAP_HIT_TITLE,
                      pubdate: "2024 Feb 18",
                      authors: [{ name: "Nikhil Vyas 0001" }],
                      articleids: [{ idtype: "doi", value: "10.5555/pubmed" }],
                    },
                  },
                },
        });
        const [paper] = await new PaperFinder(item, fetcher).pubMed();
        assert.ok(isTentativePaperIdentifier(paper));
        assert.equal((paper as TentativePaperIdentifier).doi, "10.5555/pubmed");
      });
    });

    describe("findPublished with fuzzy candidates", function () {
      it("lets a definitive result from a later source beat an earlier fuzzy one", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher, calls } = createFetcher({
          fetchText: async () => "<html></html>", // relatedDOI misses
          fetchJSON: async (url) => {
            if (url.includes("semanticscholar")) return {};
            if (url.includes("dblp")) {
              return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
            }
            if (url.includes("esearch")) {
              return { esearchresult: { idlist: ["2"] } };
            }
            return {
              result: {
                "2": {
                  title: SOAP_TITLE,
                  articleids: [{ idtype: "doi", value: "10.5555/definitive" }],
                },
              },
            };
          },
        });
        const paper = await new PaperFinder(item, fetcher).findPublished();
        assert.deepEqual(paper, {
          doi: "10.5555/definitive",
          title: "Published PDF",
        });
        assert.isFalse(
          isTentativePaperIdentifier(paper),
          "a definitive result should win over a fuzzy one",
        );
        // Tentative results do not short-circuit: later finders still run.
        assert.ok(calls.some((c) => c.url.includes("dblp")));
        assert.ok(calls.some((c) => c.url.includes("esearch")));
      });

      it("picks the strongest fuzzy candidate across sources", async function () {
        const item = await createSOAPPreprint(undefined, {
          date: "2024-09-17",
        });
        const { fetcher } = createFetcher({
          fetchText: async () => "<html></html>",
          fetchJSON: async (url) => {
            if (url.includes("semanticscholar")) return {};
            if (url.includes("dblp")) {
              return { result: { hits: { hit: [createDBLPFuzzyHit()] } } };
            }
            if (url.includes("esearch")) {
              return { esearchresult: { idlist: ["2"] } };
            }
            return {
              result: {
                "2": {
                  title: `${SOAP_TITLE} 2`,
                  pubdate: "2024 Feb 18",
                  authors: [{ name: "Nikhil Vyas 0001" }],
                  articleids: [{ idtype: "doi", value: "10.5555/pubmed" }],
                },
              },
            };
          },
        });
        const paper = await new PaperFinder(item, fetcher).findPublished();
        assert.ok(isTentativePaperIdentifier(paper));
        assert.equal((paper as TentativePaperIdentifier).doi, "10.5555/pubmed");
        assert.equal(
          (paper as TentativePaperIdentifier).candidate.source,
          "PubMed",
        );
      });
    });
  });
});
