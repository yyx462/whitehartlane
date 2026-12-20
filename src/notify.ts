import { execFileSync } from "node:child_process"
import { join } from "node:path"

export type NotifyFn = (title: string, body: string, problemKey?: string) => boolean

export const defaultNotify: NotifyFn = (title, body, problemKey) => {
  if (process.env.WHL_NO_NOTIFY === "1") return false
  const bin = process.env.NOTIFY_BIN || (process.env.HOME ? join(process.env.HOME, ".local", "bin", "notify") : "notify")
  const args = [title, body]
  if (problemKey) args.push("--problem", problemKey)
  try {
    execFileSync(bin, args, { timeout: 5000, stdio: "ignore" })
    return true
  } catch {
    return false
  }
}
