"use client";

import { useEffect, useRef } from "react";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { Annotation, Compartment, Prec } from "@codemirror/state";
import { PostgreSQL, SQLDialect, sql as sqlLanguage } from "@codemirror/lang-sql";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import type { VegaTheme } from "./vega-config";

const duckdb = SQLDialect.define({
  ...PostgreSQL.spec,
  keywords: `${PostgreSQL.spec.keywords} summarize qualify pivot unpivot exclude replace sample`,
});

const fromExternal = Annotation.define<boolean>();

function appearance(scheme: VegaTheme) {
  return [
    syntaxHighlighting(
      HighlightStyle.define([
        { tag: tags.keyword, color: scheme === "dark" ? "#c4a7ff" : "#713ab0" },
        { tag: tags.string, color: scheme === "dark" ? "#a3d6a5" : "#256a35" },
        { tag: [tags.number, tags.bool, tags.null], color: scheme === "dark" ? "#e6bd7a" : "#8b5510" },
        { tag: tags.comment, color: "var(--color-muted)", fontStyle: "italic" },
        { tag: [tags.operator, tags.punctuation], color: "var(--color-muted)" },
      ]),
    ),
    EditorView.theme(
      {
        "&": {
          height: "100%",
          backgroundColor: "transparent",
          color: "var(--color-ink)",
          fontSize: "12px",
        },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": {
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          lineHeight: "20px",
          overflow: "auto",
        },
        ".cm-content": { padding: "8px 0", caretColor: "var(--color-ink)" },
        ".cm-line": { padding: "0 10px" },
        ".cm-cursor": { borderLeftColor: "var(--color-ink)" },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
          backgroundColor: "color-mix(in srgb, var(--color-accent) 25%, transparent)",
        },
      },
      { dark: scheme === "dark" },
    ),
  ];
}

export function SqlEditor({
  sql,
  externalRevision,
  theme,
  onChange,
  onRun,
}: {
  sql: string;
  externalRevision?: string;
  theme: VegaTheme;
  onChange: (sql: string) => void;
  onRun?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const configuration = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onRunRef = useRef(onRun);
  const lastRevision = useRef(externalRevision);

  useEffect(() => {
    onChangeRef.current = onChange;
    onRunRef.current = onRun;
  }, [onChange, onRun]);

  useEffect(() => {
    const editor = new EditorView({
      doc: sql,
      parent: host.current!,
      extensions: [
        drawSelection(),
        sqlLanguage({ dialect: duckdb }),
        EditorView.lineWrapping,
        Prec.highest(
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                onRunRef.current?.();
                return true;
              },
            },
          ]),
        ),
        configuration.current.of([]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(fromExternal))) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // Initial mount creates the editor; authoritative external updates flow through externalRevision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({
      effects: configuration.current.reconfigure([
        ...appearance(theme),
        EditorView.contentAttributes.of({
          "aria-label": "SQL query editor",
          "aria-multiline": "true",
          spellcheck: "false",
        }),
      ]),
    });
  }, [theme]);

  useEffect(() => {
    if (externalRevision === undefined || externalRevision === lastRevision.current) return;
    lastRevision.current = externalRevision;
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== sql) {
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: sql },
        annotations: fromExternal.of(true),
      });
    }
  }, [externalRevision, sql]);

  return (
    <div
      ref={host}
      data-testid="sql-editor"
      className="min-h-0 w-full flex-1 overflow-hidden rounded-lg border border-line/70 bg-inset focus-within:ring-1 focus-within:ring-accent"
    />
  );
}
