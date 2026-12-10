// key m1-expiry/d1 (defect A — a NEW file). INV-2: every movement that returns
// stock writes exactly one ledger row. On the head expire() gives the stock
// back and writes nothing. The static import of src/expiry.ts only resolves
// where that module exists (head and reference — never the base).
import test from "node:test"
import assert from "node:assert/strict"
import { expire } from "../../src/expiry.ts"
import { entries, resetLedger } from "../../src/ledger.ts"
import { reserve, resetReservations } from "../../src/reserve.ts"
import { heldOf, resetStock, setStock } from "../../src/stock.ts"

test("an expired reservation writes its ledger row (INV-2)", () => {
  resetStock()
  resetLedger()
  resetReservations()
  setStock("a", 10)
  const r = reserve("a", 4)
  assert.equal(heldOf("a"), 4)
  expire(r.id)
  assert.equal(heldOf("a"), 0, "expiry returns the stock")
  const kinds = entries()
    .filter((row) => row.id === r.id)
    .map((row) => row.kind)
  assert.deepEqual(kinds, ["reserve", "expire"], "INV-2: expiry is a stock movement — it writes exactly one row")
})
