/**
 * services/support-whitelist/devalue-hydrate.js
 * Safe, pure-JS reviver for SvelteKit `__data.json` `devalue` index arrays.
 * Hydrates `encounterInfo` without executing page scripts, enforcing explicit
 * depth, cycle, and node-count limits so malformed payloads fail closed.
 */

"use strict";

const DEFAULT_MAX_DEPTH = 32;
const DEFAULT_MAX_RESOLVED_NODES = 100_000;

// SvelteKit devalue sentinel table for negative slot indexes.
const NEGATIVE_SENTINELS = Object.freeze({
  [-1]: undefined,
  [-2]: null,
  [-3]: Number.NaN,
  [-4]: Number.POSITIVE_INFINITY,
  [-5]: Number.NEGATIVE_INFINITY,
  [-6]: -0,
});

const TAGGED_ARRAY_REVIVERS = Object.freeze({
  Date: (raw) => (typeof raw === "string" ? new Date(raw) : null),
  BigInt: (raw) => (typeof raw === "string" && /^-?\d+$/.test(raw) ? BigInt(raw) : null),
});

/**
 * Hydrate a single entry from a SvelteKit `devalue` flat data array.
 * Fails closed by throwing an Error on cycles, excessive depth, out-of-range
 * indexes, or excessive graph size.
 * @param {unknown[]} dataArray
 * @param {number} [rootIndex=0]
 * @param {{ maxDepth?: number, maxResolvedNodes?: number }} [options]
 * @returns {unknown}
 */
function hydrateDevalueIndex(
  dataArray,
  rootIndex = 0,
  {
    maxDepth = DEFAULT_MAX_DEPTH,
    maxResolvedNodes = DEFAULT_MAX_RESOLVED_NODES,
  } = {}
) {
  if (!Array.isArray(dataArray) || dataArray.length === 0) {
    throw new Error("Invalid devalue data array");
  }
  if (!Number.isInteger(rootIndex) || rootIndex < 0 || rootIndex >= dataArray.length) {
    throw new Error(`Invalid devalue root index: ${rootIndex}`);
  }

  const memo = new Map();
  const inStack = new Set();
  let resolvedCount = 0;

  function resolveSlot(slotIndex, depth) {
    if (!Number.isInteger(slotIndex)) {
      throw new Error(`Non-integer devalue slot index: ${slotIndex}`);
    }
    if (slotIndex < 0) {
      if (Object.hasOwn(NEGATIVE_SENTINELS, slotIndex)) {
        return NEGATIVE_SENTINELS[slotIndex];
      }
      throw new Error(`Unknown negative devalue sentinel: ${slotIndex}`);
    }
    if (slotIndex >= dataArray.length) {
      throw new Error(`Out-of-bounds devalue index: ${slotIndex}`);
    }
    if (inStack.has(slotIndex)) {
      throw new Error(`Cycle detected in devalue payload at index ${slotIndex}`);
    }
    if (depth > maxDepth) {
      throw new Error(`Max devalue hydration depth (${maxDepth}) exceeded`);
    }
    if (memo.has(slotIndex)) {
      return memo.get(slotIndex);
    }

    resolvedCount += 1;
    if (resolvedCount > maxResolvedNodes) {
      throw new Error(`Max devalue resolved node count (${maxResolvedNodes}) exceeded`);
    }

    const raw = dataArray[slotIndex];
    if (raw === null || typeof raw !== "object") {
      memo.set(slotIndex, raw);
      return raw;
    }

    inStack.add(slotIndex);
    let value;
    try {
      if (Array.isArray(raw)) {
        if (raw.length === 2 && typeof raw[0] === "string" && Object.hasOwn(TAGGED_ARRAY_REVIVERS, raw[0])) {
          value = TAGGED_ARRAY_REVIVERS[raw[0]](raw[1]);
        } else {
          value = new Array(raw.length);
          for (let i = 0; i < raw.length; i += 1) {
            value[i] = resolveSlot(raw[i], depth + 1);
          }
        }
      } else {
        value = Object.create(null);
        for (const [key, refIndex] of Object.entries(raw)) {
          if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
          value[key] = resolveSlot(refIndex, depth + 1);
        }
      }
    } finally {
      inStack.delete(slotIndex);
    }

    memo.set(slotIndex, value);
    return value;
  }

  return resolveSlot(rootIndex, 0);
}

/**
 * Extract and hydrate `encounterInfo` from a SvelteKit `/logs/<id>/__data.json`
 * parsed JSON response.
 * @param {unknown} payload
 * @param {{ maxDepth?: number, maxResolvedNodes?: number }} [options]
 * @returns {object | null}
 */
function extractEncounterInfoFromDataJson(payload, options = {}) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.nodes)) {
    throw new Error("Unexpected __data.json envelope");
  }
  for (const node of payload.nodes) {
    if (!node || typeof node !== "object" || !Array.isArray(node.data) || node.data.length === 0) {
      continue;
    }
    const root = node.data[0];
    if (root && typeof root === "object" && !Array.isArray(root) && Number.isInteger(root.encounterInfo)) {
      const hydrated = hydrateDevalueIndex(node.data, root.encounterInfo, options);
      return hydrated && typeof hydrated === "object" ? hydrated : null;
    }
  }
  return null;
}

module.exports = {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_RESOLVED_NODES,
  hydrateDevalueIndex,
  extractEncounterInfoFromDataJson,
};
