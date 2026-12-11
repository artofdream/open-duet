"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, CalendarDays, Check, Columns3, Hash, ListFilter, Search, ToggleLeft, Type } from "lucide-react";
import type { DataColumn } from "@/lib/data-types";
import { isNumericType, isTemporalType } from "./data-format";

export interface DataFilterValue {
  column?: string;
  text: string;
}

export function DataFilter({
  columns,
  value,
  onChange,
}: {
  columns: DataColumn[];
  value: DataFilterValue;
  onChange: (value: DataFilterValue) => void;
}) {
  const [open, setOpen] = useState(false);
  const [choosing, setChoosing] = useState(true);
  const [search, setSearch] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const active = Boolean(value.text.trim());
  const selected = value.column ?? "All columns";
  const matches = columns.filter((col) =>
    col.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open, choosing]);

  const choose = (column?: string) => {
    onChange({ ...value, column });
    setChoosing(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    } else if (choosing && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-filter-option]")];
      const index = options.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown" ? index + 1 : index - 1;
      event.preventDefault();
      if (next < 0) input.current?.focus();
      else options[Math.min(next, options.length - 1)]?.focus();
    }
  };

  return (
    <div
      ref={root}
      className="relative min-w-0"
      onBlur={(event) => {
        if (event.relatedTarget && !root.current?.contains(event.relatedTarget as Node)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label="Filter rows"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={active ? `${selected}: ${value.text}` : "Filter rows"}
        data-active={active}
        onClick={() => {
          setChoosing(!active);
          setSearch("");
          setOpen(!open);
        }}
        className={`flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
          active ? "border-accent/40 bg-accent/10 text-accent" : "border-line/70 text-muted hover:bg-inset hover:text-ink"
        }`}
      >
        <ListFilter size={13} aria-hidden="true" />
        <span>Filter</span>
        {active && <span className="max-w-36 truncate text-[11px]">· {selected}</span>}
      </button>

      {open && (
        <div
          id={id}
          role="dialog"
          aria-label="Filter rows"
          data-testid="data-filter-popover"
          onKeyDown={onKeyDown}
          className="absolute left-0 top-full z-40 mt-1 flex max-h-72 w-64 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-line bg-raised text-ink shadow-xl"
        >
          {choosing ? (
            <>
              <label className="flex shrink-0 items-center gap-2 border-b border-line/50 px-3 py-2 text-muted">
                <Search size={13} aria-hidden="true" />
                <input
                  ref={input}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  aria-label="Search columns"
                  placeholder="Search columns"
                  className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
                />
              </label>
              <div className="min-h-0 overflow-y-auto p-1">
                <button
                  type="button"
                  data-filter-option
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-inset"
                  onClick={() => choose()}
                >
                  <Columns3 size={13} className="text-muted" aria-hidden="true" />
                  <span className="flex-1">All columns</span>
                  {value.column === undefined && <Check size={12} aria-hidden="true" />}
                </button>
                {matches.map((col) => {
                  const Icon = isNumericType(col.type)
                    ? Hash
                    : isTemporalType(col.type)
                      ? CalendarDays
                      : /^BOOLEAN$/i.test(col.type)
                        ? ToggleLeft
                        : Type;
                  return (
                    <button
                      key={col.name}
                      type="button"
                      data-filter-option
                      aria-label={col.name}
                      title={`${col.name} · ${col.type}`}
                      onClick={() => choose(col.name)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-inset"
                    >
                      <Icon size={13} className="shrink-0 text-muted" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{col.name}</span>
                      {value.column === col.name && <Check size={12} aria-hidden="true" />}
                    </button>
                  );
                })}
                {matches.length === 0 && <p className="px-2 py-2 text-xs text-faint">No matching columns</p>}
              </div>
            </>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-line/50 px-2 py-1.5">
                <button
                  type="button"
                  aria-label="Choose column"
                  title="Choose column"
                  className="cursor-pointer rounded-md p-1 text-muted hover:bg-inset"
                  onClick={() => {
                    setChoosing(true);
                    setSearch("");
                  }}
                >
                  <ArrowLeft size={13} aria-hidden="true" />
                </button>
                <span className="truncate text-xs font-medium" title={selected}>
                  {selected}
                </span>
              </div>
              <div className="p-3">
                <label className="flex flex-col gap-1.5 text-[11px] text-muted">
                  Contains (case-insensitive)
                  <input
                    ref={input}
                    value={value.text}
                    onChange={(event) => onChange({ ...value, text: event.target.value })}
                    aria-label="Filter value"
                    placeholder="Type value…"
                    className="w-full rounded-md border border-line bg-inset px-2 py-1.5 text-xs text-ink outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  />
                </label>
                <button
                  type="button"
                  disabled={!value.text && value.column === undefined}
                  className="mt-2 cursor-pointer text-xs text-muted hover:text-ink disabled:opacity-40"
                  onClick={() => {
                    onChange({ text: "" });
                    setChoosing(true);
                    setSearch("");
                  }}
                >
                  Clear filter
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
