import { NextRequest, NextResponse } from "next/server";
import { stat } from "fs/promises";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
} from "@/lib/file-access";
import { isWindowsAbsolutePath } from "@/lib/paths";
import { listAtPath, parseAtPath } from "@/lib/path-listing";

const MAX_PATH_LENGTH = 500;
/** Mid-typing prefixes name no directory yet; without entries that is not an error. */
const UNLISTABLE_CODE = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

// GET /api/file-index/browse?cwd=/abs/path&path=../other/src
// Lists one directory for the @ menu, strictly bounded to allowed file roots.
export async function GET(req: NextRequest) {
  const cwd = req.nextUrl.searchParams.get("cwd") ?? "";
  if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
    return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
  }
  const raw = req.nextUrl.searchParams.get("path") ?? "";
  if (!raw) {
    return NextResponse.json({ error: "path is required" }, { status: 400 });
  }
  // Refused rather than cut: a cut path lists another directory than typed.
  if (raw.length > MAX_PATH_LENGTH) {
    return NextResponse.json({ error: "path is too long" }, { status: 400 });
  }

  try {
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const atPath = parseAtPath(cwd, raw);
    if (!atPath) {
      return NextResponse.json({ entries: [], truncated: false });
    }

    if (!isFilePathAllowed(atPath.directory, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    try {
      await stat(atPath.directory);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (UNLISTABLE_CODE.has(code)) return NextResponse.json({ entries: [], truncated: false });
      throw error;
    }

    if (!isExistingFilePathAllowed(atPath.directory, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    return NextResponse.json(await listAtPath(cwd, raw));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (UNLISTABLE_CODE.has(code)) return NextResponse.json({ entries: [], truncated: false });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
