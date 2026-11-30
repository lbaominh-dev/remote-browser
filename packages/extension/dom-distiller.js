/**
 * Builds a self-contained IIFE expression to be evaluated in the target page
 * via CDP Runtime.evaluate({ returnByValue: true }).
 *
 * Tags visible articles and interactive elements with sequential `data-ai-id`
 * attributes (`ai-1`, `ai-2`, ...) and returns a distilled JSON snapshot.
 */
export function buildDomDistillerExpression(options = {}) {
  const normalizedOptions = {
    includeInteractive: options.includeInteractive !== false,
    includeInteractionEvidence: options.includeInteractionEvidence === true,
    interactionPostId: typeof options.interactionPostId === 'string' ? options.interactionPostId : null,
    maxPosts: Number.isInteger(options.maxPosts) && options.maxPosts > 0 ? Math.min(options.maxPosts, 100) : 20,
    maxTextLength:
      Number.isInteger(options.maxTextLength) && options.maxTextLength > 0
        ? Math.min(options.maxTextLength, 5000)
        : 1500,
    maxStandaloneElements: 200,
  };

  return `((opts) => {
    const INTERACTIVE_SELECTOR = [
      'a',
      'button',
      'input',
      'textarea',
      '[role="button"]',
      '[role="textbox"]',
      '[contenteditable="true"]',
      '[role="link"]',
      '[role="menuitem"]',
      '[role="tab"]'
    ].join(', ');

    const PERMALINK_RE = /\\/(posts|permalink|photo|reel|videos?|watch|story\\.php|groups\\/[^/]+\\/(?:posts|permalink))/i;
    const PERMALINK_QUERY_RE = /[?&](story_fbid|fbid|pfbid|v)=|pfbid[A-Za-z0-9]+/i;
    const TIMESTAMP_TEXT_RE = /^(\\d+\\s*[smhdwy]|just now|yesterday|\\d+\\s+(min|mins|hr|hrs|hour|hours|day|days|wk|wks))$/i;
    const ARTICLE_SELECTOR = '[role="article"]';
    const MESSAGE_SELECTOR = '[data-ad-preview="message"], [data-ad-comet-preview="message"], [data-ad-rendering-role="story_message"], [data-testid="post_message"]';

    const cleanText = (value, maxLen) => {
      if (!value) return '';
      const normalized = String(value).replace(/\\s+/g, ' ').trim();
      if (maxLen && normalized.length > maxLen) {
        return normalized.slice(0, maxLen) + '...';
      }
      return normalized;
    };

    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;

    // Reset previous tags so ai_id values always reflect the latest snapshot.
    document.querySelectorAll('[data-ai-id]').forEach((el) => {
      el.removeAttribute('data-ai-id');
    });

    let nextId = 1;
    const assignAiId = (el) => {
      const existing = el.getAttribute('data-ai-id');
      if (existing) return existing;
      const id = 'ai-' + nextId++;
      el.setAttribute('data-ai-id', id);
      return id;
    };

    const getVisibleRect = (el) => {
      if (!el || el.nodeType !== 1) return null;
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0' ||
        style.pointerEvents === 'none'
      ) {
        return null;
      }
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      return rect;
    };

    const isNearViewport = (rect) => {
      return (
        rect.bottom >= -vh * 0.5 &&
        rect.top <= vh * 1.5 &&
        rect.right >= -vw * 0.25 &&
        rect.left <= vw * 1.25
      );
    };

    const toRectPayload = (rect) => ({
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });

    const serializeInteractive = (el, rect) => {
      const ai_id = assignAiId(el);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role');
      const ariaLabel = el.getAttribute('aria-label');
      const placeholder = el.getAttribute('placeholder') || el.getAttribute('aria-placeholder');
      const rawText =
        tag === 'input' || tag === 'textarea'
          ? el.value || el.getAttribute('value') || ''
          : el.innerText || el.textContent || '';
      const text = cleanText(rawText, 200);
      const href = tag === 'a' ? (el.href || el.getAttribute('href') || null) : null;
      const contentEditable = Boolean(
        el.isContentEditable || el.getAttribute('contenteditable') === 'true'
      );

      const item = {
        ai_id,
        tag,
        rect: toRectPayload(rect),
      };
      if (role) item.role = role;
      if (ariaLabel) item.ariaLabel = cleanText(ariaLabel, 200);
      if (placeholder) item.placeholder = cleanText(placeholder, 200);
      if (text) item.text = text;
      if (href) item.href = href;
      if (contentEditable) item.contentEditable = true;
      if (opts.includeInteractionEvidence) {
        const dialog = el.closest('[role="dialog"]');
        if (dialog) item.dialog_id = assignAiId(dialog);
        if (contentEditable || tag === 'textarea' || tag === 'input') {
          item.focused = el === document.activeElement || el.contains(document.activeElement);
          item.editor_text = cleanText(rawText, 5000);
        }
      }
      return item;
    };

    const extractAuthor = (articleEl) => {
      const candidates = articleEl.querySelectorAll('h2, h3, h4, strong, a[role="link"]');
      for (const node of candidates) {
        const text = cleanText(node.innerText || node.textContent || '', 120);
        if (text && text.length >= 2 && text.length <= 100 && !TIMESTAMP_TEXT_RE.test(text)) {
          return text;
        }
      }
      return null;
    };

    const extractPermalink = (articleEl) => {
      const anchors = articleEl.querySelectorAll('a[href]');
      let timestampFallback = null;
      for (const anchor of anchors) {
        const href = anchor.href || anchor.getAttribute('href') || '';
        if (!href || href.startsWith('javascript:') || href === '#') continue;
        if (opts.includeInteractionEvidence &&
            (anchor.closest(ARTICLE_SELECTOR) !== articleEl || /[?&](?:comment_id|reply_comment_id)=/i.test(href))) continue;
        if (PERMALINK_RE.test(href) || PERMALINK_QUERY_RE.test(href)) {
          return href;
        }
        if (!timestampFallback) {
          const label = cleanText(
            anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '',
            60
          );
          if (label && TIMESTAMP_TEXT_RE.test(label)) {
            timestampFallback = href;
          }
        }
      }
      return timestampFallback;
    };

    const getInteractionEvidence = (article, permalink) => {
      const messageNode = Array.from(article.querySelectorAll(MESSAGE_SELECTOR))
        .find((el) => el.closest(ARTICLE_SELECTOR) === article && getVisibleRect(el));
      const comments = new Map();
      let captureComments = false;
      if (opts.interactionPostId && permalink) {
        try {
          const url = new URL(permalink);
          captureComments = (url.searchParams.get('story_fbid') ||
            url.pathname.replace(/\\/+$/, '').split('/').pop()) === opts.interactionPostId;
        } catch { /* No usable permalink. */ }
      }
      for (const link of captureComments ? article.querySelectorAll('a[href*="comment_id="]') : []) {
        if (comments.size >= 40) break;
        const comment = link.closest(ARTICLE_SELECTOR);
        if (!comment || comment === article || !getVisibleRect(comment)) continue;
        let id;
        try {
          const params = new URL(link.href).searchParams;
          if (params.has('reply_comment_id')) continue;
          id = params.get('comment_id');
        } catch { continue; }
        if (!id || !/^\\d+$/.test(id) || comments.has(id)) continue;
        const texts = Array.from(comment.querySelectorAll('[dir="auto"]'))
          .filter((el) => el.closest(ARTICLE_SELECTOR) === comment &&
            !el.closest('a, button, [role="button"], [contenteditable="true"]') && getVisibleRect(el))
          .slice(0, 4)
          .map((el) => cleanText(el.innerText || el.textContent, 5000))
          .filter(Boolean);
        comments.set(id, { id, texts });
      }
      const dialog = article.closest('[role="dialog"]');
      return {
        message: messageNode ? cleanText(messageNode.innerText || messageNode.textContent, 5000) : undefined,
        dialog_id: dialog ? assignAiId(dialog) : undefined,
        comments: [...comments.values()],
      };
    };

    const capturedInteractive = new WeakSet();
    const capturedArticles = new WeakSet();
    const posts = [];

    const articleNodes = document.querySelectorAll('div[role="article"]');
    for (const article of articleNodes) {
      if (posts.length >= opts.maxPosts) break;

      // Avoid duplicating nested articles whose ancestor article was already captured.
      let parent = article.parentElement;
      let nestedInCaptured = false;
      while (parent) {
        if (capturedArticles.has(parent)) {
          nestedInCaptured = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (nestedInCaptured) continue;
      if (opts.includeInteractionEvidence && article.parentElement?.closest(ARTICLE_SELECTOR)) continue;

      const rect = getVisibleRect(article);
      if (!rect || !isNearViewport(rect)) continue;

      capturedArticles.add(article);
      const ai_id = assignAiId(article);
      const text = cleanText(article.innerText || article.textContent || '', opts.maxTextLength);
      const interactiveElements = [];

      if (opts.includeInteractive) {
        const descendants = article.querySelectorAll(INTERACTIVE_SELECTOR);
        for (const el of descendants) {
          if (interactiveElements.length >= 40) break;
          if (capturedInteractive.has(el)) continue;
          if (opts.includeInteractionEvidence && el.closest(ARTICLE_SELECTOR) !== article) continue;
          const elRect = getVisibleRect(el);
          if (!elRect || !isNearViewport(elRect)) continue;
          capturedInteractive.add(el);
          interactiveElements.push(serializeInteractive(el, elRect));
        }
      }

      const permalink = extractPermalink(article);
      posts.push({
        ai_id,
        author: extractAuthor(article),
        permalink,
        text,
        interactiveElements,
        ...(opts.includeInteractionEvidence ? getInteractionEvidence(article, permalink) : {}),
      });
    }

    const elements = [];
    if (opts.includeInteractive) {
      const allInteractive = document.querySelectorAll(INTERACTIVE_SELECTOR);
      for (const el of allInteractive) {
        if (elements.length >= opts.maxStandaloneElements) break;
        if (capturedInteractive.has(el)) continue;
        if (opts.includeInteractionEvidence && el.closest(ARTICLE_SELECTOR)) continue;
        const rect = getVisibleRect(el);
        if (!rect || !isNearViewport(rect)) continue;
        capturedInteractive.add(el);
        elements.push(serializeInteractive(el, rect));
      }
    }

    const moderationPending = opts.includeInteractionEvidence &&
      Array.from(document.querySelectorAll('[role="status"], [role="alert"]')).some((node) =>
        getVisibleRect(node) &&
        /pending approval|submitted for approval|chờ phê duyệt|chờ xét duyệt/i.test(node.innerText || ''));

    return {
      url: location.href,
      title: document.title || '',
      viewport: {
        width: vw,
        height: vh,
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
      },
      bodyTextExcerpt: cleanText(document.body ? document.body.innerText : '', 2000),
      ...(opts.includeInteractionEvidence ? { interactionEvidence: true, moderationPending } : {}),
      posts,
      elements,
    };
  })(${JSON.stringify(normalizedOptions)})`;
}
