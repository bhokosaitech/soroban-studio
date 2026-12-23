"use client";

/**
 * Inspector fields for the contract blocks. The function list and argument
 * inputs are generated from the contract's own interface: read from the
 * uploaded WASM, or fetched from the network for an existing contract ID.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { StrKey, rpc } from "@stellar/stellar-sdk";
import { UploadCloud, X } from "lucide-react";
import type { BlockField } from "@/lib/blocks/types";
import { useEditorStore } from "@/lib/store/editor";
import { getNetwork } from "@/lib/soroban/config";
import {
  CONSTRUCTOR,
  argumentError,
  assertWasm,
  decodeWasm,
  describeSpec,
  readSpec,
  type WasmValue,
} from "@/lib/soroban/contract";

interface FieldProps {
  nodeId: string;
  field: BlockField;
  value: unknown;
  onChange: (v: unknown) => void;
}

const INPUT =
  "w-full rounded-lg border border-border bg-white px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-accent";

function Label({ field, children }: { field: BlockField; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[12px] font-medium text-ink">
        {field.label}
        {field.required && <span className="text-accent"> *</span>}
      </div>
      {children}
      {field.help && <p className="mt-1 text-[11px] leading-snug text-muted">{field.help}</p>}
    </div>
  );
}

function specFromUpload(wasm: unknown) {
  try {
    return readSpec(decodeWasm(wasm));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// WASM upload
// ---------------------------------------------------------------------------

export function WasmField({ field, value, onChange }: FieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const file = value as WasmValue | undefined;
  const spec = useMemo(() => specFromUpload(value), [value]);
  const iface = spec ? describeSpec(spec) : null;

  async function load(upload: File | undefined) {
    if (!upload) return;
    try {
      const bytes = Buffer.from(await upload.arrayBuffer());
      assertWasm(bytes);
      setError(null);
      onChange({ filename: upload.name, base64: bytes.toString("base64") });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <Label field={field}>
      <input
        ref={inputRef}
        type="file"
        accept=".wasm,application/wasm"
        className="hidden"
        onChange={(e) => {
          void load(e.target.files?.[0]);
          e.target.value = ""; // allow re-selecting a rebuilt file of the same name
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void load(e.dataTransfer.files[0]);
        }}
        className={`flex w-full flex-col items-center gap-1 rounded-lg border border-dashed p-3 text-center transition-colors ${
          dragging ? "border-accent bg-white" : "border-border bg-off hover:bg-white"
        }`}
      >
        <UploadCloud size={16} className="text-muted" />
        <span className="max-w-full truncate text-[12px] font-medium text-ink">
          {file?.filename ?? "Drop or choose a .wasm"}
        </span>
        <span className="text-[10px] text-muted">
          {file?.base64
            ? `${(Buffer.from(file.base64, "base64").length / 1024).toFixed(1)} KB · click to replace`
            : "Build with `stellar contract build`"}
        </span>
      </button>
      {error && <p className="mt-1 text-[11px] text-red-700">{error}</p>}
      {file?.base64 && (
        <div className="mt-1 flex items-start justify-between gap-2 text-[11px] leading-snug text-muted">
          <span className="min-w-0 break-words">
            {iface
              ? `Functions: ${iface.functions.map((f) => f.name).join(", ") || "none"}`
              : "No interface found in this file — arguments are sent untyped."}
          </span>
          <button type="button" onClick={() => onChange(undefined)} aria-label="Remove file" className="shrink-0">
            <X size={13} />
          </button>
        </div>
      )}
    </Label>
  );
}

// ---------------------------------------------------------------------------
// Which contract is this block talking to?
// ---------------------------------------------------------------------------

/** The contract spec behind a block: its own upload, an earlier deploy, or the chain. */
function useContractSpec(nodeId: string) {
  const { nodes, edges, meta } = useEditorStore();
  const node = nodes.find((n) => n.id === nodeId);
  const contractId = String(node?.data.fields.contractId ?? "").trim();

  // The upload to read: this deploy block's, the referenced one, or the nearest one upstream.
  let upload: unknown;
  if (node?.type === "deploy-contract") {
    upload = node.data.fields.wasm;
  } else {
    const referenced = /^\{\{\s*([\w-]+)\.contractId\s*\}\}$/.exec(contractId)?.[1];
    if (referenced) {
      upload = nodes.find((n) => n.id === referenced)?.data.fields.wasm;
    } else if (!contractId || /^\{\{\s*contractId\s*\}\}$/.test(contractId)) {
      const queue = [nodeId];
      const seen = new Set<string>();
      while (queue.length && !upload) {
        const current = queue.shift()!;
        for (const e of edges.filter((x) => x.target === current && !seen.has(x.source))) {
          seen.add(e.source);
          queue.push(e.source);
          const source = nodes.find((n) => n.id === e.source);
          if (source?.type === "deploy-contract") upload ??= source.data.fields.wasm;
        }
      }
    }
  }

  const local = useMemo(() => specFromUpload(upload), [upload]);
  const [remote, setRemote] = useState<{ key: string; spec: ReturnType<typeof readSpec> } | null>(null);
  const key = StrKey.isValidContract(contractId) ? `${meta.network}:${contractId}` : "";

  useEffect(() => {
    if (!key) return;
    let stale = false;
    new rpc.Server(getNetwork(meta.network).sorobanRpcUrl)
      .getContractWasmByContractId(contractId)
      .then((wasm) => !stale && setRemote({ key, spec: readSpec(wasm) }))
      .catch(() => !stale && setRemote({ key, spec: null }));
    return () => {
      stale = true;
    };
  }, [key, contractId, meta.network]);

  if (!key) return local;
  return remote?.key === key ? remote.spec : null;
}

// ---------------------------------------------------------------------------
// Function picker + typed arguments
// ---------------------------------------------------------------------------

export function ContractMethodField({ nodeId, field, value, onChange }: FieldProps) {
  const spec = useContractSpec(nodeId);
  const updateField = useEditorStore((s) => s.updateField);
  const current = String(value ?? "");
  const functions = spec ? describeSpec(spec).functions : [];

  return (
    <Label field={field}>
      {functions.length ? (
        <select
          value={current}
          onChange={(e) => {
            onChange(e.target.value);
            updateField(nodeId, "args", undefined);
          }}
          className={INPUT}
        >
          <option value="">Choose a function…</option>
          {current && !functions.some((f) => f.name === current) && <option value={current}>{current} (not found)</option>}
          {functions.map((f) => (
            <option key={f.name} value={f.name}>
              {f.name}({f.params.map((p) => p.name).join(", ")})
            </option>
          ))}
        </select>
      ) : (
        <input value={current} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} className={INPUT} />
      )}
    </Label>
  );
}

export function ContractArgsField({ nodeId, field, value, onChange }: FieldProps) {
  const spec = useContractSpec(nodeId);
  const node = useEditorStore((s) => s.nodes.find((n) => n.id === nodeId));
  const fnName = node?.type === "deploy-contract" ? CONSTRUCTOR : String(node?.data.fields.method ?? "");

  const iface = spec ? describeSpec(spec) : null;
  const params =
    fnName === CONSTRUCTOR ? iface?.constructorParams : iface?.functions.find((f) => f.name === fnName)?.params;

  // Free-form JSON: no interface to build a form from, or a hand-written value.
  if (!params || typeof value === "string") {
    if (iface && !params && fnName !== CONSTRUCTOR) return null; // pick a function first
    return (
      <Label field={field}>
        <textarea
          rows={3}
          value={typeof value === "string" ? value : value ? JSON.stringify(value) : ""}
          placeholder={field.placeholder}
          onChange={(e) => onChange(e.target.value)}
          className={`${INPUT} font-mono text-[12px]`}
        />
        {params && (
          <button type="button" onClick={() => onChange(undefined)} className="text-[11px] text-accent">
            Use typed fields
          </button>
        )}
      </Label>
    );
  }

  if (!params.length) {
    return (
      <Label field={{ ...field, help: undefined }}>
        <p className="text-[11px] text-muted">This function takes no arguments.</p>
      </Label>
    );
  }

  const values = (value ?? {}) as Record<string, string>;
  return (
    <Label field={field}>
      <div className="space-y-2">
        {params.map((param) => {
          const current = values[param.name] ?? "";
          const error = current && !current.includes("{{") ? argumentError(spec!, fnName, param.name, current) : null;
          const set = (next: string) => onChange({ ...values, [param.name]: next });
          return (
            <label key={param.name} className="block">
              <span className="flex justify-between gap-2 text-[11px] text-muted">
                <span className="truncate font-mono text-ink">{param.name}</span>
                <span className="truncate">{param.type}</span>
              </span>
              {param.type === "bool" ? (
                <select value={current} onChange={(e) => set(e.target.value)} className={INPUT}>
                  <option value="">—</option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  value={current}
                  placeholder={param.type === "address" ? "G…, C… or {{wallet}}" : param.optional ? "optional" : ""}
                  onChange={(e) => set(e.target.value)}
                  className={INPUT}
                />
              )}
              {error && <span className="block text-[11px] text-red-700">{error}</span>}
            </label>
          );
        })}
      </div>
    </Label>
  );
}
