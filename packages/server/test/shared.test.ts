import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  ACTION_PARAM_SCHEMAS,
  ClickParamsSchema,
  ClientInfoSchema,
  ERROR_CODES,
  NavigateParamsSchema,
  PlatformError,
  PressKeyParamsSchema,
  RPC_ACTIONS,
  RpcErrorSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  ScreenshotParamsSchema,
  ScrollParamsSchema,
  SnapshotParamsSchema,
  SnapshotResultSchema,
  TypeParamsSchema,
  WsControlMessageSchema,
  isPlatformError,
} from '../../shared/src/index.ts';

type DomDistillerModule = {
  buildDomDistillerExpression: (options?: {
    includeInteractive?: boolean;
    includeInteractionEvidence?: boolean;
    interactionPostId?: string;
    maxPosts?: number;
    maxTextLength?: number;
  }) => string;
};

test('ERROR_CODES exposes the exact 6 standardized error codes', () => {
  assert.deepEqual(Object.values(ERROR_CODES).sort(), [
    'CDP_ERROR',
    'CLIENT_BUSY',
    'CLIENT_OFFLINE',
    'DEBUGGER_DETACHED',
    'ELEMENT_NOT_FOUND',
    'TIMEOUT',
  ]);
});

test('PlatformError serializes cleanly to RpcErrorSchema', () => {
  const err = new PlatformError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Button missing', { ai_id: 'ai-9' });
  assert.equal(isPlatformError(err), true);
  assert.equal(isPlatformError(new Error('plain')), false);
  assert.equal(err.code, 'ELEMENT_NOT_FOUND');
  assert.equal(err.name, 'PlatformError');

  const parsed = RpcErrorSchema.parse(err.toRpcError());
  assert.deepEqual(parsed, {
    code: 'ELEMENT_NOT_FOUND',
    message: 'Button missing',
    details: { ai_id: 'ai-9' },
  });
});

test('RPC_ACTIONS covers all 7 atomic commands with matching schemas', () => {
  const actions = Object.values(RPC_ACTIONS).sort();
  assert.deepEqual(actions, [
    'click',
    'navigate',
    'press_key',
    'screenshot',
    'scroll',
    'snapshot',
    'type',
  ]);
  for (const action of actions) {
    assert.ok(ACTION_PARAM_SCHEMAS[action], `Missing schema for action ${action}`);
  }
});

test('NavigateParamsSchema applies defaults and validates URL', () => {
  const parsed = NavigateParamsSchema.parse({ url: 'https://example.com/feed' });
  assert.equal(parsed.waitUntil, 'domcontentloaded');
  assert.equal(parsed.timeoutMs, undefined);

  assert.throws(() => NavigateParamsSchema.parse({ url: 'not-a-url' }));
  assert.throws(() =>
    NavigateParamsSchema.parse({ url: 'https://example.com', timeoutMs: 200_000 }),
  );
});

test('SnapshotParamsSchema and ScreenshotParamsSchema apply defaults', () => {
  const snap = SnapshotParamsSchema.parse({});
  assert.deepEqual(snap, {
    includeInteractive: true,
    maxPosts: 20,
    maxTextLength: 1500,
  });

  const shot = ScreenshotParamsSchema.parse({});
  assert.deepEqual(shot, {
    format: 'png',
    fullPage: false,
  });
});

test('ClickParamsSchema and TypeParamsSchema require either selector or ai_id', () => {
  assert.throws(() => ClickParamsSchema.parse({}));
  assert.throws(() => TypeParamsSchema.parse({ text: 'hello' }));

  const click = ClickParamsSchema.parse({ ai_id: 'ai-3' });
  assert.equal(click.button, 'left');
  assert.equal(click.clickCount, 1);

  const type = TypeParamsSchema.parse({ selector: 'textarea', text: 'Xin chào' });
  assert.equal(type.humanize, true);
  assert.equal(type.clearFirst, false);
});

test('ScrollParamsSchema and PressKeyParamsSchema validate inputs', () => {
  const scroll = ScrollParamsSchema.parse({});
  assert.deepEqual(scroll, {
    steps: 3,
    deltaY: 500,
    deltaX: 0,
    minDelayMs: 200,
    maxDelayMs: 700,
  });

  const key = PressKeyParamsSchema.parse({ key: 'Enter', modifiers: ['Shift'] });
  assert.deepEqual(key, { key: 'Enter', modifiers: ['Shift'] });
  assert.throws(() => PressKeyParamsSchema.parse({ key: '' }));
});

test('RPC envelopes and WebSocket control messages parse correctly', () => {
  const req = RpcRequestSchema.parse({ id: 'req-1', action: 'snapshot' });
  assert.deepEqual(req, { id: 'req-1', action: 'snapshot', params: {} });

  const res = RpcResponseSchema.parse({ id: 'req-1', ok: true, data: { url: 'https://x.test' } });
  assert.equal(res.ok, true);

  assert.equal(WsControlMessageSchema.parse({ type: 'ping', ts: 123 }).type, 'ping');
  assert.equal(WsControlMessageSchema.parse({ type: 'pong', ts: 123 }).type, 'pong');
  assert.equal(
    WsControlMessageSchema.parse({
      type: 'hello',
      clientId: 'client-1',
      metadata: { profileName: 'acc-1', debuggerAttached: false },
    }).type,
    'hello',
  );
  assert.equal(
    WsControlMessageSchema.parse({
      type: 'status',
      attachedTabId: 42,
      url: 'https://facebook.com',
      title: 'Facebook',
      debuggerAttached: true,
    }).type,
    'status',
  );

  const clientInfo = ClientInfoSchema.parse({
    clientId: 'client-1',
    profileName: 'acc-1',
    status: 'idle',
    connectedAt: new Date().toISOString(),
    lastHeartbeatAt: new Date().toISOString(),
    debuggerAttached: true,
    attachedTabId: 42,
    currentUrl: 'https://facebook.com',
    currentTitle: 'Facebook',
    activeRequestId: null,
  });
  assert.equal(clientInfo.status, 'idle');
});

test('buildDomDistillerExpression produces valid JS and conforms to SnapshotResultSchema', async () => {
  const { buildDomDistillerExpression } = (await import(
    new URL('../../extension/dom-distiller.js', import.meta.url).href
  )) as DomDistillerModule;
  const expr = buildDomDistillerExpression({
    includeInteractive: true,
    maxPosts: 10,
    maxTextLength: 500,
  });

  // Verify expression parses cleanly as JS.
  const script = new vm.Script(expr);

  const makeEl = ({
    tagName = 'DIV',
    attrs = {},
    text = '',
    href = null,
    rect = { left: 10, top: 20, width: 200, height: 40 },
    style = { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
    children = [],
    parentElement = null,
  }: {
    tagName?: string;
    attrs?: Record<string, string>;
    text?: string;
    href?: string | null;
    rect?: { left: number; top: number; width: number; height: number };
    style?: { display: string; visibility: string; opacity: string; pointerEvents: string };
    children?: unknown[];
    parentElement?: unknown;
  }) => {
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      nodeType: 1,
      tagName,
      innerText: text,
      textContent: text,
      href,
      isContentEditable: attrMap.get('contenteditable') === 'true',
      parentElement,
      _style: style,
      _children: children,
      getAttribute(name: string) {
        return attrMap.has(name) ? (attrMap.get(name) ?? null) : null;
      },
      setAttribute(name: string, value: string) {
        attrMap.set(name, String(value));
      },
      removeAttribute(name: string) {
        attrMap.delete(name);
      },
      getBoundingClientRect() {
        return {
          left: rect.left,
          top: rect.top,
          right: rect.left + rect.width,
          bottom: rect.top + rect.height,
          width: rect.width,
          height: rect.height,
        };
      },
      querySelectorAll(selector: string) {
        if (selector === 'a[href]') {
          return (children as Array<{ tagName: string; href: string | null }>).filter(
            (c) => c.tagName === 'A' && c.href,
          );
        }
        if (selector.includes('h2')) {
          return (children as Array<{ tagName: string }>).filter((c) => c.tagName === 'H3');
        }
        return (children as Array<{ tagName: string }>).filter(
          (c) => c.tagName === 'BUTTON' || c.tagName === 'A',
        );
      },
    };
    return el;
  };

  const authorNode = makeEl({ tagName: 'H3', text: 'Alice Nguyen' });
  const linkNode = makeEl({
    tagName: 'A',
    attrs: { href: 'https://facebook.com/groups/tech/posts/12345' },
    href: 'https://facebook.com/groups/tech/posts/12345',
    text: '2h',
  });
  const likeBtn = makeEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Like' },
    text: 'Like',
  });
  const hiddenBtn = makeEl({
    tagName: 'BUTTON',
    text: 'Hidden',
    style: { display: 'none', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
  });
  const articleEl = makeEl({
    tagName: 'DIV',
    attrs: { role: 'article', 'data-ai-id': 'stale-id' },
    text: 'Alice Nguyen Hello world post content!',
    children: [authorNode, linkNode, likeBtn, hiddenBtn],
  });
  const searchInput = makeEl({
    tagName: 'INPUT',
    attrs: { placeholder: 'Search Facebook' },
    rect: { left: 50, top: 10, width: 220, height: 32 },
  });

  const sandbox = {
    location: { href: 'https://facebook.com/' },
    document: {
      title: 'Facebook',
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      body: { innerText: 'Facebook Feed Alice Nguyen Hello world post content!' },
      querySelectorAll(selector: string) {
        if (selector === '[data-ai-id]') return [articleEl];
        if (selector === 'div[role="article"]') return [articleEl];
        return [linkNode, likeBtn, hiddenBtn, searchInput];
      },
    },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 120,
      getComputedStyle(el: { _style: Record<string, string> }) {
        return el._style;
      },
    },
  };

  const rawResult = script.runInNewContext(sandbox);
  const parsed = SnapshotResultSchema.parse(rawResult);

  assert.equal(parsed.url, 'https://facebook.com/');
  assert.equal(parsed.title, 'Facebook');
  assert.equal(parsed.posts.length, 1);
  assert.equal(parsed.posts[0]?.ai_id, 'ai-1');
  assert.equal(parsed.posts[0]?.author, 'Alice Nguyen');
  assert.equal(parsed.posts[0]?.permalink, 'https://facebook.com/groups/tech/posts/12345');
  assert.equal(parsed.posts[0]?.interactiveElements.length, 2); // linkNode + likeBtn (hiddenBtn excluded)
  assert.equal(parsed.elements.length, 1); // searchInput only (deduped from post interactive elements)
  assert.equal(parsed.elements[0]?.placeholder, 'Search Facebook');
});

test('submission snapshots distinguish the post body, nested comments, and a focused draft', async () => {
  const { buildDomDistillerExpression } = (await import(
    new URL('../../extension/dom-distiller.js', import.meta.url).href
  )) as DomDistillerModule;
  const url = 'https://www.facebook.com/groups/sandbox/posts/819/';
  class Element {
    nodeType = 1;
    parentElement: Element | null = null;
    children: Element[] = [];
    readonly tagName: string;
    readonly attrs: Record<string, string>;
    readonly innerText: string;
    constructor(tag: string, attrs: Record<string, string> = {}, text = '') {
      this.tagName = tag;
      this.attrs = attrs;
      this.innerText = text;
    }
    get href() { return this.attrs.href; }
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    setAttribute(name: string, val: string) { this.attrs[name] = val; }
    removeAttribute(name: string) { delete this.attrs[name]; }
    append(...children: Element[]) {
      for (const child of children) {
        child.parentElement = this;
        this.children.push(child);
      }
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 50, bottom: 50, width: 50, height: 50 }; }
    matches(selector: string) {
      return selector.split(',').some((item) => {
        const [whole, tag, attr, op, val] = item.trim()
          .match(/^([a-z0-9]*)(?:\[([\w-]+)(?:(\*=|=)"([^"]*)")?\])?$/i) ?? [];
        if (!whole || (tag && tag.toUpperCase() !== this.tagName)) return false;
        if (!attr) return true;
        const current = this.attrs[attr];
        return op === '=' ? current === val : op === '*=' ? current?.includes(val!) : current !== undefined;
      });
    }
    closest(selector: string): Element | null {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
    }
    contains(element: Element | null): boolean {
      return element === this || this.children.some((child) => child.contains(element));
    }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
  }
  const body = new Element('BODY');
  const article = new Element('DIV', { role: 'article' });
  const comment = new Element('DIV', { role: 'article' });
  const editor = new Element('DIV', { role: 'textbox', contenteditable: 'true' }, 'Unsent draft');
  body.append(article);
  article.append(
    comment,
    new Element('A', { href: url }, '1h'),
    new Element('DIV', { 'data-ad-preview': 'message' }, 'Posted text'),
    editor,
  );
  comment.append(
    new Element('A', { href: url + '?comment_id=123' }, '1m'),
    new Element('DIV', { dir: 'auto' }, 'Posted comment'),
  );
  const result = SnapshotResultSchema.parse(new vm.Script(buildDomDistillerExpression({
    includeInteractionEvidence: true,
    interactionPostId: '819',
  })).runInNewContext({
    URL,
    location: { href: url },
    document: { body, title: 'Facebook', activeElement: editor, querySelectorAll: body.querySelectorAll.bind(body) },
    window: { innerWidth: 1000, innerHeight: 800, scrollX: 0, scrollY: 0, getComputedStyle: () => ({}) },
  }));
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0]?.permalink, url);
  assert.equal(result.posts[0]?.message, 'Posted text');
  assert.deepEqual(result.posts[0]?.comments, [{ id: '123', texts: ['Posted comment'] }]);
  const draft = result.posts[0]?.interactiveElements.find((element) => element.role === 'textbox');
  assert.equal(draft?.editor_text, 'Unsent draft');
  assert.equal(draft?.focused, true);
});
