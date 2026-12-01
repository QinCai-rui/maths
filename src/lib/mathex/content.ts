import { renderToString } from "katex";
import createDOMPurify from "dompurify";

const mathRegex = /\$\$([\s\S]+?)\$\$/g;
const tagEnd = String.raw`(?:[^<>"']|"[^"]*"|'[^']*')*>`;
const htmlTag = String.raw`<\/?[a-z][\w:-]*(?=[\s/>])${tagEnd}`;
const textBreakTags = "blockquote|br|div|h[1-6]|hr|li|ol|p|pre|ul";
// An inline opening tag such as <b> is ambiguous inside a formula. A closing
// tag or a block boundary still prevents pairing delimiters across HTML nodes.
const textBoundary = String.raw`<!--|</[a-z]|<(?:${textBreakTags})(?=[\s/>])${tagEnd}`;
// Consume tags and comments first so delimiters in attributes are not treated as text.
const htmlMathTokens = new RegExp(
  String.raw`<!--[\s\S]*?-->|${htmlTag}|(\$\$(?:(?!\$\$|${textBoundary})[\s\S])+\$\$)`,
  "gi"
);

// Question content is authored by hosts, collaborators and imported sets. It
// only needs the formatting Quill produces, never stylesheets or inline CSS.
const CONTENT_POLICY = {
  FORBID_TAGS: ["style"],
  FORBID_ATTR: ["style"]
};

export function storedMathMatches(text: string) {
  return text.matchAll(mathRegex);
}

export function escapeMathForHtml(html: string): string {
  // A raw less-than sign in a formula can start a tag and swallow the rest of
  // the prompt. Keep explicit HTML entities, but preserve bare LaTeX ampersands.
  return html.replace(htmlMathTokens, (token, formula?: string) =>
    formula ? formula.replace(/&(?!#(?:\d+|x[\da-f]+);|[a-z][a-z\d]*;)/gi, "&amp;").replace(/</g, "&lt;") : token
  );
}

export function parseStoredMath(value: string) {
  const match = /^\[scale=(0\.5|0\.75|1|1\.25|1\.5|1\.75|2\.5)\]([\s\S]*)$/.exec(value);
  return { latex: match ? match[2] : value, scale: match ? Number(match[1]) : 1 };
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderKatex(value: string): string {
  const { latex, scale } = parseStoredMath(value);
  try {
    const math = renderToString(latex, { output: "mathml", throwOnError: false });
    return scale === 1 ? math : `<span style="font-size:${scale}em">${math}</span>`;
  } catch {
    return `<code class="text-destructive">${escapeHtml(latex)}</code>`;
  }
}

// Importing DOMPurify before a window exists returns the factory rather than a
// usable instance, which happens in tests that only need parseStoredMath. Build
// the instance on first render so it always binds to the browser window.
let purifier: ReturnType<typeof createDOMPurify> | null = null;

export function renderMath(html: string): string {
  purifier ??= createDOMPurify(window);
  const template = document.createElement("template");
  template.content.append(purifier.sanitize(escapeMathForHtml(html), { ...CONTENT_POLICY, RETURN_DOM_FRAGMENT: true }));

  // Replace maths only in text nodes. Running the replacement over serialized
  // HTML after sanitisation could break out of attribute values.
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const value = node.data;
    const matches = [...storedMathMatches(value)];
    if (!matches.length) continue;
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of matches) {
      const index = match.index;
      if (index > offset) fragment.append(document.createTextNode(value.slice(offset, index)));
      const holder = document.createElement("span");
      holder.innerHTML = renderKatex(match[1]);
      fragment.append(...holder.childNodes);
      offset = index + match[0].length;
    }
    if (offset < value.length) fragment.append(document.createTextNode(value.slice(offset)));
    node.replaceWith(fragment);
  }

  return template.innerHTML;
}

export function stripTags(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return doc.body.textContent || "";
}
