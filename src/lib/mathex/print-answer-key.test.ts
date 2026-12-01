import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { answerKeyRows } from "./print/pdf";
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
    }
  ]
});

const expectedRules = ["Equivalent expressions accepted", "Exact expression required", "Exact expression required"];

test("answer key preview distinguishes expression marking without changing parts or notes", () => {
  const dom = new JSDOM("", { url: "https://mathex.test" });
  const popup = new JSDOM();
  dom.window.open = () => popup.window as unknown as Window;
  const globals = globalThis as Record<string, unknown>;
  const { window, document, NodeFilter } = globals;
  Object.assign(globals, { window: dom.window, document: dom.window.document, NodeFilter: dom.window.NodeFilter });
  try {
    expect(previewAnswerSet(set)).toBe(true);
  } finally {
    Object.assign(globals, { window, document, NodeFilter });
  }

  const rows = [...popup.window.document.querySelectorAll("tbody tr")];
  expect(rows.map((row) => row.querySelector(".expression-rule")?.textContent)).toEqual([
    ...expectedRules,
    undefined,
    undefined,
    expectedRules[1]
  ]);
  const formulas = rows.slice(0, 3).map((row) => row.querySelector("math")?.outerHTML);
  expect(formulas[0]).toBeDefined();
  expect(formulas[1]).toBe(formulas[0]);
  expect(formulas[2]).toBe(formulas[0]);
  expect(rows.map((row) => [...row.querySelectorAll(".spelling")].map((element) => element.textContent))).toEqual([
    [],
    ['(as typed: "x+1")'],
    ['(as typed: "x + 1")'],
    [],
    [],
    ['(as typed: "(x  +  1)")']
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

test("answer key PDF rows include the same expression rule and preserve literal spacing", async () => {
  const rows = await answerKeyRows(set.questions, 150, 11, (text, _style, size) => (text.length * size) / 2);
  const answers = rows.map((row) => pdfText(row[1]));
  expect(answers).toEqual([
    [expectedRules[0]],
    ['(as typed: "x+1")', expectedRules[1]],
    ['(as typed: "x + 1")', expectedRules[2]],
    ["PART A", "red", "or", "scarlet", "PART B", "2"],
    ["PART A", "red", "or", "scarlet", "PART B", "2", "PARTS MUST BE IN ORDER"],
    [
      "PART A",
      "red",
      "or",
      "scarlet",
      "PART B",
      "2",
      "or",
      '(as typed: "(x  +  1)")',
      "PARTS MUST BE IN ORDER",
      expectedRules[1]
    ]
  ]);
  expect(rows.slice(0, 3).map((row) => JSON.stringify(row[1]).includes("<svg"))).toEqual([true, true, true]);
  expect(pdfText(rows[5][2])).toEqual(["NOT SKIPPABLE", "Award a point.\nShow working."]);
});
