export interface ApiEndpoint {
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
}

export interface SpeakerStyle {
  name: string;
  id: number;
  type?: string;
}

export interface Speaker {
  name: string;
  speaker_uuid: string;
  styles: SpeakerStyle[];
  version?: string;
}

export interface AudioQuery {
  accent_phrases: unknown[];
  speedScale: number;
  pitchScale: number;
  intonationScale: number;
  volumeScale: number;
  prePhonemeLength: number;
  postPhonemeLength: number;
  outputSamplingRate: number;
  outputStereo: boolean;
  kana?: string;
  [key: string]: unknown;
}

export interface VoiceParams {
  speedScale: number;
  pitchScale: number;
  intonationScale: number;
  volumeScale: number;
  prePhonemeLength: number;
  postPhonemeLength: number;
}

export interface ResolvedEndpoints {
  speakersPath: string;
  audioQueryPath: string;
  synthesisPath: string;
}

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'error';

export type JobStatus =
  | 'queued'
  | 'querying'
  | 'synthesizing'
  | 'completed'
  | 'error'
  | 'cancelled';

export type SpeakerSlotNumber = 1 | 2 | 3 | 4;

export interface SpeakerSlot {
  slotNumber: SpeakerSlotNumber;
  speakerUuid: string;
  styleId: number | null;
}

export interface SynthesisJob {
  id: string;
  lineNumber: number;
  slotNumber: SpeakerSlotNumber;
  isMerged?: boolean;
  mergedLineCount?: number;
  text: string;
  speakerName: string;
  styleName: string;
  styleId: number;
  status: JobStatus;
  filename?: string;
  receivedAt?: Date;
  audioUrl?: string;
  audioBlob?: Blob;
  durationSec?: number;
  srtUrl?: string;
  srtFilename?: string;
  srtContent?: string;
  errorMessage?: string;
}

export type ActiveTab =
  | 'synthesis'
  | 'cevio'
  | 'aivoice'
  | 'transcribe'
  | 'pseudoTranscribe'
  | 'video'
  | 'speakers'
  | 'apis';
export type FilenameSeparator = '' | '_';
export type AudioFormat = 'wav' | 'mp3';
