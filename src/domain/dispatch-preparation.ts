/**
 * A placed checkout prepared for a launch (`docs/specs/host-protocol.md` §dispatch prepare): the
 * one document `host dispatch prepare ALIAS --json` prints, `prepared` with the checkout and its
 * base or `refused` with why, which the dispatcher's own preparation answers too, and its parser,
 * for the foreman reading it back from a target's output. Pure.
 */
import { isRepositoryKey } from "./instance";
import { type Fields, Invalid, record } from "./protocol-fields";

/** How preparing a placed repository's checkout ended. */
export type Preparation =
  | {
      readonly kind: "prepared";
      /** The repository's alias. */
      readonly repository: string;
      /** The checkout's absolute path. */
      readonly checkout: string;
      /** `origin/BRANCH`, where the checkout's HEAD is. */
      readonly base: string;
    }
  | { readonly kind: "refused"; readonly repository: string; readonly reason: string };

/** Why an alias the host's repository manifest does not place is refused. */
export const NOT_PLACED = "the repository is not placed on this host";

/** The document on one line, so a reader takes it from the last line of whatever surrounds it. */
export function preparationJson(preparation: Preparation): string {
  if (preparation.kind === "prepared") {
    const { repository, checkout, base } = preparation;
    return JSON.stringify({ prepared: { repository, checkout, base } });
  }
  const { repository, reason } = preparation;
  return JSON.stringify({ refused: { repository, reason } });
}

export type PreparationParse =
  | { readonly ok: true; readonly preparation: Preparation }
  | { readonly ok: false; readonly problem: string };

/** An absolute path without a control character. */
const CHECKOUT = /^\/\P{Cc}*$/u;
/** `origin/` and a branch: no whitespace or control character. */
const BASE = /^origin\/[^\s\p{Cc}]+$/u;

function field(fields: Fields, path: string, valid: (value: string) => boolean): string {
  const value = fields[path.split(".")[1] ?? ""];
  if (typeof value !== "string" || !valid(value))
    throw new Invalid(`${path} is missing or malformed`);
  return value;
}

function preparationOf(document: Fields): Preparation {
  const answers = (["prepared", "refused"] as const).filter((key) => Object.hasOwn(document, key));
  const [answer] = answers;
  if (answer === undefined || answers.length > 1)
    throw new Invalid("the preparation must be prepared or refused");
  const fields = record(document[answer], answer);
  const repository = field(fields, `${answer}.repository`, isRepositoryKey);
  if (answer === "refused")
    return { kind: answer, repository, reason: field(fields, "refused.reason", Boolean) };
  return {
    kind: answer,
    repository,
    checkout: field(fields, "prepared.checkout", (value) => CHECKOUT.test(value)),
    base: field(fields, "prepared.base", (value) => BASE.test(value)),
  };
}

/**
 * The preparation `output` ends with: its last non-empty line, whatever precedes it, read as the
 * document alone. Fields it does not know are ignored; a malformed one is named, never quoted.
 */
export function parsePreparation(output: string): PreparationParse {
  const last = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (last === undefined) return { ok: false, problem: "the preparation is missing" };
  let value: unknown;
  try {
    value = JSON.parse(last);
  } catch {
    return { ok: false, problem: "the preparation is not JSON" };
  }
  try {
    return { ok: true, preparation: preparationOf(record(value, "the preparation")) };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, problem: error.message };
    throw error;
  }
}
