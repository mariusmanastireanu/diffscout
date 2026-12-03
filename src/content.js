// Cmd/Ctrl+click an identifier in a PR diff to jump to its definition.
// Resolution order: definition inside the PR diff (scroll there) -> elsewhere in the clicked file
// -> elsewhere in other PR files -> file named after the symbol (repo tree) -> GitHub code search
// (needs token) -> GitHub symbol search page.

(() => {
  const R = self.DiffScout;
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
  const PR_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/;
  const CACHE_MS = 5 * 60 * 1000;
  const KEYWORDS = new Set(('abstract as async await boolean break case catch char class const continue def default defer do double ' +
    'elif else enum export extends false final finally float fn for from func function go if impl implements import in instanceof ' +
    'int interface let long match mod module mut new nil none null object override package pass private protected pub public ' +
    'raise return self static string struct super switch synchronized this throw throws trait true try type typeof use val var ' +
    'void while with yield').split(' '));
  // Keywords in some languages but ordinary names in others (Java's `FilingStatus.from(...)`, JS's `str.match(...)`):
  // clickable when called or reached through a dot, `from(x)`, `x.match(re)`, `Foo::from`.
  const SOFT_KEYWORDS = new Set(('as async await def default defer export fn from func go impl let match mod module none ' +
    'object pass string type use val with yield').split(' '));

  const isModifier = (e) => (IS_MAC ? e.metaKey : e.ctrlKey);
  const prInfo = () => {
    const m = PR_PATH.exec(location.pathname);
    return m && { owner: m[1], repo: m[2], number: m[3], key: `${m[1]}/${m[2]}/${m[3]}` };
  };

  // ---------- GitHub API (through the service worker, which holds the token) ----------

  const api = (path, raw = false) => chrome.runtime.sendMessage({ type: 'api', path, raw });
  const cache = new Map();
  async function cached(key, fn) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < CACHE_MS) return hit.v;
    const v = fn();
    cache.set(key, { t: Date.now(), v });
    v.catch(() => cache.delete(key));
    return v;
  }

  class ApiError extends Error {
    constructor(res) {
      super(res.rateLimited ? 'GitHub API rate limit hit' : `GitHub API error ${res.status || res.error}`);
      this.res = res;
    }
  }
  async function must(p) { const r = await p; if (!r.ok) throw new ApiError(r); return r.data; }

  async function sha256(s) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function loadPr(pr) {
    return cached(`pr:${pr.key}`, async () => {
      const base = `/repos/${pr.owner}/${pr.repo}`;
      const meta = await must(api(`${base}/pulls/${pr.number}`));
      const files = [];
      for (let page = 1; page <= 30; page++) {
        const batch = await must(api(`${base}/pulls/${pr.number}/files?per_page=100&page=${page}`));
        files.push(...batch);
        if (batch.length < 100) break;
      }
      const byPath = new Map();
      const byHash = new Map();
      for (const f of files) {
        const lines = R.parsePatch(f.patch);
        const entry = { path: f.filename, hash: await sha256(f.filename), lines, newLines: new Set(lines.map((l) => l.line)) };
        byPath.set(entry.path, entry);
        byHash.set(entry.hash, entry);
      }
      return { base, headSha: meta.head.sha, byPath, byHash };
    });
  }

  const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');
  const fileText = (ctx, path) =>
    cached(`file:${ctx.headSha}:${path}`, () => must(api(`${ctx.base}/contents/${encodePath(path)}?ref=${ctx.headSha}`, true)));
  const repoTree = (ctx) =>
    cached(`tree:${ctx.headSha}`, async () => {
      const t = await must(api(`${ctx.base}/git/trees/${ctx.headSha}?recursive=1`));
      return t.tree.filter((n) => n.type === 'blob').map((n) => n.path);
    });

  // ---------- DOM helpers ----------

  function wordAt(x, y) {
    let node, offset;
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (!p) return null;
      node = p.offsetNode; offset = p.offset;
    } else {
      const r = document.caretRangeFromPoint(x, y);
      if (!r) return null;
      node = r.startContainer; offset = r.startOffset;
    }
    if (!node || node.nodeType !== Node.TEXT_NODE) return null;
    const cell = node.parentElement?.closest('.blob-code-inner, td.blob-code, [class*="diff-text"], [class*="DiffLine"], [class*="diff-line"], [data-testid*="diff"], [role="gridcell"], pre, code');
    if (!cell) return null;
    const t = node.textContent;
    const isWordChar = (c) => /[\w$]/.test(c);
    let s = offset, e = offset;
    while (s > 0 && isWordChar(t[s - 1])) s--;
    while (e < t.length && isWordChar(t[e])) e++;
    const word = t.slice(s, e);
    if (!/^[A-Za-z_$][\w$]*$/.test(word) || (KEYWORDS.has(word) && !SOFT_KEYWORDS.has(word))) return null;
    const range = document.createRange();
    range.setStart(node, s); range.setEnd(node, e);
    const hit = [...range.getClientRects()].some((r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1);
    if (!hit) return null;
    const before = document.createRange();
    before.setStart(cell, 0); before.setEnd(node, s);
    // Is it called, `name(` or `name<T>(`? GitHub puts highlighted tokens in their own spans, so the `(` is
    // usually in a later text node: read the rest of the line cell, not just this node.
    const after = document.createRange();
    after.setStart(node, e); after.setEnd(cell, cell.childNodes.length);
    const call = /^\s*(<[^<>()]*>\s*)?\(/.test(after.toString());
    const lead = before.toString().split('\n').pop();
    if (KEYWORDS.has(word) && !call && !/(\.|::|->)\s*$/.test(lead)) return null; // `from x import y`, `x as y`
    return { word, range, node, call, receiver: R.receiverOf(lead) };
  }

  // Which PR file does this element belong to? GitHub tags files and line numbers with diff-<sha256(path)>.
  function fileOf(el) {
    const HASH = /^diff-([0-9a-f]{64})/;
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const m = HASH.exec(a.id || '');
      if (m) return { hash: m[1] };
      const path = a.dataset?.tagsearchPath || a.dataset?.path || a.getAttribute?.('data-file-path');
      if (path) return { path };
      if (a.tagName === 'TR' || a.getAttribute('role') === 'row') {
        const inner = [...a.querySelectorAll('[id*="diff-"]')].map((n) => HASH.exec(n.id)).find(Boolean);
        if (inner) return { hash: inner[1] };
      }
    }
    return null;
  }

  let toastEl, toastTimer;
  // `action` adds a button to the toast, e.g. { label: 'Sign in', run: () => ... }.
  function toast(msg, ms = 2500, action = null) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'diffscout-toast';
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.toggle('diffscout-actionable', !!action);
    if (action) {
      const btn = document.createElement('button');
      btn.textContent = action.label;
      btn.onclick = () => { toastEl.classList.remove('diffscout-show'); action.run(); };
      toastEl.appendChild(btn);
    }
    toastEl.classList.add('diffscout-show');
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => toastEl.classList.remove('diffscout-show'), ms);
  }

  // Explain an API failure, with a button that fixes it where possible.
  function explainFailure(r) {
    const openOptions = () => chrome.runtime.sendMessage({ type: 'openOptions' });
    if (r.authFailed) return toast('Your GitHub sign-in has expired or was revoked.', 8000, { label: 'Sign in again', run: openOptions });
    if (r.ssoUrl) return toast('This organization uses single sign-on. Authorize DiffScout for it, then try again.', 8000, { label: 'Authorize', run: () => chrome.runtime.sendMessage({ type: 'openTab', url: r.ssoUrl }) });
    if (r.restrictedOrg) return toast(`${r.restrictedOrg} restricts third-party apps. Request approval for DiffScout, or ask an org owner.`, 10000, { label: 'Request access', run: () => chrome.runtime.sendMessage({ type: 'openAppSettings' }) });
    if (r.rateLimited) return r.hasToken
      ? toast('GitHub rate limit reached. Try again in a few minutes.', 5000)
      : toast('GitHub rate limit reached. Sign in to get a much higher limit.', 8000, { label: 'Sign in', run: openOptions });
    if (!r.hasToken && (r.status === 404 || r.status === 403)) return toast('This looks like a private repository. Sign in with GitHub so DiffScout can read it.', 8000, { label: 'Sign in', run: openOptions });
    if (r.status === 404) return toast("Your GitHub account can't read this repository from DiffScout. Its organization may need to approve the app.", 8000, { label: 'Settings', run: openOptions });
    return toast(`DiffScout: GitHub API error ${r.status || r.error}`, 4000);
  }

  function flash(el) {
    const row = el.closest('tr') || el;
    row.classList.remove('diffscout-flash');
    void row.offsetWidth;
    row.classList.add('diffscout-flash');
  }

  const waitFor = (fn, ms) => new Promise((resolve) => {
    const end = Date.now() + ms;
    (function tick() {
      const v = fn();
      if (v || Date.now() > end) resolve(v); else setTimeout(tick, 100);
    })();
  });

  // ---------- Resolution ----------

  async function resolve(pr, word, clicked, receiver, opts = {}) {
    const ctx = await loadPr(pr);
    const cur = clicked && (clicked.hash ? ctx.byHash.get(clicked.hash) : ctx.byPath.get(clicked.path));
    const currentPath = cur?.path || clicked?.path;
    const curText = currentPath ? await fileText(ctx, currentPath).catch(() => null) : null;

    // For `obj.method`, only files named after obj's (guessed) type count as the method's home.
    const types = receiver ? R.receiverTypes(curText, receiver).map(R.normalize) : [];
    const isTypeFile = (path) => types.includes(R.normalize(R.stem(path)));

    // 1. Definition visible in the PR diff (prefer the clicked file, then a file named after the symbol).
    const diffDefinition = (onlyTypeFiles) => {
      let best = null;
      for (const f of ctx.byPath.values()) {
        if (onlyTypeFiles && !isTypeFile(f.path)) continue;
        for (const l of f.lines) {
          let s = R.definitionScore(l.text, word, opts);
          if (!s) continue;
          if (f.path === currentPath && !receiver) s += 5;
          if (R.normalize(R.stem(f.path)) === R.normalize(word)) s += 10;
          if (!best || s > best.score) best = { path: f.path, line: l.line, score: s };
        }
      }
      return best;
    };
    let best = diffDefinition(types.length > 0);
    if (best) return best;

    // 1b. The receiver's type, then its parent types, e.g. petValidator.validate -> PetValidator.java, or
    // BaseValidator.java when PetValidator extends it. If none of them declares the method (inherited from a
    // library, like Spring Data's save), show the type's declaration instead of an unrelated method elsewhere.
    const tree = await repoTree(ctx).catch(() => []);
    const typeHome = async (type) => {
      const inDiff = [...ctx.byPath.keys()].filter((p) => R.normalize(R.stem(p)) === R.normalize(type));
      for (const path of [...inDiff, ...R.rankCandidatePaths(tree, type, { currentPath }).slice(0, 2)]) {
        const text = await fileText(ctx, path).catch(() => null);
        const decl = R.findDefinitionInText(text, type);
        if (decl && decl.score >= 100) return { path, text, line: decl.line };
      }
      return null;
    };
    if (receiver) {
      const queue = R.receiverTypes(curText, receiver).filter((t) => /^[A-Z]/.test(t)).map((t) => [t, 0]);
      const seen = new Set();
      let declared = null;
      while (queue.length) {
        const [type, depth] = queue.shift();
        if (seen.has(type)) continue;
        seen.add(type);
        const home = await typeHome(type);
        if (!home) continue;
        const d = R.findDefinitionInText(home.text, word, opts);
        if (d) return { path: home.path, line: d.line };
        const parents = R.superTypes(home.text.split('\n').slice(home.line - 1, home.line + 3).join('\n'));
        if (!declared) declared = { home, type, parents };
        if (depth < 2) for (const t of parents) queue.push([t, depth + 1]);
      }
      if (declared) {
        const from = declared.parents.length ? ` (inherited from ${declared.parents.join(', ')})` : '';
        return { path: declared.home.path, line: declared.home.line, note: `${word} isn't declared in ${declared.type}${from}` };
      }
    }
    if (types.length && (best = diffDefinition(false))) return best;

    // 2. Defined elsewhere in the clicked file (outside the visible hunks).
    const own = R.findDefinitionInText(curText, word, opts);
    if (own) return { path: currentPath, line: own.line };

    // 2b. Follow the clicked file's import of the symbol, e.g. `from .app import Flask` -> src/flask/app.py.
    const hints = R.importHints(curText, word, currentPath);
    for (const path of R.pathsForHints(tree, hints).slice(0, 4)) {
      const d = R.findDefinitionInText(await fileText(ctx, path).catch(() => null), word, opts);
      if (d) return { path, line: d.line };
    }

    // 3. Defined in another file this PR touches, outside its hunks (covers methods called across changed files).
    const prFiles = [...ctx.byPath.keys()].filter((p) => p !== currentPath).slice(0, 40);
    const texts = await Promise.all(prFiles.map((p) => fileText(ctx, p).catch(() => null)));
    best = null;
    texts.forEach((text, i) => {
      const d = R.findDefinitionInText(text, word, opts);
      if (d && (!best || d.score > best.score)) best = { path: prFiles[i], line: d.line, score: d.score };
    });
    if (best && best.score >= 50) return best;

    // 4. A file named after the symbol, ranked by language and import statements in the clicked file.
    const tried = new Set(prFiles);
    const checkPaths = async (paths) => {
      let fallback = null;
      for (const path of paths) {
        tried.add(path);
        const text = await fileText(ctx, path).catch(() => null);
        const d = R.findDefinitionInText(text, word, opts);
        if (d && d.score >= 50) return { path, line: d.line };
        if (d && !fallback) fallback = { path, line: d.line };
      }
      return fallback;
    };
    const byName = R.rankCandidatePaths(tree, word, { currentPath, hints }).slice(0, 4);
    const named = await checkPaths(byName);
    if (named) return named;
    if (byName.length && R.stem(byName[0]) === word) return { path: byName[0], line: 1 };

    // 5. GitHub code search (requires a token; searches the default branch, verified against PR head).
    const q = encodeURIComponent(`${word} repo:${pr.owner}/${pr.repo}`);
    const search = await api(`/search/code?q=${q}&per_page=30`);
    if (search.ok) {
      const paths = search.data.items.map((i) => i.path).filter((p) => !tried.has(p));
      const fam = (p) => (currentPath && p.split('.').pop() === currentPath.split('.').pop() ? 0 : 1);
      const hinted = (p) => (hints.some((h) => p.toLowerCase().includes(h)) ? 0 : 1);
      paths.sort((a, b) => hinted(a) - hinted(b) || fam(a) - fam(b));
      const found = await checkPaths(paths.slice(0, 6));
      if (found) return found;
    }
    return null;
  }

  // The new-side cell for `line` of a PR file. The classic diff view ids it diff-<hash>R<line>; newer views may
  // only tag cells with data-line-number, so fall back to that inside the file's container, right side first.
  function findLine(file, line) {
    const byId = document.getElementById(`diff-${file.hash}R${line}`);
    if (byId) return byId;
    const box = fileBox(file);
    if (!box) return null;
    const cells = [...box.querySelectorAll(`[data-line-number="${line}"]`)];
    return cells.find((c) => /R\d+$/.test(c.id) || c.closest('[data-split-side="right"]') || /rnum|right|new/i.test(c.className)) || null;
  }

  const fileBox = (file) => document.getElementById(`diff-${file.hash}`) ||
    [...document.querySelectorAll('[data-tagsearch-path], [data-path], [data-file-path]')]
      .find((n) => [n.dataset.tagsearchPath, n.dataset.path, n.dataset.filePath].includes(file.path)) || null;

  // ---------- Back / Forward ----------
  // GitHub sets history.scrollRestoration = 'manual' and handles Back itself, which only scrolls to the file.
  // So each jump records where the reader was (the clicked line and where it sat on screen) against the current
  // history entry, and puts it back when Back or Forward returns to that entry. Positions live here, keyed by the
  // Navigation API's entry key, not in history.state.
  const marks = new Map();
  const entryKey = () => (typeof navigation !== 'undefined' ? navigation.currentEntry?.key : null);
  function scrollerOf(el) {
    for (let a = el?.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      if (/(auto|scroll|overlay)/.test(getComputedStyle(a).overflowY) && a.scrollHeight > a.clientHeight) return a;
    }
    return document.scrollingElement || document.documentElement;
  }
  // Keep `el` at `want` px from the top of the viewport for a moment: GitHub keeps rendering files above it after a
  // jump (pushing it down) and scrolls to the file on Back. Stops as soon as the reader scrolls or types.
  let unpin = () => {};
  function pin(el, scroller, want, ms = 1500) {
    unpin(); // one pinned line at a time, e.g. Back pressed twice quickly
    if (!el.getBoundingClientRect) return;
    let stop = false;
    const cancel = () => { stop = true; };
    unpin = cancel;
    const inputs = ['wheel', 'touchstart', 'keydown', 'mousedown'];
    for (const t of inputs) window.addEventListener(t, cancel, { passive: true, capture: true });
    const end = Date.now() + ms;
    (function tick() {
      if (stop || Date.now() > end || el.isConnected === false) {
        for (const t of inputs) window.removeEventListener(t, cancel, { capture: true });
        return;
      }
      const d = el.getBoundingClientRect().top - want;
      if (Math.abs(d) > 2) scroller.scrollTop += d;
      setTimeout(tick, 50);
    })();
  }
  function rememberPosition(el) {
    const key = entryKey();
    if (!key) return;
    const scroller = scrollerOf(el);
    marks.set(key, { scroller, top: scroller.scrollTop, el, offset: el.getBoundingClientRect?.().top });
  }
  window.addEventListener('popstate', () => {
    unpin();
    const m = marks.get(entryKey());
    if (!m) return;
    m.scroller.scrollTop = m.top;
    if (m.offset != null && m.el.isConnected !== false) {
      pin(m.el, m.scroller, m.offset);
      flash(m.el); // show which line you came back to, like a jump does
    }
    else for (const ms of [150, 400, 800]) setTimeout(() => { m.scroller.scrollTop = m.top; }, ms);
  });

  // Resolves once `scroller` has not moved for two checks in a row (or after `ms`).
  const scrollSettled = (scroller, ms = 800) => new Promise((resolve) => {
    const end = Date.now() + ms;
    let last = null, still = 0;
    (function tick() {
      still = scroller.scrollTop === last ? still + 1 : 0;
      last = scroller.scrollTop;
      if (still >= 2 || Date.now() > end) resolve(); else setTimeout(tick, 50);
    })();
  });

  // In GitHub's file-tree view, open the folders on the way to `path` (a collapsed folder's files aren't in the
  // page at all) so the tree can show the file it highlights. Folders are tree items whose id is the folder path,
  // e.g. `src/main/java/com/acme` when GitHub merges single-child folders. Opening a folder also brings back the
  // subfolders GitHub remembers as open, so those that weren't showing before are folded again: only the file's
  // path opens. True if the file's tree item exists.
  const treeItems = () => [...document.querySelectorAll('[role="treeitem"]')];
  const toggleFolder = async (folder) => {
    const want = folder.getAttribute('aria-expanded') === 'true' ? 'false' : 'true';
    (folder.querySelector('[class*="TreeView-item-toggle"]') || folder).click();
    await waitFor(() => folder.getAttribute('aria-expanded') === want, 300);
  };
  async function revealInTree(path) {
    const item = () => treeItems().find((n) => n.id === path);
    if (item()) return true;
    const shown = new Set(treeItems().map((n) => n.id));
    for (let i = 0; i < 30 && !item(); i++) {
      const folder = treeItems().find((n) => n.getAttribute('aria-expanded') === 'false' && path.startsWith(`${n.id}/`));
      if (!folder) break;
      await toggleFolder(folder);
    }
    for (let i = 0; i < 100; i++) {
      const extra = treeItems().find((n) => !shown.has(n.id) && n.getAttribute('aria-expanded') === 'true' &&
        !path.startsWith(`${n.id}/`));
      if (!extra) break;
      await toggleFolder(extra);
    }
    return !!item();
  }
  // Scroll the file tree (not the page) so the file's item is in view.
  function showInTree(path) {
    const n = treeItems().find((t) => t.id === path);
    const box = n && scrollerOf(n);
    if (!box || box === document.scrollingElement || box === document.documentElement || !n.getBoundingClientRect) return;
    // The panel can reach below the window, so only the part of it on screen counts.
    const r = n.getBoundingClientRect(), b = box.getBoundingClientRect();
    const top = Math.max(b.top, 0), bottom = Math.min(b.bottom, innerHeight);
    if (r.top < top || r.bottom > bottom) box.scrollTop += r.top - top - (bottom - top - r.height) / 2;
  }

  // `from` is the clicked element: its position is what Back returns to.
  async function go(pr, ctx, target, from) {
    const file = ctx.byPath.get(target.path);
    const name = target.path.split('/').pop();
    if (file && file.newLines.has(target.line)) {
      if (from) rememberPosition(from);
      // GitHub's newer "changes" view (the one with a file tree) moves the tree's highlight when the URL points at a
      // file: `#diff-<hash>`. It reads that URL again on Back, so first stamp the entry being left with the clicked
      // file, then point a new entry at the target file. GitHub highlights it and scrolls to the file; then go on
      // to the exact line. (Picking the file in the tree instead would rewrite the entry being left, and Back would
      // then highlight the wrong file.)
      const inTree = await revealInTree(target.path);
      let navigated = false;
      if (inTree) {
        const fromRef = from && fileOf(from);
        const fromFile = fromRef && (fromRef.hash ? ctx.byHash.get(fromRef.hash) : ctx.byPath.get(fromRef.path));
        if (fromFile) history.replaceState(history.state, '', `#diff-${fromFile.hash}`);
        const scroller = scrollerOf(fileBox(file) || from);
        const before = scroller.scrollTop;
        location.hash = `diff-${file.hash}`;
        navigated = true;
        await waitFor(() => scroller.scrollTop !== before, 400); // GitHub's own scroll to the file
        await scrollSettled(scroller);
        showInTree(target.path);
      }
      let el = findLine(file, target.line);
      if (!el) {
        // File may be collapsed or not rendered yet; let GitHub load it via its own anchor handling. On a big PR
        // GitHub renders only the files near the viewport and can take several seconds to get to this one; stop
        // waiting if the reader scrolls or clicks elsewhere meanwhile.
        if (!navigated) location.hash = `diff-${file.hash}`;
        toast(`Loading ${name}…`, 0);
        let moved = false;
        const inputs = ['wheel', 'touchstart', 'keydown', 'mousedown'];
        const onInput = () => { moved = true; };
        for (const t of inputs) window.addEventListener(t, onInput, { passive: true, capture: true });
        el = await waitFor(() => moved || findLine(file, target.line), 10000);
        for (const t of inputs) window.removeEventListener(t, onInput, { capture: true });
        if (el === true) { toastEl?.classList.remove('diffscout-show'); return; } // the reader moved on
      }
      if (el) {
        if (!navigated) history.pushState(null, '', `#diff-${file.hash}R${target.line}`);
        el.scrollIntoView({ block: 'center' });
        rememberPosition(el); // so Forward comes back here
        pin(el, scrollerOf(el), el.getBoundingClientRect?.().top);
        flash(el);
        if (inTree) showInTree(target.path); // the page moved, and the tree panel with it
        toast(target.note || `${name}:${target.line}`, target.note ? 4000 : 1500);
        return;
      }
      // The line is in this PR, so stay on the page if GitHub rendered its file; if it never did, open it instead
      // of leaving the reader wherever GitHub's jump left them.
      const box = fileBox(file);
      if (box) {
        box.scrollIntoView({ block: 'start' });
        toast(`${name}:${target.line} is in this file`, 2500);
        return;
      }
    }
    const url = `https://github.com/${pr.owner}/${pr.repo}/blob/${ctx.headSha}/${encodePath(target.path)}#L${target.line}`;
    chrome.runtime.sendMessage({ type: 'openTab', url });
    toast(target.note || `Opened ${name}:${target.line} in a new tab`, target.note ? 4000 : 2000);
  }

  let busy = false;
  async function onClick(e) {
    if (!isModifier(e) || e.button !== 0) return;
    const pr = prInfo();
    if (!pr) return;
    const hit = wordAt(e.clientX, e.clientY);
    if (!hit) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (busy) return;
    busy = true;
    toast(`Looking up ${hit.word}…`, 0);
    try {
      const ctx = await loadPr(pr);
      const target = await resolve(pr, hit.word, fileOf(hit.node.parentElement), hit.receiver, { call: hit.call });
      if (target) {
        await go(pr, ctx, target, hit.node.parentElement);
      } else {
        const url = `https://github.com/search?type=code&q=${encodeURIComponent(`repo:${pr.owner}/${pr.repo} symbol:${hit.word}`)}`;
        chrome.runtime.sendMessage({ type: 'openTab', url });
        toast(`No definition found for ${hit.word}; opened GitHub symbol search`, 3000);
      }
    } catch (err) {
      if (err.res) explainFailure(err.res);
      else toast(`DiffScout: ${err.message}`, 4000);
    } finally {
      busy = false;
    }
  }

  // ---------- Hover affordance: underline the identifier while the modifier is held ----------

  let lastMove = null, raf = 0;
  const clearHover = () => {
    CSS.highlights?.delete('diffscout-hover');
    document.documentElement.classList.remove('diffscout-link');
  };
  function updateHover() {
    raf = 0;
    if (!lastMove || !isModifier(lastMove) || !prInfo()) return clearHover();
    const hit = wordAt(lastMove.clientX, lastMove.clientY);
    if (!hit) return clearHover();
    CSS.highlights?.set('diffscout-hover', new Highlight(hit.range));
    document.documentElement.classList.add('diffscout-link');
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(updateHover); };

  document.addEventListener('click', onClick, true);
  document.addEventListener('mousemove', (e) => { lastMove = e; schedule(); }, { passive: true });
  document.addEventListener('keydown', (e) => {
    if (lastMove && (e.key === 'Meta' || e.key === 'Control')) {
      lastMove = new MouseEvent('mousemove', { clientX: lastMove.clientX, clientY: lastMove.clientY, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
      schedule();
    }
  });
  document.addEventListener('keyup', (e) => { if (e.key === 'Meta' || e.key === 'Control') clearHover(); });
  window.addEventListener('blur', clearHover);
})();
