import type { InteractiveElement, SnapshotResult } from '../../../shared/src/index.ts';

export const COMMENT_TEXTBOX_LABELS = [
  // English
  'write a comment',
  'write a public comment',
  'write an answer',
  'comment as',
  'add a comment',
  // Vietnamese
  'viết bình luận',
  'viết bình luận công khai',
  'viết câu trả lời',
  'bình luận dưới tên',
] as const;

export const COMMENT_BUTTON_EXACT_LABELS = [
  'comment',
  'bình luận',
] as const;

export const COMMENT_BUTTON_PARTIAL_LABELS = [
  'leave a comment',
  'viết bình luận',
] as const;

export const COMPOSER_TRIGGER_LABELS = [
  // English
  "what's on your mind",
  'write something',
  'create a post',
  'start a post',
  'create a public post',
  // Vietnamese
  'bạn đang nghĩ gì',
  'bạn viết gì đi',
  'tạo bài viết',
  'viết gì đó',
  'tạo bài viết công khai',
] as const;

export const COMPOSER_TEXTBOX_LABELS = [
  // English
  "what's on your mind",
  'write something',
  'create a public post',
  'create a post',
  // Vietnamese
  'bạn đang nghĩ gì',
  'bạn viết gì đi',
  'tạo bài viết công khai',
  'tạo bài viết',
] as const;

export const PUBLISH_BUTTON_LABELS = [
  // English (exact match only — prevents matching "Boost post" or "Post settings")
  'post',
  'publish',
  // Vietnamese (exact match only — prevents matching "Đăng nhập")
  'đăng',
  'đăng bài',
] as const;

function normalize(value: string | null | undefined): string {
  if (!value) return '';
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function getElementCandidateLabels(el: InteractiveElement): string[] {
  const candidates = [el.ariaLabel, el.placeholder, el.text]
    .map((v) => normalize(v))
    .filter((v) => v.length > 0);
  return candidates;
}

function includesAny(labels: string[], patterns: readonly string[]): boolean {
  return labels.some((label) => patterns.some((pattern) => label.includes(pattern)));
}

function equalsAny(labels: string[], exactTargets: readonly string[]): boolean {
  return labels.some((label) => exactTargets.includes(label));
}

function isTextboxLike(el: InteractiveElement): boolean {
  return (
    el.role === 'textbox' ||
    el.contentEditable === true ||
    el.tag === 'textarea' ||
    el.tag === 'input'
  );
}

function isButtonLike(el: InteractiveElement): boolean {
  return el.tag === 'button' || el.role === 'button';
}

export function collectAllInteractiveElements(snapshot: SnapshotResult): InteractiveElement[] {
  const seen = new Set<string>();
  const all: InteractiveElement[] = [];

  for (const post of snapshot.posts) {
    for (const el of post.interactiveElements) {
      if (!seen.has(el.ai_id)) {
        seen.add(el.ai_id);
        all.push(el);
      }
    }
  }

  for (const el of snapshot.elements) {
    if (!seen.has(el.ai_id)) {
      seen.add(el.ai_id);
      all.push(el);
    }
  }

  return all;
}

export function findCommentTextbox(snapshot: SnapshotResult): InteractiveElement | null {
  const all = collectAllInteractiveElements(snapshot);

  for (const el of all) {
    if (!isTextboxLike(el)) continue;
    const labels = getElementCandidateLabels(el);
    if (includesAny(labels, COMMENT_TEXTBOX_LABELS)) {
      return el;
    }
  }

  return null;
}

export function findCommentButton(
  snapshot: SnapshotResult,
  postAiId?: string,
): InteractiveElement | null {
  const searchPool = postAiId
    ? (snapshot.posts.find((p) => p.ai_id === postAiId)?.interactiveElements ??
        collectAllInteractiveElements(snapshot))
    : collectAllInteractiveElements(snapshot);

  for (const el of searchPool) {
    if (!isButtonLike(el) || isTextboxLike(el)) continue;
    const labels = getElementCandidateLabels(el);
    if (
      equalsAny(labels, COMMENT_BUTTON_EXACT_LABELS) ||
      includesAny(labels, COMMENT_BUTTON_PARTIAL_LABELS)
    ) {
      return el;
    }
  }

  return null;
}

export function findComposerTrigger(snapshot: SnapshotResult): InteractiveElement | null {
  const all = collectAllInteractiveElements(snapshot);

  for (const el of all) {
    if (!isButtonLike(el) && !isTextboxLike(el)) continue;
    const labels = getElementCandidateLabels(el);
    if (includesAny(labels, COMPOSER_TRIGGER_LABELS)) {
      return el;
    }
  }

  return null;
}

export function findComposerTextbox(snapshot: SnapshotResult): InteractiveElement | null {
  const all = collectAllInteractiveElements(snapshot);

  for (const el of all) {
    if (!isTextboxLike(el)) continue;
    const labels = getElementCandidateLabels(el);
    if (includesAny(labels, COMPOSER_TEXTBOX_LABELS)) {
      return el;
    }
  }

  // Secondary fallback: contenteditable textbox that isn't a comment box.
  for (const el of all) {
    if (el.role !== 'textbox' || !el.contentEditable) continue;
    const labels = getElementCandidateLabels(el);
    if (!includesAny(labels, COMMENT_TEXTBOX_LABELS)) {
      return el;
    }
  }

  return null;
}

export function findPublishButton(snapshot: SnapshotResult): InteractiveElement | null {
  const all = collectAllInteractiveElements(snapshot);

  for (const el of all) {
    if (!isButtonLike(el)) continue;
    const labels = getElementCandidateLabels(el);
    if (equalsAny(labels, PUBLISH_BUTTON_LABELS)) {
      return el;
    }
  }

  return null;
}
