import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { JOB_STAGES, WORKFLOW_NAMES } from '../../shared/src/index.ts';
import type { SnapshotResult } from '../../shared/src/index.ts';
import { createServer } from '../src/app.ts';
import type { PlatformServer } from '../src/app.ts';

const headers = { authorization: 'Bearer test-admin-key' };
const group = 'https://www.facebook.com/groups/sandbox/';
const postLink = group + 'posts/42/';
const publishedLink = group + 'posts/81/';
const hour = 60 * 60 * 1000;
const rect = { x: 10, y: 10, width: 200, height: 30 };

async function setup(dataDir: string) {
  return createServer({
    config: {
      adminApiKey: 'test-admin-key',
      dataDir,
      dbPath: path.join(dataDir, 'hub.db'),
      host: '127.0.0.1',
      port: 0,
      startupGraceMs: 0,
    },
    startScheduler: false,
    logger: false,
    workflowSleep: async () => {},
    workflowRetryDelayMs: 0,
  });
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for job state');
}

async function attachBrowser(port: number, token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await once(ws, 'open');
  const auth = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'auth', token }));
  const [frame] = await auth;
  assert.equal(JSON.parse(String(frame)).type, 'auth_ok');

  const submit = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let url = '';
  let draft = '';
  let modal = false;
  let published = false;
  let submissions = 0;
  const article = (permalink: string) => ({ ai_id: 'article', permalink, text: 'Test post', interactiveElements: [] });
  const snapshot = (): SnapshotResult => {
    const result: SnapshotResult = {
      url, title: 'Facebook', viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
      bodyTextExcerpt: draft, interactionEvidence: true, posts: [], elements: [],
    };
    if (url === group) {
      if (published) {
        result.posts.push({ ...article(publishedLink), message: draft });
      } else if (modal) {
        result.elements.push(
          { ai_id: 'composer', tag: 'div', role: 'textbox', contentEditable: true,
            ariaLabel: 'Create a post', editor_text: draft, dialog_id: 'modal', rect },
          { ai_id: 'publish', tag: 'button', text: 'Post', dialog_id: 'modal', rect },
        );
      } else {
        result.elements.push({ ai_id: 'open', tag: 'button', text: 'Write something', rect });
      }
    } else if (url === postLink) {
      result.posts.push({
        ...article(postLink),
        comments: published ? [{ id: '501', texts: [draft] }] : [],
        interactiveElements: [{ ai_id: 'comment', tag: 'div', role: 'textbox', ariaLabel: 'Write a comment',
          focused: Boolean(draft) && !published, editor_text: published ? '' : draft, contentEditable: true, rect }],
      });
    }
    return result;
  };
  ws.on('message', async (raw) => {
    const { id, action, params } = JSON.parse(String(raw));
    if (!id || !action) return;
    let data: unknown = {};
    if (action === 'navigate') {
      url = params.url;
    } else if (action === 'type') {
      draft = params.text;
    } else if (action === 'snapshot') {
      data = snapshot();
    } else if (action === 'click' && params.ai_id === 'open') {
      modal = true;
    } else if (action === 'press_key' || (action === 'click' && params.ai_id === 'publish')) {
      submissions += 1;
      submit.resolve();
      await release.promise;
      published = true;
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, ok: true, data }));
  });
  return { ws, submitted: submit.promise, release: release.resolve, submissions: () => submissions };
}

async function enqueue(platform: PlatformServer, payload: Record<string, unknown>) {
  const response = await platform.app.inject({ method: 'POST', url: '/api/jobs', headers, payload });
  assert.equal(response.statusCode, 201, response.body);
  return response.json().data;
}

test('Dashboard APIs queue fixed content and the Hub confirms two concurrent workflows without cross-device duplicates', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rbp-job-queue-'));
  const platform = await setup(dir);
  const browsers: Awaited<ReturnType<typeof attachBrowser>>[] = [];
  try {
    const { port } = await platform.start();
    const postDevice = platform.deviceManager.createDevice({ id: 'publishing-device', name: 'Publisher', max_actions_per_hour: 1 });
    const commentDevice = platform.deviceManager.createDevice({ id: 'comment-device', name: 'Commenter', tags: ['sandbox'], max_actions_per_day: 1 });
    const publisher = await attachBrowser(port, postDevice.pairing_token);
    browsers.push(publisher);
    const commenter = await attachBrowser(port, commentDevice.pairing_token);
    browsers.push(commenter);

    const unauth = await platform.app.inject({ method: 'GET', url: '/api/jobs' });
    assert.equal(unauth.statusCode, 401);
    const created = await platform.app.inject({
      method: 'POST', url: '/api/post-templates', headers, payload: { title: 'Announcement', content: 'Original post text' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const template = created.json().data;
    const publish = await enqueue(platform, {
      workflow: WORKFLOW_NAMES.FB_CREATE_POST, device_id: postDevice.device.id,
      post_template_id: template.id, target_url: group + '?ref=share',
    });
    const edited = await platform.app.inject({
      method: 'PATCH', url: `/api/post-templates/${template.id}`, headers, payload: { content: 'Edited text', archived: true },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(platform.jobStore.getJob(publish.id)?.payload.content, 'Original post text');

    const comment = await enqueue(platform, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, target_tag: 'sandbox', post_url: postLink, comment_text: 'Original comment',
    });
    const duplicate = await enqueue(platform, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, device_id: postDevice.device.id,
      post_url: 'https://m.facebook.com/profile/posts/42?ref=share', comment_text: 'Different text, same post',
    });
    const future = await enqueue(platform, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, target_tag: 'sandbox', post_url: group + 'posts/99/',
      comment_text: 'Scheduled comment', scheduled_at: Date.now() + hour,
    });
    assert.equal(future.wait_reason, 'SCHEDULED');

    platform.jobScheduler.start();
    await Promise.all([publisher.submitted, commenter.submitted]);
    assert.equal(platform.jobStore.getJob(publish.id)?.stage, JOB_STAGES.SUBMITTING);
    assert.equal(platform.jobStore.getJob(comment.id)?.stage, JOB_STAGES.SUBMITTING);
    assert.equal(platform.jobStore.getJob(duplicate.id)?.status, 'pending');
    assert.equal(platform.jobStore.getJob(future.id)?.status, 'pending');

    const manual = await platform.app.inject({
      method: 'POST', url: '/api/workflows/run', headers,
      payload: { workflow: WORKFLOW_NAMES.FB_SEARCH_POSTS, client_id: postDevice.device.id, input: { keyword: 'test' } },
    });
    assert.equal(manual.statusCode, 429);
    publisher.release();
    commenter.release();
    await waitFor(() => platform.jobStore.getJob(publish.id)?.status === 'done' && platform.jobStore.getJob(comment.id)?.status === 'done');
    await platform.jobScheduler.tick();

    assert.equal(platform.jobStore.getJob(publish.id)?.result_url, publishedLink);
    assert.equal(platform.jobStore.getJob(comment.id)?.result_url, postLink);
    assert.equal(platform.jobStore.getJob(duplicate.id)?.error_reason, 'DUPLICATE_INTERACTION');
    assert.equal(publisher.submissions(), 1);
    assert.equal(commenter.submissions(), 1);

    const hourly = await enqueue(platform, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, device_id: postDevice.device.id, post_url: group + 'posts/100/',
      comment_text: 'Next action for publisher',
    });
    const daily = await enqueue(platform, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, target_tag: 'sandbox', post_url: group + 'posts/101/',
      comment_text: 'Next action for commenter',
    });
    assert.equal(hourly.wait_reason, 'RATE_LIMIT');
    assert.equal(daily.wait_reason, 'RATE_LIMIT');
    const later = Date.now() + 2 * hour;
    assert.equal(platform.jobScheduler.describeJob(hourly, later).wait_reason, 'AWAITING_DISPATCH');
    assert.equal(platform.jobScheduler.describeJob(daily, later).wait_reason, 'RATE_LIMIT');

    const cancelled = await platform.app.inject({ method: 'POST', url: `/api/jobs/${future.id}/cancel`, headers });
    assert.equal(cancelled.json().data.error_reason, 'CANCELLED');
  } finally {
    for (const browser of browsers) browser.release();
    await platform.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('One saved post queues a separate job per distinct destination and rejects an invalid batch', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rbp-post-destinations-'));
  const platform = await setup(dir);
  try {
    const template = await platform.app.inject({
      method: 'POST', url: '/api/post-templates', headers,
      payload: { title: 'Announcement', content: 'Scheduled post text' },
    });
    assert.equal(template.statusCode, 201, template.body);
    const scheduledAt = Date.now() + hour;
    const input = {
      workflow: WORKFLOW_NAMES.FB_CREATE_POST,
      post_template_id: template.json().data.id,
      target_tag: 'sandbox',
      scheduled_at: scheduledAt,
    };

    const invalid = await platform.app.inject({
      method: 'POST', url: '/api/jobs', headers,
      payload: { ...input, target_urls: [group, 'https://example.com/'] },
    });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(platform.jobStore.listJobs().length, 0);

    const anotherGroup = 'https://www.facebook.com/groups/another-group/';
    const home = 'https://www.facebook.com/';
    const jobs = await enqueue(platform, {
      ...input, target_urls: [group, 'https://m.facebook.com/groups/SANDBOX?ref=share', anotherGroup, home],
    });
    assert.equal(jobs.length, 3);
    assert.deepEqual(jobs.map((job: { payload: { target_url: string } }) => job.payload.target_url), [group, anotherGroup, home]);
    for (const job of jobs) {
      const stored = platform.jobStore.getJob(job.id);
      assert.equal(stored?.scheduled_at, scheduledAt);
      assert.equal(stored?.payload.target_tag, 'sandbox');
      assert.equal(stored?.payload.content, 'Scheduled post text');
    }
    const cancel = await platform.app.inject({ method: 'POST', url: `/api/jobs/${jobs[0].id}/cancel`, headers });
    assert.equal(cancel.statusCode, 200);
    assert.equal(platform.jobStore.listJobs({ status: 'pending' }).length, 2);
  } finally {
    await platform.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('One comment queues a separate job per post ID and rejects invalid permalinks without creating jobs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rbp-comment-destinations-'));
  const platform = await setup(dir);
  try {
    const scheduledAt = Date.now() + hour;
    const input = {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST,
      target_tag: 'sandbox',
      scheduled_at: scheduledAt,
      comment_text: 'Same comment for each post',
    };
    const invalid = await platform.app.inject({
      method: 'POST', url: '/api/jobs', headers, payload: { ...input, post_urls: [postLink, group] },
    });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.deepEqual(invalid.json().error.details[0].path, ['post_urls', 1]);
    assert.equal(platform.jobStore.listJobs().length, 0);

    const jobs = await enqueue(platform, {
      ...input,
      post_urls: [postLink + '?ref=share', 'https://m.facebook.com/permalink.php?story_fbid=42&id=123', publishedLink],
    });
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs.map((job: { payload: { post_url: string } }) => job.payload.post_url), [postLink, publishedLink]);
    for (const job of jobs) {
      const stored = platform.jobStore.getJob(job.id);
      assert.equal(stored?.scheduled_at, scheduledAt);
      assert.equal(stored?.payload.target_tag, 'sandbox');
      assert.equal(stored?.payload.comment_text, 'Same comment for each post');
    }
  } finally {
    await platform.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('A restart releases reservations before submit and keeps uncertain submissions blocked across browsers', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rbp-job-recovery-'));
  const first = await setup(dir);
  let second: PlatformServer | undefined;
  try {
    const device = first.deviceManager.createDevice({ id: 'previous-browser', name: 'Previous browser' }).device;
    const queueComment = (url: string) => enqueue(first, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, target_tag: 'sandbox', post_url: url, comment_text: 'Original comment',
    });
    const beforeSubmit = await queueComment(group + 'posts/43/');
    const afterSubmit = await queueComment(postLink);
    const now = Date.now();
    const lock = (id: number) => ({ key: `comment:${id}`, targetUrl: group + `posts/${id}/`, contentHash: 'sample-hash' });
    assert.equal(first.jobStore.markRunning(beforeSubmit.id, device.id, null, now, lock(43)), true);
    assert.equal(first.jobStore.markRunning(afterSubmit.id, device.id, null, now, lock(42)), true);
    first.jobStore.updateStage(afterSubmit.id, JOB_STAGES.SUBMITTING, now);
    await first.close();

    second = await setup(dir);
    assert.deepEqual(second.recoverySummary, { requeued: 1, failedSubmitting: 1 });
    const restored = second.jobStore.getJob(beforeSubmit.id)!;
    assert.equal(restored.status, 'pending');
    assert.equal(restored.device_id, null);
    assert.equal(second.jobStore.getInteractionState('comment:43'), undefined);
    const uncertain = second.jobStore.getJob(afterSubmit.id)!;
    assert.equal(second.jobScheduler.describeJob(uncertain).needs_review, true);
    assert.equal(second.jobStore.getInteractionState('comment:42'), 'uncertain');
    assert.equal(second.jobStore.getUsage(device.id, now).hourly, 1);
    const duplicate = await enqueue(second, {
      workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST, target_tag: 'other-browsers', post_url: postLink, comment_text: 'Do not send',
    });
    second.jobScheduler.start();
    assert.equal(second.jobStore.getJob(duplicate.id)?.error_reason, 'DUPLICATE_INTERACTION');
  } finally {
    await first.close();
    await second?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
