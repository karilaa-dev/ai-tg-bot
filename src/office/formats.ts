import path from "node:path";

export type OfficeFormat = ".docx" | ".pptx" | ".xlsx";
export const OFFICE_MIME: Record<OfficeFormat, string> = {
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function officeImportTarget(name: string): OfficeFormat | undefined {
  const extension = path.posix.extname(name).toLowerCase();
  if ([".doc", ".odt", ".rtf", ".dotx"].includes(extension)) return ".docx";
  if ([".ppt", ".odp", ".pps", ".ppsx", ".potx"].includes(extension)) return ".pptx";
  if ([".xls", ".ods", ".xltx"].includes(extension)) return ".xlsx";
  return undefined;
}

export function officeFormat(
  name: string,
  mime: string | undefined | null,
  bytes?: Buffer,
): OfficeFormat | undefined {
  const extension = path.posix.extname(name).toLowerCase();
  if (extension === ".docx" || extension === ".pptx" || extension === ".xlsx")
    return extension;
  for (const [format, part, media] of [
    [".docx", "word/document.xml", "wordprocessingml.document"],
    [".pptx", "ppt/presentation.xml", "presentationml.presentation"],
    [".xlsx", "xl/workbook.xml", "spreadsheetml.sheet"],
  ] as const) {
    if (
      mime?.toLowerCase().includes(media) ||
      (bytes?.subarray(0, 2).toString() === "PK" &&
        bytes.includes(Buffer.from(part)))
    )
      return format;
  }
  return undefined;
}
