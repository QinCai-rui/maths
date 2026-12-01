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

function storedSpelling(value: string) {
  // JSON quotes and escapes keep the source unambiguous. Make whitespace that can be
  // mistaken for a single interior space or lost at a line break visible as well.
  const quoted = JSON.stringify(value);
  return quoted.replace(/ +|[\p{White_Space}\u200b\ufeff]/gu, (whitespace, offset: number) => {
    if (whitespace === " " && offset !== 1 && offset !== quoted.length - 2) return whitespace;
    return Array.from(whitespace, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`).join(
      ""
    );
  });
}

export function answerKeySolutions(question: Item) {
  const groups = solutionGroups(question).map((group) =>
    group.map((solution): AnswerKeySolution => {
      if (solution.type !== "expression") return { type: "text", text: String(solution.value) };
      return {
        type: "math",
        latex: expressionToLatex(solution.value),
        // Typeset math can insert spacing or hide the syntax that was stored.
        spelling: question.allowEquivalent ? "" : `(stored: ${storedSpelling(solution.value)})`
      };
    })
  );
  const expressionRule = question.solutions.some((solution) => solution.type === "expression")
    ? question.allowEquivalent
      ? "For expressions: equivalent forms accepted"
      : "For expressions: match the stored form without simplifying or reordering"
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
