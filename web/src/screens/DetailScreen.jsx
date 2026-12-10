import { useState, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { fetchFullDetails, extractDoi } from '../lib/pubmedApi';
import { fetchAISummary, fetchAISummaryFromFullText, importWebSource } from '../lib/aiApi';
import { isWebSourceUrl } from '../lib/webSource';
import { buildVancouverReference, getJournalQuartile, classifyPublicationType } from '../lib/format';
import { isAiEnabled } from '../lib/storage';
import { getAllPapers, addPaper, putPaper, deletePaper, findMatchingPaper } from '../lib/db';
import { BookmarkIcon, ExternalLinkIcon, SparklesIcon, ChevronDown, ChevronLeftIcon } from '../components/Icon';

const QUARTILE_VAR = { Q1: 'var(--q1)', Q2: 'var(--q2)', Q3: 'var(--q3)', Q4: 'var(--q4)' };

export default function DetailScreen() {
  const { state } = useLocation();
  const navigate = useNavigate();
  const trial = state?.trial;
  // A saved web page (newsletter article, guideline...) has no registry record
  // to fetch; its details live only in the saved copy.
  const isWebSource = !!trial && !trial.pubmedId && !trial.crossrefDetails && isWebSourceUrl(trial.url);
  // Without a PubMed or CrossRef record to fetch, the saved copy (a web page,
  // an imported file, a legacy spreadsheet row) is the only source of the
  // reference.
  const hasRegistryRecord = !!trial && (!!trial.pubmedId || !!trial.crossrefDetails);

  const [details, setDetails] = useState(null);
  const [detailsLoading, setDetailsLoading] = useState(true);
  const [savedPaper, setSavedPaper] = useState(null);
  // Kept after an unsave, so re-saving a web source doesn't lose the details
  // that were checked when it was imported.
  const [storedRecord, setStoredRecord] = useState(null);
  const [abstractExpanded, setAbstractExpanded] = useState(false);

  const [aiSummary, setAiSummary] = useState(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState(null);
  // What a summary drafted without an abstract was based on, shown beneath it.
  const [aiNote, setAiNote] = useState(null);

  useEffect(() => {
    if (!trial) {
      navigate('/search', { replace: true });
      return;
    }
    let cancelled = false;
    (async () => {
      let fetchedDetails = {};
      if (trial.pubmedId) {
        try {
          fetchedDetails = await fetchFullDetails(trial.pubmedId);
        } catch {
          fetchedDetails = {};
        }
      } else if (trial.crossrefDetails) {
        // Resolved via CrossRef only — no PMID, so there's
        // nothing further to fetch from PubMed; use what CrossRef gave us.
        fetchedDetails = trial.crossrefDetails;
      }
      if (cancelled) return;
      setDetails(fetchedDetails);
      setDetailsLoading(false);

      const url = trial.pubmedId ? `https://pubmed.ncbi.nlm.nih.gov/${trial.pubmedId}/` : trial.url;
      const papers = await getAllPapers();
      if (cancelled) return;
      const match = trial.savedPaperId != null
        ? papers.find(p => p.id === trial.savedPaperId) || null
        : findMatchingPaper(papers, { url });
      if (match) {
        setSavedPaper(match);
        setStoredRecord(match);
        if (match.oneLineSummary || match.fullSummary || match.subject) {
          setAiSummary({
            subject: match.subject,
            oneLineSummary: match.oneLineSummary,
            fullSummary: match.fullSummary,
            tags: match.tags || [],
          });
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trial?.id]);

  if (!trial) return null;

  const toggleSave = async () => {
    if (savedPaper) {
      await deletePaper(savedPaper.id);
      setSavedPaper(null);
      return;
    }
    const paper = !hasRegistryRecord && storedRecord ? {
      title: storedRecord.title,
      reference: storedRecord.reference,
      journal: storedRecord.journal,
      paperType: storedRecord.paperType,
      url: storedRecord.url,
      year: storedRecord.year,
      subject: aiSummary?.subject || '',
      abstract: storedRecord.abstract || '',
      dateEntered: new Date().toISOString(),
      oneLineSummary: aiSummary?.oneLineSummary || '',
      fullSummary: aiSummary?.fullSummary || '',
      tags: aiSummary?.tags || [],
    } : {
      title: trial.title,
      reference: buildVancouverReference(trial, details || {}),
      journal: trial.journal || details?.journal || '',
      paperType: classifyPublicationType(details?.pubTypes),
      url: trial.pubmedId ? `https://pubmed.ncbi.nlm.nih.gov/${trial.pubmedId}/` : (trial.url || ''),
      year: trial.pubdate ? trial.pubdate.split(' ')[0] : '',
      subject: aiSummary?.subject || '',
      abstract: details?.abstract || '',
      dateEntered: new Date().toISOString(),
      oneLineSummary: aiSummary?.oneLineSummary || '',
      fullSummary: aiSummary?.fullSummary || '',
      tags: aiSummary?.tags || [],
    };
    const id = await addPaper(paper);
    setSavedPaper({ ...paper, id });
  };

  const handleSummarise = async () => {
    setAiLoading(true);
    setAiError(null);
    setAiNote(null);
    try {
      let summary;
      if (isWebSource) {
        // A web source is re-read rather than summarised from an abstract it
        // doesn't have.
        summary = (await importWebSource(trial.url)).summary;
      } else if (fullTextUrl) {
        try {
          summary = await fetchAISummaryFromFullText(trial, fullTextUrl);
          setAiNote('This article has no abstract, so this summary was drafted from its full text.');
        } catch (e) {
          summary = await fetchAISummary(trial, '');
          setAiNote(`Couldn't read the full text: ${e.message} This summary is based on the title only, so treat it with caution.`);
        }
      } else {
        summary = await fetchAISummary(trial, details?.abstract);
      }
      setAiSummary(summary);
      if (savedPaper) {
        const updated = { ...savedPaper, ...summary };
        await putPaper(updated);
        setSavedPaper(updated);
      }
    } catch (e) {
      setAiError('Failed to generate summary: ' + e.message);
    } finally {
      setAiLoading(false);
    }
  };

  const reference = !hasRegistryRecord && storedRecord?.reference
    ? storedRecord.reference
    : details ? buildVancouverReference(trial, details) : null;
  // A summary drafted from a file (or a record with nothing but a title) can't
  // be redone here; the title alone would make a worse one.
  const canRegenerate = hasRegistryRecord || isWebSource || !!details?.abstract;
  // PubMed gives the DOI as "doi: 10..." (sometimes after a "pii:"), CrossRef
  // bare; extractDoi copes with both.
  const doi = extractDoi(details?.doi);
  const fullTextLink = doi ? `https://doi.org/${doi}` : null;
  // A registry record with no abstract is summarised from its full text
  // instead, when there's a DOI to find it by.
  const fullTextUrl = hasRegistryRecord && !detailsLoading && !details?.abstract ? fullTextLink : null;
  const studyLink = trial.pubmedId ? `https://pubmed.ncbi.nlm.nih.gov/${trial.pubmedId}/` : trial.url;
  const journal = trial.journal || details?.journal;
  const pubdate = trial.pubdate || details?.pubdate;
  const quartile = trial.quartile || (details ? getJournalQuartile(details.journal) : null);

  return (
    <div>
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => navigate(-1)}
        style={{ marginBottom: 8, paddingLeft: 0 }}
      >
        <ChevronLeftIcon width={16} height={16} />
        Back
      </button>

      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 8 }}>
        <h1 style={{ flex: 1, fontSize: 19, fontWeight: 700, lineHeight: 1.4, margin: 0 }}>{trial.title}</h1>
        <button type="button" onClick={toggleSave} aria-label="Save to library" style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4 }}>
          <BookmarkIcon filled={!!savedPaper} width={26} height={26} style={{ color: savedPaper ? 'var(--teal)' : 'var(--muted)' }} />
        </button>
      </div>

      <p className="hint" style={{ fontStyle: 'italic', marginBottom: 8 }}>{journal} · {pubdate}</p>
      {trial.notInPubmed && (
        <div style={{ background: 'var(--warning-soft)', borderLeft: '3px solid var(--warning)', padding: 10, borderRadius: 8, marginBottom: 8 }}>
          <p className="hint" style={{ margin: 0 }}>Not indexed in PubMed — details resolved via CrossRef.</p>
        </div>
      )}
      {quartile && (
        <span
          className="badge"
          style={{ color: QUARTILE_VAR[quartile], borderColor: QUARTILE_VAR[quartile], marginBottom: 4 }}
        >
          {quartile} Journal
        </span>
      )}

      <div className="divider" />

      <p className="section-title">📎 Reference</p>
      {detailsLoading ? (
        <div className="spinner" />
      ) : (
        <div style={{ background: 'var(--warning-soft)', borderLeft: '3px solid var(--warning)', padding: 14, borderRadius: 8, marginBottom: 8 }}>
          <p style={{ fontStyle: 'italic', margin: 0, lineHeight: 1.5 }}>{reference}</p>
          {details?.doi && <p className="hint" style={{ marginTop: 6 }}>{details.doi}</p>}
        </div>
      )}
      {studyLink && (
      <a href={studyLink} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 0' }}>
        <ExternalLinkIcon width={16} height={16} />
        {trial.pubmedId ? 'View on PubMed' : 'View source'}
      </a>
      )}

      {!(!hasRegistryRecord && !details?.abstract) && (
        <>
      <div className="divider" />

      <p className="section-title">📄 Abstract</p>
      {detailsLoading ? (
        <div className="spinner" />
      ) : (
        <div>
          <p
            style={{
              margin: 0,
              lineHeight: 1.6,
              overflow: 'hidden',
              display: '-webkit-box',
              WebkitBoxOrient: 'vertical',
              WebkitLineClamp: abstractExpanded ? 'unset' : 5,
            }}
          >
            {details?.abstract || (trial.pubmedId
              ? 'PubMed has no abstract for this article. Usually that is because none was published, as is common for editorials, letters and guideline summaries.'
              : 'CrossRef has no abstract for this article.')}
          </p>
          {!details?.abstract && fullTextLink && (
            <>
              <a href={fullTextLink} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 0' }}>
                <ExternalLinkIcon width={16} height={16} />
                Read the full text
              </a>
              {isAiEnabled() && (
                <p className="hint" style={{ margin: 0 }}>The AI summary will read the full text instead, if it is free to read.</p>
              )}
            </>
          )}
          {details?.abstract && (
            <button type="button" className="btn btn-ghost" onClick={() => setAbstractExpanded(e => !e)}>
              {abstractExpanded ? 'Show less' : 'Show more'}
              <ChevronDown width={14} height={14} style={{ transform: abstractExpanded ? 'rotate(180deg)' : 'none' }} />
            </button>
          )}
        </div>
      )}
        </>
      )}

      <div className="divider" />

      <p className="section-title"><SparklesIcon width={16} height={16} /> AI Clinical Summary</p>

      {!aiSummary && !aiLoading && isAiEnabled() && (
        // Waits for the abstract: a summary started before it arrives is
        // drafted from the title alone, and skips reading the full text.
        <button type="button" className="btn btn-outline" onClick={handleSummarise} disabled={detailsLoading}>
          Generate AI Summary
        </button>
      )}

      {!aiSummary && !aiLoading && !isAiEnabled() && (
        <p className="hint">Enable AI features in Settings to generate a summary for this paper.</p>
      )}

      {aiLoading && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 0' }}>
          <div className="spinner" />
          <span className="hint">
            {isWebSource ? 'Re-reading the page...' : fullTextUrl ? 'Reading the full text...' : 'Generating clinical summary...'}
          </span>
        </div>
      )}

      {aiError && <p className="error-text" style={{ marginTop: 8 }}>{aiError}</p>}

      {aiSummary && (
        <div>
          <div className="card section" style={{ background: '#f3eefb' }}>
            <p style={{ fontSize: 10, fontWeight: 800, letterSpacing: 1, color: 'var(--muted)', margin: '0 0 6px' }}>SUBJECT AREA</p>
            <p style={{ margin: 0, fontWeight: 600, color: '#6a3fa0' }}>{aiSummary.subject}</p>
          </div>

          <div className="card section" style={{ background: 'var(--success-soft)' }}>
            <p style={{ fontSize: 10, fontWeight: 800, letterSpacing: 1, color: 'var(--muted)', margin: '0 0 6px' }}>ONE SENTENCE SUMMARY</p>
            <p style={{ margin: 0, fontWeight: 600, color: '#176b4d' }}>{aiSummary.oneLineSummary}</p>
          </div>

          {aiSummary.tags?.length > 0 && (
            <div className="chips section">
              {aiSummary.tags.map((tag, i) => (
                <span key={i} className="badge" style={{ color: 'var(--teal)', borderColor: 'var(--teal)', background: 'var(--pale)' }}>
                  {tag}
                </span>
              ))}
            </div>
          )}

          <div className="card section" style={{ background: 'var(--pale)' }}>
            <p style={{ fontSize: 10, fontWeight: 800, letterSpacing: 1, color: 'var(--muted)', margin: '0 0 6px' }}>FULL SUMMARY</p>
            <p style={{ margin: 0, lineHeight: 1.6, color: 'var(--teal)' }}>{aiSummary.fullSummary}</p>
          </div>

          {aiNote && <p className="hint" style={{ marginTop: 0 }}>{aiNote}</p>}

          {isAiEnabled() && (
            <div style={{ textAlign: 'right' }}>
              {canRegenerate ? (
                <button type="button" className="btn btn-ghost" onClick={handleSummarise}>↺ Regenerate</button>
              ) : (
                <p className="hint">There's no abstract or web page to regenerate from — import the source again instead.</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
