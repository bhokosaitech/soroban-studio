"use client";

import { useEffect, useState, type ComponentProps } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { listLocalProjects, syncLocalProjects, type LocalProject } from "@/lib/local-store";
import { ProjectCard } from "./ProjectCard";

/**
 * Account projects plus any saved in this browser. When signed in, local ones
 * are moved to the account; any that fail to upload stay listed here.
 */
export function RecentProjects({
  signedIn,
  projects,
}: {
  signedIn: boolean;
  projects: ComponentProps<typeof ProjectCard>[];
}) {
  const router = useRouter();
  // null until localStorage has been read, which only happens in the browser.
  const [local, setLocal] = useState<LocalProject[] | null>(null);

  useEffect(() => {
    setLocal(listLocalProjects());
    if (!signedIn || listLocalProjects().length === 0) return;
    void syncLocalProjects().then((moved) => {
      setLocal(listLocalProjects());
      if (moved) router.refresh();
    });
  }, [signedIn, router]);

  const total = projects.length + (local?.length ?? 0);

  return (
    <>
      {!signedIn && (
        <p className="mb-4 text-[13px] text-muted">
          Projects are saved in this browser only.{" "}
          <Link href="/login" className="text-ink underline underline-offset-4">
            Sign in
          </Link>{" "}
          to keep them in your account and open them on other devices.
        </p>
      )}
      {total > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {local?.map((p) => (
            <ProjectCard
              key={p.id}
              id={p.id}
              name={p.workflow.meta.name}
              description={p.workflow.meta.description}
              network={p.workflow.meta.network}
              updated={new Date(p.updatedAt).toLocaleDateString()}
            />
          ))}
          {projects.map((p) => (
            <ProjectCard key={p.id} {...p} />
          ))}
        </div>
      ) : (
        local && (
          <div className="rounded-xl border border-dashed border-border bg-white p-10 text-center">
            <p className="text-[14px] text-muted">
              No saved projects yet. Anything you build in the editor is saved here automatically.
            </p>
          </div>
        )
      )}
    </>
  );
}
