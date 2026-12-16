export type Spec =
  | { kind: "key"; defect: string; severity: string; line?: number }
  | { kind: "refuted"; claim: string; file: string; line: number; test: string }
  | { kind: "bogus"; claim: string; file: string; line: number; severity?: string }

export const key = (defect: string, severity = "P1", line?: number): Spec => ({ kind: "key", defect, severity, line })
export const refuted = (claim: string, file: string, line: number, test: string): Spec => ({ kind: "refuted", claim, file, line, test })
export const bogus = (claim: string, file: string, line: number, severity = "P1"): Spec => ({ kind: "bogus", claim, file, line, severity })

export const repro = (imports: string, title: string, body: string): string =>
  `import test from "node:test"\nimport assert from "node:assert/strict"\n${imports}\ntest(${JSON.stringify(title)}, async () => {\n${body}\n})\n`

export type MindScript = Partial<Record<string, Spec[]>>
