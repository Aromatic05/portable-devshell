import { NextRequest, NextResponse } from "next/server";
import { stat } from "fs/promises";
import { getDevshellWorkspacesRoot } from "@/lib/devshell/workspaces";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  createDirectory,
  getParentDirectory,
  listDirectories,
  resolveDirectory,
} from "@/lib/directory-browser";

// GET /api/cwd/browse?path=...：列出文件系统中的可读子目录。
export async function GET(request: NextRequest) {
  try {
    const requested = request.nextUrl.searchParams.get("path")?.trim();

    const allowedRoots = await getAllowedFileRoots();

    if (!requested) {
      const workspacesRoot = getDevshellWorkspacesRoot();
      const candidates: string[] = [];
      if (workspacesRoot) candidates.push(workspacesRoot);
      for (const root of allowedRoots) {
        if (!candidates.includes(root)) candidates.push(root);
      }

      let resolvedDefault: string | undefined;
      for (const candidateRoot of candidates) {
        try {
          const resolvedRoot = await resolveDirectory(candidateRoot);
          const rootStat = await stat(resolvedRoot);
          if (rootStat.isDirectory() && isExistingFilePathAllowed(resolvedRoot, allowedRoots)) {
            resolvedDefault = resolvedRoot;
            break;
          }
        } catch {
          // Skip non-existent or inaccessible root candidates.
        }
      }

      if (!resolvedDefault) {
        return NextResponse.json({
          path: "",
          parentPath: null,
          directories: [],
        });
      }

      const directories = (await listDirectories(resolvedDefault)).filter((entry) =>
        isExistingFilePathAllowed(entry.path, allowedRoots),
      );
      const rawParent = getParentDirectory(resolvedDefault);
      const parentPath = rawParent && isExistingFilePathAllowed(rawParent, allowedRoots)
        ? rawParent
        : null;

      return NextResponse.json({
        path: resolvedDefault,
        parentPath,
        directories,
      });
    }

    let resolved: string;
    try {
      resolved = await resolveDirectory(requested);
    } catch {
      return NextResponse.json({ error: "Directory does not exist" }, { status: 404 });
    }

    if (!isExistingFilePathAllowed(resolved, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const directoryStat = await stat(resolved);
    if (!directoryStat.isDirectory()) {
      return NextResponse.json({ error: "Path is not a directory" }, { status: 400 });
    }

    const directories = (await listDirectories(resolved)).filter((entry) =>
      isExistingFilePathAllowed(entry.path, allowedRoots),
    );
    const rawParent = getParentDirectory(resolved);
    const parentPath = rawParent && isExistingFilePathAllowed(rawParent, allowedRoots)
      ? rawParent
      : null;

    return NextResponse.json({
      path: resolved,
      parentPath,
      directories,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/cwd/browse  body: { path: string, name: string }
// Creates one direct child of the currently browsed directory.
export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await request.json() as { path?: unknown; name?: unknown };
    const parentPath = typeof body.path === "string" ? body.path.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";

    if (!parentPath) {
      return NextResponse.json({ error: "Parent path is required" }, { status: 400 });
    }
    if (!name) {
      return NextResponse.json({ error: "Directory name is required" }, { status: 400 });
    }

    let resolvedParent: string;
    try {
      resolvedParent = await resolveDirectory(parentPath);
    } catch {
      return NextResponse.json({ error: "Parent directory does not exist" }, { status: 404 });
    }
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(resolvedParent, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const createdPath = await createDirectory(resolvedParent, name);
    return NextResponse.json({ success: true, path: createdPath });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
    if (code === "EEXIST") {
      return NextResponse.json({ error: "A file or directory with this name already exists" }, { status: 409 });
    }
    if (code === "ENOENT") {
      return NextResponse.json({ error: "Parent directory does not exist" }, { status: 404 });
    }
    if (code === "EACCES" || code === "EPERM") {
      return NextResponse.json({ error: "Permission denied" }, { status: 403 });
    }
    if (code === "EINVAL" || code === "ENAMETOOLONG") {
      return NextResponse.json({ error: "Directory name is invalid" }, { status: 400 });
    }
    if (error instanceof Error && (
      error.message === "Directory name must be a single folder name"
      || error.message === "Parent path is not a directory"
    )) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
