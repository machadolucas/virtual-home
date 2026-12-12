import type { RecurrenceUnit } from "@/domain/recurrence";

export interface ExcerptInterval { every: number; unit: RecurrenceUnit }
export interface ManualReminder { text: string; interval: ExcerptInterval; instruction: string; choices?: ExcerptInterval[] }

const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const finnishNumbers = ["yhden", "kahden", "kolmen", "neljän", "viiden", "kuuden", "seitsemän", "kahdeksan", "yhdeksän", "kymmenen", "yhdentoista", "kahdentoista"];
const units = new Map<string, RecurrenceUnit>([
  ["päivän", "day"], ["päivässä", "day"], ["päivittäin", "day"],
  ["viikon", "week"], ["viikossa", "week"], ["viikoittain", "week"],
  ["kuukauden", "month"], ["kuukaudessa", "month"], ["kuukausittain", "month"],
  ["vuoden", "year"], ["vuodessa", "year"], ["vuosittain", "year"],
]);

// Only a complete, affirmative instruction can start a reminder. No free-form qualifiers.
const action = new RegExp([
  "^(?:clean|change|replace|check|inspect|wash|flush|test|lubricate) (?:the |your )?",
  "(?:(?:air|water|oil|inlet|outlet|intake|exhaust|return|supply|main|dust|mesh|drain|safety|smoke) ){0,2}",
  "(?:filters?|screens?|seals?|gaskets?|vents?|grilles?|valves?|coils?|fans?|drains?|pumps?|detectors?|alarms?|batter(?:y|ies))$",
].join(""));
const finnishAction = new RegExp([
  "^(?:puhdista|vaihda|tarkista|tarkasta|pese|huuhtele|voitele|testaa) ",
  "(?:(?:ilmanvaihtokoneen|laitteen|palovaroittimen|liesituulettimen) )?",
  "(?:(?:ilman|tuloilman|poistoilman|rasvan?|pölyn)?suodatin|(?:ilman|tuloilman|poistoilman|rasvan?|pölyn)?suodattimet|",
  "tiivisteet|tiiviste|venttiilit|venttiili|puhaltimet|puhallin|paristot|paristo|palovaroitin|palovaroittimet|toiminta)$",
].join(""));

// Finnish manuals also put the object first and describe what must be done to it.
// Keep the full sentence for review. Ranges and approximate intervals require a deliberate choice.
function finnishService(words: string): ManualReminder | null {
  if (!words.includes("välein")) return null;
  const match = /^(.*?) (noin )?(?:([1-9]\d?|yhden|kahden|kolmen|neljän|viiden|kuuden|seitsemän|kahdeksan|yhdeksän|kymmenen|yhdentoista|kahdentoista)(?:\s*[-–—]\s*([1-9]\d?)|(-))? )?(kk|kuukauden|viikon|vuoden|päivän) välein(?:, jotta [^,;]+)?$/u.exec(words);
  if (!match) return null;
  const clause = match[1]!;
  // Restrict introductory clauses to a stated purpose. Reject conditions and negations anywhere.
  if (/(?:^| )(?:ei|älä|jos|kun|mikäli|vain|ellei|eikä|paitsi|tai|ilman|tarvittaessa|ainoastaan|ettei)(?: |$)/u.test(clause)) return null;
  const change = /^(?:[a-zäö -]{1,60} (?:takaamiseksi|varmistamiseksi) )?(suodatin|suodatinkangas|kasettisuodatin|ilmansuodatin|paristo|tiiviste) (?:suositellaan vaihdettavaksi|(?:pitää|tulee) vaihtaa(?: uuteen)?|vaihdetaan)$/u.exec(clause);
  const recommend = /^(?:(?:vinkki )?jotta [a-zäö, /-]{1,140}, )?suositellaan (?:suodattimien|suodatinten) vaihtamista(?: säännöllisesti)?$/u.test(clause);
  const clean = /^(?:[a-zäö-]+ puhdistaminen )?(lämmönsiirrin|suodatin|puhallin)(?: \([a-zäö-]+\))? puhdistetaan(?: (?:siihen )?kertyneestä (?:liasta|pölystä))?$/u.exec(clause);
  const text = change ? "Vaihda " + change[1] : clean ? "Puhdista " + clean[1] : recommend ? "Vaihda suodattimet" : null;
  if (!text || (!match[3] && match[6] === "kk")) return null;
  const count = match[3] ?? "1";
  const every = /^\d/.test(count) ? Number(count) : finnishNumbers.indexOf(count) + 1;
  const unit = match[6] === "kk" ? "month" : units.get(match[6]!);
  const last = Number(match[4] ?? every);
  if (!unit || !every || last < every || last - every > 5 || (match[5] && !match[2])) return null;
  const interval = { every, unit };
  const choices = match[2] || match[4]
    ? Array.from({ length: last - every + 1 }, (_, index) => ({ every: every + index, unit }))
    : undefined;
  return { text, interval, instruction: words, choices };
}

function parseInstruction(words: string, fromTitle = false) {
  const fi = /^(.+?) (?:([1-9]\d{0,2}|[a-zäö]+) (päivän|viikon|kuukauden|vuoden) välein|kerran (päivässä|viikossa|kuukaudessa|vuodessa)|(päivittäin|viikoittain|kuukausittain|vuosittain))$/.exec(words);
  if (fi && (fromTitle || finnishAction.test(fi[1]!))) {
    const count = fi[2] ?? "1";
    const every = /^\d/.test(count) ? Number(count) : finnishNumbers.indexOf(count) + 1;
    const unit = units.get((fi[3] ?? fi[4] ?? fi[5])!);
    return every && unit ? { task: fi[1]!, interval: { every, unit } } : null;
  }

  const parts = words.replace(/\bonce a (day|week|month|year)\b/, "every $1").split(/\bevery /);
  if (parts.length !== 2) return null;
  const match = /^(?:([1-9]\d{0,2}|[a-z]+) )?(day|week|month|year)(s?)(?:, (.+))?$/.exec(parts[1]!);
  if (!match) return null;
  const before = parts[0]!.trim();
  const after = match[4] ?? "";
  if ((before && after) || (!fromTitle && (before || after) && !action.test(before || after))) return null;

  const count = match[1] ?? "1";
  const every = /^\d/.test(count) ? Number(count) : numbers.indexOf(count) + 1;
  if (!every || (every > 1) !== (match[3] === "s")) return null;
  return { task: before || after, interval: { every, unit: match[2] as RecurrenceUnit } };
}

// A title is the user's own task. Accept their equipment names, but only offer
// a single, unqualified trailing interval. Manual text still uses the stricter parser.
export function repeatInTitle(title: string): { text: string; interval: ExcerptInterval } | null {
  const clean = title.trim().replace(/\.$/u, "").replace(/\s+/gu, " ");
  const words = clean.toLowerCase();
  const normalized = words.replace(/ (daily|weekly|monthly|yearly|annually)$/, (_, word: string) =>
    ` every ${word === "daily" ? "day" : word === "annually" ? "year" : word.slice(0, -2)}`);
  const parsed = parseInstruction(normalized, true);
  if (!parsed || !normalized.startsWith(`${parsed.task} `)) return null;
  const task = parsed.task;
  if (task.length < 2 || !/\p{L}/u.test(task) || /[.!?;,:/–—]|-$/.test(task) ||
      qualified(task, "") || /(?:^| )(?:not|no|or|when|as needed|about|approximately|at least|at most|every|once|daily|weekly|monthly|yearly|annually|after|before|tai|kun|noin|vähintään|enintään|välein|tarvittaessa|päivittäin|viikoittain|kuukausittain|vuosittain)(?: |$)/u.test(task))
    return null;
  return { text: clean.slice(0, task.length), interval: parsed.interval };
}

function qualified(previous: string, next: string) {
  return /(?:^| )(?:never|do not|don't|unless|if|except|only|under|älä|ei|vain|jos|mikäli|paitsi)(?: |$)/u.test(previous) ||
    /^(?:or|and|but|unless|except|if|when|whichever|otherwise|only|under|sooner|earlier|more frequently|more often|never|do not|tai|ja|mutta|jos|mikäli|paitsi|vain|kun|useammin|älä|ei)(?: |,|$)/u.test(next) ||
    /\b(?:whichever comes first|(?:run|operating|running)[ -]hours?)\b|käyttötun|sen mukaan kumpi/u.test(next);
}

/** Consider only a distinct, complete selection. PDF line breaks can occur mid-sentence. */
export function intervalForExcerpt(selectedText: string, pageText: string | undefined): ExcerptInterval | null {
  const selected = selectedText.trim().toLowerCase().replace(/\s+/gu, " ");
  const parsed = parseInstruction(selected.replace(/\.$/, ""));
  if (!pageText || !parsed) return null;
  // A highlight can end before “or after 500 hours” or start after “Do not”.
  const source = pageText.trim().toLowerCase().replace(/\s+/gu, " ");
  const at = source.indexOf(selected);
  if (at < 0 || source.indexOf(selected, at + 1) !== -1) return null;
  const prefix = source.slice(0, at).trimEnd();
  const suffix = source.slice(at + selected.length).trimStart();
  if (prefix && !/[.!?]$/.test(prefix)) return null;
  if (suffix && !selected.endsWith(".") && !/^\.(?: |$)/.test(suffix)) return null;
  const nextSentence = suffix.replace(/^\.\s*/, "").split(/[.!?]/, 1)[0]!;
  const previous = prefix.slice(0, -1).split(/[.!?]/).at(-1)?.trim() ?? "";
  return qualified(previous, nextSentence) ? null : parsed.interval;
}

/** Inspect one page. A qualifier on the next or previous page can veto an index suggestion. */
export function manualReminders(text: string, adjacent?: { previous: string; next: string }): ManualReminder[] {
  if (!text || text.length > 64_000) return [];
  const sentences = text.trim().replace(/\s+/gu, " ").split(/(?<=[.!?]) /u);
  const words = sentences.map(sentence => sentence.toLowerCase().replace(/\.$/, ""));
  const tasks = new Map<string, ManualReminder[] | null>();
  function add(key: string, reminder: ManualReminder, conditional: boolean) {
    const found = tasks.get(key);
    // The page toolbar suppresses duplicates. The index must compare all unambiguous
    // occurrences, even those beyond the toolbar's eight-item limit.
    if (conditional || found === null || (found && !adjacent)) tasks.set(key, null);
    else if (found) found.push(reminder);
    else tasks.set(key, [reminder]);
  }
  for (const [index, sentence] of words.entries()) {
    if (sentence.length > 200) continue;
    if (adjacent && qualified(index === 0 ? adjacent.previous : "", index === words.length - 1 ? adjacent.next : "")) continue;
    const service = finnishService(sentence);
    if (service) {
      const key = service.text.toLowerCase();
      const next = words[index + 1] ?? "";
      const previous = words[index - 1] ?? "";
      // A conditional follow-up after a range stays visible for review and cannot select a default.
      const followUp = service.choices?.length && next.startsWith("jos ") ? next : "";
      add(key, { ...service, instruction: sentences[index]! + (followUp ? " " + sentences[index + 1] : "") },
        qualified(previous, followUp ? "" : next));
      continue;
    }
    const parsed = parseInstruction(sentence);
    if (!parsed?.task) continue;
    const { task, interval } = parsed;
    add(task, { text: task[0]!.toUpperCase() + task.slice(1), interval, instruction: sentences[index]! },
      qualified(words[index - 1] ?? "", words[index + 1] ?? ""));
  }
  const reminders = [...tasks.values()].flatMap(items => items ?? []);
  return adjacent ? reminders : reminders.slice(0, 8);
}
