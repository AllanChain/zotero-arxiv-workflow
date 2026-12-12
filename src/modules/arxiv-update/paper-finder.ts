import { getPref } from "../../utils/prefs";
import { safeHost, safeURL } from "../../utils/url";
import type { Fetcher } from "./fetcher";
import {
  evaluateTitlePair,
  extractYear,
  firstAuthorSurnameMatches,
  yearGatePasses,
} from "../../utils/title-match";
import {
  ArXivPaperIdentifier,
  CandidateSource,
  PaperIdentifier,
  PaperTarget,
  SourceCheck,
  SourceKey,
  TentativePaperIdentifier,
  isTentativePaperIdentifier,
} from "../../types";

/**
 * Reports one source's state: `running` before the query, then exactly one of
 * `found`/`empty`/`failed`. Each call is a complete `SourceCheck`.
 */
export type SourceReporter = (check: SourceCheck) => void;

export type PreprintServer =
  "arxiv" | "biorxiv" | "medrxiv" | "chemrxiv" | "psyarxiv";

const HOST_TO_PREPRINT_SERVER: ReadonlyMap<string, PreprintServer> = new Map([
  ["arxiv.org", "arxiv"],
  ["biorxiv.org", "biorxiv"],
  ["medrxiv.org", "medrxiv"],
  ["chemrxiv.org", "chemrxiv"],
  ["osf.io", "psyarxiv"],
]);

/**
 * Identify the preprint server for a URL, treating an optional leading `www.`
 * as equivalent to the bare apex host.
 */
export function preprintServerForURL(url: string): PreprintServer | undefined {
  const host = safeHost(url);
  if (!host) return undefined;
  return HOST_TO_PREPRINT_SERVER.get(host.replace(/^www\./, ""));
}

export function isKnownPreprintURL(url: string): boolean {
  return preprintServerForURL(url) !== undefined;
}

// Extract the arXiv version (e.g. 3 from "arXiv:1234.5678v3", 2 from the
// old-style "arXiv:hep-th/9612115v2") embedded in a PDF's full text.
export function extractPDFVersion(fullText: string): number | undefined {
  const match = fullText.match(
    /arXiv:(?:[a-z][a-z.-]*\/\d{7}|\d{4}\.\d{4,5})v(\d+)/i,
  );
  return match ? parseInt(match[1], 10) : undefined;
}

// Highest arXiv version across an item's PDF full texts. `hasPDF` is true iff
// at least one PDF attachment contributed text.
export function localarXivVersion(pdfFullTexts: string[]): {
  hasPDF: boolean;
  version: number;
} {
  let version = 0;
  for (const fullText of pdfFullTexts) {
    const v = extractPDFVersion(fullText);
    if (v !== undefined && v > version) version = v;
  }
  return { hasPDF: pdfFullTexts.length > 0, version };
}

// Extract the latest arXiv version shown on the abstract page
// (e.g. 2 from '<strong>[v2]</strong>').
export function extractOnlineVersion(html: string): number | undefined {
  const match = html.match(/<strong>\[v(\d+)\]<\/strong>/);
  return match ? parseInt(match[1], 10) : undefined;
}

// Extract the canonical PDF URL from arXiv's Highwire Press meta tag.
export function extractArXivPDFURL(html: string): string | undefined {
  const match =
    html.match(
      /<meta\s+[^>]*\bname=["']citation_pdf_url["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i,
    ) ??
    html.match(
      /<meta\s+[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']citation_pdf_url["'][^>]*>/i,
    );
  const url = match?.[1];
  return url && safeURL(url) ? url : undefined;
}

// Number of esummary records to check per PubMed search: relevance ranking
// is not perfect, so a fuzzy match further down the list is still worth
// surfacing for confirmation.
const PUBMED_CANDIDATE_LIMIT = 10;

// Number of Crossref hits to request: relevance ranking keeps the target
// near the top when the query is narrowed by the first author.
const CROSSREF_CANDIDATE_LIMIT = 20;

// Only these Crossref record types count as published versions. Excluding
// `posted-content` matters: for a preprint that was later published, the
// publisher-posted preprint record ranks ABOVE the journal article under a
// title query (verified against the live API).
const CROSSREF_PUBLISHED_TYPES_FILTER =
  "type:journal-article,type:proceedings-article,type:book-chapter";

// Narrow typed views of the external API responses the finders actually read.
interface DBLPHitInfo {
  title?: string;
  venue?: string;
  year?: string;
  doi?: string;
  ee?: string;
  url?: string;
  key?: string;
  authors?: { author?: { text?: string } | Array<{ text?: string }> };
}

interface PubMedPaper {
  title?: string;
  pubdate?: string;
  fulljournalname?: string;
  authors?: Array<{ name?: string }>;
  articleids?: Array<{ idtype?: string; value?: string }>;
}

interface CrossrefWork {
  DOI?: string;
  title?: string[];
  author?: Array<{ family?: string; given?: string }>;
  issued?: { "date-parts"?: number[][] };
  "container-title"?: string[];
}

/**
 * Shared fuzzy gates for DBLP and PubMed: the candidate's first author must
 * match the preprint's, and the published year cannot predate the preprint.
 * Returns a reject reason to log, or undefined when the candidate passes and
 * may be considered. Pure: callers extract the preprint fields once.
 */
export function fuzzyGateReason(
  preprintFirstAuthor: string | undefined,
  preprintYear: string | number | undefined,
  candidateFirstAuthor: string | undefined,
  candidateYear: string | number | undefined,
): string | undefined {
  if (!firstAuthorSurnameMatches(preprintFirstAuthor, candidateFirstAuthor)) {
    return "author mismatch";
  }
  if (!yearGatePasses(preprintYear, candidateYear)) {
    return "year gate";
  }
  return undefined;
}

// Keep the strongest fuzzy candidate: higher similarity wins, then a DOI,
// then the most recent year. All ranking metadata lives on the candidate
// itself (`candidate.score`, `candidate.year`, `doi`).
export function isBetterCandidate(
  current: TentativePaperIdentifier | undefined,
  next: TentativePaperIdentifier,
): boolean {
  if (!current) return true;
  if (next.candidate.score !== current.candidate.score) {
    return next.candidate.score > current.candidate.score;
  }
  if (Boolean(next.doi) !== Boolean(current.doi)) return Boolean(next.doi);
  return (
    (extractYear(next.candidate.year) ?? -1) >
    (extractYear(current.candidate.year) ?? -1)
  );
}

/** Extract a valid DOI from an API/page field, rejecting placeholders like "NA". */
function cleanDOI(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return Zotero.Utilities.cleanDOI(raw) ?? undefined;
}

/**
 * Extract the versionless DOI from a bioRxiv/medRxiv URL (supporting both
 * legacy `10.1101` and openRxiv `10.64898` prefixes, versioned or versionless
 * `content/` and `lookup/doi/` paths, and view suffixes like `.abstract` or
 * `.full.pdf+html`), falling back to the item's DOI field when the URL has no
 * embedded DOI (e.g. legacy `/content/early/...` links).
 */
export function extractBioMedRxivDOI(
  url: string,
  itemDOI?: string,
): string | undefined {
  const pathname = safeURL(url)?.pathname;
  const fromURL = pathname?.match(
    /\/(?<doi>10\.\d{4,9}\/\d+(?:\.\d+)*)(?:v\d+)?(?:\.[a-z+]+)*\/?$/i,
  )?.groups?.doi;
  if (fromURL) return fromURL;
  const cleaned = cleanDOI(itemDOI);
  return cleaned?.replace(/v\d+$/i, "");
}

function pubmedDOI(info: PubMedPaper): string | undefined {
  for (const idInfo of info.articleids ?? []) {
    if (idInfo.idtype === "doi") {
      const doi = cleanDOI(idInfo.value);
      if (doi) return doi;
    }
  }
  return undefined;
}

/** How an import target will be resolved: its DOI, or its page URL. */
function importLabel(target: PaperTarget): string {
  return target.doi !== undefined ? `DOI ${target.doi}` : target.url;
}

interface CandidateRecord {
  source: CandidateSource;
  /** Record identifier for diagnostic logs (e.g. DBLP key, PMID, DOI). */
  label: string;
  title: string;
  importId: PaperTarget;
  firstAuthor?: string;
  year?: string | number;
  publication?: string;
  /** Human-review link; may differ from the import URL. */
  reviewUrl?: string;
}

export class PaperFinder {
  preprintURL: string;
  title: string;
  item: Zotero.Item;
  // Snapshots of the preprint, read once at construction: a finder lives for
  // one update task and must judge every source against the same fields.
  private readonly preprintServer: PreprintServer;
  private readonly preprintDOI: string | undefined;
  private readonly firstAuthor: string | undefined;
  private readonly preprintYear: string;
  private arXivHTMLPromise?: Promise<string>;

  constructor(
    preprintItem: Zotero.Item,
    private fetch: Fetcher,
  ) {
    this.item = preprintItem;
    this.preprintURL = preprintItem.getField("url");
    this.title = preprintItem.getDisplayTitle();
    const server = preprintServerForURL(this.preprintURL);
    if (!server) {
      throw new Error(`${this.preprintURL} is not a valid preprint server URL`);
    }
    this.preprintServer = server;
    const itemDOI = cleanDOI(preprintItem.getField("DOI"));
    if (server === "biorxiv" || server === "medrxiv") {
      this.preprintDOI = extractBioMedRxivDOI(this.preprintURL, itemDOI);
    } else if (server === "arxiv") {
      const arxivID = safeURL(this.preprintURL)?.pathname.match(
        /\/(?:abs|pdf|html)\/(?<id>(?:[a-z][a-z.-]*\/\d{7}|\d{4}\.\d{4,5}))(?:v\d+)?(?:\.pdf)?\/?$/i,
      )?.groups?.id;
      this.preprintDOI = arxivID ? `10.48550/arXiv.${arxivID}` : itemDOI;
    } else {
      this.preprintDOI = itemDOI;
    }
    this.firstAuthor = preprintItem.getCreators()[0]?.lastName;
    this.preprintYear = preprintItem.getField("year");
  }

  private fetchArXivHTML(): Promise<string> {
    if (!this.arXivHTMLPromise) {
      this.arXivHTMLPromise = this.fetch
        .fetchText(this.preprintURL)
        .catch((err) => {
          this.arXivHTMLPromise = undefined;
          throw err;
        });
    }
    return this.arXivHTMLPromise;
  }

  // A failing finder must not abort the others, and a failure is not an
  // absence: a finder that threw is surfaced as `failed`. `track` is the
  // single result→check point, so a source's two states cannot disagree.
  private async track<T>(
    key: SourceKey,
    run: () => Promise<T>,
    isFound: (result: T) => boolean,
    report?: SourceReporter,
  ): Promise<T | undefined> {
    report?.({ key, outcome: "running" });
    try {
      const result = await run();
      const found = isFound(result);
      report?.({ key, outcome: found ? "found" : "empty" });
      if (!found) ztoolkit.log(`No result from ${key} for "${this.title}"`);
      return result;
    } catch (e) {
      ztoolkit.log(`${key} failed:`, String(e));
      report?.({ key, outcome: "failed", detail: String(e) });
      return undefined;
    }
  }

  /**
   * Locate a published version across the configured bibliographic sources.
   * Returns an exact match immediately, else the strongest tentative fuzzy
   * match for confirmation, or `undefined` when nothing matches.
   */
  async findPublished(
    report?: SourceReporter,
  ): Promise<PaperIdentifier | undefined> {
    // Every published-version finder yields its candidates in preference
    // order; findPublished() makes the only decision. A definitive (exact)
    // match is "good enough": it wins immediately, and later sources are
    // never queried. Fuzzy matches are never good enough: the strongest one
    // across *all* sources is held for user confirmation, so e.g. a strong
    // PubMed result beats a weak DBLP one regardless of finder order.
    const publishedFinders: {
      name: SourceKey;
      enabled: boolean;
      run: () => Promise<PaperIdentifier[]>;
    }[] = [
      {
        name: "relatedDOI",
        enabled: getPref("updateSource.doi"),
        run: () => this.relatedDOI(),
      },
      {
        name: "openAlex",
        enabled: getPref("updateSource.openAlex"),
        run: () => this.openAlex(),
      },
      {
        name: "semanticScholar",
        enabled: getPref("updateSource.semanticScholar"),
        run: () => this.semanticScholar(),
      },
      {
        name: "dblp",
        enabled: getPref("updateSource.dblp"),
        run: () => this.dblp(),
      },
      {
        name: "pubMed",
        enabled: getPref("updateSource.pubmed"),
        run: () => this.pubMed(),
      },
      {
        name: "crossref",
        // Crossref is a normal toggleable source; a contact email is
        // optional (see crossref()).
        enabled: getPref("updateSource.crossref"),
        run: () => this.crossref(),
      },
    ];
    let best: TentativePaperIdentifier | undefined;
    for (const finder of publishedFinders) {
      if (!finder.enabled) continue;
      const candidates = await this.track(
        finder.name,
        finder.run,
        (found) => found.length > 0,
        report,
      );
      if (!candidates?.length) continue;
      for (const candidate of candidates) {
        if (isTentativePaperIdentifier(candidate)) {
          if (isBetterCandidate(best, candidate)) best = candidate;
        } else {
          return candidate;
        }
      }
    }
    if (best) {
      ztoolkit.log(
        `Tentative match "${best.candidate.candidateTitle}" (score=${best.candidate.score})`,
      );
    }
    return best;
  }

  /**
   * Check arXiv for a newer revision PDF when the arXiv source is enabled.
   * Reuses the cached abstract HTML if `relatedDOI` fetched it.
   */
  async findArXiv(
    report?: SourceReporter,
  ): Promise<ArXivPaperIdentifier | undefined> {
    if (!getPref("updateSource.arXiv")) return undefined;
    return this.track("arXivPDF", () => this.arXivPDF(), Boolean, report);
  }

  async relatedDOI(): Promise<PaperIdentifier[]> {
    const server = this.preprintServer;
    if (server === "arxiv") {
      const htmlContent = await this.fetchArXivHTML();
      const doiMatch = htmlContent.match(/data-doi="(?<doi>.*?)"/);
      const doi = cleanDOI(doiMatch?.groups?.doi);
      return doi ? [{ doi, title: "Published PDF" }] : [];
    } else if (server === "biorxiv" || server === "medrxiv") {
      const preprintDOI = this.preprintDOI;
      if (!preprintDOI) return [];
      const apiURL = `https://api.${server}.org/details/${server}/${preprintDOI}`;
      const json = await this.fetch.fetchJSON<{
        collection?: Array<{ published?: unknown }>;
      }>(apiURL);
      const collection = json.collection ?? [];
      let doi: string | undefined;
      for (let i = collection.length - 1; i >= 0; i--) {
        doi = cleanDOI(collection[i]?.published);
        if (doi) break;
      }
      return doi ? [{ doi, title: "Published PDF" }] : [];
    } else if (server === "chemrxiv") {
      const arxivID = this.preprintURL.match(/\/(?<arxivID>[\da-f]+)$/)?.groups
        ?.arxivID;
      if (!arxivID) return [];
      const apiURL = `https://chemrxiv.org/engage/chemrxiv/public-api/v1/items/${arxivID}`;
      const json = await this.fetch.fetchJSON(apiURL);
      const doi = cleanDOI(json.vor?.vorDoi);
      return doi ? [{ doi, title: "Published PDF" }] : [];
    } else {
      return [];
    }
  }

  /**
   * Look up the published DOI on OpenAlex by the preprint's DOI. OpenAlex
   * merges preprints with their published versions into a single Work, so
   * even renamed journal articles resolve without a title search.
   */
  async openAlex(): Promise<PaperIdentifier[]> {
    const preprintDOI = this.preprintDOI;
    if (!preprintDOI) return [];
    const encodedDOI = preprintDOI.split("/").map(encodeURIComponent).join("/");
    const apiURL = `https://api.openalex.org/works/https://doi.org/${encodedDOI}?select=doi,type`;
    let json: { doi?: unknown; type?: unknown };
    try {
      json = await this.fetch.fetchJSON<{ doi?: unknown; type?: unknown }>(
        apiURL,
      );
    } catch (e) {
      const err =
        e && typeof e === "object"
          ? (e as { status?: unknown; xmlhttp?: { status?: unknown } })
          : undefined;
      if (err?.status === 404 || err?.xmlhttp?.status === 404) return [];
      throw e;
    }
    const ignoredTypes = new Set([
      "preprint",
      "dataset",
      "erratum",
      "retraction",
      "paratext",
    ]);
    if (
      typeof json?.type === "string" &&
      ignoredTypes.has(json.type.toLowerCase())
    ) {
      return [];
    }
    const doi = cleanDOI(json?.doi);
    if (
      !doi ||
      doi.toLowerCase() === preprintDOI.toLowerCase() ||
      doi.toLowerCase().includes("arxiv")
    ) {
      return [];
    }
    return [{ doi, title: "Published PDF" }];
  }

  async semanticScholar(): Promise<PaperIdentifier[]> {
    // Currently, only searching arXiv paper on semanticScholar is supported
    if (this.preprintServer !== "arxiv") return [];
    const idMatch = this.preprintURL.match(/\/(?<arxiv>[^/]+)$/);
    if (idMatch?.groups?.arxiv === undefined) {
      return [];
    }
    const arXivID = idMatch.groups.arxiv;
    const semanticAPI = "https://api.semanticscholar.org/graph/v1/paper";
    const semanticURL = `${semanticAPI}/ARXIV:${arXivID}?fields=externalIds`;
    const semanticJSON = await this.fetch.fetchJSON(semanticURL);
    const doi = cleanDOI(semanticJSON.externalIds?.DOI);
    // Return nothing if the DOI is an arXiv DOI
    return !doi || doi.toLowerCase().includes("arxiv")
      ? []
      : [{ doi, title: "Published PDF" }];
  }

  /**
   * Shared candidate classification for title-search sources (DBLP, PubMed,
   * Crossref): exact title matches are definitive, while fuzzy title matches
   * must pass the first-author and year gates before surfacing as tentative.
   */
  private evaluateCandidate(
    record: CandidateRecord,
    match = evaluateTitlePair(this.title, record.title),
  ): PaperIdentifier | undefined {
    if (match.kind === "reject") return undefined;
    if (match.kind === "exact") {
      const context = [record.publication, record.year]
        .filter(Boolean)
        .join(" ");
      ztoolkit.log(
        `${record.source} matched ${record.label}${
          context ? ` (${context})` : ""
        } via ${importLabel(record.importId)}`,
      );
      return { ...record.importId, title: "Published PDF" };
    }
    const gateReason = fuzzyGateReason(
      this.firstAuthor,
      this.preprintYear,
      record.firstAuthor,
      record.year,
    );
    if (gateReason) {
      ztoolkit.log(
        `${record.source}: fuzzy candidate ${record.label} rejected (${gateReason})`,
      );
      return undefined;
    }
    return {
      ...record.importId,
      title: "Published PDF",
      tentative: true,
      candidate: {
        source: record.source,
        candidateTitle: record.title,
        publication: record.publication,
        year: record.year === undefined ? undefined : String(record.year),
        score: match.score,
        url: record.reviewUrl,
      },
    };
  }

  async dblp(): Promise<PaperIdentifier[]> {
    // Well, CS guys won't use preprint servers other than arXiv
    if (this.preprintServer !== "arxiv") return [];
    const dblpAPI = "https://dblp.org/search/publ/api";
    // DBLP sends at most 100 hits per query, ordered by year descending.
    // A title-only query for a popular paper can match hundreds of records
    // and even homonymous titles by other authors, so narrow the search with
    // the first author whenever the item has one.
    const query = this.firstAuthor
      ? `${this.title} ${this.firstAuthor}`
      : this.title;
    ztoolkit.log(`DBLP query: ${query}`);
    const dblpURL = `${dblpAPI}?q=${encodeURIComponent(query)}&format=json&h=100`;
    const json = await this.fetch.fetchJSON<{
      result?: { hits?: { hit?: Array<{ info?: DBLPHitInfo }> } };
    }>(dblpURL);
    const hits = json?.result?.hits?.hit ?? [];
    ztoolkit.log(`DBLP returned ${hits.length} hits`);
    return hits
      .map((hit) => this.toDBLPCandidate(hit?.info))
      .filter((c): c is PaperIdentifier => c !== undefined);
  }

  /**
   * The importable published identifier of a DBLP record: its DOI when it
   * has a real one, otherwise its best page URL. Records whose page only
   * points back at arXiv are skipped, and OpenReview pages are rewritten to
   * the DBLP BibTeX view, which is importable where the script-only page is
   * not. Shared by the exact and fuzzy paths; undefined when the record has
   * nothing importable.
   */
  private resolveDBLPImport(info: DBLPHitInfo): PaperTarget | undefined {
    const doi = cleanDOI(info.doi);
    if (doi && !doi.toLowerCase().includes("arxiv")) {
      return { doi };
    }
    let url = info.ee || info.url;
    if (!url) return undefined;
    const host = safeHost(url);
    if (!host) return undefined; // malformed URL: skip this record
    if (host === "arxiv.org" || host.endsWith(".arxiv.org")) {
      ztoolkit.log(`DBLP: skipping arXiv-hosted record ${info.key}`);
      return undefined;
    }
    // openreview.net serves a script-only page behind an anti-bot
    // challenge, impossible to import headlessly; import from the BibTeX
    // view of the DBLP record itself instead.
    if (host === "openreview.net" || host.endsWith(".openreview.net")) {
      url = `https://dblp.org/rec/${info.key}.html?view=bibtex`;
    }
    return { url };
  }

  /** One candidate per DBLP hit: definitive on an exact title, tentative on a fuzzy one. */
  private toDBLPCandidate(
    info: DBLPHitInfo | undefined,
  ): PaperIdentifier | undefined {
    if (!info || typeof info.title !== "string") return undefined;
    const match = evaluateTitlePair(this.title, info.title);
    if (match.kind === "reject") return undefined;
    // Ignore this DBLP entry if it belongs to CoRR. See also #14
    if (info.venue === "CoRR") {
      ztoolkit.log(`DBLP: skipping CoRR record ${info.key}`);
      return undefined;
    }
    const importId = this.resolveDBLPImport(info);
    if (!importId) return undefined;
    const dblpAuthors = info.authors?.author;
    const firstAuthor = Array.isArray(dblpAuthors)
      ? dblpAuthors[0]?.text
      : dblpAuthors?.text;
    return this.evaluateCandidate(
      {
        source: "DBLP",
        label: info.key ?? "(unknown)",
        title: info.title,
        importId,
        firstAuthor,
        year: info.year,
        publication: info.venue,
        // Human-review link: the publisher page or the DBLP record page,
        // falling back to the DOI resolver when the record has no page.
        // Independent of the import URL, which may be rewritten to DBLP's
        // BibTeX view for OpenReview imports.
        reviewUrl:
          info.ee ||
          info.url ||
          (importId.doi ? `https://doi.org/${importId.doi}` : undefined),
      },
      match,
    );
  }

  async pubMed(): Promise<PaperIdentifier[]> {
    const pubMedSearchAPI =
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed";
    // Exclude preprints (NIH Preprint Pilot) so PubMed only returns
    // published records.
    const term = `(${this.title}) NOT preprint[pt]`;
    const pubMedSearchURL = `${pubMedSearchAPI}&term=${encodeURIComponent(term)}&retmode=json`;
    const searchJson = await this.fetch.fetchJSON<{
      esearchresult?: { idlist?: string[] };
    }>(pubMedSearchURL);
    const idList = searchJson?.esearchresult?.idlist ?? [];
    if (idList.length === 0) return [];
    // Relevance ranking is not perfect, so check several candidates instead
    // of only the first hit.
    const paperIds = idList.slice(0, PUBMED_CANDIDATE_LIMIT);
    const pubMedPaperAPI =
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed";
    const pubMedPaperURL = `${pubMedPaperAPI}&id=${paperIds.join(",")}&retmode=json`;
    const paperJson = await this.fetch.fetchJSON<{
      result?: Record<string, PubMedPaper>;
    }>(pubMedPaperURL);
    return paperIds
      .map((paperId) =>
        this.toPubMedCandidate(paperJson?.result?.[paperId], paperId),
      )
      .filter((c): c is PaperIdentifier => c !== undefined);
  }

  /** One candidate per PubMed record: definitive on an exact title, tentative on a fuzzy one. */
  private toPubMedCandidate(
    info: PubMedPaper | undefined,
    paperId: string,
  ): PaperIdentifier | undefined {
    if (!info || typeof info.title !== "string") return undefined;
    const doi = pubmedDOI(info);
    if (!doi) return undefined;
    return this.evaluateCandidate({
      source: "PubMed",
      label: paperId,
      title: info.title,
      importId: { doi },
      firstAuthor: info.authors?.[0]?.name,
      year: info.pubdate,
      publication: info.fulljournalname,
      // PubMed's abstract page is free to view and lets the user verify
      // the title, authors, and journal before confirming the match.
      reviewUrl: `https://pubmed.ncbi.nlm.nih.gov/${paperId}/`,
    });
  }

  async crossref(): Promise<PaperIdentifier[]> {
    // The source is a normal toggle (`updateSource.crossref`). A contact
    // email is optional but recommended: when set it routes requests into
    // Crossref's "polite pool" as a `mailto` query parameter. Zotero's own
    // Crossref translator passes the address the same way, so this finder
    // stays on the URL-only Fetcher seam (no header plumbing).
    const params = new URLSearchParams({
      "query.title": this.title,
      rows: String(CROSSREF_CANDIDATE_LIMIT),
      select: "DOI,title,author,issued,container-title",
      filter: CROSSREF_PUBLISHED_TYPES_FILTER,
    });
    const email = getPref("updateSource.crossref.email").trim();
    if (email) params.set("mailto", email);
    // A title-only query can rank homonymous works by other authors above
    // the target, so narrow with the first author whenever available.
    if (this.firstAuthor) params.set("query.author", this.firstAuthor);
    ztoolkit.log(
      `Crossref query: ${this.firstAuthor ? `${this.title} ${this.firstAuthor}` : this.title}`,
    );
    const url = `https://api.crossref.org/works?${params}`;
    const json = await this.fetch.fetchJSON<{
      message?: { items?: CrossrefWork[] };
    }>(url);
    const works = json?.message?.items ?? [];
    return works
      .map((work) => this.toCrossrefCandidate(work))
      .filter((c): c is PaperIdentifier => c !== undefined);
  }

  /** One candidate per Crossref work: definitive on an exact title, tentative on a fuzzy one. */
  private toCrossrefCandidate(work: CrossrefWork): PaperIdentifier | undefined {
    const title = work.title?.[0];
    const doi = cleanDOI(work.DOI);
    if (typeof title !== "string" || !doi) return undefined;
    return this.evaluateCandidate({
      source: "Crossref",
      label: doi,
      title,
      importId: { doi },
      firstAuthor: work.author?.[0]?.family,
      year: work.issued?.["date-parts"]?.[0]?.[0],
      publication: work["container-title"]?.[0],
      // The DOI resolver page lets the user verify the title, authors,
      // and journal before confirming the match.
      reviewUrl: `https://doi.org/${doi}`,
    });
  }

  async arXivPDF(): Promise<ArXivPaperIdentifier | undefined> {
    if (this.preprintServer !== "arxiv") return undefined;
    // Having a local PDF does not mean we can extract version from it.
    // We skip updating if we fail to extract version, but we will try to
    // download a version if there is no local PDF.
    const pdfTexts: string[] = [];
    for (const attachmentID of this.item.getAttachments()) {
      const attachment = await Zotero.Items.getAsync(attachmentID);
      if (!attachment || !attachment.isPDFAttachment()) continue;
      const fullText = await Zotero.PDFWorker.getFullText(attachmentID, 1);
      pdfTexts.push(fullText.text);
    }
    const { hasPDF, version: localVersion } = localarXivVersion(pdfTexts);
    ztoolkit.log(`Current arXiv version: ${localVersion}`);
    if (hasPDF && localVersion === 0) return undefined;
    const htmlContent = await this.fetchArXivHTML();
    const onlineVersion = extractOnlineVersion(htmlContent);
    if (onlineVersion === undefined) return undefined;
    if (hasPDF && onlineVersion <= localVersion) return undefined;
    const pdfUrl = extractArXivPDFURL(htmlContent);
    if (!pdfUrl) return undefined;
    return {
      url: this.preprintURL,
      pdfUrl,
      title: `arXiv v${onlineVersion} PDF`,
    };
  }
}
