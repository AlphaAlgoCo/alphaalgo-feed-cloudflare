/**
 * Strict OCC option symbol parser and multi-leg instrument structural validator
 * covering all 6 AlphaAlgo Schema v3 instrument kinds:
 *   - single_option (1 leg)
 *   - vertical_credit_spread (2 legs)
 *   - vertical_debit_spread (2 legs)
 *   - iron_butterfly (4 legs)
 *   - reverse_iron_butterfly (4 legs)
 *   - iron_condor (4 legs)
 */
import type {
  InstrumentDescriptor,
  OccValidationReport,
  ParsedOccSymbol,
} from "./types.ts";

const OCC_RE = /^([A-Z0-9]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;

const EXPECTED_LEG_ROLES: Record<string, readonly string[]> = {
  single_option: ["single"],
  vertical_credit_spread: ["short", "long"],
  vertical_debit_spread: ["long", "short"],
  iron_butterfly: ["short_call", "long_call", "short_put", "long_put"],
  reverse_iron_butterfly: ["long_call", "short_call", "long_put", "short_put"],
  iron_condor: ["short_call", "long_call", "short_put", "long_put"],
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parse a standard OCC option symbol (e.g. `SPXW261123P06000000` or `NVDA261218C00150000`).
 */
export function parseOccSymbol(symbol: string): ParsedOccSymbol | null {
  if (typeof symbol !== "string") return null;
  const compact = symbol.trim().replace(/\s+/g, "").toUpperCase();
  const m = OCC_RE.exec(compact);
  if (!m) return null;

  const root = m[1]!;
  const year = 2000 + Number.parseInt(m[2]!, 10);
  const month = Number.parseInt(m[3]!, 10);
  const day = Number.parseInt(m[4]!, 10);
  const right = m[5]! as "C" | "P";
  const strike = Number.parseInt(m[6]!, 10) / 1000;

  if (!isValidCalendarDate(year, month, day) || !(strike > 0)) {
    return null;
  }

  const expiration = `${year.toString().padStart(4, "0")}-${m[3]!}-${m[4]!}`;
  return { raw: compact, root, expiration, right, strike };
}

/**
 * Validate `instrument.legs[]` OCC symbols, metadata agreement, and expected
 * role cardinality across all 6 Schema v3 instrument kinds.
 */
export function validateInstrumentLegs(
  instrument: InstrumentDescriptor | null | undefined,
  topOptionSymbol: string | null | undefined,
): OccValidationReport {
  const errors: string[] = [];
  const parsedLegs: ParsedOccSymbol[] = [];

  if (!instrument || typeof instrument !== "object" || Array.isArray(instrument)) {
    return { valid: false, parsedLegs, errors: ["missing_instrument"] };
  }

  const expectedRoles = EXPECTED_LEG_ROLES[instrument.kind];
  const legs = Array.isArray(instrument.legs) ? instrument.legs : [];

  if (!expectedRoles) {
    errors.push(`unknown_instrument_kind:${instrument.kind}`);
  } else if (instrument.complete) {
    if (legs.length !== expectedRoles.length) {
      errors.push(
        `leg_count_mismatch:expected_${expectedRoles.length}_got_${legs.length}`,
      );
    }
    const seenRoles = new Set(
      legs
        .filter((l) => l !== null && typeof l === "object" && !Array.isArray(l))
        .map((l) => l.role),
    );
    for (const role of expectedRoles) {
      if (!seenRoles.has(role)) {
        errors.push(`missing_leg_role:${role}`);
      }
    }
  }

  // Multi-leg instruments MUST keep top-level option_symbol null.
  if (instrument.kind !== "single_option" && topOptionSymbol !== null && topOptionSymbol !== undefined) {
    errors.push("multileg_top_level_option_symbol_must_be_null");
  }

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    if (!leg || typeof leg !== "object" || Array.isArray(leg)) {
      errors.push(`leg_${i}_not_object`);
      continue;
    }
    const parsed = parseOccSymbol(leg.option_symbol);
    if (!parsed) {
      errors.push(`leg_${i}_invalid_occ:${String(leg.option_symbol)}`);
      continue;
    }
    parsedLegs.push(parsed);

    if (leg.root && leg.root.toUpperCase() !== parsed.root) {
      errors.push(`leg_${i}_root_mismatch:${leg.root}!=${parsed.root}`);
    }
    if (leg.expiration && leg.expiration !== parsed.expiration) {
      errors.push(
        `leg_${i}_expiration_mismatch:${leg.expiration}!=${parsed.expiration}`,
      );
    }
    if (leg.right && leg.right.toUpperCase() !== parsed.right) {
      errors.push(`leg_${i}_right_mismatch:${leg.right}!=${parsed.right}`);
    }
    if (
      typeof leg.strike !== "number" ||
      !Number.isFinite(leg.strike) ||
      Math.abs(leg.strike - parsed.strike) > 1e-6
    ) {
      errors.push(`leg_${i}_strike_mismatch:${leg.strike}!=${parsed.strike}`);
    }
  }

  if (
    instrument.kind === "single_option" &&
    instrument.complete &&
    parsedLegs.length === 1 &&
    topOptionSymbol !== parsedLegs[0]!.raw
  ) {
    errors.push("single_option_top_symbol_mismatch");
  }

  return {
    valid: errors.length === 0 && (instrument.complete ? parsedLegs.length > 0 : true),
    parsedLegs,
    errors,
  };
}
