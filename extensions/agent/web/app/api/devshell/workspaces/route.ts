import { NextResponse } from "next/server";
import { hasJsonContentType } from "@/lib/request-security";
import {
  ensureDevshellWorkspaceAnchor,
  listDevshellInstances,
  listDevshellWorkspaceAnchors,
} from "@/lib/devshell/workspaces";

export async function GET() {
  const [instances, anchors] = await Promise.all([
    listDevshellInstances(),
    Promise.resolve(listDevshellWorkspaceAnchors()),
  ]);
  return NextResponse.json({
    available: true,
    instances,
    anchors,
  });
}

export async function POST(request: Request) {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  try {
    const body = (await request.json()) as {
      instance?: unknown;
      workspace?: unknown;
      label?: unknown;
    };
    const instance = typeof body.instance === "string" ? body.instance.trim() : "";
    const workspace = typeof body.workspace === "string" ? body.workspace.trim() : "";
    const label = typeof body.label === "string" ? body.label.trim() : undefined;
    if (!instance || !workspace) {
      return NextResponse.json(
        { error: "Both instance and workspace are required." },
        { status: 400 },
      );
    }
    const anchor = ensureDevshellWorkspaceAnchor({ instance, workspace, label });
    return NextResponse.json(anchor, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
