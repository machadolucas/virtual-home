import type { RecurrenceUnit } from "@/domain/recurrence";

export interface ExcerptInterval { every: number; unit: RecurrenceUnit }

const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
// Accept a short maintenance instruction around the interval. An unfamiliar or qualified clause stays title text.
const action = new RegExp([
  "^(?:clean|change|replace|check|inspect|wash|flush|test|lubricate) (?:the |your )?",
  "(?:(?:air|water|oil|inlet|outlet|intake|exhaust|return|supply|main|dust|mesh|drain|safety) ){0,2}",
  "(?:filters?|screens?|seals?|gaskets?|vents?|grilles?|valves?|coils?|fans?|drains?|pumps?|detectors?|alarms?|batter(?:y|ies))$",
].join(""));

/** Consider only a distinct, complete selection. PDF line breaks can occur mid-sentence. */
export function intervalForExcerpt(selectedText: string, pageText: string | undefined): ExcerptInterval | null {
  const selected = selectedText.trim().toLowerCase().replace(/\s+/gu, " ");
  const parts = selected.replace(/\.$/, "").split(/\bevery /);
  if (!pageText || parts.length !== 2) return null;
  const match = /^([1-9]\d{0,2}|[a-z]+) (day|week|month|year)(s?)(?:, (.+))?$/.exec(parts[1]!);
  if (!match) return null;
  const before = parts[0]!.trim();
  const after = match[4] ?? "";
  if ((before && after) || ((before || after) && !action.test(before || after))) return null;

  const count = match[1]!;
  const every = /^\d/.test(count) ? Number(count) : numbers.indexOf(count) + 1;
  if (!every || (every > 1) !== (match[3] === "s")) return null;

  // A highlight can end before “or after 500 hours” or start after “Do not”.
  // Compare only in this reader, without transferring surrounding page text to the draft.
  const source = pageText.trim().toLowerCase().replace(/\s+/gu, " ");
  const at = source.indexOf(selected);
  if (at < 0 || source.indexOf(selected, at + 1) !== -1) return null;
  const prefix = source.slice(0, at).trimEnd();
  const suffix = source.slice(at + selected.length).trimStart();
  if (prefix && !/[.!?]$/.test(prefix)) return null;
  if (suffix && !selected.endsWith(".") && !/^\.(?: |$)/.test(suffix)) return null;
  const nextSentence = suffix.replace(/^\.\s*/, "").split(/[.!?]/, 1)[0]!;
  if (/^(?:or|and|but|unless|except|if|when|whichever|otherwise|only|under|sooner|earlier|more frequently)\b/.test(nextSentence) ||
      /\b(?:whichever comes first|(?:run|operating|running)[ -]hours?)\b/.test(nextSentence)) return null;
  return { every, unit: match[2] as RecurrenceUnit };
}
