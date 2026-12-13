/**
 * The Online Docs' search, contents highlight and theme button. All in the
 * browser, over the text already on the page; nothing is asked of the server.
 */
(() => {
  const input = document.getElementById('docs-search');
  const list = document.getElementById('docs-results');
  const toc = document.getElementById('docs-toc');
  const contents = document.getElementById('docs-contents');

  /* ------------------------------------------------------------- theme */

  // The app's icons, as its header draws them: the sun in dark, to go light,
  // the moon in light. The page drew a sun in both, and the docs' "sun button"
  // was a moon in the app.
  const SUN =
    '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2M12 19.5v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M2.5 12h2M19.5 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/>';
  const MOON = '<path d="M20 14.5A8.2 8.2 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>';
  const themeButton = document.getElementById('docs-theme');
  const apply = (theme) => {
    document.documentElement.dataset.theme = theme;
    themeButton.querySelector('svg').innerHTML = theme === 'dark' ? SUN : MOON;
  };
  const saved = () => {
    try {
      return localStorage.getItem('ethroundtrip-theme') || localStorage.getItem('myaave-theme');
    } catch {
      return null;
    }
  };
  apply(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

  // The app's own key, so the two pages agree.
  let picked = false;
  themeButton.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    picked = true;
    apply(next);
    try {
      localStorage.setItem('ethroundtrip-theme', next);
    } catch {
      /* private browsing: the choice just does not stick */
    }
  });

  // Following the system while nothing is chosen, as the app does: the page
  // stayed light when the system turned dark. A choice saved meanwhile, in
  // another tab or in the app, is the one shown.
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      if (picked) return;
      const choice = saved();
      apply(choice === 'dark' || choice === 'light' ? choice : e.matches ? 'dark' : 'light');
    });
  } catch {
    /* no media queries: the theme stays as loaded */
  }

  /* ------------------------------------------------------------ search */

  // One entry per heading that can be linked to: its own text runs up to the
  // next one, so a match in a step points at that step, not the whole section.
  const entries = [];
  for (const section of document.querySelectorAll('.docs-main section')) {
    let entry = null;
    for (const node of section.children) {
      const heading = node.matches('h2, h3');
      if (heading) {
        entry = { id: node.matches('h2') ? section.id : node.id, title: node.textContent.trim(), text: '' };
        entries.push(entry);
      } else if (entry) {
        // innerText, which puts space between table cells and list items.
        entry.text += ` ${node.tagName === 'FIGURE' ? '' : node.innerText}`;
      }
    }
  }
  for (const e of entries) e.text = e.text.replace(/\s+/g, ' ').trim();

  /** `text` with every searched word marked, built as nodes: nothing typed is ever read as HTML. */
  const marked = (text, words) => {
    const out = document.createDocumentFragment();
    const lower = text.toLowerCase();
    let at = 0;
    while (at < text.length) {
      let next = -1;
      let len = 0;
      for (const w of words) {
        const i = lower.indexOf(w, at);
        if (i !== -1 && (next === -1 || i < next)) [next, len] = [i, w.length];
      }
      if (next === -1) break;
      out.append(text.slice(at, next));
      const mark = document.createElement('mark');
      mark.textContent = text.slice(next, next + len);
      out.append(mark);
      at = next + len;
    }
    out.append(text.slice(at));
    return out;
  };

  // The box and its results are a combobox and its listbox, the choice named
  // by `aria-activedescendant`: focus stays in the box, and the arrows said
  // nothing to a screen reader with `aria-selected` alone on plain links.
  let chosen = 0;
  const links = () => [...list.querySelectorAll('a')];
  const select = (i) => {
    const all = links();
    if (!all.length) return input.removeAttribute('aria-activedescendant');
    chosen = (i + all.length) % all.length;
    all.forEach((a, n) => a.setAttribute('aria-selected', String(n === chosen)));
    input.setAttribute('aria-activedescendant', all[chosen].id);
    all[chosen].scrollIntoView({ block: 'nearest' });
  };

  const close = () => {
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const search = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return close();
    const found = entries
      .filter((e) => words.every((w) => `${e.title} ${e.text}`.toLowerCase().includes(w)))
      // Headings that hold the words first, the page's order otherwise.
      .sort((a, b) => words.every((w) => b.title.toLowerCase().includes(w)) - words.every((w) => a.title.toLowerCase().includes(w)))
      .slice(0, 8);
    list.replaceChildren(
      ...found.map((e, n) => {
        const li = document.createElement('li');
        li.setAttribute('role', 'presentation');
        const a = document.createElement('a');
        a.href = `#${e.id}`;
        a.id = `docs-result-${n}`;
        a.setAttribute('role', 'option');
        a.tabIndex = -1;
        const at = Math.max(0, e.text.toLowerCase().indexOf(words[0]) - 30);
        const snippet = document.createElement('span');
        snippet.append(marked(`${at ? '...' : ''}${e.text.slice(at, at + 90)}${at + 90 < e.text.length ? '...' : ''}`, words));
        a.append(marked(e.title, words), snippet);
        li.append(a);
        return li;
      }),
    );
    if (!found.length) {
      const li = document.createElement('li');
      li.className = 'docs-results__none';
      li.setAttribute('role', 'presentation');
      li.textContent = 'Nothing found. Try another word.';
      list.append(li);
    }
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    select(0);
  };

  input.addEventListener('input', search);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select(chosen + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      links()[chosen]?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (input.value) {
        input.value = '';
        close();
      } else input.blur();
    }
  });
  list.addEventListener('click', (e) => {
    if (!e.target.closest('a')) return;
    input.value = '';
    close();
    input.blur();
  });
  // Closed on leaving them, by a click or by Tab: the results stayed open
  // over the contents after a click on the page. The words stay in the box,
  // and focusing it again shows them.
  const outside = (e) => {
    if (list.hidden || input.contains(e.target) || list.contains(e.target)) return;
    close();
  };
  document.addEventListener('pointerdown', outside);
  document.addEventListener('focusin', outside);
  input.addEventListener('focus', () => {
    if (input.value.trim() && list.hidden) search();
  });

  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  document.getElementById('docs-key').textContent = mac ? '/ or ⌘K' : '/ or Ctrl K';

  document.addEventListener('keydown', (e) => {
    const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
    const slash = e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey;
    const k = e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey;
    if (!slash && !k) return;
    e.preventDefault();
    input.scrollIntoView({ block: 'nearest' });
    input.focus();
    input.select();
  });

  /* ---------------------------------------------------------- contents */

  contents.addEventListener('click', () => {
    const open = toc.classList.toggle('is-open');
    contents.setAttribute('aria-expanded', String(open));
  });
  toc.addEventListener('click', (e) => {
    if (!e.target.closest('a')) return;
    toc.classList.remove('is-open');
    contents.setAttribute('aria-expanded', 'false');
  });

  // The heading being read is the last one above a line a third down the page,
  // but no lower than just under where a clicked link lands it (the page's
  // scroll padding): on a tall window the next heading crossed the third too,
  // and clicking Sell lit Repay.
  const tocLinks = new Map([...toc.querySelectorAll('a')].map((a) => [a.hash.slice(1), a]));
  const targets = [...tocLinks.keys()].map((id) => document.getElementById(id)).filter(Boolean);
  let queued = false;
  const mark = () => {
    queued = false;
    const pad = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
    const line = Math.min(window.innerHeight / 3, pad + 40);
    let current = targets[0];
    for (const t of targets) if (t.getBoundingClientRect().top <= line) current = t;
    // At the very end the last sections never reach the line: the one a link
    // asked for, while on screen, else the last. On a tall window Telegram,
    // clicked, scrolled to the end and lit Settings.
    if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4) {
      const asked = targets.find((t) => `#${t.id}` === location.hash);
      current = asked && asked.getBoundingClientRect().top < window.innerHeight ? asked : targets.at(-1);
    }
    for (const [id, a] of tocLinks) a.classList.toggle('is-active', id === current?.id);
  };
  window.addEventListener('scroll', () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(mark);
  });
  window.addEventListener('resize', mark);
  mark();
})();
