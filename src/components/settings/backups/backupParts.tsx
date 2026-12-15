import type { ReactNode } from "react";

/** A section's title and description, as Storage's sections show theirs. */
export function BackupSectionTitle({
  title,
  description,
  aside,
}: {
  title: string;
  description?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="mb-3">
      <h3 className="flex flex-wrap items-baseline gap-x-2 text-xs font-semibold tracking-tight text-foreground">
        {title}
        {aside && <span className="font-normal text-muted-foreground">{aside}</span>}
      </h3>
      {description && (
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground/80">{description}</p>
      )}
    </div>
  );
}
