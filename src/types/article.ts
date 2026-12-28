export interface Author {
  name: string;
  affiliation?: string;
  orcid?: string;
}

export interface Article {
  uid: string;
  title: string;
  abstract?: string;
  authors?: Author[];
  pubdate?: string;
  year?: number;
  source?: string;
  journal?: string;
  pmcrefcount?: number;
  citationCount?: number;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  volume?: string;
  pages?: string;
  articleids?: Array<{ idtype?: string; value?: string }>;
  pubtype?: string[];
  keywords?: string[];
  isFree?: boolean;
  openAccess?: boolean;
  openAccessUrl?: string;
  fullTextUrl?: string;
  _source: DataSource;
  /** Cross-topic synapse: topics that also cite this paper. */
  _synapseTopics?: string[];
  /** OpenAlex-derived signals used for ranking. */
  _openalexMetrics?: {
    fwci: number | null;
    citationPercentile: number | null;
    isTopCitationPercentile: boolean;
    sourceIsCore: boolean;
    issnL: string | null;
  };
  _impact?: ImpactScore;
  _teachingObjectBoost?: number;
  _semanticScore?: number;
  _quality?: QualityScore;
  _retraction?: RetractionStatus;
  _ebmScore?: number;
  _ebmLabel?: { label: string; short: string };
  /** Clinical applicability scores from PICO reranking. */
  _rerank?: {
    populationMatch?: number;
    interventionMatch?: number;
    outcomeMatch?: number;
    studyDesignScore?: number;
    overallScore?: number;
    blendedScore?: number;
    exclusionFlags?: string[];
    rationale?: string;
  };
  _isPreprint?: boolean;
  /** Eligibility route that admitted this article to the result set. */
  _eligibilityRoute?: 'concept' | 'registry' | 'curated_landmark' | 'verified_topic_link' | 'semantic_rescue' | null;
  /** Desk lane for cascade display. */
  _evidenceLane?: 'guidelines' | 'meta_analyses' | 'landmark_trials' | 'reviews' | 'supporting';
  /** Beyond the few shown ahead of the landmark trials. */
  _laneOverflow?: boolean;
  /** Rank before personalization, based on evidence/relevance signals. */
  _evidenceRank?: number;
  /** Rank after learner personalization has been applied. */
  _learningRank?: number;
  _rankMovedByLearning?: boolean;
  _rankReasons?: string[];
  /** Short “because you missed X → boosted Y” explanation for learner-visible ranking. */
  _learnerAdaptationReason?: string | null;
  _ranking?: {
    compositeScore?: number;
    archetype?: string;
    citations?: number;
    year?: number;
  };
  /** Auditable ranking decomposition (search pipeline). */
  _rankingTrace?: import('../contracts').SearchResultRanking;
  _learningBoost?: number;
  _banditArmId?: string | null;
  _decisionId?: number | null;
  _missedQuizCount?: number;
}

export type DataSource = 'pubmed' | 'semantic' | 'crossref' | 'openalex' | 'europepmc';

export interface ImpactScore {
  score: number;
  level: 'high' | 'medium' | 'low';
  factors: string[];
  citations: number;
  evidenceType: 'rct' | 'meta' | 'other';
  isRecent: boolean;
}

export interface QualityScore {
  score: number;
  grade: 'A' | 'B' | 'C' | 'D';
  factors: string[];
  signals: string[];
}

export interface RetractionStatus {
  isRetracted: boolean;
  retractionDate?: string;
  reason?: string;
  source: string;
}

export interface CitationRelation {
  source: string;
  target: string;
  direction: 'cites-target' | 'target-cites';
  contexts: string[];
  intents: string[];
  isInfluential: boolean;
}

export type TrustRating = 'HIGH' | 'MODERATE' | 'LOW' | 'VERY_LOW';

/** Structured synopsis returned by POST /api/ai/synopsis */
export interface ArticleSynopsisFields {
  takeaway: string | null;
  clinicalQuestion: string | null;
  background?: string | null;
  studyDesign: string | null;
  setting?: string | null;
  population: string | null;
  inclusionCriteria?: string[];
  exclusionCriteria?: string[];
  intervention: string | null;
  comparator: string | null;
  primaryOutcome?: string | null;
  secondaryOutcomes?: string[];
  safetyOutcomes?: string[];
  outcomes: string | null;
  mainFindings: string | null;
  authorsConclusion?: string | null;
  strengths?: string[];
  weaknesses?: string[];
  clinicalMeaning: string | null;
  limitations: string | null;
  bottomLine: string | null;
  practiceImplication?: string | null;
  whatNotToOverclaim?: string[];
  quizFocusPoints?: string[];
  trustRating: TrustRating;
  trustRationale: string | null;
  citationCheckPassed?: boolean;
}

export type SynopsisReviewState = 'unreviewed' | 'machine_checked' | 'human_reviewed' | 'needs_revision';

/** Arm selection metadata from a personalisation bandit — echoed back on feedback to close the reward loop. */
export interface BanditMeta {
  policyType: string;
  armId: string;
  scopeKey?: string | null;
  decisionId?: number | null;
}

/** Structured comorbid guideline composition — returned in the agent done event. */
export interface ComorbidRecommendation {
  text: string;
  sourceBody: string | null;
  sourceYear: number | null;
  recDirection?: string | null;
  intervention?: string | null;
  exclusionHit?: string | null;
}

export interface ComorbidConditionEntry {
  condition: string;
  matchedVia: string | null;
  sourceBodies: string[];
  applicable: ComorbidRecommendation[];
  inapplicable: ComorbidRecommendation[];
}

export interface ComorbidConflict {
  axis: string;
  label: string;
  conditions: string[];
  structured: boolean;
  detail: Array<{
    condition: string;
    recommendations: Array<{ text: string; direction?: string | null; sourceBody?: string | null; sourceYear?: number | null }>;
  }>;
}

export interface ComorbidMeta {
  conditions: string[];
  uncovered: string[];
  totalRecommendations: number;
  byCondition: ComorbidConditionEntry[];
  conflicts: ComorbidConflict[];
}

export interface ArticleSynopsisResult {
  synopsis?: ArticleSynopsisFields;
  articleId?: string;
  provider?: string;
  model?: string;
  timestamp?: string;
  disclaimer?: string;
  cached?: boolean;
  /** Durable job / queued response */
  status?: 'queued' | 'running' | 'completed' | 'failed';
  jobKey?: string | null;
  errorMessage?: string | null;
  audit?: Record<string, unknown>;
  claimSupport?: {
    checked: boolean;
    error?: string;
    claims?: Array<{ claimId?: string; field?: string; status: string; flags?: string[] }>;
    servingPolicy?: {
      mode: 'annotate' | 'withhold';
      unsupported: Array<{ claimId?: string; field?: string; status: string; flags?: string[] }>;
      uncertain: Array<{ claimId?: string; field?: string; status: string; flags?: string[] }>;
      withheld: string[];
    };
  };
  /** False when only the title/metadata could be retrieved (common for guidelines). */
  documentTextAvailable?: boolean;
  /**
   * Recommendations attributed to the organisation that issued this document,
   * returned when its full text was unavailable. Body-level, not document-level:
   * they may come from other editions by the same organisation, so they are
   * always shown with their own year.
   */
  issuingBodyRecommendations?: Array<{
    sourceBody: string | null;
    sourceYear: number | null;
    sourceUrl: string | null;
    isIssuingBody: boolean;
    recommendationText: string;
    recommendationStrength: string | null;
  }>;
  /**
   * Recommendations indexed for the same topic from other guideline documents,
   * returned only when this document's own text was unavailable. Kept separate
   * from `synopsis` so they are never presented as this document's content.
   */
  relatedRecommendations?: Array<{
    sourceBody: string | null;
    sourceYear: number | null;
    sourceUrl: string | null;
    isIssuingBody: boolean;
    recommendationText: string;
    recommendationStrength: string | null;
  }>;
  banditMeta?: BanditMeta | null;
  evidenceDelta?: {
    significantChange: boolean;
    summary: string | null;
    claimsChanged: number;
    safetyCautions: number;
    weakenedConclusions: number;
    pendingRegeneration?: Array<{ claimKey?: string; claimText?: string | null; status?: string; triggerReason?: string }>;
  };
}
