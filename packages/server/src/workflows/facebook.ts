import { ERROR_CODES, JOB_STAGES, PlatformError } from '../../../shared/src/index.ts';
import type {
  ClickParamsInput,
  ExtractedPost,
  JobStage,
  NavigateParamsInput,
  PressKeyParamsInput,
  ScreenshotParamsInput,
  ScrollParamsInput,
  SnapshotParamsInput,
  SnapshotPost,
  SnapshotResult,
  TypeParamsInput,
} from '../../../shared/src/index.ts';
import type { ScreenshotResult, SendCommandOptions } from '../ws/client-manager.ts';
import { assertNoAccountAnomaly } from './anomaly.ts';
import { facebookDestination, facebookPost, normalizeContent } from './facebook-target.ts';
import { SideEffectGuard, withRetry } from './retry.ts';
import {
  findCommentButton,
  findCommentTextbox,
  findComposerTextbox,
  findComposerTrigger,
  findPublishButton,
} from './selectors.ts';

export interface BrowserCommandExecutor {
  navigate(
    clientId: string,
    params: NavigateParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown>;
  snapshot(
    clientId: string,
    params?: SnapshotParamsInput,
    options?: SendCommandOptions,
  ): Promise<SnapshotResult>;
  screenshot(
    clientId: string,
    params?: ScreenshotParamsInput,
    options?: SendCommandOptions,
  ): Promise<ScreenshotResult>;
  click(
    clientId: string,
    params: ClickParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown>;
  type(
    clientId: string,
    params: TypeParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown>;
  scroll(
    clientId: string,
    params?: ScrollParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown>;
  pressKey(
    clientId: string,
    params: PressKeyParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown>;
}

export interface WorkflowRuntimeContext {
  clientManager: BrowserCommandExecutor;
  clientId: string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  retryDelayMs: number;
  onStageChange?: (stage: JobStage) => void;
}

export interface WarmupResult {
  scrollsDone: number;
  url: string;
}

export interface CommentOnPostResult {
  post_url: string;
  post_excerpt: string | null;
  confirmed: boolean;
}

export interface CreatePostResult {
  post_url: string;
  post_excerpt: string;
}

export interface SearchAndCommentResult {
  post_url: string;
  post_excerpt: string;
  posts: ExtractedPost[];
}

function randomInt(min: number, max: number): number {
  const low = Math.ceil(Math.min(min, max));
  const high = Math.floor(Math.max(min, max));
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

export function makeExcerpt(text: string, maxLen = 240): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}...`;
}

function normalizeForMatch(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractPostsFromSnapshot(snapshot: SnapshotResult): ExtractedPost[] {
  return snapshot.posts.map((post) => ({
    ai_id: post.ai_id,
    author: post.author ?? null,
    permalink: post.permalink ?? null,
    text: post.text,
    excerpt: makeExcerpt(post.text),
  }));
}

async function interactionSnapshot(ctx: WorkflowRuntimeContext, interactionPostId?: string): Promise<SnapshotResult> {
  const snap = await ctx.clientManager.snapshot(ctx.clientId, {
    includeInteractive: true,
    includeInteractionEvidence: true,
    interactionPostId,
    maxPosts: 12,
  });
  assertNoAccountAnomaly(snap);
  if (!snap.interactionEvidence) {
    throw new Error('Reload the browser extension to enable Facebook submission verification');
  }
  return snap;
}

function requirePost(snap: SnapshotResult, id: string): SnapshotPost {
  const matches = snap.posts.filter((post) => facebookPost(post.permalink)?.id === id);
  if (facebookPost(snap.url)?.id !== id || matches.length !== 1) {
    throw new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Could not identify the requested Facebook post');
  }
  return matches[0]!;
}

function commentScope(snap: SnapshotResult, post: SnapshotPost): SnapshotResult {
  const elements = snap.posts.filter((item) => item.dialog_id === post.dialog_id).length === 1
    ? snap.elements.filter((el) => el.dialog_id === post.dialog_id)
    : [];
  return { ...snap, posts: [post], elements };
}

function requireDestination(snap: SnapshotResult, destination: string): void {
  if (facebookDestination(snap.url) !== destination) {
    throw new Error('Facebook redirected away from the requested posting destination');
  }
}

async function confirmInteraction<T>(ctx: WorkflowRuntimeContext, check: (snap: SnapshotResult) => T | null, postId?: string): Promise<T> {
  for (const delay of [800, 1000, 1800, 2700]) {
    await ctx.sleep(delay);
    const snap = await interactionSnapshot(ctx, postId);
    if (snap.moderationPending) throw new Error('Facebook reports that the submission is pending approval');
    const result = check(snap);
    if (result !== null) return result;
  }
  throw new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Facebook did not show a verifiable new submission');
}

export async function warmupFeed(
  ctx: WorkflowRuntimeContext,
  options: { warmupSeconds: number },
): Promise<WarmupResult> {
  const targetMs = Math.max(0, options.warmupSeconds * 1000);
  if (targetMs === 0) {
    return { scrollsDone: 0, url: 'https://www.facebook.com/' };
  }

  ctx.onStageChange?.(JOB_STAGES.WARMUP);

  const startMs = ctx.now();
  const initialSnap = await withRetry(
    async () => {
      await ctx.clientManager.navigate(ctx.clientId, {
        url: 'https://www.facebook.com/',
        waitUntil: 'domcontentloaded',
      });
      await ctx.sleep(400);
      const snap = await ctx.clientManager.snapshot(ctx.clientId, {
        includeInteractive: false,
        maxPosts: 5,
      });
      assertNoAccountAnomaly(snap);
      return snap;
    },
    { maxRetries: 2, baseDelayMs: ctx.retryDelayMs, sleep: ctx.sleep },
  );

  let scrollsDone = 0;
  let simulatedElapsedMs = 0;
  const maxIterations = Math.max(1, Math.min(30, Math.ceil(targetMs / 2_000)));

  while (scrollsDone < maxIterations) {
    const elapsedMs = Math.max(ctx.now() - startMs, simulatedElapsedMs);
    if (elapsedMs >= targetMs) {
      break;
    }

    await ctx.clientManager.scroll(ctx.clientId, {
      steps: randomInt(1, 2),
      deltaY: randomInt(350, 650),
      minDelayMs: 200,
      maxDelayMs: 500,
    });
    scrollsDone += 1;

    const pauseMs = Math.min(randomInt(2_000, 4_500), Math.max(200, targetMs - elapsedMs));
    await ctx.sleep(pauseMs);
    simulatedElapsedMs += pauseMs;
  }

  return {
    scrollsDone,
    url: initialSnap.url || 'https://www.facebook.com/',
  };
}

export async function searchPosts(
  ctx: WorkflowRuntimeContext,
  options: { keyword: string; maxScrolls: number },
): Promise<ExtractedPost[]> {
  ctx.onStageChange?.(JOB_STAGES.SEARCHING);

  const searchUrl = `https://www.facebook.com/search/posts/?q=${encodeURIComponent(options.keyword)}`;

  const firstSnap = await withRetry(
    async () => {
      await ctx.clientManager.navigate(ctx.clientId, {
        url: searchUrl,
        waitUntil: 'domcontentloaded',
      });
      await ctx.sleep(500);
      const snap = await ctx.clientManager.snapshot(ctx.clientId, {
        includeInteractive: true,
        maxPosts: 20,
      });
      assertNoAccountAnomaly(snap);
      return snap;
    },
    { maxRetries: 2, baseDelayMs: ctx.retryDelayMs, sleep: ctx.sleep },
  );

  const seenKeys = new Set<string>();
  const collected: ExtractedPost[] = [];

  const absorb = (snap: SnapshotResult): void => {
    for (const post of extractPostsFromSnapshot(snap)) {
      const dedupeKey = post.permalink
        ? `url:${post.permalink}`
        : `txt:${normalizeForMatch(post.text).slice(0, 120)}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      collected.push(post);
    }
  };

  absorb(firstSnap);

  for (let i = 0; i < options.maxScrolls; i += 1) {
    await ctx.clientManager.scroll(ctx.clientId, {
      steps: randomInt(1, 2),
      deltaY: randomInt(450, 750),
      minDelayMs: 200,
      maxDelayMs: 600,
    });
    await ctx.sleep(randomInt(600, 1_100));

    const snap = await withRetry(
      async () => {
        const s = await ctx.clientManager.snapshot(ctx.clientId, {
          includeInteractive: true,
          maxPosts: 20,
        });
        assertNoAccountAnomaly(s);
        return s;
      },
      { maxRetries: 2, baseDelayMs: ctx.retryDelayMs, sleep: ctx.sleep },
    );

    absorb(snap);
  }

  return collected;
}

export async function commentOnPost(
  ctx: WorkflowRuntimeContext,
  options: { postUrl: string; commentText: string },
): Promise<CommentOnPostResult> {
  const target = facebookPost(options.postUrl);
  const message = normalizeContent(options.commentText);
  if (!target || !message) throw new Error('A Facebook post permalink and non-empty comment are required');
  const guard = new SideEffectGuard();

  return withRetry(async () => {
    await ctx.clientManager.navigate(ctx.clientId, { url: target.url, waitUntil: 'domcontentloaded' });
    await ctx.sleep(500);
    let snap = await interactionSnapshot(ctx, target.id);
    let post = requirePost(snap, target.id);
    const knownCommentIds = new Set(post.comments?.map((comment) => comment.id));
    let textbox = findCommentTextbox(commentScope(snap, post));
    if (!textbox) {
      const button = findCommentButton(commentScope(snap, post), post.ai_id);
      if (button) {
        await ctx.clientManager.click(ctx.clientId, { ai_id: button.ai_id });
        await ctx.sleep(400);
        snap = await interactionSnapshot(ctx, target.id);
        post = requirePost(snap, target.id);
        textbox = findCommentTextbox(commentScope(snap, post));
        for (const comment of post.comments ?? []) knownCommentIds.add(comment.id);
      }
    }
    if (!textbox) throw new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Could not locate the comment editor for the target post');
    if (textbox.editor_text) throw new Error('The target editor already contains a draft');

    await ctx.clientManager.type(ctx.clientId, { ai_id: textbox.ai_id, text: options.commentText, humanize: false });
    const ready = await interactionSnapshot(ctx, target.id);
    post = requirePost(ready, target.id);
    const editor = findCommentTextbox(commentScope(ready, post));
    if (!editor?.focused || normalizeContent(editor.editor_text ?? '') !== message) {
      throw new Error('Could not verify the focused comment draft');
    }
    for (const comment of post.comments ?? []) knownCommentIds.add(comment.id);

    ctx.onStageChange?.(JOB_STAGES.SUBMITTING);
    guard.markCommitted();
    await ctx.clientManager.pressKey(ctx.clientId, { key: 'Enter' });

    await confirmInteraction(ctx, (after) => {
      if (facebookPost(after.url)?.id !== target.id) return null;
      const verifiedPost = after.posts.find((item) => facebookPost(item.permalink)?.id === target.id);
      return verifiedPost?.comments?.some((comment) => !knownCommentIds.has(comment.id) &&
        comment.texts.some((text) => normalizeContent(text) === message)) ? true : null;
    }, target.id);
    return { post_url: options.postUrl, post_excerpt: post.text ? makeExcerpt(post.text) : null, confirmed: true };
  }, { maxRetries: 2, baseDelayMs: ctx.retryDelayMs, sleep: ctx.sleep, guard });
}

export async function createPost(
  ctx: WorkflowRuntimeContext,
  options: { content: string; targetUrl: string },
): Promise<CreatePostResult> {
  const destination = facebookDestination(options.targetUrl);
  const message = normalizeContent(options.content);
  if (!destination || !message) throw new Error('A Facebook group or home feed URL and non-empty content are required');
  const guard = new SideEffectGuard();

  return withRetry(async () => {
    await ctx.clientManager.navigate(ctx.clientId, { url: destination, waitUntil: 'domcontentloaded' });
    await ctx.sleep(500);
    const initial = await interactionSnapshot(ctx);
    requireDestination(initial, destination);
    const existingIds = new Set<string>();
    const observe = (snap: SnapshotResult): void => {
      for (const post of snap.posts) {
        const link = facebookPost(post.permalink);
        if (link) existingIds.add(link.id);
      }
    };
    observe(initial);
    const trigger = findComposerTrigger({ ...initial, posts: [] });
    if (!trigger) throw new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Could not locate the Facebook post composer');
    await ctx.clientManager.click(ctx.clientId, { ai_id: trigger.ai_id });
    await ctx.sleep(500);

    const modal = await interactionSnapshot(ctx);
    requireDestination(modal, destination);
    const textbox = findComposerTextbox({ ...modal, posts: [], elements: modal.elements.filter((el) => el.dialog_id) });
    if (!textbox?.dialog_id) throw new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Could not locate the Facebook post editor');
    if (textbox.editor_text) throw new Error('The post editor already contains a draft');
    await ctx.clientManager.type(ctx.clientId, { ai_id: textbox.ai_id, text: options.content, humanize: false });
    await ctx.sleep(300);

    const ready = await interactionSnapshot(ctx);
    requireDestination(ready, destination);
    observe(ready);
    const editor = findComposerTextbox({ ...ready, posts: [], elements: ready.elements.filter((el) => el.dialog_id) });
    if (!editor?.dialog_id || normalizeContent(editor.editor_text ?? '') !== message) {
      throw new Error('Could not verify the post draft');
    }
    const publish = findPublishButton({
      ...ready, posts: [], elements: ready.elements.filter((el) => el.dialog_id === editor.dialog_id),
    });
    if (!publish) throw new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Could not locate the Publish button for this draft');

    ctx.onStageChange?.(JOB_STAGES.SUBMITTING);
    guard.markCommitted();
    await ctx.clientManager.click(ctx.clientId, { ai_id: publish.ai_id });
    const url = await confirmInteraction(ctx, (after) => {
      const currentPost = facebookPost(after.url);
      const path = destination === 'https://www.facebook.com/' ? null : new URL(destination).pathname;
      const atDestination = facebookDestination(after.url) === destination;
      if (!atDestination && !(path && currentPost && new URL(currentPost.url).pathname.startsWith(path))) return null;
      for (const post of after.posts) {
        if (normalizeContent(post.message ?? '') !== message) continue;
        const link = facebookPost(post.permalink);
        if (link && !existingIds.has(link.id) && (atDestination || link.id === currentPost?.id)) return link.url;
      }
      return null;
    });
    return { post_url: url, post_excerpt: makeExcerpt(options.content) };
  }, { maxRetries: 2, baseDelayMs: ctx.retryDelayMs, sleep: ctx.sleep, guard });
}

export async function fbSearchAndComment(
  ctx: WorkflowRuntimeContext,
  options: {
    keyword: string;
    maxScrolls: number;
    commentText: string;
    warmupSeconds: number;
  },
): Promise<SearchAndCommentResult> {
  if (options.warmupSeconds > 0) {
    await warmupFeed(ctx, { warmupSeconds: options.warmupSeconds });
  }

  const posts = await searchPosts(ctx, {
    keyword: options.keyword,
    maxScrolls: options.maxScrolls,
  });

  const targetPost = posts.find((p) => Boolean(p.permalink));
  if (!targetPost || !targetPost.permalink) {
    throw new PlatformError(
      ERROR_CODES.ELEMENT_NOT_FOUND,
      `No Facebook post with permalink found for keyword "${options.keyword}"`,
    );
  }

  const commentRes = await commentOnPost(ctx, {
    postUrl: targetPost.permalink,
    commentText: options.commentText,
  });

  return {
    post_url: commentRes.post_url,
    post_excerpt: targetPost.excerpt || commentRes.post_excerpt || '',
    posts,
  };
}
