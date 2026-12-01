import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.window = dom.window;
globals.document = dom.window.document;
globals.NodeFilter = dom.window.NodeFilter;
globals.Node = dom.window.Node;
globals.Element = dom.window.Element;
globals.DOMParser = dom.window.DOMParser;
globals.NodeList = dom.window.NodeList;

const { renderMath } = await import("./content");
const { parseBlocks } = await import("./print/blocks");

function parse(html: string) {
  const container = dom.window.document.createElement("div");
  container.innerHTML = html;
  return container;
}

describe("renderMath", () => {
  test("removes stylesheets and inline styles from question content", () => {
    const container = parse(
      renderMath('<p>Visible</p><style>body{display:none!important}</style><p style="color:red">Red</p>')
    );
    expect(container.querySelector("style")).toBeNull();
    expect([...container.querySelectorAll("*")].some((element) => element.hasAttribute("style"))).toBe(false);
    expect(container.textContent).toContain("Visible");
    expect(container.textContent).toContain("Red");
  });

  test("does not turn maths inside an attribute into elements", () => {
    const container = parse(renderMath('<p title="$$x$$<img src=x onerror=alert(1)>">Attribute text</p>'));
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("math")).toBeNull();
    expect(
      [...container.querySelectorAll("*")].some((element) =>
        [...element.attributes].some((attribute) => attribute.name.toLowerCase().startsWith("on"))
      )
    ).toBe(false);
    expect(container.querySelector("p")?.getAttribute("title")).toContain("$$x$$");
  });

  test("renders maths in text and keeps the scale wrapper", () => {
    const container = parse(renderMath("<p>Math $$x^2$$ and $$[scale=2.5]y$$</p>"));
    expect(container.querySelector("math")).not.toBeNull();
    const scaled = [...container.querySelectorAll("span")].find((element) =>
      element.getAttribute("style")?.includes("font-size:2.5em")
    );
    expect(scaled).toBeDefined();
  });

  test("keeps less-than signs inside maths", () => {
    const container = parse(renderMath("<p>$$x<y$$</p>"));
    expect(container.querySelector("annotation")?.textContent).toBe("x<y");
  });

  test("renders every expression when a page has several angle brackets", () => {
    const container = parse(renderMath("<p>$$a<b$$ and $$c>d$$</p>"));
    const annotations = [...container.querySelectorAll("annotation")].map((node) => node.textContent);
    expect(annotations).toEqual(["a<b", "c>d"]);
  });

  test("decodes character references in formula text once", () => {
    const container = parse(renderMath(String.raw`<p>$$\text{\&amp;lt;}$$</p>`));
    expect(container.querySelector("mtext")?.textContent).toBe("&lt;");
  });

  test("keeps literal delimiters in other paragraphs and attributes out of the formula", () => {
    const html = '<p>Type $$ to start an equation.</p><p title="$$ example">If $$x<y>z$$, explain.</p>';
    const container = parse(renderMath(html));
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0].textContent).toBe("Type $$ to start an equation.");
    expect(paragraphs[1].getAttribute("title")).toBe("$$ example");
    expect(paragraphs[1].querySelector("annotation")?.textContent).toBe("x<y>z");
    expect(paragraphs[1].textContent).toEndWith(", explain.");
  });

  test("preserves raw LaTeX column separators that resemble an HTML entity", () => {
    const latex = String.raw`\begin{matrix}a&lt\\b&c\end{matrix}`;
    const container = parse(renderMath(`<p>$$${latex}$$</p>`));
    expect(container.querySelector("annotation")?.textContent).toBe(latex);
    expect(container.querySelectorAll("mtr:first-child mtd")).toHaveLength(2);
  });
});

test.each([
  ["x<y", "x<y"],
  ["a<b>c", "a<b>c"],
  [String.raw`a<b \text{ and } b>c`, String.raw`a<b \text{ and } b>c`],
  ["x < y", "x < y"],
  ["x \\lt y", "x \\lt y"],
  ["x&lt;y", "x<y"],
  ["x&#60;y", "x<y"]
])("preserves the comparison and following prose in print: %s", (stored, latex) => {
  const tail = "and y = 3, find the largest integer x.";
  const html = `<p>If $$${stored}$$ ${tail}</p>`;
  const content = parse(renderMath(html));
  expect(content.querySelector("math mo")?.textContent).toBe("<");
  expect(content.querySelector("annotation")?.textContent).toBe(latex);
  expect(content.textContent).toContain(tail);

  const [block] = parseBlocks(html);
  expect(block).toMatchObject({
    kind: "text",
    atoms: [
      { type: "text", text: "If " },
      { type: "math", latex, scale: 1 },
      { type: "text", text: ` ${tail}` }
    ]
  });
});
