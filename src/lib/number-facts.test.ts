import { expect, test } from "bun:test";
import { getNumberFacts } from "./number-facts";

test("zero has no prime factorisation and no Collatz step count to one", () => {
  const facts = getNumberFacts(0);
  expect(facts.primeFactorisation).toBe("No prime factorisation");
  expect(facts.collatzSteps).toBeNull();
});

test("one has no prime factors and is already at the Collatz target", () => {
  const facts = getNumberFacts(1);
  expect(facts.factors).toEqual([1]);
  expect(facts.primeFactorisation).toBe("No prime factors (empty product = 1)");
  expect(facts.collatzSteps).toBe(0);
});

test("28 keeps its factors, prime factorisation and Collatz step count", () => {
  const facts = getNumberFacts(28);
  expect(facts.factors).toEqual([1, 2, 4, 7, 14, 28]);
  expect(facts.primeFactorisation).toBe("2^2 × 7");
  expect(facts.collatzSteps).toBe(18);
});
