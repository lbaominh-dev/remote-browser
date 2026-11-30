import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import {
  ANOMALY_TYPES,
  ERROR_CODES,
  WORKFLOW_NAMES,
  WorkflowInputSchema,
  WorkflowOutputSchema,
} from '../../shared/src/index.ts';
import type { SnapshotResult } from '../../shared/src/index.ts';
import { createServer } from '../src/app.ts';
import { ClientManager } from '../src/ws/client-manager.ts';
import type { ClientSocket } from '../src/ws/client-manager.ts';
import {
  WorkflowEngine,
  detectAccountAnomaly,
  findCommentButton,
  findCommentTextbox,
  findComposerTextbox,
  findComposerTrigger,
  findPublishButton,
} from '../src/workflows/index.ts';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

const instantSleep = async (): Promise<void> => {};

let tempDir: string;
let screenshotsDir: string;

before(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'rbp-workflows-test-'));
  screenshotsDir = path.join(tempDir, 'screenshots');
});

after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

class SimulatedExtensionSocket implements ClientSocket {
  readyState: number = WebSocket.OPEN;
  commands: Array<{ id: string; action: string; params: Record<string, unknown> }> = [];
  private readonly manager: ClientManager;
  private readonly clientId: string;
  private readonly handler: (
    action: string,
    params: Record<string, unknown>,
  ) => { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

  constructor(
    manager: ClientManager,
    clientId: string,
    handler: (
      action: string,
      params: Record<string, unknown>,
    ) => { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } },
  ) {
    this.manager = manager;
    this.clientId = clientId;
    this.handler = handler;
  }

  send(raw: string): void {
    const req = JSON.parse(raw) as { id: string; action: string; params: Record<string, unknown> };
    this.commands.push(req);
    queueMicrotask(() => {
      if (this.readyState !== WebSocket.OPEN) return;
      const result = this.handler(req.action, req.params);
      if (result.ok) {
        this.manager.handleMessage(
          this.clientId,
          this,
          JSON.stringify({ id: req.id, ok: true, data: result.data }),
        );
      } else {
        this.manager.handleMessage(
          this.clientId,
          this,
          JSON.stringify({ id: req.id, ok: false, error: result.error }),
        );
      }
    });
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
  }
}

function makeSnapshot(overrides: Partial<SnapshotResult> = {}): SnapshotResult {
  return {
    url: 'https://www.facebook.com/',
    title: 'Facebook',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    bodyTextExcerpt: 'Facebook Home Feed',
    posts: [],
    elements: [],
    ...overrides,
  };
}

// 1. Schema validation tests
test('WorkflowInputSchema and WorkflowOutputSchema validate all 5 workflows and audit shape', () => {
  const s1 = WorkflowInputSchema.parse({
    workflow: WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT,
    client_id: 'c-1',
    input: { keyword: 'thuê nhà Hà Nội', comment_text: 'Quan tâm ạ!' },
  });
  assert.equal(s1.workflow, WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT);
  assert.equal(s1.input.max_scrolls, 5);
  assert.equal(s1.input.warmup_seconds, 20);

  const s2 = WorkflowInputSchema.parse({
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    client_id: 'c-1',
  });
  assert.equal(s2.workflow, WORKFLOW_NAMES.FB_WARMUP_FEED);
  assert.equal(s2.input.warmup_seconds, 20);

  const s3 = WorkflowInputSchema.parse({
    workflow: WORKFLOW_NAMES.FB_SEARCH_POSTS,
    client_id: 'c-1',
    input: { keyword: 'remote jobs' },
  });
  assert.equal(s3.workflow, WORKFLOW_NAMES.FB_SEARCH_POSTS);
  assert.equal(s3.input.max_scrolls, 5);

  const s4 = WorkflowInputSchema.parse({
    workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST,
    client_id: 'c-1',
    input: { post_url: 'https://www.facebook.com/groups/dev/posts/1', comment_text: 'Nice!' },
  });
  assert.equal(s4.workflow, WORKFLOW_NAMES.FB_COMMENT_ON_POST);
  assert.equal(s4.input.warmup_seconds, 0);

  const s5 = WorkflowInputSchema.parse({
    workflow: WORKFLOW_NAMES.FB_CREATE_POST,
    client_id: 'c-1',
    input: { content: 'Hello world!' },
  });
  assert.equal(s5.workflow, WORKFLOW_NAMES.FB_CREATE_POST);
  assert.equal(s5.input.target_url, 'https://www.facebook.com/');

  assert.throws(() =>
    WorkflowInputSchema.parse({ workflow: 'unknown_workflow', client_id: 'c-1', input: {} }),
  );

  const out = WorkflowOutputSchema.parse({
    ok: true,
    client_id: 'c-1',
    workflow: WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT,
    post_url: 'https://www.facebook.com/groups/dev/posts/1',
    post_excerpt: 'Post text',
    action_taken: 'commented',
    executed_at: new Date().toISOString(),
    debug_screenshot: null,
  });
  assert.equal(out.ok, true);
});

// 2. Bilingual selector matching tests (EN + VI)
test('Bilingual selectors match EN and VI Facebook labels without false positives', () => {
  const viSnapshot = makeSnapshot({
    elements: [
      {
        ai_id: 'ai-1',
        tag: 'div',
        role: 'button',
        text: 'Bạn đang nghĩ gì?',
        rect: { x: 10, y: 10, width: 300, height: 40 },
      },
      {
        ai_id: 'ai-2',
        tag: 'div',
        role: 'textbox',
        ariaLabel: 'Viết bình luận công khai...',
        contentEditable: true,
        rect: { x: 10, y: 80, width: 300, height: 40 },
      },
      {
        ai_id: 'ai-3',
        tag: 'div',
        role: 'button',
        ariaLabel: 'Đăng nhập',
        text: 'Đăng nhập',
        rect: { x: 10, y: 130, width: 100, height: 32 },
      },
      {
        ai_id: 'ai-4',
        tag: 'div',
        role: 'button',
        ariaLabel: 'Đăng',
        text: 'Đăng',
        rect: { x: 10, y: 170, width: 100, height: 32 },
      },
      {
        ai_id: 'ai-5',
        tag: 'div',
        role: 'button',
        ariaLabel: 'Bình luận',
        text: 'Bình luận',
        rect: { x: 10, y: 210, width: 100, height: 32 },
      },
    ],
  });

  assert.equal(findComposerTrigger(viSnapshot)?.ai_id, 'ai-1');
  assert.equal(findCommentTextbox(viSnapshot)?.ai_id, 'ai-2');
  assert.equal(findPublishButton(viSnapshot)?.ai_id, 'ai-4'); // skips "Đăng nhập"
  assert.equal(findCommentButton(viSnapshot)?.ai_id, 'ai-5');

  const enSnapshot = makeSnapshot({
    elements: [
      {
        ai_id: 'ai-10',
        tag: 'div',
        role: 'button',
        text: "What's on your mind, Minh?",
        rect: { x: 10, y: 10, width: 300, height: 40 },
      },
      {
        ai_id: 'ai-11',
        tag: 'div',
        role: 'textbox',
        ariaLabel: 'Write a public comment...',
        contentEditable: true,
        rect: { x: 10, y: 60, width: 300, height: 40 },
      },
      {
        ai_id: 'ai-12',
        tag: 'div',
        role: 'button',
        ariaLabel: 'Boost post',
        text: 'Boost post',
        rect: { x: 10, y: 110, width: 100, height: 32 },
      },
      {
        ai_id: 'ai-13',
        tag: 'div',
        role: 'button',
        ariaLabel: 'Post settings',
        text: 'Post settings',
        rect: { x: 10, y: 150, width: 100, height: 32 },
      },
      {
        ai_id: 'ai-14',
        tag: 'div',
        role: 'button',
        ariaLabel: 'Post',
        text: 'Post',
        rect: { x: 10, y: 190, width: 100, height: 32 },
      },
      {
        ai_id: 'ai-15',
        tag: 'div',
        role: 'textbox',
        placeholder: "What's on your mind?",
        contentEditable: true,
        rect: { x: 10, y: 230, width: 300, height: 100 },
      },
    ],
  });

  assert.equal(findComposerTrigger(enSnapshot)?.ai_id, 'ai-10');
  assert.equal(findCommentTextbox(enSnapshot)?.ai_id, 'ai-11');
  assert.equal(findPublishButton(enSnapshot)?.ai_id, 'ai-14'); // skips "Boost post" & "Post settings"
  assert.equal(findComposerTextbox(enSnapshot)?.ai_id, 'ai-15');
});

// 3. End-to-end fb_search_and_comment (EN & VI UIs)
test('fb_search_and_comment runs warmup -> search -> comment -> DOM verification in Vietnamese UI', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  let currentUrl = 'https://www.facebook.com/';
  let commentSubmitted = false;
  let typedComment = '';

  const socket = new SimulatedExtensionSocket(manager, 'fb-vi-1', (action, params) => {
    if (action === 'navigate') {
      currentUrl = String(params.url);
      return { ok: true, data: { url: currentUrl, title: 'Facebook' } };
    }
    if (action === 'scroll') {
      return { ok: true, data: { scrolled: true, steps: params.steps, totalDeltaY: 500 } };
    }
    if (action === 'type') {
      typedComment = String(params.text);
      return { ok: true, data: { typed: true, length: typedComment.length, humanize: true } };
    }
    if (action === 'press_key' && params.key === 'Enter') {
      commentSubmitted = true;
      return { ok: true, data: { pressed: true, key: 'Enter' } };
    }
    if (action === 'snapshot') {
      if (currentUrl.includes('/search/posts/')) {
        return {
          ok: true,
          data: makeSnapshot({
            url: currentUrl,
            posts: [
              {
                ai_id: 'ai-1',
                author: 'Nguyễn An',
                permalink: 'https://www.facebook.com/groups/hanoi/posts/555',
                text: 'Cần tìm căn hộ 2 phòng ngủ khu vực Cầu Giấy giá hợp lý.',
                interactiveElements: [],
              },
            ],
          }),
        };
      }
      if (currentUrl.includes('/posts/555')) {
        return {
          ok: true,
          data: makeSnapshot({
            url: currentUrl,
            interactionEvidence: true,
            posts: [
              {
                ai_id: 'ai-10',
                author: 'Nguyễn An',
                permalink: currentUrl,
                text: 'Cần tìm căn hộ 2 phòng ngủ khu vực Cầu Giấy giá hợp lý.',
                comments: commentSubmitted ? [{ id: '1221', texts: [typedComment] }] : [],
                interactiveElements: [
                  {
                    ai_id: 'ai-11',
                    tag: 'div',
                    role: 'textbox',
                    ariaLabel: 'Viết bình luận công khai...',
                    contentEditable: true,
                    editor_text: commentSubmitted ? '' : typedComment,
                    focused: Boolean(typedComment),
                    rect: { x: 20, y: 400, width: 420, height: 36 },
                  },
                ],
              },
            ],
          }),
        };
      }
      return { ok: true, data: makeSnapshot({ url: currentUrl }) };
    }
    return { ok: true, data: {} };
  });

  manager.registerClient('fb-vi-1', socket);
  const engine = new WorkflowEngine({
    clientManager: manager,
    screenshotsDir,
    sleep: instantSleep,
    retryDelayMs: 0,
  });

  const commentText = 'Mình có căn hộ 2PN ngay Cầu Giấy, inbox nhé!';
  const output = await engine.run({
    workflow: WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT,
    client_id: 'fb-vi-1',
    input: {
      keyword: 'thuê nhà Cầu Giấy',
      max_scrolls: 2,
      comment_text: commentText,
      warmup_seconds: 5,
    },
  });

  assert.equal(output.ok, true);
  assert.equal(output.action_taken, 'commented');
  assert.equal(output.post_url, 'https://www.facebook.com/groups/hanoi/posts/555');
  assert.ok(output.post_excerpt?.includes('Cần tìm căn hộ'));
  assert.equal(output.debug_screenshot, null);
  assert.equal(typedComment, commentText);
  assert.equal(commentSubmitted, true);

  const actions = socket.commands.map((c) => c.action);
  assert.ok(actions.includes('scroll'), 'Expected warmup/search scrolling');
  assert.ok(actions.includes('type'));
  assert.ok(actions.includes('press_key'));
  manager.closeAll();
});

// 4. End-to-end fb_create_post (Vietnamese Group UI)
test('fb_create_post opens composer, types content, and clicks Đăng button', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  let modalOpen = false;
  let published = false;
  let typedContent = '';
  let verificationSnapshots = 0;
  const target = 'https://www.facebook.com/groups/techvn/';
  const content = 'Chia sẻ kinh nghiệm chạy Node 24 native TypeScript!';
  const oldPost = { ai_id: 'ai-old', permalink: target + 'posts/123/', message: content, text: content, interactiveElements: [] };

  const socket = new SimulatedExtensionSocket(manager, 'fb-post-1', (action, params) => {
    if (action === 'navigate') {
      return { ok: true, data: { url: params.url, title: 'Facebook Group' } };
    }
    if (action === 'click') {
      if (params.ai_id === 'ai-trigger') modalOpen = true;
      if (params.ai_id === 'ai-publish') published = true;
      return { ok: true, data: { clicked: true } };
    }
    if (action === 'type') {
      typedContent = String(params.text);
      return { ok: true, data: { typed: true } };
    }
    if (action === 'snapshot') {
      if (published) {
        verificationSnapshots += 1;
        return { ok: true, data: makeSnapshot({
          url: target, interactionEvidence: true,
          posts: verificationSnapshots === 1 ? [oldPost] : [
            oldPost, { ...oldPost, ai_id: 'ai-new', permalink: target + 'posts/124/' },
          ],
        }) };
      }
      if (!modalOpen) {
        return {
          ok: true,
          data: makeSnapshot({
            url: target,
            interactionEvidence: true,
            posts: [oldPost],
            elements: [
              {
                ai_id: 'ai-trigger',
                tag: 'div',
                role: 'button',
                text: 'Bạn viết gì đi...',
                rect: { x: 40, y: 120, width: 400, height: 42 },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        data: makeSnapshot({
          url: target,
          interactionEvidence: true,
          elements: [
            {
              ai_id: 'ai-box',
              tag: 'div',
              role: 'textbox',
              ariaLabel: 'Tạo bài viết công khai...',
              contentEditable: true,
              dialog_id: 'ai-dialog',
              editor_text: typedContent,
              rect: { x: 100, y: 200, width: 450, height: 120 },
            },
            {
              ai_id: 'ai-publish',
              tag: 'div',
              role: 'button',
              ariaLabel: 'Đăng',
              text: 'Đăng',
              dialog_id: 'ai-dialog',
              rect: { x: 100, y: 350, width: 450, height: 40 },
            },
          ],
        }),
      };
    }
    return { ok: true, data: {} };
  });

  manager.registerClient('fb-post-1', socket);
  const engine = new WorkflowEngine({
    clientManager: manager,
    screenshotsDir,
    sleep: instantSleep,
    retryDelayMs: 0,
  });

  const output = await engine.run({
    workflow: WORKFLOW_NAMES.FB_CREATE_POST,
    client_id: 'fb-post-1',
    input: {
      target_url: target,
      content,
    },
  });

  assert.equal(output.ok, true);
  assert.equal(output.action_taken, 'posted');
  assert.equal(output.post_url, target + 'posts/124/');
  assert.equal(verificationSnapshots, 2);
  assert.equal(published, true);
  assert.equal(typedContent, 'Chia sẻ kinh nghiệm chạy Node 24 native TypeScript!');
  assert.equal(output.debug_screenshot, null);
  manager.closeAll();
});

// 5. Auto debug screenshot on TIMEOUT / ELEMENT_NOT_FOUND + Retry Engine
test('Retry engine retries transient TIMEOUT up to 2 times and captures PNG on unrecovered failure', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  let navAttempts = 0;

  // Case A: succeeds on 3rd attempt (2 retries)
  const retrySocket = new SimulatedExtensionSocket(manager, 'retry-ok', (action, params) => {
    if (action === 'navigate') {
      navAttempts += 1;
      if (navAttempts < 3) {
        return {
          ok: false,
          error: { code: ERROR_CODES.TIMEOUT, message: 'Temporary slow load' },
        };
      }
      return { ok: true, data: { url: params.url, title: 'Facebook' } };
    }
    if (action === 'snapshot') {
      return { ok: true, data: makeSnapshot({ url: 'https://www.facebook.com/' }) };
    }
    if (action === 'scroll') {
      return { ok: true, data: { scrolled: true, steps: 1, totalDeltaY: 400 } };
    }
    return { ok: true, data: {} };
  });

  manager.registerClient('retry-ok', retrySocket);
  const engine = new WorkflowEngine({
    clientManager: manager,
    screenshotsDir,
    sleep: instantSleep,
    retryDelayMs: 0,
  });

  const okOut = await engine.run({
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    client_id: 'retry-ok',
    input: { warmup_seconds: 2 },
  });
  assert.equal(okOut.ok, true);
  assert.equal(navAttempts, 3);

  // Case B: persistent ELEMENT_NOT_FOUND exhausts retries and saves PNG screenshot to disk
  const failSocket = new SimulatedExtensionSocket(manager, 'retry-fail', (action, params) => {
    if (action === 'navigate') {
      return { ok: true, data: { url: params.url, title: 'Facebook' } };
    }
    if (action === 'snapshot') {
      return { ok: true, data: makeSnapshot({ elements: [], interactionEvidence: true }) }; // no composer trigger
    }
    if (action === 'screenshot') {
      return { ok: true, data: { format: 'png', data: SAMPLE_PNG_BASE64 } };
    }
    return { ok: true, data: {} };
  });

  manager.registerClient('retry-fail', failSocket);
  const failOut = await engine.run({
    workflow: WORKFLOW_NAMES.FB_CREATE_POST,
    client_id: 'retry-fail',
    input: { content: 'Should fail cleanly' },
  });

  assert.equal(failOut.ok, false);
  assert.equal(failOut.action_taken, 'failed');
  assert.equal(failOut.error?.code, ERROR_CODES.ELEMENT_NOT_FOUND);
  assert.ok(failOut.debug_screenshot, 'Expected debug_screenshot path to be populated');

  const pngBytes = await readFile(failOut.debug_screenshot);
  assert.equal(pngBytes.length > 0, true);
  // PNG magic header: 0x89 0x50 0x4E 0x47
  assert.deepEqual(Array.from(pngBytes.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  manager.closeAll();
});

// 6. CRITICAL No-Duplicate-Submit test
test('NEVER retries comment submit (Enter) if post-submit verification times out', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  let enterCount = 0;
  let submitted = false;
  let draft = '';

  const socket = new SimulatedExtensionSocket(manager, 'no-dup-client', (action, params) => {
    if (action === 'navigate') {
      return { ok: true, data: { url: params.url, title: 'Facebook Post' } };
    }
    if (action === 'type') {
      draft = String(params.text);
      return { ok: true, data: { typed: true } };
    }
    if (action === 'press_key' && params.key === 'Enter') {
      enterCount += 1;
      submitted = true;
      return { ok: true, data: { pressed: true, key: 'Enter' } };
    }
    if (action === 'snapshot') {
      if (submitted) {
        // Simulate timeout right after Enter was sent!
        return {
          ok: false,
          error: { code: ERROR_CODES.TIMEOUT, message: 'Verification snapshot timed out' },
        };
      }
      return {
        ok: true,
        data: makeSnapshot({
          interactionEvidence: true,
          url: 'https://www.facebook.com/groups/dev/posts/777',
          posts: [
            {
              ai_id: 'ai-1',
              author: 'Dev',
              permalink: 'https://www.facebook.com/groups/dev/posts/777',
              text: 'Test post',
              interactiveElements: [
                {
                  ai_id: 'ai-2',
                  tag: 'div',
                  role: 'textbox',
                  ariaLabel: 'Write a comment...',
                  contentEditable: true,
                  editor_text: draft,
                  focused: Boolean(draft),
                  rect: { x: 10, y: 100, width: 300, height: 36 },
                },
              ],
            },
          ],
        }),
      };
    }
    if (action === 'screenshot') {
      return { ok: true, data: { format: 'png', data: SAMPLE_PNG_BASE64 } };
    }
    return { ok: true, data: {} };
  });

  manager.registerClient('no-dup-client', socket);
  const engine = new WorkflowEngine({
    clientManager: manager,
    screenshotsDir,
    sleep: instantSleep,
    retryDelayMs: 0,
  });

  const output = await engine.run({
    workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST,
    client_id: 'no-dup-client',
    input: {
      post_url: 'https://www.facebook.com/groups/dev/posts/777',
      comment_text: 'Unique comment — must never duplicate!',
    },
  });

  assert.equal(output.ok, false);
  assert.equal(output.error?.code, ERROR_CODES.TIMEOUT);
  assert.equal(enterCount, 1, 'Enter MUST be pressed strictly once (zero retries after commit)');
  assert.ok(output.debug_screenshot, 'Expected debug screenshot after post-submit timeout');
  manager.closeAll();
});

// 7. Account Anomaly Detection & Flagging (Checkpoint EN/VI, Login Wall, Feature Block)
test('Account anomalies halt immediately with zero retries, flag client, and resume after clearFlag', async () => {
  // Unit assertions on detectAccountAnomaly
  assert.equal(
    detectAccountAnomaly(
      makeSnapshot({ url: 'https://www.facebook.com/checkpoint/1501092823525282/' }),
    )?.type,
    ANOMALY_TYPES.CHECKPOINT,
  );
  assert.equal(
    detectAccountAnomaly(
      makeSnapshot({
        url: 'https://www.facebook.com/',
        bodyTextExcerpt: 'Tài khoản của bạn đã bị khóa. Vui lòng xác nhận danh tính.',
      }),
    )?.type,
    ANOMALY_TYPES.CHECKPOINT,
  );
  assert.equal(
    detectAccountAnomaly(
      makeSnapshot({
        url: 'https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2F',
        bodyTextExcerpt: 'Log in to Facebook Forgotten password?',
      }),
    )?.type,
    ANOMALY_TYPES.LOGIN_WALL,
  );
  assert.equal(
    detectAccountAnomaly(
      makeSnapshot({
        url: 'https://www.facebook.com/groups/test/posts/1',
        bodyTextExcerpt: 'Bạn tạm thời bị chặn sử dụng tính năng này.',
      }),
    )?.type,
    ANOMALY_TYPES.FEATURE_BLOCK,
  );

  // End-to-end engine halt + flagging behavior
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  let anomalyActive = true;

  const socket = new SimulatedExtensionSocket(manager, 'flagged-client', (action, params) => {
    if (action === 'navigate') {
      return { ok: true, data: { url: params.url, title: 'Facebook' } };
    }
    if (action === 'snapshot') {
      if (anomalyActive) {
        return {
          ok: true,
          data: makeSnapshot({
            url: 'https://www.facebook.com/checkpoint/',
            title: 'Facebook Security Check',
            bodyTextExcerpt: 'Your account has been locked. Confirm your identity.',
          }),
        };
      }
      return { ok: true, data: makeSnapshot({ url: 'https://www.facebook.com/' }) };
    }
    if (action === 'scroll') {
      return { ok: true, data: { scrolled: true, steps: 1, totalDeltaY: 400 } };
    }
    if (action === 'screenshot') {
      return { ok: true, data: { format: 'png', data: SAMPLE_PNG_BASE64 } };
    }
    return { ok: true, data: {} };
  });

  manager.registerClient('flagged-client', socket);
  const engine = new WorkflowEngine({
    clientManager: manager,
    screenshotsDir,
    sleep: instantSleep,
    retryDelayMs: 0,
  });

  const halted = await engine.run({
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    client_id: 'flagged-client',
    input: { warmup_seconds: 5 },
  });

  assert.equal(halted.ok, false);
  assert.equal(halted.action_taken, 'halted_anomaly');
  assert.equal(halted.anomaly?.type, ANOMALY_TYPES.CHECKPOINT);
  assert.equal(halted.anomaly?.flagged_for_review, true);
  assert.ok(halted.debug_screenshot);
  assert.equal(engine.isClientFlagged('flagged-client'), true);

  // Zero retries: navigate should have been called strictly once!
  const navCalls = socket.commands.filter((c) => c.action === 'navigate');
  assert.equal(navCalls.length, 1);

  // Subsequent workflow run must be blocked immediately without sending any browser command.
  const countBefore = socket.commands.length;
  const blocked = await engine.run({
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    client_id: 'flagged-client',
    input: { warmup_seconds: 2 },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.action_taken, 'halted_anomaly');
  assert.equal(socket.commands.length, countBefore);

  // Clear flag & resolve anomaly -> workflow resumes normally.
  anomalyActive = false;
  assert.equal(engine.clearClientFlag('flagged-client'), true);
  const resumed = await engine.run({
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    client_id: 'flagged-client',
    input: { warmup_seconds: 2 },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.action_taken, 'warmed_up');
  manager.closeAll();
});

// 8. Live REST + MCP integration for Phase 2 Workflow Engine
test('REST (/api/workflows/run, flagged, clear-flag) and MCP (run_workflow) work end-to-end', async () => {
  const adminKey = 'wf-admin-key';
  const clientId = 'wf-live-client';

  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    workflowSleep: instantSleep,
    workflowRetryDelayMs: 0,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      adminApiKey: adminKey,
      dataDir: tempDir,
    },
  });

  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  let triggerFeatureBlock = false;

  const { pairing_token: pairingToken } = platform.deviceManager.createDevice({
    id: clientId,
    name: 'Workflow Live Device',
  });

  const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolve, reject) => {
    extWs.once('error', reject);
    extWs.once('open', () => {
      extWs.send(JSON.stringify({ type: 'auth', token: pairingToken }));
    });
    const onAuth = (raw: WebSocket.RawData): void => {
      const msg = JSON.parse(raw.toString('utf8')) as { type?: string };
      if (msg.type === 'auth_ok') {
        extWs.off('message', onAuth);
        resolve();
      }
    };
    extWs.on('message', onAuth);
  });

  extWs.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as {
      id?: string;
      action?: string;
      params?: Record<string, unknown>;
    };
    if (!msg.id || !msg.action) return;

    if (msg.action === 'navigate') {
      extWs.send(JSON.stringify({ id: msg.id, ok: true, data: { url: msg.params?.url } }));
    } else if (msg.action === 'scroll') {
      extWs.send(JSON.stringify({ id: msg.id, ok: true, data: { scrolled: true, steps: 1 } }));
    } else if (msg.action === 'screenshot') {
      extWs.send(
        JSON.stringify({ id: msg.id, ok: true, data: { format: 'png', data: SAMPLE_PNG_BASE64 } }),
      );
    } else if (msg.action === 'snapshot') {
      const snap = triggerFeatureBlock
        ? makeSnapshot({
            url: 'https://www.facebook.com/search/posts/?q=test',
            bodyTextExcerpt: "You're temporarily blocked from using this feature.",
          })
        : makeSnapshot({
            url: 'https://www.facebook.com/search/posts/?q=node24',
            posts: [
              {
                ai_id: 'ai-1',
                author: 'Tech VN',
                permalink: 'https://www.facebook.com/groups/node/posts/888',
                text: 'Node 24 LTS native TypeScript guide',
                interactiveElements: [],
              },
            ],
          });
      extWs.send(JSON.stringify({ id: msg.id, ok: true, data: snap }));
    }
  });

  try {
    // REST: POST /api/workflows/run (fb_search_posts)
    const searchResp = await fetch(`${baseUrl}/api/workflows/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workflow: WORKFLOW_NAMES.FB_SEARCH_POSTS,
        client_id: clientId,
        input: { keyword: 'node24', max_scrolls: 1 },
      }),
    });
    assert.equal(searchResp.status, 200);
    const searchJson = (await searchResp.json()) as {
      ok: boolean;
      action_taken: string;
      post_url: string;
    };
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.action_taken, 'searched');
    assert.equal(searchJson.post_url, 'https://www.facebook.com/groups/node/posts/888');

    // REST: trigger FEATURE_BLOCK -> HTTP 423 + flagged client endpoint + clear-flag endpoint
    triggerFeatureBlock = true;
    const blockedResp = await fetch(`${baseUrl}/api/workflows/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workflow: WORKFLOW_NAMES.FB_SEARCH_POSTS,
        client_id: clientId,
        input: { keyword: 'test', max_scrolls: 1 },
      }),
    });
    assert.equal(blockedResp.status, 423);
    const blockedJson = (await blockedResp.json()) as {
      ok: boolean;
      action_taken: string;
      anomaly: { type: string };
    };
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.action_taken, 'halted_anomaly');
    assert.equal(blockedJson.anomaly.type, ANOMALY_TYPES.FEATURE_BLOCK);

    const flaggedResp = await fetch(`${baseUrl}/api/clients/flagged`, {
      headers: { Authorization: `Bearer ${adminKey}` },
    });
    assert.equal(flaggedResp.status, 200);
    const flaggedJson = (await flaggedResp.json()) as { data: Array<{ client_id: string }> };
    assert.equal(flaggedJson.data.length, 1);
    assert.equal(flaggedJson.data[0]?.client_id, clientId);

    const clearResp = await fetch(`${baseUrl}/api/clients/${clientId}/clear-flag`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminKey}` },
    });
    assert.equal(clearResp.status, 200);
    const clearJson = (await clearResp.json()) as { data: { cleared: boolean } };
    assert.equal(clearJson.data.cleared, true);

    // MCP: run_workflow via StreamableHTTPClientTransport
    triggerFeatureBlock = false;
    const mcpClient = new Client({ name: 'wf-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${adminKey}` } },
    });
    await mcpClient.connect(transport);
    try {
      const mcpResult = await mcpClient.callTool({
        name: 'run_workflow',
        arguments: {
          workflow: WORKFLOW_NAMES.FB_SEARCH_POSTS,
          client_id: clientId,
          input: { keyword: 'node24', max_scrolls: 1 },
        },
      });
      assert.notEqual(mcpResult.isError, true);
      const text = (mcpResult.content as Array<{ text?: string }>)[0]?.text ?? '{}';
      const parsed = WorkflowOutputSchema.parse(JSON.parse(text));
      assert.equal(parsed.ok, true);
      assert.equal(parsed.action_taken, 'searched');
    } finally {
      await mcpClient.close();
    }
  } finally {
    extWs.close();
    await platform.close();
  }
});
