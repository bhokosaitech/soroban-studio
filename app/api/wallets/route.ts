import { NextResponse } from "next/server";
import { prisma } from "@/lib/server/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/wallets — list sandbox wallets (public info only, never secrets). */
export async function GET() {
  const wallets = await prisma.wallet.findMany({
    orderBy: { createdAt: "desc" },
    select: { id: true, publicKey: true, network: true, label: true, funded: true, createdAt: true },
  });
  return NextResponse.json(wallets);
}
