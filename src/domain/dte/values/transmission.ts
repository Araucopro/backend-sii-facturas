import type { TransportEvidence } from '../../sii/values/sii-domain.types.js';

export interface XmlHashes {
  signedDteXml: string;
  envioDteXml?: string;
  tedXml?: string;
}

export interface Reconciliation {
  at: Date;
  result: 'NOT_RECEIVED' | 'TRACK_RECOVERED' | 'REVIEW' | 'QUERY_FAILED' | 'TRACK_KNOWN';
  trackId?: string;
  attemptId?: string;
  operator?: string;
  historyCheckedAt?: Date;
  authorized?: boolean;
}

export interface TransmissionAttempt {
  attemptId: string;
  stage: string;
  claimedAt: Date;
  readyAt?: Date;
  startedAt?: Date;
  finishedAt?: Date;
  durationMs?: number;
  clientHttpStatus?: number;
  requiresReconciliation: boolean;
  hashes?: XmlHashes;
  transport?: TransportEvidence;
  reason?: string;
  rawResponse?: string;
  diagnosticXml?: string;
  reconciliation?: Reconciliation;
}

export interface RecoveryGuard {
  updatedAt: Date;
  reconciliation: Reconciliation;
}
