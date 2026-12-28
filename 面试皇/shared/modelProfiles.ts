import type { KeyStatus, Settings } from './contracts';

export interface ModelProfile {
  id: string;
  name: string;
  llmBaseUrl: string;
  llmModel: string;
  visionModel: string;
  hasKey: boolean;
}

export interface ModelProfileState {
  settings: Settings;
  keyStatus: KeyStatus;
}
