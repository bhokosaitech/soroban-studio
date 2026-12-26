import Link from "next/link";
import { ArrowRight, Clock } from "lucide-react";

export function ProjectCard({
  id,
  name,
  description,
  network,
  updated,
}: {
  id: string;
  name: string;
  description?: string | null;
  network: string;
  /** Already formatted, so server and browser locales can't disagree on hydration. */
  updated: string;
}) {
  return (
    <Link
      href={`/editor?project=${id}`}
      className="group flex flex-col justify-between rounded-xl border border-border bg-white p-5 transition-shadow hover:shadow-[0_10px_30px_-18px_rgba(0,0,0,0.35)]"
    >
      <div>
        <div className="flex items-center justify-between">
          <h3 className="text-[15px] font-semibold text-ink">{name}</h3>
          <ArrowRight
            size={16}
            className="text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-ink"
          />
        </div>
        {description && (
          <p className="mt-1.5 text-[13px] leading-snug text-muted">{description}</p>
        )}
      </div>
      <div className="mt-4 flex items-center gap-2 text-[11px] text-muted">
        <span className="rounded-full bg-off px-2 py-0.5 font-medium">{network}</span>
        <span className="flex items-center gap-1">
          <Clock size={12} /> {updated}
        </span>
      </div>
    </Link>
  );
}
