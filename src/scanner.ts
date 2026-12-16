export function escapedAt(line: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && line[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

export function maskInlineMarkdown(
  line: string,
  maskMath = true,
  maskComments = true,
): string {
  const masked = line.split("");
  const hide = (start: number, end: number) => {
    for (let i = start; i < end; i++) masked[i] = " ";
  };
  for (let index = 0; index < line.length; ) {
    if (maskComments && line.startsWith("<!--", index)) {
      const end = line.indexOf("-->", index + 4);
      hide(index, end >= 0 ? end + 3 : line.length);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (line[index] === "`") {
      const delimiter = /^`+/.exec(line.slice(index))![0];
      const end = line.indexOf(delimiter, index + delimiter.length);
      hide(index, end >= 0 ? end + delimiter.length : line.length);
      if (end < 0) break;
      index = end + delimiter.length;
      continue;
    }
    if (maskMath && line[index] === "$" && !escapedAt(line, index)) {
      const delimiter = line[index + 1] === "$" ? "$$" : "$";
      let end = line.indexOf(delimiter, index + delimiter.length);
      while (end >= 0 && escapedAt(line, end))
        end = line.indexOf(delimiter, end + delimiter.length);
      hide(index, end >= 0 ? end + delimiter.length : line.length);
      if (end < 0) break;
      index = end + delimiter.length;
      continue;
    }
    index++;
  }
  return masked.join("");
}

function displayMathDelimiters(line: string): number {
  const visible = maskInlineMarkdown(line, false);
  let count = 0;
  for (let i = 0; i < visible.length - 1; i++)
    if (visible.startsWith("$$", i) && !escapedAt(visible, i)) {
      count++;
      i++;
    }
  return count;
}

type Region =
  | "YAML frontmatter"
  | "code fence"
  | "HTML comment"
  | "display math";

export function scanMarkdown(source: string) {
  let region: Region | undefined;
  let opening = 0;
  let fence = "";
  let offset = 0;
  const lines = source.split(/(?<=\n)/).map((raw, index) => {
    const text = raw.replace(/\r?\n$/, "");
    const trimmed = text.trim();
    const start = offset;
    offset += raw.length;
    const inside = region;
    let hidden = !!inside;
    if (inside === "YAML frontmatter") {
      if (trimmed === "---") region = undefined;
    } else if (inside === "code fence") {
      const closing = /^(`{3,}|~{3,})$/.exec(trimmed)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length)
        region = undefined;
    } else if (inside === "HTML comment") {
      if (text.includes("-->")) region = undefined;
    } else if (inside === "display math") {
      if (displayMathDelimiters(text) % 2) region = undefined;
    } else if (!index && trimmed === "---") {
      region = "YAML frontmatter";
      hidden = true;
    } else {
      fence = /^(`{3,}|~{3,})/.exec(trimmed)?.[1] ?? "";
      if (fence) {
        region = "code fence";
        hidden = true;
      } else if (/^~~.+~~$/.test(trimmed)) {
        hidden = true;
      } else if (displayMathDelimiters(text) % 2) {
        region = "display math";
      } else if (text.includes("<!--")) {
        const visible = maskInlineMarkdown(text, false, false);
        if (visible.lastIndexOf("<!--") > visible.lastIndexOf("-->"))
          region = "HTML comment";
      }
    }
    if (!inside && region) opening = index;
    return {
      text,
      start,
      end: offset,
      hidden,
      inside,
      opensMath: !inside && region === "display math",
    };
  });
  return {
    lines,
    unclosed: region ? { index: opening, name: region } : undefined,
  };
}
