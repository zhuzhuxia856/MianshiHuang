/** A small, local-only source that can be explicitly selected as answer context. */
import type { CoachAPI } from './contracts';

export interface KnowledgeItem {
  id: string;
  title: string;
  body: string;
  kind: 'document' | 'experience';
  updatedAt: number;
}

export interface KnowledgeInput {
  id?: string;
  title: string;
  body: string;
  kind: 'document' | 'experience';
}

