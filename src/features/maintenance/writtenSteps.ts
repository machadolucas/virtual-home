export interface WrittenStep {
  title: string;
  bodyMd: string | null;
}

/** One nonblank line is one step. Longer instructions retain their complete text in the body. */
export function readWrittenSteps(text: string, existingCount = 0) {
  const steps: WrittenStep[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim().replace(/^(?:[-*•]|\d+[.)])(?:\s+|$)/u, "");
    if (!line) continue;
    if (line.length > 4000) return { steps, error: "One step is longer than 4,000 characters. Split it across two lines." };
    if (existingCount + steps.length >= 60) return { steps, error: "A procedure can have up to 60 steps." };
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
