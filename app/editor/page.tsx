import { EditorApp } from "@/components/editor/EditorApp";
import { getSessionUser, requireUser } from "@/lib/server/auth";
import { isLocalId } from "@/lib/local-store";

export const dynamic = "force-dynamic";

export default async function EditorPage({
  searchParams,
}: {
  searchParams: Promise<{ project?: string | string[] }>;
}) {
  const { project } = await searchParams;
  // Only a project saved to an account needs sign-in; everything else is open.
  const user =
    typeof project === "string" && !isLocalId(project)
      ? await requireUser(`/editor?project=${encodeURIComponent(project)}`)
      : await getSessionUser();
  return <EditorApp signedIn={!!user} />;
}
