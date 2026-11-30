#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const docsDir = path.join(root, "docs");
const repoBase = "https://github.com/openclaw/rastermill";
const siteBase = "https://rastermill.com";
const productName = "Rastermill";
const productTagline = "Portable image processing for Node agents";
const productDescription =
  "A small Node image pipeline with in-process Photon, native codec fallbacks, pixel-budget guards, and typed results for agent-facing media work.";

const navSections = [
  ["Start", ["README.md", "configuration.md"]],
  ["API", ["probe.md", "transparency.md", "encode.md"]],
  ["Runtime", ["backends.md", "error-handling.md"]],
];

const pages = navSections
  .flatMap(([, rels]) => rels)
  .map((rel) => {
    const source = path.join(docsDir, rel);
    const markdown = fs.readFileSync(source, "utf8");
    const title = firstHeading(markdown) ?? titleize(path.basename(rel, ".md"));
    return {
      rel,
      source,
      markdown,
      title,
      outRel: rel === "README.md" ? "index.html" : rel.replace(/\.md$/, ".html"),
    };
  });

const pageByRel = new Map(pages.map((page) => [page.rel, page]));
const orderedPages = navSections.flatMap(([, rels]) =>
  rels.map((rel) => pageByRel.get(rel)).filter(Boolean),
);

for (const page of pages) {
  const headings = [];
  const html = markdownToHtml(page.markdown, page.rel, headings);
  const toc = tocFromHeadings(headings);
  const index = orderedPages.findIndex((candidate) => candidate.rel === page.rel);
  const prev = index > 0 ? orderedPages[index - 1] : null;
  const next = index >= 0 && index < orderedPages.length - 1 ? orderedPages[index + 1] : null;
  const sectionName = navSections.find(([, rels]) => rels.includes(page.rel))?.[0] ?? "Docs";
  fs.writeFileSync(
    path.join(docsDir, page.outRel),
    layout({ page, html, toc, prev, next, sectionName }),
    "utf8",
  );
}

fs.writeFileSync(path.join(docsDir, "favicon.svg"), faviconSvg(), "utf8");
fs.writeFileSync(path.join(docsDir, ".nojekyll"), "", "utf8");
fs.writeFileSync(path.join(docsDir, "llms.txt"), llmsTxt(), "utf8");
validateLinks();
console.log("built docs site: docs/");

function firstHeading(markdown) {
  return markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
}

function titleize(input) {
  return input.replaceAll("-", " ").replace(/\b\w/g, (match) => match.toUpperCase());
}

function outPathForMarkdown(rel) {
  return rel === "README.md" ? "index.html" : rel.replace(/\.md$/, ".html");
}

function pageHref(targetRel, currentRel) {
  const targetOut = outPathForMarkdown(targetRel);
  const currentOut = outPathForMarkdown(currentRel);
  return (
    path.posix.relative(path.posix.dirname(currentOut), targetOut) || path.posix.basename(targetOut)
  );
}

function markdownToHtml(markdown, currentRel, headings = []) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  let list = null;
  let listItemParts = null;
  let fence = null;
  let blockquote = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html.push(`<p>${inline(paragraph.join(" "), currentRel)}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (!list) return;
    flushListItem();
    html.push(`</${list}>`);
    list = null;
  };
  const flushListItem = () => {
    if (!listItemParts) return;
    html.push(`<li>${inline(listItemParts.join(" "), currentRel)}</li>`);
    listItemParts = null;
  };
  const flushBlockquote = () => {
    if (!blockquote.length) return;
    html.push(
      `<blockquote>${markdownToHtml(blockquote.join("\n"), currentRel, headings)}</blockquote>`,
    );
    blockquote = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = line.match(/^```([\w+-]+)?\s*$/);
    if (fenceMatch) {
      flushParagraph();
      closeList();
      flushBlockquote();
      if (fence) {
        html.push(
          `<pre><code class="language-${escapeHtml(fence.lang)}">${highlightCode(fence.lines.join("\n"), fence.lang)}</code></pre>`,
        );
        fence = null;
      } else {
        fence = { lang: fenceMatch[1] ?? "text", lines: [] };
      }
      continue;
    }
    if (fence) {
      fence.lines.push(line);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flushParagraph();
      closeList();
      blockquote.push(line.replace(/^>\s?/, ""));
      continue;
    }
    flushBlockquote();
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }
    if (list && listItemParts && /^\s{2,}\S/.test(line)) {
      listItemParts.push(line.trim());
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      flushParagraph();
      closeList();
      html.push("<hr>");
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      const text = heading[2].trim();
      const id = slug(text);
      const body = inline(text, currentRel);
      if (level === 2 || level === 3) {
        headings.push({ level, id, text: inlineText(text) });
      }
      html.push(
        level === 1
          ? `<h1 id="${id}">${body}</h1>`
          : `<h${level} id="${id}"><a class="anchor" href="#${id}" aria-label="Anchor link">#</a>${body}</h${level}>`,
      );
      continue;
    }
    if (line.trimStart().startsWith("|") && isDivider(lines[index + 1] ?? "")) {
      flushParagraph();
      closeList();
      const header = splitRow(line);
      index += 1;
      const rows = [];
      while (index + 1 < lines.length && lines[index + 1].trimStart().startsWith("|")) {
        index += 1;
        rows.push(splitRow(lines[index]));
      }
      html.push(
        `<div class="table-wrap"><table><thead><tr>${header.map((cell) => `<th>${inline(cell, currentRel)}</th>`).join("")}</tr></thead><tbody>${rows
          .map(
            (row) =>
              `<tr>${row.map((cell) => `<td>${inline(cell, currentRel)}</td>`).join("")}</tr>`,
          )
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    const bullet = line.match(/^\s*-\s+(.+)$/);
    const numbered = line.match(/^\s*\d+\.\s+(.+)$/);
    if (bullet || numbered) {
      flushParagraph();
      const tag = bullet ? "ul" : "ol";
      if (list && list !== tag) closeList();
      if (!list) {
        list = tag;
        html.push(`<${tag}>`);
      }
      flushListItem();
      listItemParts = [(bullet ?? numbered)[1]];
      continue;
    }
    closeList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  closeList();
  flushBlockquote();
  return html.join("\n");
}

function splitRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === "\\" && trimmed[index + 1] === "|") {
      cell += "|";
      index += 1;
      continue;
    }
    if (char === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function isDivider(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function inline(text, currentRel) {
  const stash = [];
  let out = text.replace(/`([^`]+)`/g, (_, code) => {
    stash.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${stash.length - 1}\u0000`;
  });
  out = escapeHtml(out)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(
      /\[([^\]]+)\]\(([^)]+)\)/g,
      (_, label, href) => `<a href="${escapeHtml(rewriteHref(href, currentRel))}">${label}</a>`,
    )
    .replace(/&lt;(https?:\/\/[^\s<>]+)&gt;/g, '<a href="$1">$1</a>');
  const stashMarker = String.fromCharCode(0);
  return out.replace(
    new RegExp(`${stashMarker}(\\d+)${stashMarker}`, "g"),
    (_, index) => stash[Number(index)],
  );
}

function inlineText(text) {
  const stash = [];
  let out = text.replace(/`([^`]+)`/g, (_, code) => {
    stash.push(code);
    return stashPlaceholder(stash.length - 1);
  });
  out = out
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1$2")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<(https?:\/\/[^\s<>]+)>/g, "$1");
  return replaceStash(out, stash);
}

function rewriteHref(href, currentRel) {
  if (/^(https?:|mailto:|tel:|#)/.test(href)) return href;
  const [raw, hash = ""] = href.split("#");
  if (!raw) return hash ? `#${hash}` : "";
  if (raw.endsWith(".md")) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(currentRel), raw));
    const rewritten = pageHref(target, currentRel);
    return `${rewritten}${hash ? `#${hash}` : ""}`;
  }
  return href;
}

function tocFromHeadings(headings) {
  if (headings.length < 2) return "";
  return `<nav class="toc" aria-label="On this page"><h2>On this page</h2>${headings
    .map((item) => `<a class="toc-l${item.level}" href="#${item.id}">${escapeHtml(item.text)}</a>`)
    .join("")}</nav>`;
}

function layout({ page, html, toc, prev, next, sectionName }) {
  const home = page.rel === "README.md";
  const title = home
    ? `${productName} — ${productTagline}`
    : `${stripBackticks(page.title)} — ${productName}`;
  const description = home
    ? productDescription
    : `${stripBackticks(page.title)} documentation for Rastermill.`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${canonicalUrl(page)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Rastermill">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${canonicalUrl(page)}">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible:wght@400;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <script>${preThemeScript()}</script>
  <link rel="stylesheet" href="assets/site.css">
</head>
<body${home ? ' class="home"' : ""}>
  <button class="nav-toggle" type="button" aria-label="Toggle navigation" aria-expanded="false">
    <span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span>
  </button>
  <div class="shell">
    <aside class="sidebar">
      <div class="sidebar-head">
        <a class="brand" href="./" aria-label="Rastermill docs home">
          <span class="mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>
          <span><strong>Rastermill</strong><small>Image pipeline docs</small></span>
        </a>
        ${themeToggleHtml()}
      </div>
      <label class="search"><span>Search</span><input id="doc-search" type="search" placeholder="encode, webp, pixels"></label>
      <nav>${navHtml(page)}</nav>
    </aside>
    <main>
      ${home ? homeHero() : standardHero(page, sectionName)}
      <div class="doc-grid${home ? " doc-grid-home" : ""}">
        <article class="${home ? "doc doc-home" : "doc"}">${html}${home ? "" : pageNavHtml(prev, next, page)}</article>${home ? "" : `\n        ${toc}`}
      </div>
    </main>
  </div>
  <script src="assets/site.js"></script>
</body>
</html>`;
}

function homeHero() {
  return `<header class="home-hero">
        <p class="eyebrow">Photon · Native Codecs · Pixel Budgets</p>
        <h1>${escapeHtml(productTagline)}</h1>
        <p class="lede">${escapeHtml(productDescription)}</p>
        <div class="home-cta">
          <a class="btn btn-primary" href="encode.html">Read the API</a>
          <a class="btn btn-ghost" href="${repoBase}" rel="noopener">GitHub</a>
          <div class="home-install" aria-label="Install with npm">
            <span class="prompt" aria-hidden="true">$</span>
            <code>npm install rastermill</code>
          </div>
        </div>
        <div class="home-services" aria-label="Supported surfaces">
          <span>JPEG</span><span>PNG</span><span>WebP</span><span>HEIC</span><span>AVIF</span><span>Photon</span><span>sips</span><span>ImageMagick</span><span>ffmpeg</span>
        </div>
      </header>`;
}

function standardHero(page, sectionName) {
  return `<header class="hero">
        <div class="hero-text">
          <p class="eyebrow">${escapeHtml(sectionName)}</p>
          <h1>${escapeHtml(stripBackticks(page.title))}</h1>
        </div>
        <div class="hero-meta">
          <a class="repo" href="${repoBase}" rel="noopener">GitHub</a>
          <a class="edit" href="${repoBase}/edit/main/docs/${page.rel}" rel="noopener">Edit page</a>
        </div>
      </header>`;
}

function navHtml(currentPage) {
  return navSections
    .map(
      ([section, rels]) =>
        `<section><h2>${escapeHtml(section)}</h2>${rels
          .map((rel) => {
            const page = pageByRel.get(rel);
            const active = page?.rel === currentPage.rel ? " active" : "";
            return `<a class="nav-link${active}" href="${pageHref(rel, currentPage.rel)}">${escapeHtml(navTitle(page))}</a>`;
          })
          .join("")}</section>`,
    )
    .join("");
}

function navTitle(page) {
  if (!page) return "";
  if (page.rel === "README.md") return "Overview";
  return stripBackticks(page.title);
}

function pageNavHtml(prev, next, current) {
  if (!prev && !next) return "";
  const cell = (page, dir) =>
    page
      ? `<a class="page-nav-${dir}" href="${pageHref(page.rel, current.rel)}"><small>${dir === "prev" ? "Previous" : "Next"}</small><span>${escapeHtml(navTitle(page))}</span></a>`
      : "";
  return `<nav class="page-nav" aria-label="Pager">${cell(prev, "prev")}${cell(next, "next")}</nav>`;
}

function canonicalUrl(page) {
  return page.outRel === "index.html" ? `${siteBase}/` : `${siteBase}/${page.outRel}`;
}

function llmsTxt() {
  return `${[
    "# Rastermill",
    "",
    productDescription,
    "",
    "Canonical documentation:",
    ...orderedPages.map((page) => `- ${navTitle(page)}: ${canonicalUrl(page)}`),
    "",
    "Install:",
    "- npm install rastermill",
    "",
    `Source: ${repoBase}`,
  ].join("\n")}\n`;
}

function preThemeScript() {
  return `(function(){var s;try{s=localStorage.getItem('theme')}catch(e){}var d=window.matchMedia&&matchMedia('(prefers-color-scheme: dark)').matches;document.documentElement.dataset.theme=s||(d?'dark':'light')})();`;
}

function themeToggleHtml() {
  return `<button class="theme-toggle" type="button" aria-label="Toggle dark mode" aria-pressed="false" data-theme-toggle>
    <svg class="theme-icon-moon" viewBox="0 0 20 20" aria-hidden="true"><path d="M14.6 12.1A6.5 6.5 0 0 1 7.4 2.7a6.5 6.5 0 1 0 7.2 9.4z" fill="currentColor"/></svg>
    <svg class="theme-icon-sun" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3.4" fill="currentColor"/><g stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="10" y1="2" x2="10" y2="4"/><line x1="10" y1="16" x2="10" y2="18"/><line x1="2" y1="10" x2="4" y2="10"/><line x1="16" y1="10" x2="18" y2="10"/><line x1="4.2" y1="4.2" x2="5.6" y2="5.6"/><line x1="14.4" y1="14.4" x2="15.8" y2="15.8"/><line x1="4.2" y1="15.8" x2="5.6" y2="14.4"/><line x1="14.4" y1="5.6" x2="15.8" y2="4.2"/></g></svg>
  </button>`;
}

function faviconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Rastermill">
<rect width="64" height="64" rx="12" fill="#101820"/>
<g transform="rotate(-8 32 32)">
<rect x="13" y="15" width="10" height="10" rx="2" fill="#31c0bc"/>
<rect x="27" y="15" width="10" height="10" rx="2" fill="#d6b05f"/>
<rect x="41" y="15" width="10" height="10" rx="2" fill="#c5534d"/>
<rect x="13" y="39" width="10" height="10" rx="2" fill="#3b6ea8"/>
<rect x="27" y="39" width="10" height="10" rx="2" fill="#3e8f58"/>
<rect x="41" y="39" width="10" height="10" rx="2" fill="#0d7f86"/>
</g></svg>`;
}

function highlightCode(code, lang) {
  const language = (lang ?? "text").toLowerCase();
  if (["bash", "sh", "shell", "zsh", "console"].includes(language)) return highlightShell(code);
  if (["ts", "typescript", "js", "javascript"].includes(language)) return highlightJs(code);
  if (language === "json") return highlightJson(code);
  return escapeHtml(code);
}

function highlightShell(code) {
  return code
    .split("\n")
    .map((line) => {
      if (/^\s*#/.test(line)) return `<span class="hl-c">${escapeHtml(line)}</span>`;
      return highlightShellLine(line);
    })
    .join("\n");
}

function highlightShellLine(line) {
  return withStash(line, [
    [/(?:'[^']*'|"[^"]*")/g, "hl-s"],
    [/(?<!\S)--?[A-Za-z][A-Za-z0-9-]*/g, "hl-f"],
    [/\b(npm|pnpm|node|rastermill|magick|gm|ffmpeg|sips|curl)\b/g, "hl-cmd"],
    [/\b(\d+(?:\.\d+)?)\b/g, "hl-n"],
  ]);
}

function highlightJs(code) {
  return withStash(code, [
    [/\/\/[^\n]*/g, "hl-c"],
    [/\/\*[\s\S]*?\*\//g, "hl-c"],
    [/`(?:\\.|[^`\\])*`/g, "hl-s"],
    [/"(?:\\.|[^"\\])*"/g, "hl-s"],
    [/'(?:\\.|[^'\\])*'/g, "hl-s"],
    [
      /\b(const|let|var|function|return|if|else|for|while|switch|case|break|continue|class|extends|new|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|type|interface|null|undefined|true|false)\b/g,
      "hl-k",
    ],
    [/\b(\d+(?:\.\d+)?)\b/g, "hl-n"],
  ]);
}

function highlightJson(code) {
  return withStash(code, [
    [/"(?:\\.|[^"\\])*"\s*:/g, "hl-k"],
    [/"(?:\\.|[^"\\])*"/g, "hl-s"],
    [/\b(true|false|null)\b/g, "hl-m"],
    [/-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, "hl-n"],
  ]);
}

function withStash(code, patterns) {
  const stash = [];
  let working = code;
  for (const [matcher, cls] of patterns) {
    working = working.replace(matcher, (match) => {
      stash.push(`<span class="${cls}">${escapeHtml(match)}</span>`);
      return stashPlaceholder(stash.length - 1);
    });
  }
  return replaceStash(escapeHtml(working), stash);
}

function stashPlaceholder(index) {
  return String.fromCodePoint(0xe000 + index);
}

function replaceStash(value, stash) {
  let out = value;
  for (let index = 0; index < stash.length; index += 1) {
    out = out.replaceAll(stashPlaceholder(index), stash[index]);
  }
  return out;
}

function validateLinks() {
  const htmlFiles = fs.readdirSync(docsDir).filter((file) => file.endsWith(".html"));
  const failures = [];
  for (const file of htmlFiles) {
    const html = fs.readFileSync(path.join(docsDir, file), "utf8");
    for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const href = match[1];
      if (/^(#|https?:|mailto:|tel:)/.test(href)) continue;
      const [rawPath, anchor = ""] = href.split("#");
      const target = rawPath ? path.join(docsDir, rawPath) : path.join(docsDir, file);
      if (!fs.existsSync(target)) {
        failures.push(`${file}: ${href} missing`);
        continue;
      }
      if (anchor && !fs.readFileSync(target, "utf8").includes(`id="${anchor}"`)) {
        failures.push(`${file}: ${href} missing anchor`);
      }
    }
  }
  if (failures.length) throw new Error(`broken docs links:\n${failures.join("\n")}`);
}

function slug(text) {
  return text
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripBackticks(text) {
  return text.replace(/`/g, "");
}

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );
}
