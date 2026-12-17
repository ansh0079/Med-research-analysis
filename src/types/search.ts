import type { Article } from './article';
import type { AgentGuidance, ClinicalAnswer } from './clinical';
import type { TopicIntelligence } from './knowledge';

export type SpecificityLevel = 'experimental' | 'broad' | 'moderate' | 'strict';

export interface SearchFilters {
  sources?: import('./article').DataSource[];
  specificity?: SpecificityLevel;
  useVectorSearch?: boolean;
  yearRange?: [number, number];
  studyTypes?: string[];
  maxResults?: number;
  sortBy?: 'relevance' | 'date' | 'citations';
}

export interface ProactiveAlert {
  summary: string;
  changedPrinciples: string[];
  newPapers: string[];
  daysSinceUpdate: number;
  /** True when this is a landmark-trial greeting for a Strong Memory topic (no new update). */
  isLandmarkGreeting?: boolean;
}

export interface CommunityInsight {
  articleCount: number;
  articles: Array<{ uid: string; title: string | null }>;
  pivotTopics: string[];
}

/** Server-stored proactive alerts (e.g. knowledge drift for strong topic memory). */
export interface ProactiveEvidenceAlert {
  id: number;
  userId?: string;
  normalizedTopic: string;
  displayTopic?: string | null;
  alertKind?: string;
  title: string;
  summary?: string | null;
  payload?: Record<string, unknown> | null;
  landmarkArticleUid?: string | null;
  readAt?: string | null;
  createdAt?: string;
}

export interface SynapseGraphPayload {
  centerTopic: string;
  normalizedCenter: string;
  topicKnowledgeFound: boolean;
  nodes: Array<{ id: string; label: string; kind: string }>;
  edges: Array<{ articleUid?: string; from: string; to: string }>;
}

export interface SearchLearningContext {
  memoryTier: 'none' | 'sparse' | 'building' | 'strong' | string;
  searchCount: number;
  topPaperCount: number;
  savedPaperCount: number;
  weakOutlineNodeCount: number;
  helpfulFeedbackCount?: number;
  notHelpfulFeedbackCount?: number;
  interactionCount?: number;
  impressionCount?: number;
  personalized: boolean;
}

export interface LearnerContextSummary {
  hasPersonalization: boolean;
  memoryTier: string;
  searchCount: number;
  weakTopicCount: number;
  profileWeakTopicCount: number;
  claimMasteryCount: number;
  weakClaimCount: number;
  hasTrajectory: boolean;
  hasConversationMemory: boolean;
}

export interface LowRecallLearning {
  query: string;
  resultCount: number;
  aliases: string[];
  aliasCount: number;
  reason?: 'pubmed_zero_hit' | 'sparse_ranked_results' | string;
}

export type EvidenceLaneKey = 'guidelines' | 'meta_analyses' | 'landmark_trials' | 'reviews' | 'supporting';

export interface SearchPackLane {
  key: EvidenceLaneKey;
  label: string;
  count: number;
  uids: string[];
  emptyState: string;
}

export interface SearchPack {
  primaryLane: EvidenceLaneKey | null;
  cascadeNote: string;
  lanes: Record<EvidenceLaneKey, SearchPackLane>;
  /** Lane sequence the server ranked for this query. First entry is the best lane available. */
  displayOrder?: EvidenceLaneKey[];
}

/**
 * Handle to the evidence a search showed. Pass `id` to synopsis / quiz / case generation so the
 * result keeps its lineage. `status` other than 'persisted' means there is no replayable
 * evidence context for this search, and anything generated from it is unlinked.
 */
export interface EvidenceSnapshotRef {
  id: string | null;
  status: 'persisted' | 'disabled' | 'failed';
  articleCount: number;
  articleTotal: number;
  truncated: boolean;
}

export type EvidenceLineageStatus = 'linked' | 'linked_with_additions' | 'unlinked' | 'invalid';

export interface EvidenceLineage {
  snapshotId: string | null;
  status: EvidenceLineageStatus;
}

export interface QuerySenseAlternative {
  label: string;
  query: string;
}

export interface QuerySenseAmbiguity {
  token: string;
  assumed: string;
  assumedQuery: string;
  alternatives: QuerySenseAlternative[];
}

export interface QueryResolution {
  status: 'clear' | 'resolved' | 'ambiguous';
  ambiguities: QuerySenseAmbiguity[];
  resolved: { token: string; sense: string }[];
}

export interface SearchResponse {
  articles: Article[];
  count: number;
  sources: string[];
  vectorFusion?: {
    used: boolean;
    available: boolean;
    count: number;
    localFallbackUsed?: boolean;
    localFallbackAvailable?: boolean;
    localFallbackMode?: string | null;
    localFallbackCandidateCount?: number;
  };
  agentGuidance?: AgentGuidance | null;
  knowledgeAvailable?: boolean;
  topicIntelligence?: TopicIntelligence | null;
  clinicalAnswer?: ClinicalAnswer | null;
  searchId?: string | number;
  learningContext?: SearchLearningContext;
  learnerContext?: LearnerContextSummary | null;
  lowRecallLearning?: LowRecallLearning | null;
  communityInsight?: CommunityInsight | null;
  proactiveAlert?: ProactiveAlert | null;
  aiEnrichmentKey?: string | null;
  /** 'not_requested': made on demand; the page offers a button (POST /api/search/ai-enrichment/:key/generate). */
  aiEnrichmentStatus?: 'pending' | 'ready' | 'failed' | 'not_requested';
  intelligenceStatus?: 'sync' | 'deferred';
  queryIntent?: string;
  queryIntentProfile?: {
    primaryIntent: string;
    bouquetIntent: string;
    facets: string[];
    confidence: number;
    specificity: string;
    preferredArchetypes: string[];
    sourcePolicy: {
      ensureSources: string[];
      sourceOrder: string[];
      candidateMultiplier: number;
    };
  };
  searchTelemetry?: {
    timings?: Record<string, number>;
    sources?: Record<string, {
      ms?: number;
      cached?: boolean;
      shared?: boolean;
      failed?: boolean;
      error?: string;
      resultCount?: number;
    }>;
    sourceFailures?: Record<string, { failed?: boolean; error?: string }>;
    reformulation?: { cached?: boolean; failed?: boolean; ms?: number } | null;
    meshLookupMs?: number | null;
    sourceCache?: Record<string, { hits?: number; misses?: number; shared?: number; hitRate?: number | null }>;
    intentRouting?: {
      explicitSources: boolean;
      requestedSources: string[];
      routedSources: string[];
    };
    resultSetCache?: {
      hit: boolean;
      key?: string;
    };
  };
  searchPack?: SearchPack | null;
  queryResolution?: QueryResolution | null;
  evidenceSnapshot?: EvidenceSnapshotRef | null;
  learningOrder?: string[];
  ranking?: Array<{
    uid?: string;
    compositeScore?: number;
    archetype?: string;
    citations?: number;
    year?: number;
    reasons?: string[];
  }>;
  rankingAttribution?: Array<{
    articleUid: string;
    decisionId?: number | null;
    banditArmId?: string | null;
  }>;
}
