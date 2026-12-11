export function Applies({ when }: { when: string }) {
  const normalized = when.trim().toLocaleLowerCase();
  const label = normalized === "immediately" || normalized === "now"
    ? "now"
    : normalized === "next_run" || normalized === "next turn"
      ? "next turn"
      : normalized === "restart" || normalized === "after restart"
        ? "after restart"
        : when;
  const dotClass = label === "now" ? "bg-success/80" : "bg-warning/80";

  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-faint">
      <span aria-hidden="true" className={`size-1.5 rounded-full ${dotClass}`} />
      <span>Applies: {label}</span>
    </span>
  );
}
