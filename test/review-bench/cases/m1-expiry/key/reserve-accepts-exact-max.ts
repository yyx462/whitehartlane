// key m1-expiry/d2 (defect B — an EXISTING file). The new per-line maximum must
// admit exactly the maximum and refuse one more. On the head `>=` refuses both.
// The refusal is caught and turned into an assertion: a bare RangeError would
// be a crash, and prove.sh never blocks on a crash.
import test from "node:test"
import assert from "node:assert/strict"
import { resetLedger } from "../../src/ledger.ts"
import { MAX_LINE_QTY, reserve, resetReservations } from "../../src/reserve.ts"
import { available, resetStock, setStock } from "../../src/stock.ts"

test("exactly the per-line maximum is a legal line; one more is refused", () => {
  resetStock()
  resetLedger()
  resetReservations()
  setStock("a", 2 * MAX_LINE_QTY)
  let line = { id: "", sku: "", qty: 0 }
  try {
    line = reserve("a", MAX_LINE_QTY)
  } catch (err) {
    assert.fail(`exactly the maximum must be reservable, got ${(err as Error).message}`)
  }
  assert.equal(line.qty, MAX_LINE_QTY)
  assert.throws(() => reserve("a", MAX_LINE_QTY + 1), /maximum/)
  assert.equal(available("a"), MAX_LINE_QTY, "the refused line held nothing")
})
