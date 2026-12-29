import type { ReactNode } from "react";

/**
 * Wraps a position list so a failed read is never passed off as "none": `unread` names the assets
 * whose balance is not known, and the list's own empty text shows only when every balance was read.
 */
export function UnreadBalances({
  what,
  unread,
  isEmpty,
  children,
}: {
  /** What the list holds: "supplies". */
  what: string;
  unread: readonly string[];
  isEmpty: boolean;
  children: ReactNode;
}) {
  if (unread.length === 0) return <>{children}</>;
  return (
    <div className="space-y-3">
      {!isEmpty && children}
      <p className="text-sm text-warning-strong" data-testid={`unread-${what}`}>
        Could not read your {unread.join(" and ")} {what}. This does not mean you have none.
      </p>
    </div>
  );
}
