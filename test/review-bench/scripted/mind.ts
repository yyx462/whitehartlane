// scripted/mind.ts — the vocabulary of a canned lens. A rehearsal mind files
// exactly what a lens files (SCHEMA.md) with none of the judgment: it proves
// the CHAIN — intake, findings-check, prove, divide, merge — on zero tokens.
export type Spec =
  | { kind: "key"; defect: string; severity: string; line?: number } // the hidden test IS the repro, under the finding's own name
  | { kind: "refuted"; claim: string; file: string; line: number; test: string } // a repro that PASSES on head
  | { kind: "bogus"; claim: string; file: string; line: number; severity?: string } // names a repro that was never written

export const key = (defect: string, severity = "P1", line?: number): Spec => ({ kind: "key", defect, severity, line })
export const refuted = (claim: string, file: string, line: number, test: string): Spec => ({ kind: "refuted", claim, file, line, test })
export const bogus = (claim: string, file: string, line: number, severity = "P1"): Spec => ({ kind: "bogus", claim, file, line, severity })

// a single-file node:test repro — the shape every lens writes
export const repro = (imports: string, title: string, body: string): string =>
  `import test from "node:test"\nimport assert from "node:assert/strict"\n${imports}\ntest(${JSON.stringify(title)}, async () => {\n${body}\n})\n`

export type MindScript = Partial<Record<string, Spec[]>> // lens id → what its canned mind files; a lens with no entry files nothing
