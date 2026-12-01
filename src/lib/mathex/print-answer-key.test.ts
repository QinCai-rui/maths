import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import pdfMake from "pdfmake/build/pdfmake";
import { answerKeyDocument, answerKeyRows, FONT_FILES, PDF_FONTS } from "./print/pdf";
import { previewAnswerSet } from "./print/preview";
import { QuestionSet } from "./schemas";

const question = { contents: "", allowEquivalent: false };
const expression = { type: "expression", value: "x+1" };
const grouped = {
  ...question,
  requireAllSolutionGroups: true,
  solutions: [
    { type: "text", value: "red" },
    { type: "text", value: "scarlet" },
    { type: "number", value: 2, group: 1 }
  ]
};
const set = QuestionSet.parse({
  name: "Expression marking",
  instructions: "",
  questions: [
    { ...question, allowEquivalent: true, solutions: [expression] },
    { ...question, solutions: [expression] },
    { ...question, solutions: [{ ...expression, value: "x + 1" }] },
    grouped,
    { ...grouped, solutionOrderMatters: true },
    {
      ...grouped,
      solutionOrderMatters: true,
      solutions: [...grouped.solutions, { ...expression, value: "(x  +  1)", group: 1 }],
      answerComment: "Award a point.\nShow working.",
      skippable: false
    },
    { ...question, solutions: [{ ...expression, value: " x\u00a0<\ty " }] }
  ]
});

const equivalentRule = "For expressions: equivalent forms accepted";
const exactRule = "For expressions: match the stored form without simplifying or reordering";
const spacedSpelling = String.raw`(stored: "(x\u0020\u0020+\u0020\u00201)")`;
const inequalitySpelling = String.raw`(stored: "\u0020x\u00a0<\ty\u0020")`;

test("answer key preview distinguishes expression marking without changing parts or notes", () => {
  const dom = new JSDOM("", { url: "https://mathex.test" });
  const popup = new JSDOM();
  dom.window.open = () => popup.window as unknown as Window;
  const globals = globalThis as Record<string, unknown>;
  const { window } = globals;
  globals.window = dom.window;
  try {
    expect(previewAnswerSet(set)).toBe(true);
  } finally {
    globals.window = window;
  }

  const rows = [...popup.window.document.querySelectorAll("tbody tr")];
  expect(rows.map((row) => row.querySelector(".expression-rule")?.textContent)).toEqual([
    equivalentRule,
    exactRule,
    exactRule,
    undefined,
    undefined,
    exactRule,
    exactRule
  ]);
  const formulas = rows.slice(0, 3).map((row) => row.querySelector("math")?.outerHTML);
  expect(formulas[0]).toBeDefined();
  expect(formulas[1]).toBe(formulas[0]);
  expect(formulas[2]).toBe(formulas[0]);
  expect(rows[6].querySelector("math mo")?.textContent).toBe("<");
  expect(rows.map((row) => [...row.querySelectorAll(".spelling")].map((element) => element.textContent))).toEqual([
    [],
    ['(stored: "x+1")'],
    ['(stored: "x + 1")'],
    [],
    [],
    [spacedSpelling],
    [inequalitySpelling]
  ]);
  expect(rows[3].querySelector(".answer")?.textContent).toBe("Part Ared or scarletPart B2");
  expect(rows[4].querySelector(".order")?.textContent).toBe("Parts must be in order");
  expect(rows[5].querySelector(".notes")?.innerHTML).toBe(
    '<div class="label small warn">Not skippable</div><div class="comment">Award a point.<br>Show working.</div>'
  );
});

function pdfText(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(pdfText);
  if (typeof node !== "object" || !node) return [];
  if ("text" in node && typeof node.text === "string") return [node.text];
  if ("stack" in node) return pdfText(node.stack);
  if ("columns" in node) return pdfText(node.columns);
  return [];
}

const measure: Parameters<typeof answerKeyDocument>[1] = (text, _style, size) => (text.length * size) / 2;

test("answer key PDF rows include the same expression rule and preserve literal spacing", async () => {
  const rows = await answerKeyRows(set.questions, 280, 11, measure);
  const answers = rows.map((row) => pdfText(row[1]));
  expect(answers).toEqual([
    [equivalentRule],
    ['(stored: "x+1")', exactRule],
    ['(stored: "x + 1")', exactRule],
    ["PART A", "red", "or", "scarlet", "PART B", "2"],
    ["PART A", "red", "or", "scarlet", "PART B", "2", "PARTS MUST BE IN ORDER"],
    ["PART A", "red", "or", "scarlet", "PART B", "2", "or", spacedSpelling, "PARTS MUST BE IN ORDER", exactRule],
    [inequalitySpelling, exactRule]
  ]);
  expect(rows.slice(0, 3).map((row) => JSON.stringify(row[1]).includes("<svg"))).toEqual([true, true, true]);
  expect(pdfText(rows[5][2])).toEqual(["NOT SKIPPABLE", "Award a point.\nShow working."]);
});

test("an answer key PDF keeps the end of a marking note taller than a page", async () => {
  const longSet = QuestionSet.parse({
    ...set,
    questions: [{ ...set.questions[1], answerComment: "Marking note\n".repeat(64) + "§" }]
  });
  const fonts = await Promise.all(
    FONT_FILES.map(async ({ file }) => {
      const data = await Bun.file(new URL(`../../../static/fonts/print/${file}`, import.meta.url)).arrayBuffer();
      return [file, Buffer.from(data).toString("base64")] as const;
    })
  );
  pdfMake.addVirtualFileSystem(Object.fromEntries(fonts));
  pdfMake.addFonts(PDF_FONTS);
  const document = await answerKeyDocument(longSet, measure);
  const bytes = await pdfMake.createPdf({ ...document, compress: false }).getBuffer();
  const pdf = Buffer.from(bytes).toString("latin1");

  expect(pdf.match(/\/Type \/Page\b/g)?.length).toBeGreaterThan(1);
  // The embedded font's Unicode map contains § only if the final line was drawn.
  expect(pdf).toMatch(/<00a7>/i);
});
