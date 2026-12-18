import { failure } from './options.js';

const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_MAX_PIXELS = 2048 * 2048;
const IMAGE_MAX_DIMENSION = 2048;
const IMAGE_MAX_BYTES = 1024 * 1024;
const IMAGE_REQUEST_MAX_IMAGES = 50;
const IMAGE_REQUEST_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_OFFLOAD_COUNT_QUANTUM = 10;

function validateImageAttachment(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)
      || typeof ref.attachmentId !== 'string' || !ref.attachmentId || ref.attachmentId.length > 512
      || !IMAGE_MEDIA_TYPES.includes(ref.mediaType)
      || !Number.isSafeInteger(ref.width) || ref.width <= 0 || ref.width > 1_000_000
      || !Number.isSafeInteger(ref.height) || ref.height <= 0 || ref.height > 1_000_000
      || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > 1_000_000_000
      || (ref.name !== undefined && (typeof ref.name !== 'string' || ref.name.length > 512))) {
    throw failure('Cursor bridge received an invalid image attachment.', 'UNSUPPORTED_CONTENT');
  }
}

export function validateImageBlock(block) {
  if (!block || block.type !== 'image') return;
  validateImageAttachment(block.attachment);
  if (block.offloaded !== undefined && block.offloaded !== true) {
    throw failure('Cursor bridge received an invalid image offload marker.', 'UNSUPPORTED_CONTENT');
  }
}

export function imageRequestTarget(ref) {
  validateImageAttachment(ref);
  const scale = Math.min(1, Math.sqrt(IMAGE_MAX_PIXELS / (ref.width * ref.height)),
    IMAGE_MAX_DIMENSION / ref.width, IMAGE_MAX_DIMENSION / ref.height);
  let width = ref.width; let height = ref.height;
  if (scale < 1) {
    if (width >= height) {
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.round(width * ref.height / ref.width));
      while (width * height > IMAGE_MAX_PIXELS && width > 1) {
        width -= 1; height = Math.max(1, Math.round(width * ref.height / ref.width));
      }
    } else {
      height = Math.max(1, Math.floor(height * scale));
      width = Math.max(1, Math.round(height * ref.width / ref.height));
      while (width * height > IMAGE_MAX_PIXELS && height > 1) {
        height -= 1; width = Math.max(1, Math.round(height * ref.width / ref.height));
      }
    }
  }
  return { width, height, maxImageBytes: IMAGE_MAX_BYTES, imageTargetBytes: IMAGE_MAX_BYTES };
}

function imageLabel(ref) {
  return ref.name ? `${ref.name} (${ref.attachmentId})` : String(ref.attachmentId);
}

export function imageHandleText(ref, target = imageRequestTarget(ref)) {
  return `Image ${imageLabel(ref)}; request preview ${target.width}x${target.height}px. It may be resized or re-encoded; source dimensions, format, and byte size may differ.`;
}

export function offloadedImageText(ref) {
  return `[image omitted to fit request image limits; Image ${imageLabel(ref)}.]`;
}

export function imageBase64(version) {
  return Buffer.from(version.data).toString('base64');
}

function requiredImageOffload(messages, versions) {
  const lengths = [];
  for (const message of messages) for (const block of message.content ?? []) {
    if (block?.type !== 'image' || block.offloaded === true) continue;
    const version = versions.get(block.attachment.attachmentId);
    if (!version) continue;
    const bytes = Number.isSafeInteger(version.bytes) && version.bytes >= 0 ? version.bytes : (version.data?.length ?? 0);
    lengths.push(Math.ceil(bytes / 3) * 4);
  }
  const total = lengths.reduce((sum, value) => sum + value, 0);
  const excessCount = Math.max(0, lengths.length - IMAGE_REQUEST_MAX_IMAGES);
  const excessBytes = Math.max(0, total - IMAGE_REQUEST_MAX_BYTES);
  if (excessCount === 0 && excessBytes === 0) return 0;
  let count = 0; let removed = 0;
  while (count < lengths.length && (lengths.length - count > IMAGE_REQUEST_MAX_IMAGES || total - removed > IMAGE_REQUEST_MAX_BYTES)) {
    removed += lengths[count]; count += 1;
  }
  if (excessCount > 0) count = Math.min(lengths.length, Math.ceil(count / IMAGE_OFFLOAD_COUNT_QUANTUM) * IMAGE_OFFLOAD_COUNT_QUANTUM);
  return count;
}

export async function resolveMessageImages(messages, attachments, signal) {
  const refs = new Map();
  for (const message of messages) for (const block of message.content ?? []) {
    if (block?.type !== 'image') continue;
    validateImageBlock(block);
    if (block.offloaded === true) continue;
    if (!refs.has(block.attachment.attachmentId)) refs.set(block.attachment.attachmentId, block.attachment);
  }
  if (!refs.size) return new Map();
  if (!attachments || typeof attachments.readImageRequest !== 'function') {
    throw failure('Cursor image input requires the DSH attachment service.', 'UNSUPPORTED_CONTENT');
  }
  const entries = await Promise.all([...refs.values()].map(async ref => {
    const version = await attachments.readImageRequest(ref, imageRequestTarget(ref), signal);
    if (!version || !version.data || typeof version.mediaType !== 'string') {
      throw failure('Cursor could not prepare the attached image.', 'UNSUPPORTED_CONTENT');
    }
    return [ref.attachmentId, version];
  }));
  const versions = new Map(entries);
  const offload = requiredImageOffload(messages, versions);
  if (offload > 0) throw failure(`Cursor request images exceed the route image budget; ${offload} oldest occurrence(s) must be offloaded before retrying.`, 'IMAGE_OFFLOAD_REQUIRED', { offloadImages: offload });
  return versions;
}
