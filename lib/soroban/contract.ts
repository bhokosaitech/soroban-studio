/**
 * Soroban contract helpers shared by the inspector (browser), the execution
 * engine (server) and the code generator. A compiled contract carries its own
 * interface spec, so argument types come from the WASM instead of guesses.
 */
import { Address, StrKey, contract, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

export const CONSTRUCTOR = "__constructor";
/** Upper bound for an uploaded file; the network enforces its own (lower) limit. */
export const MAX_WASM_BYTES = 256 * 1024;

export interface WasmValue {
  filename?: string;
  base64?: string;
}

export interface ContractParam {
  name: string;
  /** Human-readable type, e.g. "address", "i128", "vec<u32>". */
  type: string;
  optional: boolean;
}

export interface ContractFunction {
  name: string;
  params: ContractParam[];
}

export interface ContractInterface {
  constructorParams: ContractParam[];
  functions: ContractFunction[];
}

/** Decode an uploaded WASM field, rejecting anything that isn't a WASM binary. */
export function decodeWasm(value: unknown): Buffer {
  const base64 = (value as WasmValue | undefined)?.base64;
  if (!base64) throw new Error("Upload a compiled contract (.wasm) first.");
  const bytes = Buffer.from(base64, "base64");
  assertWasm(bytes);
  return bytes;
}

export function assertWasm(bytes: Uint8Array): void {
  const magic = [0x00, 0x61, 0x73, 0x6d]; // "\0asm"
  if (bytes.length < 8 || magic.some((b, i) => bytes[i] !== b)) {
    throw new Error("That file is not a WebAssembly binary.");
  }
  if (bytes.length > MAX_WASM_BYTES) {
    throw new Error(
      `WASM is ${Math.ceil(bytes.length / 1024)} KB — build with \`stellar contract build --optimize\` to shrink it (max ${MAX_WASM_BYTES / 1024} KB).`
    );
  }
}

/** The contract's embedded spec, or null if the WASM doesn't include one. */
export function readSpec(wasm: Buffer): contract.Spec | null {
  try {
    return contract.Spec.fromWasm(wasm);
  } catch {
    return null;
  }
}

export function describeSpec(spec: contract.Spec): ContractInterface {
  const all = spec.funcs().map((fn) => ({
    name: fn.name().toString(),
    params: fn.inputs().map((input) => ({
      name: input.name().toString(),
      type: typeLabel(input.type()),
      optional: kind(input.type()) === "option",
    })),
  }));
  return {
    constructorParams: all.find((f) => f.name === CONSTRUCTOR)?.params ?? [],
    functions: all.filter((f) => !f.name.startsWith("__")),
  };
}

const kind = (ty: xdr.ScSpecTypeDef): string =>
  ty.switch().name.replace("scSpecType", "").replace(/^./, (c) => c.toLowerCase());

function typeLabel(ty: xdr.ScSpecTypeDef): string {
  const k = kind(ty);
  switch (k) {
    case "option":
      return `option<${typeLabel(ty.option().valueType())}>`;
    case "vec":
      return `vec<${typeLabel(ty.vec().elementType())}>`;
    case "map":
      return `map<${typeLabel(ty.map().keyType())}, ${typeLabel(ty.map().valueType())}>`;
    case "tuple":
      return `(${ty.tuple().valueTypes().map(typeLabel).join(", ")})`;
    case "bytesN":
      return `bytes${ty.bytesN().n()}`;
    case "udt":
      return ty.udt().name().toString();
    default:
      return k.toLowerCase();
  }
}

/** Convert one form/JSON value into the native shape the SDK expects for `ty`. */
export function toNative(value: unknown, ty: xdr.ScSpecTypeDef): unknown {
  const k = kind(ty);
  const text = typeof value === "string" ? value.trim() : value;

  if (k === "option") {
    return text === undefined || text === null || text === "" ? null : toNative(value, ty.option().valueType());
  }
  if (text === undefined || text === null) throw new Error("is required");
  if (k === "string") return String(value);
  if (text === "") throw new Error("is required");

  switch (k) {
    case "symbol":
      return String(text);
    case "bool":
      if (text === true || text === "true") return true;
      if (text === false || text === "false") return false;
      throw new Error("must be true or false");
    case "u32":
    case "i32": {
      const n = Number(text);
      const [min, max] = k === "u32" ? [0, 4294967295] : [-2147483648, 2147483647];
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`must be a whole number (${k})`);
      return n;
    }
    case "u64":
    case "i64":
    case "u128":
    case "i128":
    case "u256":
    case "i256":
    case "timepoint":
    case "duration": {
      if (typeof text === "number" && !Number.isSafeInteger(text)) {
        throw new Error("is too large for a JSON number — put it in quotes");
      }
      const s = String(text);
      if (!/^-?\d+$/.test(s)) throw new Error(`must be a whole number (${k})`);
      if (s.startsWith("-") && !k.startsWith("i")) throw new Error(`cannot be negative (${k})`);
      return s;
    }
    case "address":
    case "muxedAddress": {
      const s = String(text);
      try {
        Address.fromString(s);
      } catch {
        throw new Error("must be a valid G… or C… address");
      }
      return s;
    }
    case "bytes":
    case "bytesN": {
      const hex = String(text).replace(/^0x/, "");
      if (hex.length % 2 || !/^[0-9a-f]*$/i.test(hex)) throw new Error("must be hex bytes");
      if (k === "bytesN" && hex.length !== ty.bytesN().n() * 2) {
        throw new Error(`must be exactly ${ty.bytesN().n()} bytes of hex`);
      }
      return Buffer.from(hex, "hex");
    }
    default: {
      // Vectors, maps, tuples and custom types are written as JSON.
      if (typeof text !== "string") return text;
      try {
        return JSON.parse(text);
      } catch {
        // A unit enum variant may be typed as a bare word.
        if (k === "udt") return { tag: text };
        throw new Error("must be valid JSON");
      }
    }
  }
}

/**
 * Normalise stored arguments — an object keyed by parameter name (typed form),
 * or a JSON array / object string (free-form) — to values keyed by name.
 */
function byName(raw: unknown, names: string[]): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    if (!value.trim()) return {};
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("Arguments must be valid JSON.");
    }
  }
  if (value === undefined || value === null) return {};
  if (Array.isArray(value)) {
    if (value.length !== names.length) {
      throw new Error(`Expected ${names.length} argument(s) (${names.join(", ") || "none"}), got ${value.length}.`);
    }
    return Object.fromEntries(names.map((n, i) => [n, (value as unknown[])[i]]));
  }
  if (typeof value !== "object") throw new Error("Arguments must be a JSON array or object.");
  return value as Record<string, unknown>;
}

/** Native values for every parameter of `fnName`, keyed by parameter name. */
export function nativeArgs(spec: contract.Spec, fnName: string, raw: unknown): Record<string, unknown> {
  const inputs = spec.getFunc(fnName).inputs();
  const values = byName(raw, inputs.map((i) => i.name().toString()));
  return Object.fromEntries(
    inputs.map((input) => {
      const name = input.name().toString();
      try {
        return [name, toNative(values[name], input.type())];
      } catch (e) {
        throw new Error(`Argument "${name}" (${typeLabel(input.type())}) ${(e as Error).message}.`);
      }
    })
  );
}

/** Problem with a single argument value, or null if it matches the declared type. */
export function argumentError(spec: contract.Spec, fnName: string, name: string, value: unknown): string | null {
  const input = spec.getFunc(fnName).inputs().find((i) => i.name().toString() === name);
  if (!input) return null;
  try {
    // Encoding as well as converting catches bad items inside vectors and structs.
    spec.nativeToScVal(toNative(value, input.type()), input.type());
    return null;
  } catch (e) {
    return `${name} ${(e as Error).message}.`;
  }
}

/** Encode arguments for a function using its declared types. */
export function encodeArgs(spec: contract.Spec, fnName: string, raw: unknown): xdr.ScVal[] {
  const values = nativeArgs(spec, fnName, raw);
  return spec.getFunc(fnName).inputs().map((input) => {
    const name = input.name().toString();
    try {
      return spec.nativeToScVal(values[name], input.type());
    } catch (e) {
      throw new Error(`Argument "${name}" (${typeLabel(input.type())}): ${(e as Error).message}`);
    }
  });
}

/**
 * Encode arguments when no spec is available (e.g. built-in asset contracts):
 * a JSON array where addresses are detected and `{ "type": "i128", "value": "5" }`
 * sets an exact type.
 */
export function encodeUntypedArgs(raw: unknown): xdr.ScVal[] {
  let value = raw;
  if (typeof value === "string") value = value.trim() ? JSON.parse(value) : [];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("This contract has no readable interface — pass arguments as a JSON array.");
  return value.map((arg) => {
    if (typeof arg === "string" && (StrKey.isValidEd25519PublicKey(arg) || StrKey.isValidContract(arg))) {
      return Address.fromString(arg).toScVal();
    }
    if (arg && typeof arg === "object" && "type" in arg && "value" in arg) {
      const { type, value: v } = arg as { type: string; value: unknown };
      return nativeToScVal(v, { type: type as "i128" });
    }
    return nativeToScVal(arg);
  });
}

/** Contract return value as plain JSON (bigints → strings, bytes → hex). */
export function toJsonValue(value: xdr.ScVal): unknown {
  const native: unknown = scValToNative(value);
  if (native === undefined) return null;
  return JSON.parse(
    JSON.stringify(native, function (this: Record<string, unknown>, key, v) {
      const original = this[key];
      if (original instanceof Uint8Array) return Buffer.from(original).toString("hex");
      return typeof v === "bigint" ? v.toString() : v;
    }) ?? "null"
  );
}

const PLACEHOLDER = /\{\{\s*(wallet|contractId|[\w-]+\.contractId)\s*\}\}/g;

/** Replace {{wallet}} / {{contractId}} / {{nodeId.contractId}} anywhere in a value. */
export function resolvePlaceholders(value: unknown, lookup: (token: string) => string | undefined): unknown {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (_, token: string) => {
      const found = lookup(token);
      if (!found) {
        throw new Error(
          token === "wallet" ? "{{wallet}} needs a wallet block earlier in the flow." : `{{${token}}} needs a Deploy Contract step earlier in the flow.`
        );
      }
      return found;
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolvePlaceholders(v, lookup));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, lookup)]));
  }
  return value;
}
