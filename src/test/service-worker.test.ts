import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

// Runs public/sw.js in a sandbox with fake Cache Storage, fetch, and clients.

const ORIGIN = 'https://sampolio.example.com';
const CURRENT_CACHE = 'sampolio-v13';
const SW_SOURCE = fs.readFileSync(path.join(process.cwd(), 'public/sw.js'), 'utf8');

type FakeRequest = { url: string; method: string; mode: string; headers: Headers };
type FakeResponse = { ok: boolean; type: string; status: number; redirected: boolean; clone: () => FakeResponse };
type FakeClient = { url: string; focus: () => Promise<FakeClient | void>; navigate: (url: string) => void };

function makeResponse(status: number, type = 'basic', redirected = false): FakeResponse {
  const res: FakeResponse = { ok: status >= 200 && status < 300, type, status, redirected, clone: () => res };
  return res;
}

function makeClient(url: string) {
  const client: FakeClient = { url, focus: async () => client, navigate: vi.fn() };
  return { ...client, focus: vi.fn(client.focus) };
}

function setup(
  fetchImpl: (req: FakeRequest) => Promise<FakeResponse>,
  { clients = [], beforePut }: { clients?: FakeClient[]; beforePut?: () => Promise<void> } = {},
) {
  const stores = new Map<string, Map<string, FakeResponse>>();
  const openStore = (name: string) => {
    let store = stores.get(name);
    if (!store) {
      store = new Map();
      stores.set(name, store);
    }
    const s = store;
    return {
      put: async (req: FakeRequest | string, res: FakeResponse) => {
        await beforePut?.();
        const url = typeof req === 'string' ? new URL(req, ORIGIN).href : req.url;
        s.delete(url);
        s.set(url, res);
      },
      match: async (req: FakeRequest) => s.get(req.url),
      keys: async () => [...s.keys()].map((url) => ({ url })),
      delete: async (req: { url: string }) => s.delete(req.url),
      addAll: async (urls: string[]) => {
        for (const u of urls) s.set(new URL(u, ORIGIN).href, makeResponse(200));
      },
    };
  };
  const caches = {
    open: async (name: string) => openStore(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (req: FakeRequest | string, options?: { cacheName: string }) => {
      const url = typeof req === 'string' ? new URL(req, ORIGIN).href : req.url;
      if (options?.cacheName) return stores.get(options.cacheName)?.get(url);
      for (const s of stores.values()) if (s.has(url)) return s.get(url);
      return undefined;
    },
  };
  const listeners = new Map<string, (event: unknown) => void>();
  const matchAll = vi.fn(async () => clients);
  const openWindow = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
  const self = {
    location: new URL(ORIGIN),
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll, openWindow },
  };
  vm.runInNewContext(SW_SOURCE, { self, caches, fetch: fetchImpl, URL, Response, Promise, console });

  function beginFetch(pathname: string, overrides: Partial<FakeRequest> = {}) {
    const pending: Promise<unknown>[] = [];
    let response: Promise<FakeResponse | Response> | undefined;
    const request: FakeRequest = { url: `${ORIGIN}${pathname}`, method: 'GET', mode: 'no-cors', headers: new Headers(), ...overrides };
    listeners.get('fetch')!({
      request,
      respondWith: (p: Promise<FakeResponse | Response>) => { response = p; },
      waitUntil: (p: Promise<unknown>) => { pending.push(p); },
    });
    const finish = async () => {
      // waitUntil may be registered while the response resolves.
      while (pending.length) await pending.shift();
    };
    return { response, finish };
  }
  async function dispatchFetch(pathname: string, overrides: Partial<FakeRequest> = {}) {
    const { response, finish } = beginFetch(pathname, overrides);
    const res = await response;
    await finish();
    return res;
  }
  async function activate() {
    const pending: Promise<unknown>[] = [];
    listeners.get('activate')!({ waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.all(pending);
  }
  function clickNotification() {
    const close = vi.fn();
    const pending: Promise<unknown>[] = [];
    listeners.get('notificationclick')!({
      notification: { close },
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    return { close, finished: Promise.all(pending) };
  }
  const staticUrls = () =>
    [...stores.values()].flatMap((s) => [...s.keys()]).filter((u) => u.includes('/_next/static/'));
  return { beginFetch, dispatchFetch, activate, staticUrls, stores, clickNotification, matchAll, openWindow };
}

describe('service worker cache-first branch', () => {
  let status: number;
  let type: string;
  let env: ReturnType<typeof setup>;

  beforeEach(() => {
    status = 200;
    type = 'basic';
    env = setup(async () => makeResponse(status, type));
  });

  it('caches a successful hashed chunk and serves it from cache afterwards', async () => {
    await env.dispatchFetch('/_next/static/chunks/a.js');
    expect(env.staticUrls()).toEqual([`${ORIGIN}/_next/static/chunks/a.js`]);
    status = 502;
    expect((await env.dispatchFetch('/_next/static/chunks/a.js'))?.status).toBe(200);
  });

  it('only reads hashed chunks and the offline page from the current Sampolio cache', async () => {
    const chunk = makeResponse(200);
    const offline = makeResponse(200);
    const fresh = setup(async req => {
      if (req.mode === 'navigate') throw new Error('Offline');
      return chunk;
    });
    fresh.stores.set('another-app', new Map([
      [`${ORIGIN}/_next/static/chunks/a.js`, makeResponse(200)],
      [`${ORIGIN}/offline.html`, makeResponse(200)],
    ]));
    fresh.stores.set(CURRENT_CACHE, new Map([[`${ORIGIN}/offline.html`, offline]]));
    expect(await fresh.dispatchFetch('/_next/static/chunks/a.js')).toBe(chunk);
    expect(await fresh.dispatchFetch('/overview', { mode: 'navigate' })).toBe(offline);
  });

  it('still returns a downloaded chunk if the cache cannot store it', async () => {
    const chunk = makeResponse(200);
    const fresh = setup(async () => chunk, { beforePut: async () => { throw new Error('Quota exceeded'); } });
    expect(await fresh.dispatchFetch('/_next/static/chunks/a.js')).toBe(chunk);
    expect(fresh.staticUrls()).toHaveLength(0);
  });

  it('never stores a 404/5xx, a redirected response, or a non-basic response', async () => {
    status = 502;
    expect((await env.dispatchFetch('/_next/static/chunks/b.js'))?.status).toBe(502);
    status = 404;
    await env.dispatchFetch('/_next/static/chunks/c.js');
    status = 200;
    type = 'opaqueredirect';
    await env.dispatchFetch('/_next/static/chunks/d.js');
    const redirected = setup(async () => makeResponse(200, 'basic', true));
    await redirected.dispatchFetch('/_next/static/chunks/e.js');
    expect(env.staticUrls()).toEqual([]);
    expect(redirected.staticUrls()).toEqual([]);
    // A later successful fetch of the same URL is then cached normally.
    type = 'basic';
    await env.dispatchFetch('/_next/static/chunks/b.js');
    expect(env.staticUrls()).toEqual([`${ORIGIN}/_next/static/chunks/b.js`]);
  });

  it('caps /_next/static/ entries, evicting the oldest first', async () => {
    for (let i = 0; i < 305; i++) await env.dispatchFetch(`/_next/static/chunks/${i}.js`);
    const urls = env.staticUrls();
    expect(urls).toHaveLength(300);
    expect(urls[0]).toBe(`${ORIGIN}/_next/static/chunks/5.js`);
    expect(urls.at(-1)).toBe(`${ORIGIN}/_next/static/chunks/304.js`);
  });

  it('activate drops old Sampolio versions and keeps unrelated caches', async () => {
    const fresh = setup(async () => makeResponse(200));
    for (let i = 0; i < 3; i++) await fresh.dispatchFetch(`/_next/static/chunks/${i}.js`);
    fresh.stores.set('sampolio-v11', new Map([
      [`${ORIGIN}/_next/static/old.js`, makeResponse(200)],
      [`${ORIGIN}/themes/sampolio-light.css`, makeResponse(200)],
    ]));
    fresh.stores.set('sampolio-v12', new Map());
    const foreign = new Map([[`${ORIGIN}/another-app/offline.html`, makeResponse(200)]]);
    fresh.stores.set('another-app-v1', foreign);
    fresh.stores.set('sampolio-preview', new Map());
    await fresh.activate();
    expect(fresh.stores.has('sampolio-v11')).toBe(false);
    expect(fresh.stores.has('sampolio-v12')).toBe(false);
    expect(fresh.stores.has(CURRENT_CACHE)).toBe(true);
    expect(fresh.stores.get('another-app-v1')).toBe(foreign);
    expect(fresh.stores.has('sampolio-preview')).toBe(true);
    expect(fresh.staticUrls()).toHaveLength(3);
  });

  it.each([
    ['/api/auth/get-session', {}],
    ['/auth/signin', {}],
    ['/_next/data/build/home.json', {}],
    ['/?_rsc=route', {}],
    ['/', { headers: new Headers({ RSC: '1' }) }],
    ['/', { method: 'POST' }],
    ['/themes/sampolio-light.css', {}],
    ['/icons/icon-192.png', { url: 'https://another-app.example.com/icons/icon-192.png' }],
  ] as const)('does not intercept sensitive requests or retired styles: %s', async (pathname, overrides) => {
    let fetches = 0;
    const fresh = setup(async () => { fetches += 1; return makeResponse(200); });
    expect(await fresh.dispatchFetch(pathname, overrides)).toBeUndefined();
    expect(fetches).toBe(0);
    expect(fresh.stores.size).toBe(0);
  });
});

describe('service worker icons', () => {
  const iconPath = '/icons/icon-192.png';
  const iconUrl = `${ORIGIN}${iconPath}`;

  it('serves the cached icon while revalidation and the cache write stay alive', async () => {
    const network = Promise.withResolvers<FakeResponse>();
    const putStarted = Promise.withResolvers<void>();
    const put = Promise.withResolvers<void>();
    const oldIcon = makeResponse(200);
    const newIcon = makeResponse(200);
    const env = setup(() => network.promise, {
      beforePut: () => {
        putStarted.resolve();
        return put.promise;
      },
    });
    const icons = new Map([[iconUrl, oldIcon]]);
    env.stores.set(CURRENT_CACHE, icons);

    const { response, finish } = env.beginFetch(iconPath);
    let finished = false;
    const lifetime = finish().then(() => { finished = true; });
    expect(await response).toBe(oldIcon);
    expect(finished).toBe(false);

    network.resolve(newIcon);
    await putStarted.promise;
    expect(finished).toBe(false);
    expect(icons.get(iconUrl)).toBe(oldIcon);
    put.resolve();
    await lifetime;
    expect(icons.get(iconUrl)).toBe(newIcon);
  });

  it('serves a newly fetched icon even if its cache write fails', async () => {
    const icon = makeResponse(200);
    const env = setup(async () => icon, { beforePut: async () => { throw new Error('Quota exceeded'); } });
    expect(await env.dispatchFetch(iconPath)).toBe(icon);
    expect(env.stores.get(CURRENT_CACHE)?.has(iconUrl)).toBe(false);
  });

  it.each([
    ['HTTP error', makeResponse(404)],
    ['redirected response', makeResponse(200, 'basic', true)],
    ['opaque response', makeResponse(0, 'opaque')],
    ['opaque redirect', makeResponse(0, 'opaqueredirect')],
  ])('does not store an icon after a %s', async (_label, response) => {
    const env = setup(async () => response);
    expect(await env.dispatchFetch(iconPath)).toBe(response);
    expect(env.stores.get(CURRENT_CACHE)?.has(iconUrl)).toBe(false);

    const cached = makeResponse(200);
    env.stores.get(CURRENT_CACHE)?.set(iconUrl, cached);
    expect(await env.dispatchFetch(iconPath)).toBe(cached);
    expect(env.stores.get(CURRENT_CACHE)?.get(iconUrl)).toBe(cached);
  });

  it('returns a network error for an uncached icon when offline and keeps a cached icon', async () => {
    const env = setup(async () => { throw new Error('Offline'); });
    expect((await env.dispatchFetch(iconPath))?.type).toBe('error');

    const cached = makeResponse(200);
    env.stores.set(CURRENT_CACHE, new Map([[iconUrl, cached]]));
    expect(await env.dispatchFetch(iconPath)).toBe(cached);
  });
});

describe('service worker check-in notification clicks', () => {
  it.each(['/overview', '/overview?scope=liquid#balances'])('focuses %s without navigating either tab', async (path) => {
    const other = makeClient(`${ORIGIN}/cashflow`);
    const overview = makeClient(`${ORIGIN}${path}`);
    const env = setup(async () => makeResponse(200), { clients: [other, overview] });

    const click = env.clickNotification();
    expect(click.close).toHaveBeenCalledOnce();
    await click.finished;

    expect(env.matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
    expect(overview.focus).toHaveBeenCalledOnce();
    expect(overview.navigate).not.toHaveBeenCalled();
    expect(other.focus).not.toHaveBeenCalled();
    expect(other.navigate).not.toHaveBeenCalled();
    expect(env.openWindow).not.toHaveBeenCalled();
  });

  it('opens Overview when there are no existing tabs', async () => {
    const env = setup(async () => makeResponse(200));
    await env.clickNotification().finished;
    expect(env.openWindow).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/overview`);
  });

  it('opens Overview without focusing or navigating unrelated tabs', async () => {
    const clients = [
      makeClient(`${ORIGIN}/cashflow?return=/overview`),
      makeClient(`${ORIGIN}/overview/extra`),
      makeClient('https://another-app.example.com/overview'),
    ];
    const env = setup(async () => makeResponse(200), { clients });
    await env.clickNotification().finished;
    expect(env.openWindow).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/overview`);
    for (const client of clients) {
      expect(client.focus).not.toHaveBeenCalled();
      expect(client.navigate).not.toHaveBeenCalled();
    }
  });

  it.each(['rejects', 'returns no window'])('opens Overview if focusing the existing tab %s', async (result) => {
    const overview = makeClient(`${ORIGIN}/overview`);
    if (result === 'rejects') overview.focus.mockRejectedValueOnce(new Error('Window closed'));
    else overview.focus.mockResolvedValueOnce(undefined);
    const env = setup(async () => makeResponse(200), { clients: [overview] });
    const opening = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<void>();
    env.openWindow.mockImplementationOnce(() => {
      opening.resolve();
      return opened.promise;
    });

    let finished = false;
    const lifetime = env.clickNotification().finished.then(() => { finished = true; });
    await opening.promise;
    expect(overview.navigate).not.toHaveBeenCalled();
    expect(env.openWindow).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/overview`);
    expect(finished).toBe(false);
    opened.resolve();
    await lifetime;
  });
});
