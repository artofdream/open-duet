// The words for an automatic continue (BL-187). The reason a try stopped comes from the server, already worded for people.

export function autoContinueHeading(status: string, n: number, cap: number): string {
  if (status === "stopped") return "Stopped continuing by itself";
  const count = n > 0 && cap > 0 ? `, try ${n} of ${cap}` : "";
  return `Continuing by itself${count}`;
}
