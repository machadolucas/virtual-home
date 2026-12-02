export interface WrittenStep {
  title: string;
  bodyMd: string | null;
}

const maxStepLength = 4000;
const maxSteps = 60;

/** One nonblank line is one step. Longer instructions retain their complete text in the body. */
export function readWrittenSteps(text: string, existingCount = 0) {
  const steps: WrittenStep[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim().replace(/^(?:[-*•]|\d+[.)])(?:\s+|$)/u, "");
    if (!line) continue;
    if (line.length > maxStepLength) return { steps, error: "One step is longer than 4,000 characters. Split it across two lines." };
    if (existingCount + steps.length >= maxSteps) return { steps, error: "A procedure can have up to 60 steps." };
    if (line.length <= 200) {
      steps.push({ title: line, bodyMd: null });
    } else {
      const prefix = line.slice(0, 170).replace(/[\uD800-\uDBFF]$/u, "");
      const sentence = prefix.match(/^.*?[.!?](?=\s)/u)?.[0];
      const lastSpace = prefix.lastIndexOf(" ");
      const title = sentence ?? (lastSpace > 0 ? prefix.slice(0, lastSpace) : prefix) + "…";
      steps.push({ title, bodyMd: line });
    }
  }
  return { steps, error: null };
}

const otherListMarker = /^(?:[a-z][.)](?:\s|$)|[ivxlcdm]+[.)](?:\s|$)|\d+[.):](?:\s|$)|\d+(?:\.\d+)+[.)](?:\s|$))/iu;
const measurementUnit = /^(?:mm|cm|m|km|ml|cl|dl|l|mg|g|kg|lb|oz|ft|in|nm|n[·⋅]m|pa|kpa|mpa|bar|psi|v|w|kw|ma|a|hz|rpm|°[cf]|lit(?:er|re)s?|gallons?|seconds?|minutes?)\b/iu;

function continuesNumberedLine(previous: string, line: string): boolean {
  if (/[.!?:;\-\u00ad\u2010\u2011]$/u.test(previous) || otherListMarker.test(line) ||
      /^(?:warning|caution|danger|notice|note|important)\s*:/iu.test(line)) return false;
  // A decimal specification can wrap onto a new line. An outline such as "2.1 Check the seal" is a different structure.
  const decimal = /^[1-9]\d*(?:\.\d+)+\s+(.*)$/u.exec(line);
  if (decimal && !measurementUnit.test(decimal[1]!)) return false;
  return /^[\p{Ll}\d]/u.test(line) || (/\d$/u.test(previous) && measurementUnit.test(line));
}

/** Offer a reversible line-wrap correction for one consecutive numbered list. Keep the markers
 * in the edited text; readWrittenSteps still handles titles, details and the usual limits. */
export function groupWrappedNumberedSteps(text: string, existingCount = 0): { text: string; count: number } | null {
  const groups: string[] = [];
  let previousNumber = 0;
  let maxNumberedLength = 0;
  let style = "";
  let indent = "";
  let wrapped = false;
  let blank = false;
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (!line) { blank = true; continue; }
    const marker = /^([1-9]\d?)([.)])\s+(?=\S)/u.exec(line);
    if (marker) {
      const number = Number(marker[1]);
      const leading = raw.slice(0, raw.length - raw.trimStart().length);
      if (groups.length && (number !== previousNumber + 1 || marker[2] !== style || leading !== indent)) return null;
      maxNumberedLength = maxStepLength + marker[0].length;
      if (groups.length + existingCount >= maxSteps || line.length > maxNumberedLength) return null;
      groups.push(line);
      previousNumber = number;
      style = marker[2]!;
      indent = leading;
    } else {
      const prior = groups.at(-1);
      // A standalone paragraph, heading, nested item or hyphenated word needs human review.
      if (!prior || blank || prior.length + 1 + line.length > maxNumberedLength || !continuesNumberedLine(prior, line)) return null;
      groups[groups.length - 1] = prior + " " + line;
      wrapped = true;
    }
    blank = false;
  }
  if (!wrapped || groups.length < 2) return null;
  return { text: groups.join("\n"), count: groups.length };
}
