import type { z } from "zod";
import { expressionToLatex } from "../expression";
import type { Question } from "../schemas";

type Item = z.infer<typeof Question>;

export type AnswerKeySolution = { type: "text"; text: string } | { type: "math"; latex: string; spelling: string };

function solutionGroups(question: Item) {
  if (!question.requireAllSolutionGroups) return [question.solutions];
  const groups = new Map<number, Item["solutions"]>();
  for (const solution of question.solutions) {
    const group = solution.group ?? 0;
    groups.set(group, [...(groups.get(group) || []), solution]);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b).map(([, solutions]) => solutions);
}

export function answerKeySolutions(question: Item) {
  const groups = solutionGroups(question).map((group) =>
    group.map((solution): AnswerKeySolution => {
      if (solution.type !== "expression") return { type: "text", text: String(solution.value) };
      return {
        type: "math",
        latex: expressionToLatex(solution.value),
        // Typeset math can insert spacing or hide literal syntax that exact marking requires.
        spelling: question.allowEquivalent ? "" : `(as typed: ${JSON.stringify(solution.value)})`
      };
    })
  );
  const expressionRule = question.solutions.some((solution) => solution.type === "expression")
    ? question.allowEquivalent
      ? "Equivalent expressions accepted"
      : "Exact expression required"
    : "";
  return { groups, expressionRule };
}

export function partName(index: number) {
  let name = "";
  let value = index + 1;
  while (value > 0) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
    value = Math.floor((value - 1) / 26);
  }
  return `Part ${name}`;
}

export function markerNotes(question: Item) {
  const notes = question.answerComment.trim();
  // The retired editor generated these notes from the skip setting itself.
  if ((!question.skippable && notes === "[Not skippable]") || (question.skippable && notes === "[Skippable]"))
    return "";
  return notes;
}
