import { STUDY_TYPES } from './constants';
import { decodeHtmlEntities, getJournalQuartile } from './format';

// NCBI caps unauthenticated traffic at ~3 req/sec. A throttled response omits
// the CORS header entirely, which browsers then surface as an opaque "blocked
// by CORS policy" error instead of a rate-limit one. This queue serializes
// every eutils call with a minimum gap so normal use (and even fast clicking
// through search -> detail) never bursts past that limit.
let eutilsQueue = Promise.resolve();
let lastEutilsCall = 0;
const EUTILS_MIN_GAP_MS = 350;

function fetchEutilsOnce(url) {
  const result = eutilsQueue.then(async () => {
    const wait = Math.max(0, EUTILS_MIN_GAP_MS - (Date.now() - lastEutilsCall));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastEutilsCall = Date.now();
    return fetch(url);
  });
  eutilsQueue = result.catch(() => {});
  return result;
}

// fetch() itself rejecting (as opposed to resolving with a non-2xx response)
// means the request never completed at all — offline, DNS, or exactly the
// rate-limit/CORS case above. That is often gone half a second later, so one
// retry absorbs it rather than surfacing the browser's own opaque "Failed to
// fetch" to a clinician mid-search. It still goes through the same serialized
// queue, so the retry can't itself burst past the rate limit.
const EUTILS_RETRY_DELAY_MS = 800;

async function fetchEutils(url) {
  try {
    return await fetchEutilsOnce(url);
  } catch {
    await new Promise(r => setTimeout(r, EUTILS_RETRY_DELAY_MS));
    try {
      return await fetchEutilsOnce(url);
    } catch {
      throw new Error('Could not reach PubMed. Check your connection and try again.');
    }
  }
}

function getDateFilter(range) {
  const now = new Date();
  if (range === 'Last Month') {
    const d = new Date(now);
    d.setMonth(d.getMonth() - 1);
    return `&datetype=pdat&mindate=${d.toISOString().split('T')[0]}&maxdate=${now.toISOString().split('T')[0]}`;
  }
  if (range === 'Last Year') {
    const d = new Date(now);
    d.setFullYear(d.getFullYear() - 1);
    return `&datetype=pdat&mindate=${d.toISOString().split('T')[0]}&maxdate=${now.toISOString().split('T')[0]}`;
  }
  if (range === 'Last 5 Years') {
    const d = new Date(now);
    d.setFullYear(d.getFullYear() - 5);
    return `&datetype=pdat&mindate=${d.toISOString().split('T')[0]}&maxdate=${now.toISOString().split('T')[0]}`;
  }
  return '';
}

export function buildPubmedSearchTerm(query, selectedStudyTypes, medlineOnly) {
  const allTypeIds = STUDY_TYPES.map(t => t.id);
  const isAllSelected = selectedStudyTypes.length === allTypeIds.length;

  let term = query + ' AND (anaesthesia OR anesthesia OR "critical care")';

  if (!isAllSelected && selectedStudyTypes.length > 0) {
    const pts = [];
    selectedStudyTypes.forEach(id => {
      const type = STUDY_TYPES.find(t => t.id === id);
      if (type && type.pubmedPt.length > 0) pts.push(...type.pubmedPt);
    });
    if (pts.length > 0) term += ' AND (' + pts.join(' OR ') + ')';
  }

  if (medlineOnly) term += ' AND medline[sb]';

  return term;
}

// Turns a list of PMIDs into the app's "trial" result shape (esummary metadata
// + efetch keywords). Shared by the filtered search and by smart-search
// resolution so both flows produce identical, interchangeable trial objects.
export async function pmidsToTrials(ids) {
  if (ids.length === 0) return [];

  const summaryRes = await fetchEutils(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json`);
  const efetchRes = await fetchEutils(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${ids.join(',')}&retmode=xml&rettype=abstract`);

  const summaryData = await summaryRes.json();
  const xmlText = await efetchRes.text();

  const keywordMap = {};
  const articles = xmlText.match(/<PubmedArticle>[\s\S]*?<\/PubmedArticle>/g) || [];
  articles.forEach(article => {
    const pmidMatch = article.match(/<PMID[^>]*>(\d+)<\/PMID>/);
    if (!pmidMatch) return;
    const pmid = pmidMatch[1];
    const kwMatches = article.match(/<Keyword[^>]*>([\s\S]*?)<\/Keyword>/g) || [];
    keywordMap[pmid] = kwMatches.map(kw => kw.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
  });

  return ids.map(id => {
    const art = summaryData.result?.[id];
    // esummary answers for an unknown PMID with an `error` record rather than
    // omitting it, so both cases have to be dropped.
    if (!art || art.error) return null;
    return {
      id: `pubmed-${id}`,
      pubmedId: id,
      title: decodeHtmlEntities(art.title),
      journal: art.fulljournalname,
      pubdate: art.pubdate,
      source: 'PubMed',
      keywords: keywordMap[id] || [],
      quartile: getJournalQuartile(art.fulljournalname),
      mesh: art.meshheadinglist || [],
    };
  }).filter(Boolean);
}

export async function fetchPubMed(query, filters) {
  const dateFilter = getDateFilter(filters.dateRange);
  const searchTerm = buildPubmedSearchTerm(query, filters.studyTypes, filters.medlineOnly);

  const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(searchTerm)}&retmax=20&retmode=json${dateFilter}`;
  const searchRes = await fetchEutils(searchUrl);
  const searchData = await searchRes.json();
  const ids = searchData.esearchresult?.idlist || [];
  if (ids.length === 0) return [];

  const resultsRaw = await pmidsToTrials(ids);

  let filtered = resultsRaw;
  if (filters.minQuartile && filters.minQuartile !== 'Any') {
    const order = { Q1: 1, Q2: 2, Q3: 3, Q4: 4 };
    filtered = resultsRaw.filter(r => r.quartile && order[r.quartile] <= order[filters.minQuartile]);
  }

  return filtered;
}

// Matches a bare DOI, or one prefixed with a doi.org URL or "doi:" label.
const DOI_PATTERN = /^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\/\S+$/i;

// Returns the bare DOI (prefix stripped) if the input looks like a DOI, else null.
export function parseDoi(input) {
  const trimmed = (input || '').trim();
  if (!DOI_PATTERN.test(trimmed)) return null;
  return trimmed.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
}

// Finds a DOI embedded in longer text (a pasted reference usually ends in one).
// Looking that DOI up beats fuzzy-matching the reference text around it.
const EMBEDDED_DOI_PATTERN = /\b10\.\d{4,9}\/[^\s"'<>]+/;

export function extractDoi(text) {
  const match = (text || '').match(EMBEDDED_DOI_PATTERN);
  if (!match) return null;
  // Some publisher links run the title straight on after the DOI with a tilde
  // (Ovid: .../fulltext/10.1213/ane.0000000000007816~fifth-consensus-...).
  // Real DOIs essentially never contain one, so everything from it is a slug.
  let doi = match[0].split('~')[0];
  // Trim sentence punctuation the reference put after the DOI, and a closing
  // bracket that belongs to the surrounding text rather than the DOI itself.
  doi = doi.replace(/[.,;:]+$/, '');
  if (doi.endsWith(')') && !doi.includes('(')) doi = doi.slice(0, -1);
  return doi;
}

// A bare PubMed ID, optionally labelled ("PMID: 32109013"). Bounded at 7-8
// digits so years, doses and page numbers aren't mistaken for identifiers.
const PMID_PATTERN = /^(?:pmid\s*:?\s*)?(\d{7,8})$/i;

// Returns the bare PMID if the input is one, else null.
export function parsePmid(input) {
  const match = (input || '').trim().match(PMID_PATTERN);
  return match ? match[1] : null;
}

// A PubMed article page URL (shared from the PubMed app, or a browser's share
// sheet) carries the PMID as its path segment rather than as bare digits, so
// parsePmid's whole-string match misses it. Covers both the current domain
// and the pre-2018 legacy path some old links/bookmarks still use.
const PUBMED_URL_PMID_PATTERN = /(?:pubmed\.ncbi\.nlm\.nih\.gov\/|ncbi\.nlm\.nih\.gov\/pubmed\/)(\d{1,9})(?:[/?]|$)/i;

export function extractPmidFromUrl(input) {
  const match = (input || '').trim().match(PUBMED_URL_PMID_PATTERN);
  return match ? match[1] : null;
}

// A PubMed Central article URL (pmc.ncbi.nlm.nih.gov/articles/PMC123/, or the
// older ncbi.nlm.nih.gov/pmc/articles/PMC123/) or a bare "PMC123" id. PMC ids
// are a different number space from PMIDs, so they need converting first.
const PMCID_PATTERN = /^(?:pmcid\s*:?\s*)?PMC(\d{1,9})$/i;
const PMC_URL_PATTERN = /ncbi\.nlm\.nih\.gov\/(?:pmc\/)?articles\/(?:PMC)?(\d{1,9})(?:[/?#.]|$)/i;

// Returns the numeric part of a PMCID (no "PMC" prefix), else null.
export function extractPmcid(input) {
  const trimmed = (input || '').trim();
  const match = trimmed.match(PMCID_PATTERN) || trimmed.match(PMC_URL_PATTERN);
  return match ? match[1] : null;
}

// Maps a PMC id to its PMID via ELink (same eutils host and rate-limit queue as
// everything else). Returns null when the PMC record has no PubMed record.
export async function pmcidToPmid(pmcid) {
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi?dbfrom=pmc&db=pubmed&id=${pmcid}&retmode=json`;
  const res = await fetchEutils(url);
  const data = await res.json();
  const sets = data.linksets?.[0]?.linksetdbs || [];
  const link = sets.find(s => s.linkname === 'pmc_pubmed') || sets[0];
  const id = link?.links?.[0];
  return id ? String(id.id ?? id) : null;
}

// Resolves a PMID straight to a trial, or null if no such record exists.
export async function fetchTrialByPmid(pmid) {
  const [trial] = await pmidsToTrials([pmid]);
  return trial || null;
}

// PubMed's [AID] field tag matches DOIs (and other article identifiers).
export async function searchPubmedIdByDoi(doi) {
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(doi)}%5BAID%5D&retmode=json`;
  const res = await fetchEutils(url);
  const data = await res.json();
  const ids = data.esearchresult?.idlist || [];
  return ids[0] || null;
}

export async function searchPubmedByTitle(title) {
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(title)}%5BTitle%5D&retmax=5&retmode=json`;
  const res = await fetchEutils(url);
  const data = await res.json();
  return data.esearchresult?.idlist || [];
}

// PubMed's own spell checker. It knows drug names, MeSH terms and journal
// titles in a way a bundled dictionary never could, and needs no key.
export async function fetchSpellingSuggestion(term) {
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/espell.fcgi?db=pubmed&term=${encodeURIComponent(term)}`;
  const res = await fetchEutils(url);
  const xml = await res.text();
  const match = xml.match(/<CorrectedQuery>([\s\S]*?)<\/CorrectedQuery>/);
  const corrected = match ? decodeHtmlEntities(match[1]).trim() : '';
  if (!corrected) return null;
  // ESpell lower-cases and normalises spacing even when nothing is misspelled,
  // so compare loosely — otherwise it "corrects" Propofol to propofol.
  if (looseEqual(corrected, term)) return null;
  return corrected;
}

function looseEqual(a, b) {
  const normalise = t => (t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return normalise(a) === normalise(b);
}

// Last-resort fallback: the raw input as a plain PubMed term query.
export async function searchPubmedGeneral(text) {
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(text)}&retmax=5&retmode=json`;
  const res = await fetchEutils(url);
  const data = await res.json();
  return data.esearchresult?.idlist || [];
}

export async function fetchFullDetails(pubmedId) {
  const summaryRes = await fetchEutils(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${pubmedId}&retmode=json`);
  const abstractRes = await fetchEutils(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pubmedId}&retmode=xml&rettype=abstract`);

  const summaryData = await summaryRes.json();
  const art = summaryData.result?.[pubmedId];

  const xmlText = await abstractRes.text();
  let abstract = '';
  const abstractMatch = xmlText.match(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/g);
  if (abstractMatch) {
    abstract = abstractMatch
      .map(block => {
        const labelMatch = block.match(/Label="([^"]+)"/);
        const textMatch = block.match(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/);
        const label = labelMatch ? `${labelMatch[1]}: ` : '';
        const text = textMatch ? textMatch[1].replace(/<[^>]+>/g, '') : '';
        return `${label}${text}`;
      })
      .map(decodeHtmlEntities)
      .join('\n\n');
  }

  return {
    authors: art?.authors?.map(a => a.name).join(', '),
    journal: art?.fulljournalname,
    // PubMed's abbreviated journal title, which is the form Vancouver uses.
    journalAbbrev: art?.source,
    volume: art?.volume,
    issue: art?.issue,
    pages: art?.pages,
    pubdate: art?.pubdate,
    doi: art?.elocationid,
    // Raw PubMed publication types (e.g. ["Journal Article", "Review"]) —
    // classifyPublicationType() in format.js collapses these into one category.
    pubTypes: art?.pubtype || [],
    abstract,
  };
}
