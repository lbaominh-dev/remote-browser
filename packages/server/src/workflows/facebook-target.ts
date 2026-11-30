const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com']);
const OBJECT_ID = /^(?:[0-9]+|pfbid[A-Za-z0-9]+)$/;

function facebookUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && FACEBOOK_HOSTS.has(url.hostname) &&
      !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

export function facebookPost(raw: string | null | undefined): { id: string; url: string } | null {
  const url = raw && facebookUrl(raw);
  if (!url) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (/^\/(story|permalink)\.php$/i.test(pathname)) {
    const id = url.searchParams.get('story_fbid');
    const owner = url.searchParams.get('id');
    if (!id || !OBJECT_ID.test(id) || !owner || !/^\d+$/.test(owner)) return null;
    return { id, url: `https://www.facebook.com/${pathname.slice(1).toLowerCase()}?story_fbid=${id}&id=${owner}` };
  }
  const pathPost = pathname.match(/^\/(?:groups\/[\w.-]+\/|[\w.-]+\/)?(?:posts|permalink)\/([^/]+)$/i);
  const id = pathPost?.[1];
  return id && OBJECT_ID.test(id) ? { id, url: `https://www.facebook.com${pathname}/` } : null;
}

export function facebookDestination(raw: string): string | null {
  const url = facebookUrl(raw);
  if (!url) return null;
  if (url.pathname === '/') return 'https://www.facebook.com/';
  const group = url.pathname.match(/^\/groups\/([\w.-]+)\/?$/i)?.[1]?.toLowerCase();
  if (!group || ['feed', 'discover', 'create', 'joins', 'search'].includes(group)) return null;
  return `https://www.facebook.com/groups/${group}/`;
}

export function normalizeContent(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}
