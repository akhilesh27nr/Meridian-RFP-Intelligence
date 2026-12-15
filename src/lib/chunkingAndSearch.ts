import type {
  CoordinateConfidence,
  EvidenceStrength,
  HybridSearchHit,
  HybridSearchResponse,
  KbChunk,
  KbDocType,
  ParsedSectionInput,
} from '../types/domain.ts';

export interface CandidateChunk {
  chunkIndex: number;
  sectionHeading: string;
  pageNumber: number;
  coordinateConfidence?: CoordinateConfidence;
  content: string;
  contentHash: string;
}

export interface ChunkDiffResult {
  reused: Array<CandidateChunk & { existingEmbedding: number[] }>;
  added: CandidateChunk[];
  retiredChunkIds: string[];
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'will', 'shall', 'must', 'have', 'has', 'had', 'not', 'but', 'all', 'any',
  'can', 'may', 'our', 'your', 'their', 'into', 'within', 'across', 'about',
  'each', 'such', 'which', 'when', 'where', 'what', 'how', 'who', 'per', 'via',
]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure isomorphic FIPS 180-4 SHA-256 digest returning a 64-char lowercase hex string.
 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export function computeContentHash(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return `sha256_${sha256Hex(normalized)}`;
}

/**
 * Splits parsed document sections into retrieval-optimized chunks (~700-1100 chars)
 * while strictly preserving page numbers, coordinate confidence, and section headings.
 */
export function buildChunksFromSections(
  sections: ParsedSectionInput[],
  maxChunkChars = 950,
): CandidateChunk[] {
  const chunks: CandidateChunk[] = [];
  let idx = 0;

  for (const section of sections) {
    const clean = section.rawContent.replace(/\r\n/g, '\n').trim();
    if (!clean) continue;

    const pushChunk = (content: string) => {
      chunks.push({
        chunkIndex: idx++,
        sectionHeading: section.sectionLabel.slice(0, 200),
        pageNumber: Math.max(1, section.pageNumber),
        coordinateConfidence: section.coordinateConfidence ?? 'exact',
        content,
        contentHash: computeContentHash(`${section.sectionLabel}\n${content}`),
      });
    };

    if (clean.length <= maxChunkChars) {
      pushChunk(clean);
      continue;
    }

    const paragraphs = clean.split(/\n{2,}/);
    let buffer = '';

    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) continue;

      if (trimmed.length > maxChunkChars) {
        if (buffer.trim().length > 0) {
          pushChunk(buffer.trim());
          buffer = '';
        }
        // Split very long single paragraph without losing any characters
        for (let pos = 0; pos < trimmed.length; pos += maxChunkChars) {
          pushChunk(trimmed.slice(pos, pos + maxChunkChars).trim());
        }
        continue;
      }

      if (buffer.length > 0 && buffer.length + trimmed.length + 2 > maxChunkChars) {
        pushChunk(buffer.trim());
        buffer = trimmed;
      } else {
        buffer = buffer ? `${buffer}\n\n${trimmed}` : trimmed;
      }
    }

    if (buffer.trim().length > 0) {
      pushChunk(buffer.trim());
    }
  }

  return chunks;
}

/**
 * Incremental version diffing: compares newly parsed candidate chunks against
 * previously active chunks for the same KB document. Only reuses embeddings when
 * contentHash AND embedding model/dimensions match the active embedding configuration.
 */
export function diffChunksForVersion(
  existingActiveChunks: KbChunk[],
  incomingChunks: CandidateChunk[],
  expectedEmbedding?: { modelName?: string; dimensions?: number },
): ChunkDiffResult {
  const existingByHash = new Map<string, KbChunk>();
  for (const chunk of existingActiveChunks) {
    if (chunk.isActive && !existingByHash.has(chunk.contentHash)) {
      existingByHash.set(chunk.contentHash, chunk);
    }
  }

  const reused: Array<CandidateChunk & { existingEmbedding: number[] }> = [];
  const added: CandidateChunk[] = [];
  const incomingHashes = new Set<string>();

  for (const candidate of incomingChunks) {
    incomingHashes.add(candidate.contentHash);
    const match = existingByHash.get(candidate.contentHash);
    const modelMatches =
      !expectedEmbedding?.modelName ||
      !match?.embeddingModel ||
      match.embeddingModel === expectedEmbedding.modelName;
    const dimsMatch =
      !expectedEmbedding?.dimensions ||
      match?.embedding.length === expectedEmbedding.dimensions;

    if (match && Array.isArray(match.embedding) && match.embedding.length > 0 && modelMatches && dimsMatch) {
      reused.push({
        ...candidate,
        existingEmbedding: match.embedding,
      });
    } else {
      added.push(candidate);
    }
  }

  const retiredChunkIds = existingActiveChunks
    .filter((chunk) => chunk.isActive && !incomingHashes.has(chunk.contentHash))
    .map((chunk) => chunk.id);

  return { reused, added, retiredChunkIds };
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

export function computeDeterministicFallbackVector(text: string, dims = 128): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) return vec;

  for (const token of tokens) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const bucket = Math.abs(hash) % dims;
    const sign = (hash & 1) === 0 ? 1 : -1;
    vec[bucket] += sign;
  }

  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(5)));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function computeLexicalScore(queryTokens: string[], content: string, title: string): number {
  if (queryTokens.length === 0) return 0;
  const bodyTokens = tokenize(content);
  const titleTokens = new Set(tokenize(title));
  if (bodyTokens.length === 0) return 0;

  const freq = new Map<string, number>();
  for (const token of bodyTokens) {
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }

  let matchedUnique = 0;
  let weightedTf = 0;
  const k1 = 1.5;

  for (const qToken of new Set(queryTokens)) {
    const tf = freq.get(qToken) ?? 0;
    const inTitle = titleTokens.has(qToken);
    if (tf > 0 || inTitle) {
      matchedUnique += 1;
      const bm25Term = (tf * (k1 + 1)) / (tf + k1);
      weightedTf += bm25Term + (inTitle ? 0.6 : 0);
    }
  }

  const coverage = matchedUnique / new Set(queryTokens).size;
  return Number(
    Math.min(1, coverage * 0.65 + Math.min(1, weightedTf / (queryTokens.length * 1.4)) * 0.35).toFixed(4),
  );
}

export function getOutdatedReason(
  chunk: Pick<KbChunk, 'docStatus' | 'expiryDate'>,
  nowIso: string,
): string | null {
  if (chunk.docStatus === 'superseded') return 'Document version has been superseded by a newer version.';
  if (chunk.docStatus === 'retired') return 'Document has been retired.';
  if (chunk.docStatus === 'archived') return 'Document is archived.';
  if (chunk.docStatus === 'outdated') return 'Document is marked outdated.';
  if (chunk.expiryDate && /^\d{4}-\d{2}-\d{2}/.test(chunk.expiryDate) && chunk.expiryDate < nowIso.slice(0, 10)) {
    return `Document expired on ${chunk.expiryDate.slice(0, 10)}.`;
  }
  return null;
}

export function isChunkOutdated(chunk: Pick<KbChunk, 'docStatus' | 'expiryDate'>, nowIso: string): boolean {
  return getOutdatedReason(chunk, nowIso) !== null;
}

export interface HybridSearchOptions {
  department?: string;
  docType?: KbDocType | 'all';
  includeOutdated?: boolean;
  topK?: number;
  page?: number;
  pageSize?: number;
  nowIso?: string;
}

/**
 * Hybrid retrieval combining BM25-style lexical ranking + cosine vector similarity
 * ranked strictly by Reciprocal Rank Fusion (RRF, k = 60), plus pagination and
 * calibrated Evidence Strength classification.
 */
export function runHybridSearch(
  query: string,
  chunks: KbChunk[],
  queryEmbedding: number[] | null,
  options: HybridSearchOptions = {},
): HybridSearchResponse {
  const {
    department = 'all',
    docType = 'all',
    includeOutdated = true,
    topK = 8,
    page = 1,
    pageSize = topK,
    nowIso = new Date().toISOString(),
  } = options;

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return {
      query: '',
      evidenceStrength: 'missing',
      evidenceRationale: 'Enter a requirement or compliance question to retrieve cited enterprise evidence.',
      hits: [],
      usedSemanticVectors: false,
      totalCount: 0,
      page: 1,
      pageSize,
      hasMore: false,
      filteredOutdatedCount: 0,
      warnings: [],
    };
  }

  const queryTokens = tokenize(trimmedQuery);
  let filteredOutdatedCount = 0;

  const eligible = chunks.filter((chunk) => {
    if (!chunk.isActive) return false;
    if (department !== 'all' && chunk.department !== department) return false;
    if (docType !== 'all' && chunk.docType !== docType) return false;
    if (!includeOutdated && isChunkOutdated(chunk, nowIso)) {
      filteredOutdatedCount += 1;
      return false;
    }
    return true;
  });

  if (eligible.length === 0) {
    return {
      query: trimmedQuery,
      evidenceStrength: 'missing',
      evidenceRationale:
        filteredOutdatedCount > 0
          ? `No current active chunks matched; ${filteredOutdatedCount} outdated/expired chunk(s) were excluded by default policy.`
          : 'No active Knowledge Base chunks match the current metadata filters.',
      hits: [],
      usedSemanticVectors: false,
      totalCount: 0,
      page: 1,
      pageSize,
      hasMore: false,
      filteredOutdatedCount,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  let mismatchedEmbeddingCount = 0;
  const hasMatchingEmbeddings =
    Array.isArray(queryEmbedding) &&
    queryEmbedding.length > 0 &&
    eligible.some((c) => Array.isArray(c.embedding) && c.embedding.length === queryEmbedding.length);

  if (Array.isArray(queryEmbedding) && queryEmbedding.length > 0) {
    mismatchedEmbeddingCount = eligible.filter(
      (c) => Array.isArray(c.embedding) && c.embedding.length > 0 && c.embedding.length !== queryEmbedding.length,
    ).length;
    if (mismatchedEmbeddingCount > 0) {
      warnings.push(
        `${mismatchedEmbeddingCount} KB chunk(s) have incompatible embedding dimensions and were scored lexically; re-index affected documents.`,
      );
    }
  }

  const fallbackVec = computeDeterministicFallbackVector(trimmedQuery);

  const scored = eligible.map((chunk) => {
    const lexicalScore = computeLexicalScore(
      queryTokens,
      `${chunk.sectionHeading} ${chunk.content}`,
      chunk.kbDocTitle,
    );

    let semanticScore = 0;
    if (hasMatchingEmbeddings && queryEmbedding && chunk.embedding.length === queryEmbedding.length) {
      semanticScore = Math.max(0, cosineSimilarity(queryEmbedding, chunk.embedding));
    } else if (!hasMatchingEmbeddings) {
      const chunkFallbackVec =
        chunk.embedding.length === fallbackVec.length
          ? chunk.embedding
          : computeDeterministicFallbackVector(`${chunk.kbDocTitle} ${chunk.sectionHeading} ${chunk.content}`);
      semanticScore = Math.max(0, cosineSimilarity(fallbackVec, chunkFallbackVec));
    }

    const excludedReason = getOutdatedReason(chunk, nowIso) ?? undefined;
    return {
      chunk,
      lexicalScore: Number(lexicalScore.toFixed(4)),
      semanticScore: Number(semanticScore.toFixed(4)),
      outdated: Boolean(excludedReason),
      excludedReason,
    };
  });

  // Compute exact RRF (k = 60) over lexical rank and semantic rank
  const lexicalSorted = [...scored].sort((a, b) => b.lexicalScore - a.lexicalScore);
  const semanticSorted = [...scored].sort((a, b) => b.semanticScore - a.semanticScore);

  const lexicalRank = new Map<string, number>();
  const semanticRank = new Map<string, number>();
  lexicalSorted.forEach((item, index) => lexicalRank.set(item.chunk.id, index + 1));
  semanticSorted.forEach((item, index) => semanticRank.set(item.chunk.id, index + 1));

  const k = 60;
  const allRelevant: HybridSearchHit[] = scored
    .map((item) => {
      const lRank = lexicalRank.get(item.chunk.id) ?? scored.length;
      const sRank = semanticRank.get(item.chunk.id) ?? scored.length;
      const rawRrf = 1 / (k + lRank) + 1 / (k + sRank);
      return {
        chunk: item.chunk,
        lexicalScore: item.lexicalScore,
        semanticScore: item.semanticScore,
        rrfScore: Number(rawRrf.toFixed(6)),
        citationLabel: `${item.chunk.kbDocTitle} (v${item.chunk.versionNumber}) · Page ${item.chunk.pageNumber} · ${item.chunk.sectionHeading}`,
        isOutdated: item.outdated,
        excludedReason: item.excludedReason,
      };
    })
    .filter((hit) =>
      hasMatchingEmbeddings
        ? hit.lexicalScore >= 0.1 || hit.semanticScore >= 0.52
        : hit.lexicalScore >= 0.15,
    )
    .sort((a, b) => {
      // Strictly sort by RRF score (aligning with PostgreSQL SQL RRF semantics),
      // using combined signal strength strictly as a deterministic tie-breaker.
      if (Math.abs(b.rrfScore - a.rrfScore) > 1e-7) {
        return b.rrfScore - a.rrfScore;
      }
      return b.lexicalScore + b.semanticScore - (a.lexicalScore + a.semanticScore);
    });

  const safePage = Math.max(1, page);
  const safePageSize = Math.max(1, pageSize);
  const offset = (safePage - 1) * safePageSize;
  const pagedHits = allRelevant.slice(offset, offset + safePageSize);

  const { strength, rationale } = gradeEvidenceStrength(allRelevant.slice(0, Math.max(8, safePageSize)));

  return {
    query: trimmedQuery,
    evidenceStrength: strength,
    evidenceRationale: rationale,
    hits: pagedHits,
    usedSemanticVectors: hasMatchingEmbeddings,
    totalCount: allRelevant.length,
    page: safePage,
    pageSize: safePageSize,
    hasMore: offset + safePageSize < allRelevant.length,
    filteredOutdatedCount,
    warnings,
  };
}

export function gradeEvidenceStrength(hits: HybridSearchHit[]): {
  strength: EvidenceStrength;
  rationale: string;
} {
  if (hits.length === 0) {
    return {
      strength: 'missing',
      rationale:
        'No supporting internal documentation met minimum relevance thresholds. Escalate to the owning department before drafting a commitment.',
    };
  }

  const activeHits = hits.filter((h) => !h.isOutdated);
  const topHit = hits[0];
  const topRelevance = Math.max(topHit.lexicalScore, topHit.semanticScore);

  if (activeHits.length === 0) {
    return {
      strength: 'outdated',
      rationale: `Only expired or superseded documents matched (${hits.length} outdated source${hits.length === 1 ? '' : 's'}). Refresh policy/certification evidence before citing.`,
    };
  }

  const topActive = activeHits[0];
  const activeCombined = topActive.lexicalScore * 0.55 + topActive.semanticScore * 0.45;
  const topHitCombined = topHit.lexicalScore * 0.55 + topHit.semanticScore * 0.45;

  if (topHit.isOutdated && activeCombined < 0.42 && topHitCombined >= activeCombined + 0.15) {
    return {
      strength: 'outdated',
      rationale: `Primary matching document ("${topHit.chunk.kbDocTitle}") is expired or superseded. Refresh documentation before citing in an RFP response.`,
    };
  }

  const distinctActiveDocs = new Set(activeHits.map((h) => h.chunk.kbDocId)).size;
  const multiDocCorroborated =
    distinctActiveDocs >= 2 &&
    topActive.lexicalScore >= 0.38 &&
    (activeHits[1]?.lexicalScore ?? 0) >= 0.32;

  if (
    activeCombined >= 0.42 ||
    (topActive.lexicalScore >= 0.44 && topActive.semanticScore >= 0.32) ||
    multiDocCorroborated
  ) {
    return {
      strength: 'strong',
      rationale: `Strong multi-signal match across ${distinctActiveDocs} active approved document${distinctActiveDocs === 1 ? '' : 's'} with verifiable page and section citations.`,
    };
  }

  if (topRelevance >= 0.2) {
    return {
      strength: 'partial',
      rationale: `Partial coverage located in ${distinctActiveDocs} active document${distinctActiveDocs === 1 ? '' : 's'}. SME review is recommended to confirm full requirement alignment.`,
    };
  }

  return {
    strength: 'missing',
    rationale: 'Low-confidence fragments only; insufficient verified company evidence to substantiate a proposal response.',
  };
}
