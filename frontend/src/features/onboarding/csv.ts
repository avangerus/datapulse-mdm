// Minimal, dependency-free CSV parsing for the source-onboarding wizard. Everything runs in the
// browser: the file is read locally, columns are detected here, and only the mapped canonical records
// are ever sent to the API — the raw file never leaves the browser and is never stored server-side.

export type CsvDialect = Readonly<{ delimiter: string; hasHeader: boolean; encoding: string }>;

export type ParsedCsv = Readonly<{
  columns: readonly string[];
  rows: readonly (readonly string[])[];
  dialect: CsvDialect;
}>;

const DELIMITERS = [",", ";", "\t", "|"] as const;

// Pick the delimiter that yields the most consistent column count across the first lines.
export function detectDelimiter(text: string): string {
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "").slice(0, 10);
  if (lines.length === 0) return ",";
  let best = ",";
  let bestScore = -1;
  for (const delimiter of DELIMITERS) {
    const counts = lines.map((line) => splitLine(line, delimiter).length);
    const max = Math.max(...counts);
    if (max <= 1) continue;
    const consistent = counts.filter((count) => count === counts[0]).length;
    const score = consistent * 100 + max;
    if (score > bestScore) {
      bestScore = score;
      best = delimiter;
    }
  }
  return best;
}

// A single CSV line honouring double-quoted fields ("" as an escaped quote).
function splitLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields.map((field) => field.trim());
}

// Heuristic: the first row is a header when its cells look like identifiers (non-numeric, non-empty).
function looksLikeHeader(cells: readonly string[]): boolean {
  if (cells.length === 0) return false;
  return cells.every((cell) => cell !== "" && !/^-?\d+([.,]\d+)?$/u.test(cell));
}

export function parseCsv(text: string, override?: Partial<CsvDialect>): ParsedCsv {
  const delimiter = override?.delimiter ?? detectDelimiter(text);
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  const matrix = lines.map((line) => splitLine(line, delimiter));
  const first = matrix[0] ?? [];
  const hasHeader = override?.hasHeader ?? looksLikeHeader(first);
  const width = matrix.reduce((max, row) => Math.max(max, row.length), 0);
  const columns = hasHeader
    ? first.map((cell, index) => (cell === "" ? `column_${index + 1}` : cell))
    : Array.from({ length: width }, (_, index) => `column_${index + 1}`);
  const dataRows = (hasHeader ? matrix.slice(1) : matrix).map((row) => {
    const padded = row.slice(0, columns.length);
    while (padded.length < columns.length) padded.push("");
    return padded;
  });
  return { columns, rows: dataRows, dialect: { delimiter, hasHeader, encoding: override?.encoding ?? "utf-8" } };
}

export type DetectedType = "string" | "number" | "date" | "boolean" | "email" | "phone";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const PHONE_RE = /^[+]?[\d\s()-]{6,}$/u;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?|^\d{2}[.\/]\d{2}[.\/]\d{4}$/u;
const NUMBER_RE = /^-?\d+([.,]\d+)?$/u;
const BOOL_RE = /^(true|false|да|нет|yes|no|1|0)$/iu;

// Infer a column's type from its non-empty sample values (the whole column votes).
export function detectColumnType(samples: readonly string[]): DetectedType {
  const values = samples.filter((sample) => sample.trim() !== "");
  if (values.length === 0) return "string";
  const all = (test: (value: string) => boolean) => values.every(test);
  if (all((value) => EMAIL_RE.test(value))) return "email";
  if (all((value) => NUMBER_RE.test(value))) return "number";
  if (all((value) => DATE_RE.test(value))) return "date";
  if (all((value) => BOOL_RE.test(value))) return "boolean";
  if (all((value) => PHONE_RE.test(value)) && values.some((value) => /\d{6,}/u.test(value.replace(/\D/gu, "")))) return "phone";
  return "string";
}

export type SourceColumnDraft = Readonly<{ name: string; type: DetectedType; samples: readonly string[] }>;

export function describeColumns(parsed: ParsedCsv): readonly SourceColumnDraft[] {
  return parsed.columns.map((name, index) => {
    const samples = parsed.rows.slice(0, 20).map((row) => row[index] ?? "").filter((value) => value !== "");
    return { name, type: detectColumnType(samples), samples: samples.slice(0, 3) };
  });
}
