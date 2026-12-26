import { NextResponse } from "next/server";
import { prisma } from "@/lib/server/db";
import { WorkflowSchema } from "@/lib/server/workflow-schema";
import { extractNodeSecrets, type Workflow } from "@/lib/workflow";
import { scheduleWorkflow, schedulerMode } from "@/lib/server/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/schedules — create a scheduled run. Body: { workflow, runAt } */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));

  const parsed = WorkflowSchema.safeParse(body?.workflow);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid workflow.", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const runAt = new Date(body?.runAt);
  if (Number.isNaN(runAt.getTime())) {
    return NextResponse.json({ error: "Invalid runAt date." }, { status: 400 });
  }
  if (runAt.getTime() < Date.now() - 60_000) {
    return NextResponse.json({ error: "runAt must be in the future." }, { status: 400 });
  }

  // Private keys typed into a block must never be stored with the schedule.
  const { workflow: wf } = extractNodeSecrets(parsed.data as Workflow);
  const schedule = await prisma.schedule.create({
    data: {
      name: wf.meta.name,
      workflow: JSON.stringify(wf),
      runAt,
      status: "scheduled",
    },
  });
  await scheduleWorkflow(schedule.id, runAt);

  return NextResponse.json({ ...schedule, mode: schedulerMode });
}

/**
 * GET /api/schedules?ids=a,b — the named schedules (soonest first). Schedules have
 * no owner, so listing is limited to ids the caller already holds.
 */
export async function GET(req: Request) {
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(Boolean).slice(0, 50);
  const schedules = await prisma.schedule.findMany({
    where: { id: { in: ids } },
    orderBy: { runAt: "asc" },
    omit: { workflow: true },
  });
  return NextResponse.json({ mode: schedulerMode, schedules });
}
