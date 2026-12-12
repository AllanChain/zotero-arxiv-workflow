import PQueue from "p-queue";
import type { Fetcher } from "@/modules/arxiv-update/fetcher";
import {
  UpdateManager,
  type UpdateManagerOptions,
} from "@/modules/arxiv-update/manager";
import type { ArXivPaperIdentifier, PaperIdentifier } from "@/types";
import { createPDFAttachment, setPluginPref } from "@test/helpers";

/** Update sources toggleable via the `updateSource.*` prefs. */
export const UPDATE_SOURCES = [
  "doi",
  "openAlex",
  "semanticScholar",
  "dblp",
  "pubmed",
  "crossref",
  "arXiv",
] as const;

/** Re-enable every update source and clear per-source credentials. */
export function resetUpdateSourcePrefs() {
  for (const source of UPDATE_SOURCES) {
    setPluginPref(`updateSource.${source}`, true);
  }
  setPluginPref("updateSource.arXiv.alwaysCheck", false);
  // `updateSource.*` also holds credentials, not just toggles; reset them all
  // so no suite has to remember the individual keys (the profile is shared).
  setPluginPref("updateSource.semanticScholar.apiKey", "");
  setPluginPref("updateSource.crossref.email", "");
}

/** A preprint item whose URL points at a known preprint server. */
export async function createPreprintItem(
  url = "https://arxiv.org/abs/1234.5678",
  options: {
    title?: string;
    authorLastName?: string;
    date?: string;
    doi?: string;
  } = {},
) {
  const item = new Zotero.Item("preprint");
  item.setField("title", options.title ?? "Test paper");
  item.setField("url", url);
  if (options.date) item.setField("date", options.date);
  if (options.doi) item.setField("DOI", options.doi);
  await item.saveTx();
  if (options.authorLastName) {
    item.setCreator(0, {
      firstName: "Jane",
      lastName: options.authorLastName,
      creatorType: "author",
    });
    await item.saveTx();
  }
  return item;
}

// Records every request so tests can assert on which finders ran and in
// what order, while stubbing the response bodies.
export function createFetcher(
  handlers: {
    fetchText?: (url: string) => string | Promise<string>;
    fetchJSON?: (url: string) => unknown | Promise<unknown>;
    request?: (url: string) => XMLHttpRequest | Promise<XMLHttpRequest>;
  } = {},
) {
  const calls: Array<{ type: "text" | "json" | "request"; url: string }> = [];
  const fetcher: Fetcher = {
    fetchText: async (url) => {
      calls.push({ type: "text", url });
      return handlers.fetchText ? handlers.fetchText(url) : "";
    },
    fetchJSON: async <T = any>(url: string) => {
      calls.push({ type: "json", url });
      return (handlers.fetchJSON ? handlers.fetchJSON(url) : {}) as T;
    },
    // A raw request only happens when a test opts in with `request`; without
    // one it means a missing `createItem` stub, so fail loudly.
    request: async (url) => {
      calls.push({ type: "request", url });
      if (!handlers.request) {
        throw new Error(`unexpected raw request in test: ${url}`);
      }
      return handlers.request(url);
    },
  };
  return { fetcher, calls };
}

// A DBLP hit that fuzzy-matches the SOAP fixture preprint below (same first
// author "Vyas", same year, an extended title that still scores >= the fuzzy
// threshold).
export function createDBLPFuzzyHit(overrides: Record<string, unknown> = {}) {
  return {
    info: {
      key: "conf/iclr/Vyas24",
      title:
        "SOAP: Improving and Stabilizing Shampoo using Adam for Language Modeling",
      venue: "ICLR",
      year: "2024",
      doi: "10.5555/soap-example",
      authors: { author: { text: "Nikhil Vyas 0001" } },
      ...overrides,
    },
  };
}

// A Crossref work that fuzzy-matches the SOAP fixture preprint below (same
// first author family "Vyas", same year, an extended title that still scores
// >= the fuzzy threshold). Mirrors `createDBLPFuzzyHit()`.
export function createCrossrefFuzzyHit(
  overrides: Record<string, unknown> = {},
) {
  return {
    DOI: "10.5555/soap-crossref",
    title: [
      "SOAP: Improving and Stabilizing Shampoo using Adam for Language Modeling",
    ],
    author: [{ family: "Vyas", given: "Nikhil" }],
    issued: { "date-parts": [[2024]] },
    "container-title": ["Journal of Machine Learning Research"],
    ...overrides,
  };
}

/** The SOAP preprint fixture; fuzzy-matches `createDBLPFuzzyHit()`. */
export async function createSOAPPreprint(
  url = "https://arxiv.org/abs/2409.11321",
  options: { date?: string } = {},
) {
  return createPreprintItem(url, {
    title: "SOAP: Improving and Stabilizing Shampoo using Adam",
    authorLastName: "Vyas",
    ...(options.date ? { date: options.date } : {}),
  });
}

// Offline stand-in for the translator-based import: builds a real journal
// item in the library from the identifier the finder located.
export async function createJournalItem(
  paper: PaperIdentifier,
): Promise<Zotero.Item | false> {
  const item = new Zotero.Item("journalArticle");
  item.setField("title", "Published title");
  if (paper.doi) item.setField("DOI", paper.doi);
  if (paper.url) item.setField("url", paper.url);
  await item.saveTx();
  return item;
}

// Narrow Zotero.Items.getAsync (Promise<Item | false>) so merged items can be
// inspected without casts; fails loudly if the item vanished.
export async function getItem(id: number): Promise<Zotero.Item> {
  const item = await Zotero.Items.getAsync(id);
  if (!item) throw new Error(`item ${id} not found`);
  return item;
}

// Offline stand-in for downloading an arXiv PDF: creates a local PDF
// attachment on the target item without touching the network.
export async function stubDownloadArXivPDF(
  targetItem: Zotero.Item,
  arxiv: ArXivPaperIdentifier,
): Promise<Zotero.Item | false> {
  return createPDFAttachment(targetItem, {
    path: "/tmp/arxiv.pdf",
    title: arxiv.title,
    url: arxiv.pdfUrl,
  });
}

// An UpdateManager whose queue really executes tasks, with the network seams
// injected so the whole update pipeline runs without real requests.
export function createUpdateManager(overrides: {
  fetcher: Fetcher;
  createItem?: UpdateManagerOptions["createItem"];
  downloadArXivPDF?: UpdateManagerOptions["downloadArXivPDF"];
}) {
  const queue = new PQueue({ concurrency: 1 });
  const manager = new UpdateManager(queue, {
    fetcher: overrides.fetcher,
    createItem: overrides.createItem ?? createJournalItem,
    downloadArXivPDF: overrides.downloadArXivPDF ?? stubDownloadArXivPDF,
  });
  return { queue, manager };
}
