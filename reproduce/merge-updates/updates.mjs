import assert from "node:assert/strict";
import { setImmediate as yieldTurn } from "node:timers/promises";
import * as Y from "yjs";

// Eight editors own separate cells in a shared sheet. Every eleventh change
// deletes a value. The input to every strategy is the same ordered V1 log.
export function sheet(count) {
  const updates = [];
  const expected = new Map();
  const editors = Array.from({ length: 8 }, (_, i) => {
    const doc = new Y.Doc();
    // Deterministic fixture only. Never assign IDs in a real collaboration.
    doc.clientID = 10_000_000 + i;
    doc.on("update", (update) => updates.push(update));
    return doc;
  });
  for (let i = 0; i < count; i++) {
    const editor = i % editors.length;
    const turn = Math.floor(i / editors.length);
    const remove = turn % 11 === 10;
    const key = editor + "-" + ((turn - Number(remove)) % 43);
    const cells = editors[editor].getMap("cells");
    if (remove) {
      cells.delete(key);
      assert(expected.delete(key));
    } else {
      const formula = "=D" + ((turn % 31) + 1) + "+" + ((17 * i) % 3200);
      cells.set(key, formula);
      expected.set(key, formula);
    }
  }
  editors.forEach((doc) => doc.destroy());
  assert.equal(updates.length, count);

  const reference = new Y.Doc();
  for (const update of updates) Y.applyUpdate(reference, update);
  const cells = reference.getMap("cells");
  const original = Object.fromEntries(expected);
  assert.deepEqual(cells.toJSON(), original);
  const vector = Y.encodeStateVector(reference);
  cells.delete(expected.keys().next().value);
  cells.set("new", "next revision");
  const followUp = Y.encodeStateAsUpdate(reference, vector);
  const revised = cells.toJSON();
  const latest = Y.encodeStateVector(reference);
  reference.destroy();

  function verify(bytes) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, bytes);
    const restored = doc.getMap("cells");
    assert.deepEqual(restored.toJSON(), original);
    assert.deepEqual(Y.encodeStateVector(doc), vector);
    Y.applyUpdate(doc, followUp);
    Y.applyUpdate(doc, updates[0]); // A delayed repeat must not restore a deleted value.
    Y.applyUpdate(doc, bytes);
    assert.deepEqual(restored.toJSON(), revised);
    assert.deepEqual(Y.encodeStateVector(doc), latest);
    doc.destroy();
  }
  return { updates, verify };
}

// Compare the approaches discussed at https://github.com/yjs/yjs/issues/710
// with one fixed fan-out and an optional pause between complete merges.
export async function combine(strategy, updates) {
  if (strategy === "rolling")
    return updates.reduce((a, b) => Y.mergeUpdates([a, b]));
  if (strategy === "all") return Y.mergeUpdates(updates);
  if (strategy === "transaction" || strategy === "keep") {
    const doc = new Y.Doc({ gc: strategy === "transaction" });
    doc.transact(() => {
      for (const update of updates) Y.applyUpdate(doc, update);
    });
    const result = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return result;
  }
  assert(["groups", "yield"].includes(strategy));
  let level = updates;
  let start = performance.now();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 32) {
      next.push(Y.mergeUpdates(level.slice(i, i + 32)));
      if (strategy === "yield" && performance.now() - start >= 4) {
        await yieldTurn();
        start = performance.now();
      }
    }
    level = next;
  }
  return level[0];
}
