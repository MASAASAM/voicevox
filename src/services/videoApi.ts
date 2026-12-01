export type VideoResolutionPreset =
  | 'source'
  | '1280x720'
  | '1920x1080'
  | '1080x1920';

export type SubtitleAlignment = 'bottom' | 'middle' | 'top';

export interface CreateVideoParams {
  audioFile: File;
  imageFile: File;
  subtitleFile: File;
  resolution: VideoResolutionPreset;
  fontSize: number;
  marginV: number;
  alignment: SubtitleAlignment;
}

export interface CreateVideoResult {
  blob: Blob;
  durationSec: number | null;
}

export function detectVideoAudioKind(file: File): 'wav' | 'mp3' | null {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (
    name.endsWith('.wav') ||
    type === 'audio/wav' ||
    type === 'audio/x-wav' ||
    type === 'audio/wave'
  ) {
    return 'wav';
  }
  if (
    name.endsWith('.mp3') ||
    type === 'audio/mpeg' ||
    type === 'audio/mp3'
  ) {
    return 'mp3';
  }
  return null;
}

export function detectVideoImageKind(file: File): 'jpeg' | 'png' | 'gif' | null {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg') || type === 'image/jpeg') {
    return 'jpeg';
  }
  if (name.endsWith('.png') || type === 'image/png') {
    return 'png';
  }
  if (name.endsWith('.gif') || type === 'image/gif') {
    return 'gif';
  }
  return null;
}

export function isSrtFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.srt');
}

export async function createVideoWithFfmpeg(
  params: CreateVideoParams,
  signal?: AbortSignal
): Promise<CreateVideoResult> {
  const formData = new FormData();
  formData.append('audio', params.audioFile);
  formData.append('image', params.imageFile);
  formData.append('subtitle', params.subtitleFile);
  formData.append('resolution', params.resolution);
  formData.append('fontSize', String(params.fontSize));
  formData.append('marginV', String(params.marginV));
  formData.append('alignment', params.alignment);

  const res = await fetch('/api/create-video', {
    method: 'POST',
    body: formData,
    signal,
  });

  if (!res.ok) {
    let errorMessage = `動画作成に失敗しました (HTTP ${res.status})。`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) {
        errorMessage = data.error;
      }
    } catch {
      // ignore JSON parse error
    }
    throw new Error(errorMessage);
  }

  const durationHeader = res.headers.get('X-Video-Duration');
  const parsedDuration = durationHeader ? Number.parseFloat(durationHeader) : NaN;
  const durationSec =
    Number.isFinite(parsedDuration) && parsedDuration > 0
      ? parsedDuration
      : null;

  const blob = await res.blob();
  return { blob, durationSec };
}
