import { api, ApiError } from './api';

/** Files the application service accepts (it checks the bytes again on its side). */
export const IMAGE_TYPES = ['image/jpeg', 'image/png'] as const;
export const DOCUMENT_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export const MAX_BYTES = 2 * 1024 * 1024;

export type Purpose = 'PHOTO' | 'SIGNATURE' | 'DOCUMENT';

/** A file the browser can send, or the reason it cannot. */
export function checkFile(file: File, purpose: Purpose): string | null {
  const allowed: readonly string[] = purpose === 'DOCUMENT' ? DOCUMENT_TYPES : IMAGE_TYPES;
  if (!allowed.includes(file.type)) {
    return purpose === 'DOCUMENT' ? 'Use a PDF, JPEG or PNG file.' : 'Use a JPEG or PNG image.';
  }
  if (file.size === 0) return 'The file is empty.';
  if (file.size > MAX_BYTES) return 'The file is larger than 2 MB.';
  return null;
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface Slot {
  uploadId: string;
  url: string | null;
  alreadyUploaded: boolean;
}

/**
 * Sends a file the way FR-DOC-005 asks: ask for a slot with its size and SHA-256, then PUT the bytes straight to the
 * object store at the slot's presigned URL. The same file again gets the same slot (and no second upload).
 */
export async function uploadFile(
  token: string,
  file: File,
  purpose: Purpose,
  docType?: string,
): Promise<string> {
  const problem = checkFile(file, purpose);
  if (problem) throw new ApiError(422, 'BAD_FILE', `${file.name}: ${problem}`);
  const bytes = await file.arrayBuffer();
  const slot = await api<Slot>('/me/uploads', {
    token,
    body: {
      purpose,
      ...(docType ? { docType } : {}),
      contentType: file.type,
      bytes: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    },
  });
  if (slot.url) {
    const put = await fetch(slot.url, {
      method: 'PUT',
      headers: { 'content-type': file.type },
      body: bytes,
    });
    if (!put.ok)
      throw new ApiError(put.status, 'UPLOAD_FAILED', `${file.name} could not be uploaded`);
  }
  return slot.uploadId;
}
